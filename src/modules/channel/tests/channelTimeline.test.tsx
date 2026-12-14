import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { ChannelEvent, ServerEvent } from '@/shared/types';

/**
 * The Channel tab shows a session's channel log: one card per job or
 * permission request, live frames for that session only, and a catch-up from
 * the last seq after the websocket reconnects.
 */

const event = (seq: number, overrides: Partial<ChannelEvent>): ChannelEvent => ({
  id: `e${seq}`,
  channel: 's1',
  seq,
  ts: '2026-12-12T05:00:00.000Z',
  fromNode: 'la25',
  fromRole: 'system',
  kind: 'note',
  correlationId: null,
  body: {},
  ...overrides,
});

let stored: ChannelEvent[] = [];
const reply = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body });
const events = vi.fn(async (channel: string, afterSeq?: number) => reply({
  events: stored.filter((entry) => entry.channel === channel && (afterSeq === undefined || entry.seq > afterSeq)),
}));
vi.mock('@/shared/api', () => ({ api: { channels: { events } } }));

let listeners: ((frame: ServerEvent) => void)[] = [];
const emit = (frame: ServerEvent) => act(() => { for (const listener of listeners) listener(frame); });
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({
    subscribe: (listener: (frame: ServerEvent) => void) => {
      listeners.push(listener);
      return () => { listeners = listeners.filter((entry) => entry !== listener); };
    },
  }),
}));

beforeEach(() => {
  stored = [];
  listeners = [];
  vi.clearAllMocks();
});
afterEach(() => cleanup());

test('folds a job into one card with its approval and result', async () => {
  stored = [
    event(1, { kind: 'input.requested', fromRole: 'architect', correlationId: 'r1', body: { toolName: 'mcp__linkcli__remote_run', input: { command: 'make test' } } }),
    event(2, { kind: 'input.answered', fromRole: 'decider', correlationId: 'r1', body: { allow: true, answeredBy: 'alice', device: 'iPad' } }),
    event(3, { kind: 'job.requested', fromRole: 'architect', correlationId: 'j1', body: { command: 'make test', runner: 'runner1', approval: { seq: 2, answeredBy: 'alice', device: 'iPad', ts: '2026-12-12T05:00:00.000Z' } } }),
    event(4, { kind: 'job.started', correlationId: 'j1', fromNode: 'runner1' }),
    event(5, { kind: 'job.finished', correlationId: 'j1', body: { status: 'failed', exitCode: 2, durationMs: 65000, outputTail: 'boom\n' } }),
  ];
  const { ChannelTimeline } = await import('@/modules/channel');
  render(<ChannelTimeline sessionId="s1" isVisible />);

  await screen.findByText('channel.job');
  expect(screen.getAllByText('make test')).toHaveLength(2);
  expect(screen.getByText(/channel\.approvedBy/)).toBeTruthy();
  expect(screen.getByText('channel.allowed')).toBeTruthy();
  expect(screen.getByText(/channel\.exitCode/)).toBeTruthy();
  expect(screen.queryByText('boom')).toBeNull();
  fireEvent.click(screen.getByText('channel.outputTail'));
  expect(screen.getByText('boom')).toBeTruthy();
});

test('a pipeline step shows the mail it received and sent, and the build result', async () => {
  const files = [{ name: 'app.bin', size: 2048, sha256: 'ab'.repeat(32) }];
  stored = [
    event(1, { kind: 'job.requested', fromRole: 'architect', correlationId: 'j1', body: { command: 'make', runner: 'box-builder' } }),
    event(2, { kind: 'job.started', fromRole: 'builder', correlationId: 'j1' }),
    event(3, { kind: 'mail.received', fromRole: 'builder', correlationId: 'j1', body: { files: 1, totalBytes: 10, verified: true } }),
    event(4, { kind: 'job.finished', fromRole: 'builder', correlationId: 'j1', body: { status: 'succeeded', exitCode: 0 } }),
    event(5, { kind: 'mail.sent', fromRole: 'builder', correlationId: 'j1', body: { toRole: 'tester', files, totalBytes: 2048 } }),
    event(6, { kind: 'build.result', fromRole: 'builder', correlationId: 'j1', body: { status: 'succeeded', artifacts: files } }),
  ];
  const { ChannelTimeline } = await import('@/modules/channel');
  render(<ChannelTimeline sessionId="s1" isVisible />);

  await screen.findByText('channel.job');
  // One card for the whole step.
  expect(screen.getAllByText('channel.job')).toHaveLength(1);
  expect(screen.getByText(/channel\.mailReceived/)).toBeTruthy();
  expect(screen.getByText(/channel\.mailSent/)).toBeTruthy();
  expect(screen.getByText(/channel\.buildResult/)).toBeTruthy();
  expect(screen.getByText('app.bin')).toBeTruthy();
  expect(screen.getByText('2.0 KB')).toBeTruthy();
  expect(screen.getByTitle('ab'.repeat(32))).toBeTruthy();
});

