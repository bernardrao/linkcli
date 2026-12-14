import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { recordRemoteRunJobsInChannel } from '@/modules/remote-run/remote-run.channel.js';
import { readRemoteRunConfig } from '@/modules/remote-run/remote-run.config.js';
import { checkMailName, createRunnerMailbox, remoteMailboxDir, type MailTransport } from '@/modules/remote-run/remote-run.mailbox.js';
import { planPipeline, submitPipeline, waitForPipeline, type PipelineGit } from '@/modules/remote-run/remote-run.pipeline.js';
import { createRemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import { runProcess, type RunnerTransport } from '@/modules/remote-run/remote-run.transport.js';
import type { ChannelEvent, ChannelEventInput, RemoteRunJob, RemoteRunJobStore, RemoteRunner } from '@/shared/types.js';

/**
 * The mailbox (D6): a step's outbox reaches la25 hashed and checked, and the
 * next step's inbox gets exactly those bytes, verified on its runner. The
 * "runner" here is a local folder: its scripts run in a local bash and the
 * copies use a local rsync, so the real shell and rsync commands are tested.
 */

const PROJECT = '/home/alice/app';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** A runner that is a local folder; `onStart` stands in for the step's command. */
function createLocalRunner(onStart: (script: string) => void = () => undefined): RunnerTransport & MailTransport {
  return {
    async runScript(_runner, script, options) {
      if (script.includes('echo STARTED') && script.includes('cmd.sh')) {
        onStart(script);
        return { exitCode: 0, stdout: Buffer.from('STARTED\n'), stderr: '' };
      }
      if (script.includes('tail -c')) return { exitCode: 0, stdout: Buffer.from('EXIT 0\n'), stderr: '' };
      return runProcess('bash', ['-s'], { input: script, maxStdoutBytes: options?.maxStdoutBytes });
    },
    async syncProject() {
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: '' };
    },
    pullDir: (_runner, remoteDir, localDir) => runProcess('rsync', ['-rt', '--', `${remoteDir}/`, `${localDir}/`]),
    pushDir: (_runner, localDir, remoteDir) => runProcess('rsync', ['-rt', '--', `${localDir}/`, `${remoteDir}/`]),
  };
}

function tempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const runnerAt = (root: string, name = 'b'): RemoteRunner => ({ name, destination: 'u@h', root, role: 'builder' } as RemoteRunner);
const jobFor = (jobId: string): RemoteRunJob => ({ jobId, projectPath: PROJECT } as RemoteRunJob);

function writeOutbox(runner: RemoteRunner, files: Record<string, string>): string {
  const outbox = `${remoteMailboxDir(runner, PROJECT)}/outbox`;
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(outbox, name)), { recursive: true });
    writeFileSync(path.join(outbox, name), content);
  }
  return outbox;
}

test('mail names: no "..", no absolute paths, no control characters', () => {
  assert.equal(checkMailName('app.bin'), null);
  assert.equal(checkMailName('reports/junit.xml'), null);
  assert.match(checkMailName('../escape') ?? '', /"\.\."/);
  assert.match(checkMailName('a/./b') ?? '', /"\."/);
  assert.match(checkMailName('/etc/passwd') ?? '', /absolute/);
  assert.match(checkMailName('bad\nname') ?? '', /control/);
  assert.match(checkMailName('x'.repeat(300)) ?? '', /longer/);
});

