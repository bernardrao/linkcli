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
  startedAt: '2026-12-10T05:00:01.000Z',
  finishedAt: null,
  ...overrides,
});

let jobs: RemoteRunJob[] = [];
const logChunks: Record<number, { text: string; nextOffset: number; totalBytes: number }> = {};
const reply = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body });

const api = {
  runners: vi.fn(async () => reply({ enabled: true, defaultRunner: 'runner1', runners: [{ name: 'runner1', destination: 'u@h', root: '/runner' }] })),
  jobs: vi.fn(async () => reply({ jobs })),
  log: vi.fn(async (_jobId: string, offset: number) => reply({ log: logChunks[offset] ?? { text: '', nextOffset: offset, totalBytes: offset } })),
  submit: vi.fn(async (_projectId: string, command: string) => {
    const created = job({ jobId: 'j2', command, status: 'queued', startedAt: null });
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
