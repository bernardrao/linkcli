import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { Project, RemoteRunJob } from '@/shared/types';

/**
 * The Runner tab lists the project's jobs, follows the newest job's output
 * from the byte offset it already has, and runs a typed command on a runner.
 */

const job = (overrides: Partial<RemoteRunJob>): RemoteRunJob => ({
  jobId: 'j1',
  runner: 'runner1',
  projectPath: '/p',
  remoteDir: '/runner/p-1',
  command: 'make test',
  status: 'running',
  exitCode: null,
  error: null,
  note: null,
  logBytes: 0,
  cancelRequested: false,
  sessionId: null,
  createdAt: '2026-12-10T05:00:00.000Z',
  syncStartedAt: '2026-12-10T05:00:00.500Z',
  startedAt: '2026-12-10T05:00:01.000Z',
  finishedAt: null,
  ...overrides,
});

let jobs: RemoteRunJob[] = [];
const logChunks: Record<number, { text: string; nextOffset: number; totalBytes: number }> = {};
const reply = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body });

const api = {
  runners: vi.fn(async () => reply({ enabled: true, defaultRunner: 'runner1', runners: [{ name: 'runner1', role: null, destination: 'u@h', root: '/runner' }] })),
  jobs: vi.fn(async () => reply({ jobs })),
  log: vi.fn(async (_jobId: string, offset: number) => reply({ log: logChunks[offset] ?? { text: '', nextOffset: offset, totalBytes: offset } })),
  submit: vi.fn(async (_projectId: string, command: string) => {
    const created = job({ jobId: 'j2', command, status: 'queued', syncStartedAt: null, startedAt: null });
    jobs = [created, ...jobs];
    return reply({ job: created });
  }),
  cancel: vi.fn(async () => reply({})),
};

vi.mock('@/shared/api', () => ({ api: { remoteRun: api } }));

const project = { projectId: 'proj-1', name: 'p', displayName: 'p', fullPath: '/p', path: '/p' } as unknown as Project;

beforeEach(() => {
  jobs = [job({})];
  for (const key of Object.keys(logChunks)) delete logChunks[Number(key)];
  vi.clearAllMocks();
});
afterEach(() => cleanup());

test('shows the newest job and appends its output by offset', async () => {
  logChunks[0] = { text: 'compiling\n', nextOffset: 10, totalBytes: 10 };
  logChunks[10] = { text: 'tests passed\n', nextOffset: 23, totalBytes: 23 };
  const { RemoteRunPanel } = await import('@/modules/remote-run');
  render(<RemoteRunPanel selectedProject={project} isVisible />);

  await screen.findByText('make test', { selector: 'span.font-mono.text-foreground' });
  await waitFor(() => expect(screen.getByText(/compiling/).textContent).toBe('compiling\ntests passed\n'), { timeout: 4000 });
  expect(api.log.mock.calls.map((call) => call[1])).toContain(10);
  expect(screen.getByRole('button', { name: /remoteRun.cancel/ })).toBeTruthy();
});

test('runs a typed command on the default runner', async () => {
  const { RemoteRunPanel } = await import('@/modules/remote-run');
  render(<RemoteRunPanel selectedProject={project} isVisible />);

  const input = await screen.findByRole('textbox', { name: 'remoteRun.command' });
  fireEvent.change(input, { target: { value: 'cargo build' } });
  fireEvent.click(screen.getByRole('button', { name: /remoteRun.run/ }));

  await waitFor(() => expect(api.submit).toHaveBeenCalledWith('proj-1', 'cargo build', undefined));
  await screen.findByText('cargo build', { selector: 'span.font-mono.text-foreground' });
});

test('a finished job offers no cancel', async () => {
  jobs = [job({ status: 'failed', exitCode: 2, finishedAt: '2026-12-10T05:00:09.000Z' })];
  const { RemoteRunPanel } = await import('@/modules/remote-run');
  render(<RemoteRunPanel selectedProject={project} isVisible />);

  await screen.findByText(/remoteRun.status.failed 2/);
  expect(screen.queryByRole('button', { name: /remoteRun.cancel/ })).toBeNull();
});