test('collect copies the outbox to la25 with each file\'s sha256, once', async (t) => {
  const root = tempDir(t, 'mail-runner-');
  const store = tempDir(t, 'mail-store-');
  const runner = runnerAt(root);
  writeOutbox(runner, { 'app.bin': 'binary', 'docs/notes.txt': 'hello' });
  const mailbox = createRunnerMailbox({ transport: createLocalRunner(), storeDir: store });

  const collected = await mailbox.collect(jobFor('job-1'), runner);
  assert.equal(collected.kind, 'ok');
  assert.deepEqual(collected.kind === 'ok' && collected.value.files, [
    { name: 'app.bin', size: 6, sha256: sha('binary') },
    { name: 'docs/notes.txt', size: 5, sha256: sha('hello') },
  ]);
  assert.equal(readFileSync(path.join(store, 'job-1', 'files', 'docs', 'notes.txt'), 'utf8'), 'hello');
  assert.deepEqual(await mailbox.readManifest('job-1'), collected.kind === 'ok' ? collected.value : null);

  // Collecting again (a restart in the middle) returns the stored manifest.
  writeOutbox(runner, { 'late.txt': 'x' });
  const again = await mailbox.collect(jobFor('job-1'), runner);
  assert.equal(again.kind === 'ok' && again.value.files.length, 2);
});

test('an empty or missing outbox is a manifest with no files', async (t) => {
  const mailbox = createRunnerMailbox({ transport: createLocalRunner(), storeDir: tempDir(t, 'mail-store-') });
  const collected = await mailbox.collect(jobFor('job-1'), runnerAt(tempDir(t, 'mail-runner-')));
  assert.deepEqual(collected.kind === 'ok' && collected.value.files, []);
});

test('collect refuses symbolic links, odd names and outboxes over the limits', async (t) => {
  const store = tempDir(t, 'mail-store-');
  const check = async (prepare: (runner: RemoteRunner, outbox: string) => void, limits = {}) => {
    const runner = runnerAt(tempDir(t, 'mail-runner-'));
    const outbox = writeOutbox(runner, { 'ok.txt': 'fine' });
    prepare(runner, outbox);
    const mailbox = createRunnerMailbox({ transport: createLocalRunner(), storeDir: store, limits });
    const result = await mailbox.collect(jobFor(`job-${Math.random().toString(36).slice(2)}`), runner);
    return result.kind === 'failed' ? result.error : `unexpected ${result.kind}`;
  };
  assert.match(await check((_runner, outbox) => symlinkSync('/etc/passwd', path.join(outbox, 'passwd'))), /symbolic link: passwd/);
  assert.match(await check((_runner, outbox) => writeFileSync(path.join(outbox, 'two\nlines'), 'x')), /control character/);
  assert.match(await check((_runner, outbox) => {
    rmSync(outbox, { recursive: true });
    symlinkSync('/etc', outbox);
  }), /the mailbox folder is a symbolic link/);
  assert.match(await check((runner) => writeOutbox(runner, { 'b.txt': 'x', 'c.txt': 'y' }), { maxFiles: 2 }), /more than 2 files/);
  assert.match(await check(() => undefined, { maxTotalBytes: 3 }), /more than 3 bytes in all/);
});

test('deliver empties both boxes, puts the previous step\'s mail in the inbox and checks it there', async (t) => {
  const store = tempDir(t, 'mail-store-');
  const builder = runnerAt(tempDir(t, 'mail-builder-'));
  const tester = runnerAt(tempDir(t, 'mail-tester-'), 't');
  const mailbox = createRunnerMailbox({ transport: createLocalRunner(), storeDir: store });
  writeOutbox(builder, { 'app.bin': 'binary' });
  await mailbox.collect(jobFor('build-1'), builder);

  // Left over from an earlier run on the tester.
  const testerBox = remoteMailboxDir(tester, PROJECT);
  writeOutbox(tester, { 'stale-report.txt': 'old' });
  mkdirSync(`${testerBox}/inbox`, { recursive: true });
  writeFileSync(`${testerBox}/inbox/stale.bin`, 'old');

  const delivered = await mailbox.deliver(jobFor('test-1'), tester, 'build-1');
  assert.equal(delivered.kind, 'ok');
  assert.equal(delivered.kind === 'ok' && delivered.value?.jobId, 'build-1');
  assert.equal(readFileSync(`${testerBox}/inbox/app.bin`, 'utf8'), 'binary');
  assert.ok(!existsSync(`${testerBox}/inbox/stale.bin`));
  assert.ok(!existsSync(`${testerBox}/outbox/stale-report.txt`));
  assert.ok(existsSync(`${testerBox}/outbox`));
});