test('follows live frames for its own session only and catches up after a reconnect', async () => {
  stored = [event(1, { kind: 'input.requested', correlationId: 'r1', body: { toolName: 'Bash', input: { command: 'ls' } } })];
  const { ChannelTimeline } = await import('@/modules/channel');
  render(<ChannelTimeline sessionId="s1" isVisible />);
  await screen.findByText('channel.waiting');

  emit({ kind: 'channel_event', event: event(1, { channel: 'other', kind: 'input.cancelled', correlationId: 'r1' }) });
  expect(screen.getByText('channel.waiting')).toBeTruthy();

  emit({ kind: 'channel_event', event: event(2, { kind: 'input.answered', correlationId: 'r1', fromRole: 'decider', body: { allow: false, message: 'User denied tool use: no', reason: 'no' } }) });
  await screen.findByText('channel.denied');
  // The reason the user typed is shown, not the message built for the agent.
  expect(screen.getByText('channel.reasonLabel')).toBeTruthy();
  expect(screen.queryByText(/User denied/)).toBeNull();

  // Missed while offline; read from after seq 2 on reconnect.
  stored.push(event(2, {}), event(3, { kind: 'release.note', body: { text: 'v1' } }));
  emit({ kind: 'websocket_reconnected' });
  await screen.findByText('release.note');
  await waitFor(() => expect(events).toHaveBeenLastCalledWith('s1', 2, 200));
});

test('another session loads its own log from the start', async () => {
  stored = [
    event(1, { kind: 'one.note' }),
    event(2, { kind: 'two.note' }),
    event(1, { channel: 's2', kind: 'first.of.s2' }),
  ];
  const { ChannelTimeline } = await import('@/modules/channel');
  const { rerender } = render(<ChannelTimeline sessionId="s1" isVisible />);
  await screen.findByText('two.note');

  rerender(<ChannelTimeline sessionId="s2" isVisible />);
  await screen.findByText('first.of.s2');
  expect(screen.queryByText('two.note')).toBeNull();
  expect(events).toHaveBeenLastCalledWith('s2', undefined, 200);
});

test('a reconnect retries a first load that failed', async () => {
  events.mockImplementationOnce(async () => reply({ error: 'down' }, false));
  stored = [event(1, { kind: 'late.note' })];
  const { ChannelTimeline } = await import('@/modules/channel');
  render(<ChannelTimeline sessionId="s1" isVisible />);
  await screen.findByText('down');

  emit({ kind: 'websocket_reconnected' });
  await screen.findByText('late.note');
  expect(screen.queryByText('down')).toBeNull();
});

test('folds a work plan with the runs it let through, and shows a decision with its reason', async () => {
  stored = [
    event(1, { kind: 'plan.approved', fromRole: 'decider', correlationId: 'p1', body: { planId: 'p1', goal: 'Fix the login bug', scope: ['server/auth'], steps: [{ name: 'build' }, { name: 'test' }], maxRuns: 5, expiresAt: '2026-12-13T05:00:00.000Z' } }),
    event(2, { kind: 'job.auto_approved', correlationId: 'p1', body: { planId: 'p1', commit: '1a2b3c4d5e6f7a8b', run: 1, maxRuns: 5 } }),
    event(3, { kind: 'job.requested', fromRole: 'architect', correlationId: 'j1', body: { command: 'make', runner: 'runner1', approval: { seq: 2, planId: 'p1', auto: true, ts: '2026-12-12T05:00:00.000Z' } } }),
    event(4, { kind: 'decision', fromRole: 'decider', correlationId: 'pipe1', body: { verdict: 'rejected', reason: 'add a test', pipelineId: 'pipe1', commit: '1a2b3c4d5e6f7a8b' } }),
  ];
  const { ChannelTimeline } = await import('@/modules/channel');
  render(<ChannelTimeline sessionId="s1" isVisible />);
  await screen.findByTestId('channel-plan-card');

  const plan = screen.getByTestId('channel-plan-card');
  expect(plan.textContent).toContain('Fix the login bug');
  expect(plan.textContent).toContain('channel.planApproved');
  expect(plan.textContent).toContain('channel.planRun');
  // The job the plan let through says so instead of "no recorded approval".
  expect(screen.getByText(/channel\.autoApproved/)).toBeTruthy();
  expect(screen.queryByText(/channel\.noApproval/)).toBeNull();

  const decision = screen.getByTestId('channel-decision-card');
  expect(decision.textContent).toContain('channel.decisionRejected');
  expect(decision.textContent).toContain('channel.reasonLabel');
});
