import assert from 'node:assert/strict';
import test from 'node:test';

import type { NormalizedMessage } from '@/shared/types.js';
import {
  resetPendingInputs,
  sendPendingInputSnapshot,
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
      // Only the fact of the request goes to everyone, never its content.
      assert.equal(frame.input, undefined);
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
