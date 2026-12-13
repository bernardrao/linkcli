import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readRemoteRunConfig } from '@/modules/remote-run/remote-run.config.js';
import { createCommitExporter, listSubmodules, readFileAtCommit, resolveCommit } from '@/modules/remote-run/remote-run.git.js';
import { findPipelineJobs, planPipeline, submitPipeline, waitForPipeline, type PipelineGit } from '@/modules/remote-run/remote-run.pipeline.js';
import { createRemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import type { ProcessResult, RunnerTransport } from '@/modules/remote-run/remote-run.transport.js';
import type { RemoteRunJob, RemoteRunJobStore } from '@/shared/types.js';

/**
 * pipeline_submit: one commit goes through the steps of its own
 * .linkcli/pipeline.json, each on a runner of the step's role, each only after
 * the one before succeeded, and each gets that commit's files.
 */

const COMMIT = 'a'.repeat(40);
const RUNNERS = 'box-builder:builder=builder@box:/srv/builder,box-tester:tester=tester@box:/srv/tester,gpu=me@gpu:/runner';
const TWO_STEPS = JSON.stringify({
  steps: [
    { name: 'build', role: 'builder', run: 'make -j8' },
    { name: 'test', role: 'tester', run: 'make test' },
  ],
});

function createMemoryStore(): RemoteRunJobStore {
  const jobs = new Map<string, RemoteRunJob>();
  return {
    insert: (job) => { jobs.set(job.jobId, { ...job }); },
    update: (jobId, changes) => {
      const job = jobs.get(jobId);
      if (job) jobs.set(jobId, { ...job, ...changes } as RemoteRunJob);
    },
    get: (jobId) => (jobs.has(jobId) ? { ...jobs.get(jobId)! } : null),
    list: ({ limit, projectPath }) => [...jobs.values()].filter((job) => !projectPath || job.projectPath === projectPath).slice(0, limit),
    listUnfinished: () => [...jobs.values()].filter((job) => ['queued', 'syncing', 'running'].includes(job.status)),
  };
}

const ok = (stdout = ''): ProcessResult => ({ exitCode: 0, stdout: Buffer.from(stdout), stderr: '' });

/** Runners whose jobs end with the next exit code from `exits` (0 when none is left). */
function createFakeRunners(exits: number[] = []) {
  const state = {
    syncs: [] as { runner: string; localDir: string; compareContent: boolean }[],
    exported: [] as string[],
    cleanedUp: 0,
  };
  const transport: RunnerTransport = {
    async runScript(_runner, script) {
      if (script.includes('echo STARTED')) return ok('STARTED\n');
      if (script.includes('tail -c')) return ok(`EXIT ${exits.shift() ?? 0}\n`);
      return ok();
    },
    async syncProject(runner, localDir, _remoteDir, _rules, _signal, options) {
      state.syncs.push({ runner: runner.name, localDir, compareContent: Boolean(options?.compareContent) });
      return ok();
    },
  };
  const exportCommit = async (_projectPath: string, commit: string) => {
    state.exported.push(commit);
    return { dir: `/exports/${commit.slice(0, 7)}`, cleanup: async () => { state.cleanedUp += 1; } };
  };
  return { state, transport, exportCommit };
}

function setup(options: { exits?: number[]; store?: RemoteRunJobStore } = {}) {
  const logDir = mkdtempSync(path.join(os.tmpdir(), 'pipeline-test-'));
  const fake = createFakeRunners(options.exits);
  const store = options.store ?? createMemoryStore();
  const service = createRemoteRunService({
    config: readRemoteRunConfig({ LINKCLI_RUNNERS: RUNNERS }),
    transport: fake.transport,
    store,
    logDir,
    getProjectIgnorePatterns: () => [],
    exportCommit: fake.exportCommit,
    logger: { warn: () => undefined, error: () => undefined },
    pollIntervalMs: 1,
    retryIntervalMs: 20,
  });
  return { service, store, fake, cleanup: () => { service.stop(); rmSync(logDir, { recursive: true, force: true }); } };
}

const gitWith = (config: string | null, otherFiles: Record<string, string> = {}): PipelineGit => ({
  resolveCommit: async (_projectPath, revision) => (revision === 'HEAD' ? COMMIT : revision),
  readFileAtCommit: async (_projectPath, _commit, file) => (file === '.linkcli/pipeline.json' ? config : otherFiles[file] ?? null),
  listSubmodules: async () => (otherFiles['.gitmodules'] ? ['lib/dep'] : []),
});

test('the plan reads the steps from the commit and gives each a runner of its role', async (t) => {
  const { service, cleanup } = setup();
  t.after(cleanup);
  const plan = await planPipeline(service, gitWith(TWO_STEPS), '/home/alice/app', 'HEAD');
  assert.deepEqual(plan, {
    commit: COMMIT,
    omittedSubmodules: [],
    steps: [
      { name: 'build', role: 'builder', runner: 'box-builder', command: 'make -j8' },
      { name: 'test', role: 'tester', runner: 'box-tester', command: 'make test' },
    ],
  });
});

test('a missing, broken or unrunnable pipeline config is refused with the reason', async (t) => {
  const { service, cleanup } = setup();
  t.after(cleanup);
  await assert.rejects(planPipeline(service, gitWith(null), '/p', COMMIT), /has no \.linkcli\/pipeline\.json/);
  await assert.rejects(planPipeline(service, gitWith('{ steps: '), '/p', COMMIT), /not valid JSON/);
  await assert.rejects(planPipeline(service, gitWith('{"steps":[]}'), '/p', COMMIT), /not a valid pipeline/);
  await assert.rejects(
    planPipeline(service, gitWith(JSON.stringify({ steps: [{ name: 'build', role: 'builder', run: 'make', runner: 'gpu' }] })), '/p', COMMIT),
    /not a configured builder runner/,
  );
  await assert.rejects(
    planPipeline(service, gitWith(JSON.stringify({ steps: [{ name: 'a', role: 'tester', run: 'x' }, { name: 'a', role: 'tester', run: 'y' }] })), '/p', COMMIT),
    /appears twice/,
  );
  // git archive leaves submodules out: the plan names them so the approval shows it.
  const withSubmodule = await planPipeline(service, gitWith(TWO_STEPS, { '.gitmodules': '[submodule "lib"]' }), '/p', COMMIT);
  assert.deepEqual(withSubmodule.omittedSubmodules, ['lib/dep']);
});

test('a pipeline\'s steps are listed in step order even when the store returns them newest first', async (t) => {
  const store = createMemoryStore();
  const newestFirst: RemoteRunJobStore = { ...store, list: (options) => store.list(options).reverse() };
  const { service, cleanup } = setup({ store: newestFirst });
  t.after(cleanup);
  const plan = await planPipeline(service, gitWith(JSON.stringify({ steps: [
    { name: 'build', role: 'builder', run: 'make' },
    { name: 'test', role: 'tester', run: 'make test' },
    { name: 'smoke', role: 'tester', run: './smoke' },
  ] })), '/p', COMMIT);
  const { pipelineId } = await submitPipeline(service, plan, { projectPath: '/p' });
  assert.deepEqual(findPipelineJobs(service, '/p', pipelineId).map((job) => job.pipelineStep), ['build', 'test', 'smoke']);
});

test('steps run in order on their runners, each with the commit\'s files', async (t) => {
  const { service, fake, cleanup } = setup();
  t.after(cleanup);
  await service.start();
  const plan = await planPipeline(service, gitWith(TWO_STEPS), '/home/alice/app', 'HEAD');
  const { pipelineId, jobs } = await submitPipeline(service, plan, { projectPath: '/home/alice/app', sessionId: 's1' });
  const done = await waitForPipeline(service, jobs, 5000);
  assert.deepEqual(done.map((job) => [job.pipelineStep, job.runner, job.status]), [
    ['build', 'box-builder', 'succeeded'],
    ['test', 'box-tester', 'succeeded'],
  ]);
  assert.ok(done.every((job) => job.pipelineId === pipelineId && job.commit === COMMIT && job.sessionId === 's1'));
  // The test step only left the queue after the build ended.
  assert.ok(done[1].syncStartedAt! >= done[0].finishedAt!);
  assert.deepEqual(fake.state.syncs, [
    { runner: 'box-builder', localDir: '/exports/aaaaaaa', compareContent: true },
    { runner: 'box-tester', localDir: '/exports/aaaaaaa', compareContent: true },
  ]);
  assert.deepEqual(fake.state.exported, [COMMIT, COMMIT]);
  assert.equal(fake.state.cleanedUp, 2);
});

test('a failed build skips the test step, which never reaches its runner', async (t) => {
  const { service, fake, cleanup } = setup({ exits: [2] });
  t.after(cleanup);
  await service.start();
  const plan = await planPipeline(service, gitWith(TWO_STEPS), '/p', COMMIT);
  const { jobs } = await submitPipeline(service, plan, { projectPath: '/p' });
  const done = await waitForPipeline(service, jobs, 5000);
  assert.deepEqual(done.map((job) => job.status), ['failed', 'cancelled']);
  assert.equal(done[1].error, 'Skipped: step "build" failed');
  assert.deepEqual(fake.state.syncs.map((sync) => sync.runner), ['box-builder']);
});

test('cancelling a queued build skips the rest at once', async (t) => {
  const { service, cleanup } = setup();
  t.after(cleanup);
  // Not started: nothing is picked up, so the build is still queued when cancelled.
  const plan = await planPipeline(service, gitWith(TWO_STEPS), '/p', COMMIT);
  const { jobs } = await submitPipeline(service, plan, { projectPath: '/p' });
  service.cancel(jobs[0].jobId);
  await service.start();
  const done = await waitForPipeline(service, jobs, 5000);
  assert.deepEqual(done.map((job) => job.status), ['cancelled', 'cancelled']);
  assert.match(done[1].error ?? '', /Skipped: step "build" cancelled/);
});

test('the order survives a restart: a waiting test step runs once its build has succeeded', async (t) => {
  const store = createMemoryStore();
  const first = setup({ store });
  const plan = await planPipeline(first.service, gitWith(TWO_STEPS), '/p', COMMIT);
  const { jobs } = await submitPipeline(first.service, plan, { projectPath: '/p' });
  first.cleanup();
  // The build finished while no server ran (it was already on the runner).
  store.update(jobs[0].jobId, { status: 'succeeded', exitCode: 0, finishedAt: new Date().toISOString() });

  const second = setup({ store });
  t.after(second.cleanup);
  await second.service.start();
  const test = await second.service.waitForJob(jobs[1].jobId, 5000);
  assert.equal(test?.status, 'succeeded');
  assert.deepEqual(second.fake.state.syncs.map((sync) => sync.runner), ['box-tester']);
});

test('a later job in the same runner folder waits behind a step that is waiting for its build', async (t) => {
  const { service, cleanup } = setup();
  t.after(cleanup);
  const plan = await planPipeline(service, gitWith(TWO_STEPS), '/p', COMMIT);
  const { jobs } = await submitPipeline(service, plan, { projectPath: '/p' });
  const manual = await service.submit({ command: 'ls', projectPath: '/p', runnerName: 'box-tester' });
  await service.start();
  const done = await waitForPipeline(service, [...jobs, manual], 5000);
  assert.deepEqual(done.map((job) => job.status), ['succeeded', 'succeeded', 'succeeded']);
  assert.ok(done[2].syncStartedAt! >= done[1].finishedAt!);
});

test('git: a project in a subfolder resolves, reads and exports only what the commit has', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'pipeline-git-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const project = path.join(repo, 'app');
  mkdirSync(path.join(project, '.linkcli'), { recursive: true });
  writeFileSync(path.join(project, '.linkcli', 'pipeline.json'), TWO_STEPS);
  writeFileSync(path.join(project, 'main.c'), 'int main(){return 0;}\n');
  writeFileSync(path.join(repo, 'outside.txt'), 'not the project\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=alice', '-c', 'user.email=alice@example.invalid', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'first');
  const head = git('rev-parse', 'HEAD').trim();
  // Uncommitted work must not reach a runner.
  writeFileSync(path.join(project, 'main.c'), 'broken\n');
  writeFileSync(path.join(project, 'scratch.txt'), 'untracked\n');

  assert.equal(await resolveCommit(project, 'HEAD'), head);
  await assert.rejects(resolveCommit(project, 'no-such-branch'), /No commit/);
  await assert.rejects(resolveCommit(project, '--help'), /not a commit/);
  assert.equal(await readFileAtCommit(project, head, '.linkcli/pipeline.json'), TWO_STEPS);
  assert.equal(await readFileAtCommit(project, head, 'missing.json'), null);
  assert.deepEqual(await listSubmodules(project, head), []);

  const exportsDir = path.join(repo, '..', `${path.basename(repo)}-exports`);
  t.after(() => rmSync(exportsDir, { recursive: true, force: true }));
  const exported = await createCommitExporter(exportsDir)(project, head);
  assert.equal(readFileSync(path.join(exported.dir, 'main.c'), 'utf8'), 'int main(){return 0;}\n');
  assert.ok(existsSync(path.join(exported.dir, '.linkcli', 'pipeline.json')));
  assert.ok(!existsSync(path.join(exported.dir, 'scratch.txt')));
  assert.ok(!existsSync(path.join(exported.dir, 'outside.txt')));
  await exported.cleanup();
  assert.ok(!existsSync(exported.dir));
});

test('git: submodules the commit records are listed relative to the project', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'pipeline-sub-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=alice', '-c', 'user.email=alice@example.invalid', ...args], { encoding: 'utf8' });
  git('init', '-q');
  mkdirSync(path.join(repo, 'app'));
  writeFileSync(path.join(repo, 'app', 'main.c'), 'x\n');
  git('add', '.');
  git('commit', '-qm', 'first');
  const head = git('rev-parse', 'HEAD').trim();
  // A gitlink entry, as `git submodule add` records it, without fetching anything.
  git('update-index', '--add', '--cacheinfo', `160000,${head},app/vendor/dep`);
  git('commit', '-qm', 'submodule');
  const withSubmodule = git('rev-parse', 'HEAD').trim();
  assert.deepEqual(await listSubmodules(path.join(repo, 'app'), withSubmodule), ['vendor/dep']);
  assert.deepEqual(await listSubmodules(repo, withSubmodule), ['app/vendor/dep']);
});