test('deliver fails the step when a file does not match the recorded sha256', async (t) => {
  const store = tempDir(t, 'mail-store-');
  const builder = runnerAt(tempDir(t, 'mail-builder-'));
  const tester = runnerAt(tempDir(t, 'mail-tester-'), 't');
  const mailbox = createRunnerMailbox({ transport: createLocalRunner(), storeDir: store });
  writeOutbox(builder, { 'app.bin': 'binary' });
  await mailbox.collect(jobFor('build-1'), builder);
  writeFileSync(path.join(store, 'build-1', 'files', 'app.bin'), 'tampered');

  const delivered = await mailbox.deliver(jobFor('test-1'), tester, 'build-1');
  assert.deepEqual(delivered, { kind: 'failed', error: 'Inbox file app.bin does not match the sha256 recorded when it was sent' });
});

test('deliver leaves the inbox alone once the step was started (a retry after a dropped link)', async (t) => {
  const tester = runnerAt(tempDir(t, 'mail-tester-'), 't');
  const testerBox = remoteMailboxDir(tester, PROJECT);
  mkdirSync(`${testerBox}/inbox`, { recursive: true });
  writeFileSync(`${testerBox}/inbox/in-use.bin`, 'x');
  mkdirSync(`${tester.root}/.linkcli-jobs/test-1`, { recursive: true });
  writeFileSync(`${tester.root}/.linkcli-jobs/test-1/wpid`, '1');
  const mailbox = createRunnerMailbox({ transport: createLocalRunner(), storeDir: tempDir(t, 'mail-store-') });

  assert.deepEqual(await mailbox.deliver(jobFor('test-1'), tester, 'build-1'), { kind: 'ok', value: null });
  assert.ok(existsSync(`${testerBox}/inbox/in-use.bin`));
});

// ---------------------------------------------------------------- pipeline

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

function createMemoryChannel() {
  const events: ChannelEvent[] = [];
  return {
    events,
    append(input: ChannelEventInput): ChannelEvent {
      const event: ChannelEvent = {
        id: `e${events.length + 1}`,
        channel: input.channel,
        seq: events.length + 1,
        ts: new Date().toISOString(),
        fromNode: input.fromNode,
        fromRole: input.fromRole,
        kind: input.kind,
        correlationId: input.correlationId ?? null,
        body: input.body ?? {},
      };
      events.push(event);
      return event;
    },
    findLatest(channel: string, matches: (event: ChannelEvent) => boolean): ChannelEvent | null {
      return [...events].reverse().find((event) => event.channel === channel && matches(event)) ?? null;
    },
  };
}

const COMMIT = 'c'.repeat(40);
const git: PipelineGit = {
  resolveCommit: async () => COMMIT,
  readFileAtCommit: async () => JSON.stringify({ steps: [
    { name: 'build', role: 'builder', run: 'make' },
    { name: 'test', role: 'tester', run: 'make test' },
  ] }),
  listSubmodules: async () => [],
};

/** Reads `export LINKCLI_OUTBOX='…'` (or INBOX) from a start script. */
const exported = (script: string, name: string) => script.match(new RegExp(`export ${name}='([^']*)'`))?.[1] ?? null;

