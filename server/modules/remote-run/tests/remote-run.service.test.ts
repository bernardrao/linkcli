import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readRemoteRunConfig } from '@/modules/remote-run/remote-run.config.js';
import { createRemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import type { ProcessResult, RunnerTransport } from '@/modules/remote-run/remote-run.transport.js';
import type { RemoteRunJob, RemoteRunJobStore } from '@/shared/types.js';

function createMemoryStore(): RemoteRunJobStore {
  const jobs = new Map<string, RemoteRunJob>();
  return {
    insert: (job) => { jobs.set(job.jobId, { ...job }); },
    update: (jobId, changes) => {
      const job = jobs.get(jobId);
      if (job) jobs.set(jobId, { ...job, ...changes } as RemoteRunJob);
    },
    get: (jobId) => (jobs.has(jobId) ? { ...jobs.get(jobId)! } : null),
    list: ({ limit }) => [...jobs.values()].slice(0, limit),
    listUnfinished: () => [...jobs.values()].filter((job) => ['queued', 'syncing', 'running'].includes(job.status)),
  };
}

const ok = (stdout = ''): ProcessResult => ({ exitCode: 0, stdout: Buffer.from(stdout), stderr: '' });
const unreachable: ProcessResult = { exitCode: 255, stdout: Buffer.alloc(0), stderr: 'ssh: connect to host r: No route to host' };

/**
 * A runner simulated per job: `polls` are the replies to successive polls
 * (state line + output). Everything else succeeds unless `offline` is set.
 */
function createFakeRunner() {
  const state = {
    offline: false,
    polls: [] as string[],
    scripts: [] as string[],
    syncs: 0,
    runningSyncs: 0,
    maxConcurrentSyncs: 0,
  };
  const transport: RunnerTransport = {
    async runScript(_runner, script) {
      state.scripts.push(script);
      if (state.offline) return unreachable;
      if (script.includes('echo STARTED')) return ok('STARTED\n');
      if (script.includes('tail -c')) {
        const remoteDir = /'(\/runner\/[^'/]+)'/.exec(state.scripts.find((entry) => entry.includes('linkcli-job')) ?? '')?.[1] ?? '';
        return ok((state.polls.shift() ?? 'RUNNING\n').replace('REMOTE_DIR', remoteDir));
      }
      return ok();
    },
    async syncProject() {
      if (state.offline) return { ...unreachable, exitCode: 12 };
      state.syncs += 1;
      state.runningSyncs += 1;
      state.maxConcurrentSyncs = Math.max(state.maxConcurrentSyncs, state.runningSyncs);
      await new Promise((resolve) => setTimeout(resolve, 5));
      state.runningSyncs -= 1;
      return ok();
    },
  };
  return { state, transport };
}

function setup(fake = createFakeRunner()) {
  const logDir = mkdtempSync(path.join(os.tmpdir(), 'remote-run-test-'));
  const store = createMemoryStore();
  const service = createRemoteRunService({
    config: readRemoteRunConfig({ LINKCLI_RUNNERS: 'r=user@host:/runner' }),
    transport: fake.transport,
    store,
    logDir,
    getProjectIgnorePatterns: () => [],
    logger: { warn: () => undefined, error: () => undefined },
    pollIntervalMs: 1,
    retryIntervalMs: 20,
  });
  return { service, store, fake, cleanup: () => { service.stop(); rmSync(logDir, { recursive: true, force: true }); } };
}

