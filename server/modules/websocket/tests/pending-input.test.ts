import assert from 'node:assert/strict';
import test from 'node:test';

import type { ChannelEvent, ChannelEventInput, NormalizedMessage } from '@/shared/types.js';
import {
  findRequestReason,
  recordPermissionAnswer,
  resetPendingInputs,
  restoreInputsLeftOpen,
  sendPendingInputSnapshot,
  setPendingInputChannelWriter,
  takeStaleInput,
  trackPendingInput,
} from '@/modules/websocket/services/pending-input.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

class FakeConnection {
  readyState = 1; // WS_OPEN_STATE
  frames: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }
}

function event(fields: Record<string, unknown>): NormalizedMessage {
  return { id: 'e', timestamp: new Date().toISOString(), provider: 'claude', ...fields } as NormalizedMessage;
}

function withClients(runTest: (watcher: FakeConnection, other: FakeConnection) => void): void {
  resetPendingInputs();
  const watcher = new FakeConnection();
  const other = new FakeConnection();
  connectedClients.add(watcher as never);
  connectedClients.add(other as never);
  try {
    runTest(watcher, other);
  } finally {
    connectedClients.clear();
    resetPendingInputs();
  }
}

test('a permission request is announced to every page, and its answer clears it', () => {
  withClients((watcher, other) => {
    trackPendingInput(event({ kind: 'permission_request', sessionId: 's1', requestId: 'r1', toolName: 'Bash', input: { command: 'rm -rf /' } }));

    for (const connection of [watcher, other]) {
      assert.equal(connection.frames.length, 1);
      const [frame] = connection.frames;
      assert.equal(frame.kind, 'input_pending');
      assert.equal(frame.requestId, 'r1');
      assert.equal(frame.sessionId, 's1');
      assert.equal(frame.toolName, 'Bash');
      // The input goes along, so the pop-up can say what the agent wants to do.
      assert.deepEqual(frame.input, { command: 'rm -rf /' });
      assert.equal(frame.inputTruncated, false);
    }

    trackPendingInput(event({ kind: 'permission_resolved', sessionId: 's1', requestId: 'r1' }));
    assert.deepEqual(
      other.frames.slice(1).map((frame) => [frame.kind, frame.requestId, frame.sessionId]),
      [['input_cleared', 'r1', 's1']],
    );

    // A second resolution of the same request says nothing more.
    trackPendingInput(event({ kind: 'permission_cancelled', sessionId: 's1', requestId: 'r1' }));
    assert.equal(other.frames.length, 2);
  });
});

test('a page that connects later gets a snapshot of what is still waiting', () => {
  withClients(() => {
    trackPendingInput(event({ kind: 'permission_request', sessionId: 's1', requestId: 'r1', toolName: 'AskUserQuestion' }));
    trackPendingInput(event({ kind: 'permission_request', sessionId: 's2', requestId: 'r2', toolName: 'Edit' }));
    trackPendingInput(event({ kind: 'permission_cancelled', sessionId: 's2', requestId: 'r2' }));

    const late = new FakeConnection();
    sendPendingInputSnapshot(late as never);
    assert.equal(late.frames.length, 1);
    assert.equal(late.frames[0].kind, 'input_pending_snapshot');
    const items = late.frames[0].items as Array<Record<string, unknown>>;
    assert.deepEqual(items.map((item) => [item.requestId, item.sessionId, item.toolName]), [['r1', 's1', 'AskUserQuestion']]);
  });
});

test('the end of a run clears every request its session still had open', () => {
  withClients((_watcher, other) => {
    trackPendingInput(event({ kind: 'permission_request', sessionId: 's1', requestId: 'r1', toolName: 'Bash' }));
    trackPendingInput(event({ kind: 'permission_request', sessionId: 's1', requestId: 'r2', toolName: 'Write' }));
    trackPendingInput(event({ kind: 'permission_request', sessionId: 's2', requestId: 'r3', toolName: 'Bash' }));
    other.frames.length = 0;

    trackPendingInput(event({ kind: 'complete', sessionId: 's1', aborted: true }));
    assert.deepEqual(other.frames.map((frame) => [frame.kind, frame.requestId, frame.sessionId]), [['input_cleared', null, 's1']]);

    const late = new FakeConnection();
    sendPendingInputSnapshot(late as never);
    const items = late.frames[0].items as Array<Record<string, unknown>>;
    assert.deepEqual(items.map((item) => item.requestId), ['r3']);

    // A session with nothing open completes silently.
    other.frames.length = 0;
    trackPendingInput(event({ kind: 'complete', sessionId: 's9' }));
    assert.equal(other.frames.length, 0);
  });
});