function setupPipeline(t: test.TestContext, onStart: (script: string) => void) {
  const root = tempDir(t, 'mail-pipeline-');
  const logDir = path.join(root, 'logs');
  const transport = createLocalRunner(onStart);
  const service = createRemoteRunService({
    config: readRemoteRunConfig({ LINKCLI_RUNNERS: `b:builder=u@h:${root}/builder,t:tester=u@h:${root}/tester` }),
    transport,
    store: createMemoryStore(),
    logDir,
    getProjectIgnorePatterns: () => [],
    exportCommit: async () => ({ dir: root, cleanup: async () => undefined }),
    mailbox: createRunnerMailbox({ transport, storeDir: path.join(root, 'mail') }),
    logger: { warn: () => undefined, error: () => undefined },
    pollIntervalMs: 1,
    retryIntervalMs: 20,
  });
  t.after(() => service.stop());
  const channel = createMemoryChannel();
  recordRemoteRunJobsInChannel(service, channel);
  return { service, channel, root };
}

test('a pipeline passes the build\'s outbox to the test step and records mail and build.result', async (t) => {
  const seenByTest: string[] = [];
  const { service, channel } = setupPipeline(t, (script) => {
    const outbox = exported(script, 'LINKCLI_OUTBOX')!;
    const inbox = exported(script, 'LINKCLI_INBOX')!;
    if (outbox.includes('/builder/')) {
      writeFileSync(path.join(outbox, 'app.bin'), 'binary');
    } else {
      seenByTest.push(readFileSync(path.join(inbox, 'app.bin'), 'utf8'));
      writeFileSync(path.join(outbox, 'report.txt'), 'all passed');
    }
  });
  await service.start();
  const plan = await planPipeline(service, git, PROJECT, 'HEAD');
  const { jobs } = await submitPipeline(service, plan, { projectPath: PROJECT, sessionId: 's1' });
  const done = await waitForPipeline(service, jobs, 5000);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.deepEqual(done.map((job) => job.status), ['succeeded', 'succeeded']);
  assert.deepEqual(seenByTest, ['binary']);
  const [build, testStep] = done;
  assert.deepEqual((await service.readMail(testStep.jobId))?.files.map((file) => file.name), ['report.txt']);

  const kinds = (jobId: string) => channel.events.filter((event) => event.correlationId === jobId).map((event) => event.kind);
  assert.deepEqual(kinds(build.jobId), ['job.requested', 'job.started', 'job.finished', 'mail.sent', 'build.result']);
  assert.deepEqual(kinds(testStep.jobId), ['job.requested', 'job.started', 'mail.received', 'job.finished', 'mail.sent']);

  const sent = channel.events.find((event) => event.kind === 'mail.sent' && event.correlationId === build.jobId)!;
  assert.equal(sent.fromRole, 'builder');
  assert.equal(sent.body.toRole, 'tester');
  assert.deepEqual(sent.body.files, [{ name: 'app.bin', size: 6, sha256: sha('binary') }]);
  const result = channel.events.find((event) => event.kind === 'build.result')!;
  assert.equal(result.body.status, 'succeeded');
  assert.deepEqual(result.body.artifacts, sent.body.files);
  const lastMail = channel.events.find((event) => event.kind === 'mail.sent' && event.correlationId === testStep.jobId)!;
  assert.equal(lastMail.body.toRole, 'architect');
  const received = channel.events.find((event) => event.kind === 'mail.received')!;
  assert.equal(received.body.verified, true);
  assert.equal(received.body.fromJobId, build.jobId);
});

test('an outbox the server refuses fails the build, and the test step never starts', async (t) => {
  const { service } = setupPipeline(t, (script) => {
    const outbox = exported(script, 'LINKCLI_OUTBOX')!;
    if (outbox.includes('/builder/')) symlinkSync('/etc/hostname', path.join(outbox, 'host'));
  });
  await service.start();
  const plan = await planPipeline(service, git, PROJECT, 'HEAD');
  const { jobs } = await submitPipeline(service, plan, { projectPath: PROJECT });
  const done = await waitForPipeline(service, jobs, 5000);
  assert.deepEqual(done.map((job) => job.status), ['failed', 'cancelled']);
  assert.equal(done[0].exitCode, 0);
  assert.match(done[0].error ?? '', /Outbox refused: symbolic link: host/);
});