test('a job syncs, starts, collects output across polls and finishes', async (t) => {
  const { service, fake, cleanup } = setup();
  t.after(cleanup);
  fake.state.polls.push('RUNNING\nhello ', 'RUNNING\n', 'EXIT 0\nworld from REMOTE_DIR/src\n');
  await service.start();
  const job = await service.submit({ command: 'make', projectPath: '/home/me/app' });
  const done = await service.waitForJob(job.jobId, 5000);
  assert.equal(done?.status, 'succeeded');
  assert.equal(done?.exitCode, 0);
  // Queue wait, sync and run are told apart: created <= sync start <= run start <= end.
  assert.ok(done?.syncStartedAt);
  assert.ok(done.createdAt <= done.syncStartedAt! && done.syncStartedAt! <= done.startedAt! && done.startedAt! <= done.finishedAt!);
  const log = await service.readLog(job.jobId);
  // The runner's project path is shown as the local one.
  assert.equal(log?.text, 'hello world from /home/me/app/src\n');
  // Later polls ask only for bytes after what was already copied.
  assert.ok(fake.state.scripts.some((script) => script.includes(`tail -c +${Buffer.byteLength('hello ') + 1} `)));
});

test('a nonzero exit is a failure and keeps the exit code', async (t) => {
  const { service, fake, cleanup } = setup();
  t.after(cleanup);
  fake.state.polls.push('EXIT 2\nboom\n');
  await service.start();
  const job = await service.submit({ command: 'false', projectPath: '/p' });
  const done = await service.waitForJob(job.jobId, 5000);
  assert.equal(done?.status, 'failed');
  assert.equal(done?.exitCode, 2);
});

test('jobs for the same project run one at a time, in order', async (t) => {
  const { service, fake, cleanup } = setup();
  t.after(cleanup);
  fake.state.polls.push('EXIT 0\n', 'EXIT 0\n', 'EXIT 0\n');
  await service.start();
  const jobs = await Promise.all([1, 2, 3].map((n) => service.submit({ command: `echo ${n}`, projectPath: '/p' })));
  const finished = await Promise.all(jobs.map((job) => service.waitForJob(job.jobId, 5000)));
  assert.deepEqual(finished.map((job) => job?.status), ['succeeded', 'succeeded', 'succeeded']);
  assert.equal(fake.state.maxConcurrentSyncs, 1);
  const order = finished.map((job) => job!.startedAt!);
  assert.deepEqual([...order].sort(), order);
  // A later job waits in the queue: its sync starts only after the one before it ended.
  for (let index = 1; index < finished.length; index += 1) {
    assert.ok(finished[index]!.syncStartedAt! >= finished[index - 1]!.finishedAt!);
  }
});