test('a page connecting while nothing waits gets no snapshot frame', () => {
  withClients(() => {
    const late = new FakeConnection();
    sendPendingInputSnapshot(late as never);
    assert.equal(late.frames.length, 0);
  });
});

test('other events, and requests without ids, are ignored', () => {
  withClients((_watcher, other) => {
    trackPendingInput(event({ kind: 'text', sessionId: 's1', content: 'hi' }));
    trackPendingInput(event({ kind: 'permission_request', sessionId: 's1', toolName: 'Bash' }));
    trackPendingInput(event({ kind: 'permission_request', requestId: 'r1', toolName: 'Bash' }));
    assert.equal(other.frames.length, 0);
  });
});

test('a large input is broadcast with its long strings cut, and says so', () => {
  withClients((_watcher, other) => {
    const content = 'x'.repeat(40_000);
    trackPendingInput(event({
      kind: 'permission_request',
      sessionId: 's1',
      requestId: 'r1',
      toolName: 'Write',
      input: { file_path: '/tmp/big.txt', content },
      context: { patterns: ['/tmp/big.txt'] },
    }));

    const [frame] = other.frames;
    const input = frame.input as { file_path: string; content: string };
    assert.equal(frame.inputTruncated, true);
    assert.equal(input.file_path, '/tmp/big.txt');
    assert.ok(input.content.length < 2_100);
    assert.deepEqual(frame.context, { patterns: ['/tmp/big.txt'] });
  });
});

test('a request carries what the agent said just before it', () => {
  withClients((_watcher, other) => {
    const earlier = [
      event({ kind: 'text', role: 'user', content: 'fix the build' }),
      event({ kind: 'text', role: 'assistant', content: 'The build fails on a missing import. Let me check what changed.' }),
      event({ kind: 'thinking', content: '...' }),
      event({ kind: 'tool_use', toolName: 'Bash' }),
    ];
    trackPendingInput(event({ kind: 'permission_request', sessionId: 's1', requestId: 'r1', toolName: 'Bash' }), earlier);
    assert.equal(other.frames[0].reason, 'The build fails on a missing import. Let me check what changed.');
  });
});

test('the reason is found in streamed pieces, and not across a tool result', () => {
  assert.equal(findRequestReason([
    event({ kind: 'stream_delta', content: 'Now I will ' }),
    event({ kind: 'stream_delta', content: 'edit the config.' }),
    event({ kind: 'stream_end' }),
    event({ kind: 'tool_use', toolName: 'Edit' }),
  ]), 'Now I will edit the config.');

  // What it said belongs to the previous call once that call's result is in.
  assert.equal(findRequestReason([
    event({ kind: 'text', role: 'assistant', content: 'Reading the file.' }),
    event({ kind: 'tool_use', toolName: 'Read' }),
    event({ kind: 'tool_result', content: '...' }),
    event({ kind: 'tool_use', toolName: 'Edit' }),
  ]), null);

  assert.equal(findRequestReason([]), null);

  const long = findRequestReason([event({ kind: 'text', role: 'assistant', content: `${'a'.repeat(1000)}. Then I run the tests.` })]);
  assert.ok(long && long.length <= 402);
  assert.ok(long?.endsWith('Then I run the tests.'));
});