// A stand-in for i18next's t that fills in {{placeholders}}, so the strings can be checked.
const phrases: Record<string, string> = {
  'remoteRun.phase.queued': 'queued {{time}}',
  'remoteRun.phase.ahead': '{{count}} ahead',
  'remoteRun.phase.syncing': 'syncing {{time}}',
  'remoteRun.phase.running': 'running {{time}}',
  'remoteRun.phase.total': 'total {{time}}',
  'remoteRun.phase.wait': 'wait {{time}}',
  'remoteRun.phase.sync': 'sync {{time}}',
  'remoteRun.phase.run': 'run {{time}}',
};
const translate = (key: string, options: Record<string, unknown> = {}) =>
  (phrases[key] ?? key).replace(/{{(\w+)}}/g, (_match, name: string) => String(options[name]));
const at = (iso: string) => Date.parse(iso);

test('a finished job shows where the time went: queue wait, sync and run', async () => {
  const { describeJobTiming } = await import('@/modules/remote-run/jobTiming');
  // The first sync to a far runner: 4m41s copying, under a second running.
  const done = job({
    status: 'succeeded',
    exitCode: 0,
    createdAt: '2026-12-13T08:43:17.322Z',
    syncStartedAt: '2026-12-13T08:43:17.600Z',
    startedAt: '2026-12-13T08:47:58.806Z',
    finishedAt: '2026-12-13T08:47:59.621Z',
  });
  expect(describeJobTiming(done, [done], at('2026-12-13T09:00:00Z'), translate)).toEqual([
    'total 4m 42s',
    'wait 0.3s',
    'sync 4m 41s',
    'run 0.8s',
  ]);
  // Recorded before the sync start was kept: no split, just the total and the run.
  const old = job({ ...done, syncStartedAt: null });
  expect(describeJobTiming(old, [old], 0, translate)).toEqual(['total 4m 42s', 'run 0.8s']);
});

test('a job still going shows its phase and how long it has been in it', async () => {
  const { describeJobTiming } = await import('@/modules/remote-run/jobTiming');
  const first = job({ jobId: 'a', status: 'syncing', createdAt: '2026-12-13T08:00:00Z', syncStartedAt: '2026-12-13T08:00:00Z', startedAt: null });
  const second = job({ jobId: 'b', status: 'queued', createdAt: '2026-12-13T08:00:30Z', syncStartedAt: null, startedAt: null });
  const earlierDone = job({ jobId: 'c', status: 'succeeded', createdAt: '2026-12-13T07:00:00Z', finishedAt: '2026-12-13T07:01:00Z' });
  const all = [second, first, earlierDone];
  const now = at('2026-12-13T08:02:13Z');
  expect(describeJobTiming(first, all, now, translate)).toEqual(['syncing 2m 13s']);
  // Only unfinished jobs created earlier count as ahead.
  expect(describeJobTiming(second, all, now, translate)).toEqual(['queued 1m 43s', '1 ahead']);
  const running = job({ startedAt: '2026-12-13T08:02:00Z' });
  expect(describeJobTiming(running, [running], now, translate)).toEqual(['running 13s']);
});

test('before any output the box says whether the job waits in the queue or is syncing', async () => {
  jobs = [job({ status: 'syncing', startedAt: null })];
  const { RemoteRunPanel } = await import('@/modules/remote-run');
  render(<RemoteRunPanel selectedProject={project} isVisible />);
  await screen.findByText('remoteRun.syncingProject');
});

test('a pipeline step shows its step and commit', async () => {
  jobs = [job({ pipelineId: 'p1', pipelineStep: 'build', commit: '1a2b3c4d5e6f'.padEnd(40, '0') })];
  const { RemoteRunPanel } = await import('@/modules/remote-run');
  render(<RemoteRunPanel selectedProject={project} isVisible />);

  const badges = await screen.findAllByText('build @ 1a2b3c4');
  expect(badges.length).toBe(2);
});