test('an unreachable runner leaves the job waiting, then it runs', async (t) => {
  const { service, store, fake, cleanup } = setup();
  t.after(cleanup);
  fake.state.offline = true;
  fake.state.polls.push('EXIT 0\nlate\n');
  await service.start();
  const job = await service.submit({ command: 'echo late', projectPath: '/p' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const waiting = store.get(job.jobId);
  assert.equal(waiting?.status, 'queued');
  assert.match(waiting?.note ?? '', /unreachable/);
  fake.state.offline = false;
  const done = await service.waitForJob(job.jobId, 5000);
  assert.equal(done?.status, 'succeeded');
  assert.equal(done?.note, null);
});

test('a dropped link while running keeps the job and resumes the output', async (t) => {
  const { service, store, fake, cleanup } = setup();
  t.after(cleanup);
  fake.state.polls.push('RUNNING\nfirst\n');
  await service.start();
  const job = await service.submit({ command: 'long', projectPath: '/p' });
  while (store.get(job.jobId)?.logBytes === 0) await new Promise((resolve) => setTimeout(resolve, 2));
  fake.state.offline = true;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(store.get(job.jobId)?.status, 'running');
  assert.match(store.get(job.jobId)?.note ?? '', /keeps running/);
  fake.state.polls.push('EXIT 0\nsecond\n');
  fake.state.offline = false;
  const done = await service.waitForJob(job.jobId, 5000);
  assert.equal(done?.status, 'succeeded');
  assert.equal((await service.readLog(job.jobId))?.text, 'first\nsecond\n');
});

test('a job the runner no longer knows ends as lost', async (t) => {
  const { service, fake, cleanup } = setup();
  t.after(cleanup);
  fake.state.polls.push('LOST\n');
  await service.start();
  const job = await service.submit({ command: 'x', projectPath: '/p' });
  const done = await service.waitForJob(job.jobId, 5000);
  assert.equal(done?.status, 'lost');
  assert.match(done?.error ?? '', /no longer has this process/);
});

test('cancelling a waiting job ends it at once; a running one is signalled', async (t) => {
  const { service, store, fake, cleanup } = setup();
  t.after(cleanup);
  await service.start();
  const running = await service.submit({ command: 'sleep 100', projectPath: '/p' });
  const behind = await service.submit({ command: 'echo later', projectPath: '/p' });
  assert.equal(service.cancel(behind.jobId)?.status, 'cancelled');
  while (store.get(running.jobId)?.status !== 'running') await new Promise((resolve) => setTimeout(resolve, 2));

  service.cancel(running.jobId);
  // The runner then reports the signalled exit.
  fake.state.polls.push('EXIT 143\n');
  const done = await service.waitForJob(running.jobId, 5000);
  assert.equal(done?.status, 'cancelled');
  assert.ok(fake.state.scripts.some((script) => script.includes('kill -TERM --')));
});

test('a restarted service resumes a running job without starting it again', async (t) => {
  const first = setup();
  t.after(first.cleanup);
  await first.service.start();
  const job = await first.service.submit({ command: 'build', projectPath: '/p' });
  while (first.store.get(job.jobId)?.status !== 'running') await new Promise((resolve) => setTimeout(resolve, 2));
  first.service.stop();

  const fake = createFakeRunner();
  fake.state.polls.push('EXIT 0\ndone\n');
  const second = createRemoteRunService({
    config: readRemoteRunConfig({ LINKCLI_RUNNERS: 'r=user@host:/runner' }),
    transport: fake.transport,
    store: first.store,
    logDir: mkdtempSync(path.join(os.tmpdir(), 'remote-run-test-')),
    getProjectIgnorePatterns: () => [],
    pollIntervalMs: 1,
    retryIntervalMs: 20,
  });
  t.after(() => second.stop());
  await second.start();
  const done = await second.waitForJob(job.jobId, 5000);
  assert.equal(done?.status, 'succeeded');
  assert.equal(fake.state.syncs, 0);
  assert.ok(!fake.state.scripts.some((script) => script.includes('echo STARTED')));
});

test('submit refuses an unknown runner, an empty command and a non-absolute project', async (t) => {
  const { service, cleanup } = setup();
  t.after(cleanup);
  await assert.rejects(service.submit({ command: 'x', projectPath: '/p', runnerName: 'nope' }), /Unknown runner "nope" \(configured: r\)/);
  await assert.rejects(service.submit({ command: '   ', projectPath: '/p' }), /empty/);
  await assert.rejects(service.submit({ command: 'x', projectPath: 'rel' }), /absolute/);
  await assert.rejects(service.submit({ command: 'x', projectPath: '/' }), /absolute/);
});

test('a runner added from the settings page is usable at once, and a removed one is not', async (t) => {
  const { service, fake, cleanup } = setup();
  t.after(cleanup);
  fake.state.polls.push('EXIT 0\n');
  await service.start();
  service.replaceRunners([
    { name: 'r', role: null, destination: 'user@host', root: '/runner' },
    { name: 'pc-builder', role: 'builder', destination: 'linkcli-builder@pc', root: '/runner' },
  ], 'r');
  const job = await service.submit({ command: 'make', projectPath: '/p', runnerName: 'pc-builder' });
  assert.equal((await service.waitForJob(job.jobId, 5000))?.status, 'succeeded');

  service.replaceRunners([{ name: 'r', role: null, destination: 'user@host', root: '/runner' }], 'r');
  await assert.rejects(service.submit({ command: 'make', projectPath: '/p', runnerName: 'pc-builder' }), /Unknown runner "pc-builder"/);
  assert.deepEqual(service.getRunners().runners.map((runner) => runner.name), ['r']);
});