test('requests, answers and cancellations are recorded in the session channel', () => {
  const recorded: ChannelEventInput[] = [];
  setPendingInputChannelWriter((input) => { recorded.push(input); });
  try {
    withClients(() => {
      trackPendingInput(event({ kind: 'permission_request', sessionId: 's1', requestId: 'r1', toolName: 'Bash', input: { command: 'make' } }));
      recordPermissionAnswer('r1', { allow: true, rememberEntry: 'Bash(make:*)' }, { user: 'alice', device: 'iPad' });
      trackPendingInput(event({ kind: 'permission_resolved', sessionId: 's1', requestId: 'r1' }));
      // An answer to a request nobody waits for is not recorded.
      recordPermissionAnswer('r1', { allow: false }, { user: 'alice', device: null });

      trackPendingInput(event({ kind: 'permission_request', sessionId: 's1', requestId: 'r2', toolName: 'Edit' }));
      trackPendingInput(event({ kind: 'permission_cancelled', sessionId: 's1', requestId: 'r2' }));
      trackPendingInput(event({ kind: 'permission_request', sessionId: 's1', requestId: 'r4', toolName: 'Bash' }));
      recordPermissionAnswer('r4', { allow: false, message: 'User denied tool use: not now', reason: 'not now' }, { user: 'alice', device: 'Android' });
      trackPendingInput(event({ kind: 'permission_resolved', sessionId: 's1', requestId: 'r4' }));
      trackPendingInput(event({ kind: 'permission_request', sessionId: 's1', requestId: 'r3', toolName: 'Write' }));
      trackPendingInput(event({ kind: 'complete', sessionId: 's1' }));
    });
  } finally {
    setPendingInputChannelWriter(null);
  }

  assert.deepEqual(
    recorded.map((input) => [input.kind, input.correlationId, input.fromRole]),
    [
      ['input.requested', 'r1', 'architect'],
      ['input.answered', 'r1', 'decider'],
      ['input.requested', 'r2', 'architect'],
      ['input.cancelled', 'r2', 'system'],
      ['input.requested', 'r4', 'architect'],
      ['input.answered', 'r4', 'decider'],
      ['input.requested', 'r3', 'architect'],
      ['input.cancelled', 'r3', 'system'],
    ],
  );
  assert.equal(recorded[0].channel, 's1');
  assert.deepEqual(recorded[0].body?.input, { command: 'make' });
  assert.deepEqual(
    [recorded[1].body?.allow, recorded[1].body?.answeredBy, recorded[1].body?.device, recorded[1].body?.toolName, recorded[1].body?.rememberEntry],
    [true, 'alice', 'iPad', 'Bash', 'Bash(make:*)'],
  );
  assert.equal(recorded[1].body?.reason, null);
  assert.deepEqual([recorded[5].body?.allow, recorded[5].body?.reason], [false, 'not now']);
});

test('after a restart, requests the previous process left waiting pop up again as stale', () => {
  withClients((watcher) => {
    // r2 belongs to this process and is genuinely waiting.
    trackPendingInput(event({ kind: 'permission_request', sessionId: 's1', requestId: 'r2', toolName: 'Bash', input: {} }));
    const left = (correlationId: string): ChannelEvent => ({
      id: correlationId, channel: 's1', seq: 1, ts: '2026-12-13T05:31:13.487Z', fromNode: 'la25', fromRole: 'architect',
      kind: 'input.requested', correlationId,
      body: { requestId: correlationId, provider: 'claude', toolName: 'Bash', input: { command: 'npm test' }, reason: 'Run the tests' },
    });
    assert.equal(restoreInputsLeftOpen([left('r1'), left('r2')]), 1);

    // A page connecting now is asked about it.
    const late = new FakeConnection();
    sendPendingInputSnapshot(late as never);
    const items = late.frames[0].items as Array<Record<string, unknown>>;
    const restored = items.find((item) => item.requestId === 'r1');
    assert.equal(restored?.stale, true);
    assert.deepEqual(restored?.input, { command: 'npm test' });
    assert.equal(restored?.reason, 'Run the tests');
    assert.equal(restored?.createdAt, '2026-12-13T05:31:13.487Z');

    // A new run of the session ending does not drop it; only an answer does.
    trackPendingInput(event({ kind: 'complete', sessionId: 's1' }));
    assert.equal(takeStaleInput('r2'), null);
    watcher.frames.length = 0;
    assert.equal(takeStaleInput('r1')?.requestId, 'r1');
    assert.deepEqual(watcher.frames.map((frame) => [frame.kind, frame.requestId]), [['input_cleared', 'r1']]);
    assert.equal(takeStaleInput('r1'), null);
  });
});
