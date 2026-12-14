import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import type { RemoteRunConfig } from '@/modules/remote-run/remote-run.config.js';
import type { MailManifest, RunnerMailbox } from '@/modules/remote-run/remote-run.mailbox.js';
import {
  isConnectionFailure,
  remoteJobDir,
  remoteProjectDir,
  shellQuote,
  type RunnerTransport,
} from '@/modules/remote-run/remote-run.transport.js';
import type { RemoteRunJob, RemoteRunJobStore, RemoteRunner } from '@/shared/types.js';

/**
 * Remote Run jobs: sync the project to a runner, start the command there
 * detached from the ssh connection, and copy its output back in pieces.
 *
 * The runner keeps each job in <root>/.linkcli-jobs/<id>/ (script, out.log, pid,
 * exit), so a dropped link only pauses the copy: the job keeps running and the
 * next successful poll continues from the byte offset already copied. While the
 * runner is unreachable a job simply waits (status unchanged, `note` set) and is
 * retried; nothing gives up on its own except a job the runner no longer knows.
 */

export type RemoteRunServiceDependencies = {
  config: RemoteRunConfig;
  transport: RunnerTransport;
  store: RemoteRunJobStore;
  /** Folder for local copies of job logs. */
  logDir: string;
  /** The project's own ignore lines (gitignore syntax) from the File Tree settings. */
  getProjectIgnorePatterns(projectPath: string): string[];
  /**
   * Writes a commit's tree (the project's part of it) into a fresh local
   * folder for a job that runs a commit rather than the working folder.
   * `cleanup` removes the folder once the sync is done.
   */
  exportCommit?(projectPath: string, commit: string): Promise<{ dir: string; cleanup(): Promise<void> }>;
  /**
   * Passes files between pipeline steps (outbox → la25 → next step's inbox).
   * Without it pipeline steps run as before, with no mail.
   */
  mailbox?: RunnerMailbox;
  logger?: Pick<Console, 'warn' | 'error'>;
  now?: () => Date;
  /** Delay between log polls of a running job. */
  pollIntervalMs?: number;
  /** Delay before trying an unreachable runner again. */
  retryIntervalMs?: number;
};

export type SubmitJobInput = {
  command: string;
  projectPath: string;
  runnerName?: string | null;
  sessionId?: string | null;
  /** Run this commit's tree instead of the working folder (needs `exportCommit`). */
  commit?: string | null;
  pipelineId?: string | null;
  pipelineStep?: string | null;
  /** Start only after this job succeeded; skipped when it ends any other way. */
  afterJobId?: string | null;
};

export type JobLogSlice = {
  text: string;
  /** Byte offset just past `text`; pass it back to read only what came after. */
  nextOffset: number;
  totalBytes: number;
  /** True when the slice starts after offset 0 because only the tail was requested. */
  truncated: boolean;
};

const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'lost']);
// One poll copies at most this much; a busy log simply takes several polls.
const MAXIMUM_POLL_BYTES = 1024 * 1024;
const MAXIMUM_COMMAND_LENGTH = 16_384;
// Always kept out of a sync, whatever the project's ignore rules say.
const ALWAYS_EXCLUDED = ['.git/', 'node_modules/', '.svn/', '.hg/'];

/** True once a job can no longer change. */
export function isTerminalJob(job: Pick<RemoteRunJob, 'status'>): boolean {
  return TERMINAL_STATUSES.has(job.status);
}

/**
 * rsync filter rules for a sync. rsync takes the first matching rule while
 * gitignore lets the last line win, so the project's lines are reversed and
 * placed before the per-directory .gitignore files they override.
 *
 * With `receiverOnly` (a commit export, which holds exactly the tracked files)
 * nothing is held back from sending; the rules only protect ignored paths on
 * the runner (dependencies, build output) from --delete. rsync does not know
 * gitignore's `!` re-includes inside .gitignore files, so filtering the sender
 * there would drop tracked files such as a re-included `tasks.json`.
 */
export function buildSyncFilterRules(
  projectIgnorePatterns: string[],
  options?: { receiverOnly?: boolean },
): string[] {
  const side = options?.receiverOnly ? 'r' : '';
  const projectRules = [...projectIgnorePatterns]
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .reverse()
    .map((line) => (line.startsWith('!') ? `+${side} ${line.slice(1)}` : `-${side} ${line}`));
  return [
    ...ALWAYS_EXCLUDED.map((pattern) => `-${side} ${pattern}`),
    ...projectRules,
    `:-${side} .gitignore`,
  ];
}

// The wrapper on the runner: a login shell (so the runner user's profile sets
// PATH and toolchains) that starts the command as its own process group, waits
// for it and records its exit status. Cancelling signals only the command's
// group, so the wrapper survives to write `exit`. $1 = project dir, $2 = job dir.
const JOB_WRAPPER = [
  'cd "$1" || { echo 127 > "$2/exit"; exit; }',
  'setsid bash "$2/cmd.sh" < /dev/null & child=$!',
  'echo "$child" > "$2/pid"',
  'wait "$child"; echo $? > "$2/exit.tmp"; mv "$2/exit.tmp" "$2/exit"',
].join('; ');

/**
 * Starts the command detached (setsid + nohup) so it survives the ssh link.
 * Running it again for the same job is harmless: an existing wrapper pid file
 * means it was already launched, which makes a retry after a dropped link safe.
 */
function buildStartScript(jobDir: string, projectDir: string, command: string, environment: string[] = []): string {
  const delimiter = `LINKCLI_CMD_${randomUUID().replace(/-/g, '')}`;
  const J = shellQuote(jobDir);
  return [
    'set -e',
    `if [ -f ${J}/wpid ]; then echo STARTED; exit 0; fi`,
    `mkdir -p ${J}`,
    `cat > ${J}/cmd.sh <<'${delimiter}'`,
    ...environment,
    command,
    delimiter,
    `setsid nohup bash -lc ${shellQuote(JOB_WRAPPER)} linkcli-job ${shellQuote(projectDir)} ${J} > ${J}/out.log 2>&1 < /dev/null &`,
    `echo $! > ${J}/wpid`,
    'echo STARTED',
  ].join('\n');
}

/**
 * One poll: the job's state on the first line, then the log from `offset`.
 * Liveness is the wrapper's, which outlives the command until `exit` is
 * written; `exit` is checked again after it so a job that ends between the
 * checks is not mistaken for a lost one.
 */
function buildPollScript(jobDir: string, offset: number): string {
  const J = shellQuote(jobDir);
  return [
    `if [ -f ${J}/exit ]; then echo "EXIT $(cat ${J}/exit)";`,
    `elif [ -f ${J}/wpid ] && kill -0 "$(cat ${J}/wpid)" 2>/dev/null; then echo RUNNING;`,
    `elif [ -f ${J}/exit ]; then echo "EXIT $(cat ${J}/exit)";`,
    'else echo LOST; fi',
    `tail -c +${offset + 1} ${J}/out.log 2>/dev/null | head -c ${MAXIMUM_POLL_BYTES} || true`,
  ].join('\n');
}

function buildKillScript(jobDir: string): string {
  const J = shellQuote(jobDir);
  // The job runs as its own session (setsid), so the pid is also the group id.
  return `if [ -f ${J}/pid ]; then kill -TERM -- -"$(cat ${J}/pid)" 2>/dev/null || true; fi`;
}

const sleep = (ms: number) => new Promise<void>((resolve) => {
  setTimeout(resolve, ms).unref?.();
});

/**
 * Builds the job service. Remote Run's module composition creates the single
 * production instance; tests create their own with a fake transport and store.
 */
export function createRemoteRunService(dependencies: RemoteRunServiceDependencies) {
  const { transport, store, logDir } = dependencies;
  // Replaced as a whole when runners are added or removed on the settings page.
  let runnerList: Pick<RemoteRunConfig, 'runners' | 'defaultRunner'> = {
    runners: dependencies.config.runners,
    defaultRunner: dependencies.config.defaultRunner,
  };
  const logger = dependencies.logger ?? console;
  const now = dependencies.now ?? (() => new Date());
  const pollIntervalMs = dependencies.pollIntervalMs ?? 1500;
  const retryIntervalMs = dependencies.retryIntervalMs ?? 30_000;

  // One job at a time per runner folder: a sync while another job builds in the
  // same folder would change files under it.
  const busyLanes = new Set<string>();
  // Jobs a worker currently owns (syncing, starting, following or waiting to retry).
  const activeJobIds = new Set<string>();
  const listeners = new Set<(job: RemoteRunJob) => void>();
  const abortControllers = new Map<string, AbortController>();
  let stopped = false;

  const laneKey = (job: RemoteRunJob) => `${job.runner}\u0000${job.remoteDir}`;
  const logPath = (jobId: string) => path.join(logDir, `${jobId}.log`);
  const findRunner = (name: string): RemoteRunner | undefined => runnerList.runners.find((runner) => runner.name === name);

  function notify(job: RemoteRunJob): void {
    for (const listener of listeners) {
      try {
        listener(job);
      } catch (error) {
        logger.error('[remote-run] job listener failed:', error);
      }
    }
  }

  function update(jobId: string, changes: Partial<Omit<RemoteRunJob, 'jobId'>>): RemoteRunJob {
    store.update(jobId, changes);
    const job = store.get(jobId);
    if (!job) throw new Error(`Remote Run job ${jobId} disappeared`);
    notify(job);
    return job;
  }

  function finish(jobId: string, changes: Partial<Omit<RemoteRunJob, 'jobId'>>): RemoteRunJob {
    return update(jobId, { note: null, finishedAt: now().toISOString(), ...changes });
  }

  let logDirReady: Promise<unknown> | null = null;
  async function appendLog(jobId: string, chunk: Buffer): Promise<void> {
    if (chunk.length === 0) return;
    logDirReady ??= fsPromises.mkdir(logDir, { recursive: true });
    await logDirReady;
    await fsPromises.appendFile(logPath(jobId), chunk);
  }

  /** Waits out an unreachable runner; false when the job was cancelled meanwhile. */
  async function waitForRunner(jobId: string, detail: string): Promise<boolean> {
    const current = store.get(jobId);
    if (!current || current.cancelRequested) return false;
    update(jobId, { note: `Runner unreachable (${detail}); retrying every ${Math.round(retryIntervalMs / 1000)}s` });
    await sleep(retryIntervalMs);
    const after = store.get(jobId);
    return Boolean(after && !after.cancelRequested && !stopped);
  }

  async function syncAndStart(job: RemoteRunJob, runner: RemoteRunner): Promise<RemoteRunJob | null> {
    const jobDir = remoteJobDir(runner, job.jobId);
    for (;;) {
      if (stopped) return null;
      const current = store.get(job.jobId);
      if (!current) return null;
      if (current.cancelRequested) {
        return finish(job.jobId, { status: 'cancelled' });
      }
      // The first attempt marks the end of the queue wait; retries after a drop keep it.
      update(job.jobId, { status: 'syncing', ...(current.syncStartedAt ? {} : { syncStartedAt: now().toISOString() }) });

      const prepared = await transport.runScript(runner, `mkdir -p ${shellQuote(job.remoteDir)} ${shellQuote(jobDir)}`);
      if (isConnectionFailure(prepared.exitCode, 'ssh')) {
        update(job.jobId, { status: 'queued' });
        await waitForRunner(job.jobId, prepared.stderr || 'ssh failed');
        continue;
      }
      if (prepared.exitCode !== 0) {
        return finish(job.jobId, { status: 'failed', error: `Could not prepare the runner folder: ${prepared.stderr || `exit ${prepared.exitCode}`}` });
      }

      // A commit job sends that commit's tree; --delete then makes the runner
      // folder match it, apart from ignored paths (dependencies, build output).
      let source: { dir: string; cleanup(): Promise<void> } | null = null;
      if (job.commit) {
        if (!dependencies.exportCommit) {
          return finish(job.jobId, { status: 'failed', error: 'This server cannot export commits' });
        }
        try {
          source = await dependencies.exportCommit(job.projectPath, job.commit);
        } catch (error) {
          return finish(job.jobId, { status: 'failed', error: `Could not export commit ${job.commit}: ${error instanceof Error ? error.message : String(error)}` });
        }
      }
      const controller = new AbortController();
      abortControllers.set(job.jobId, controller);
      let synced: Awaited<ReturnType<RunnerTransport['syncProject']>>;
      try {
        synced = await transport.syncProject(
          runner,
          source ? source.dir : job.projectPath,
          job.remoteDir,
          buildSyncFilterRules(dependencies.getProjectIgnorePatterns(job.projectPath), {
            receiverOnly: Boolean(source),
          }),
          controller.signal,
          source ? { compareContent: true } : undefined,
        );
      } finally {
        abortControllers.delete(job.jobId);
        await source?.cleanup().catch(() => undefined);
      }
      if (store.get(job.jobId)?.cancelRequested) {
        return finish(job.jobId, { status: 'cancelled' });
      }
      if (isConnectionFailure(synced.exitCode, 'rsync')) {
        update(job.jobId, { status: 'queued' });
        await waitForRunner(job.jobId, synced.stderr.split('\n').pop() || 'rsync failed');
        continue;
      }
      // 24: some files vanished while copying (an editor's temp file); harmless.
      if (synced.exitCode !== 0 && synced.exitCode !== 24) {
        return finish(job.jobId, { status: 'failed', error: `Sync failed (rsync exit ${synced.exitCode}): ${synced.stderr}` });
      }

      // A pipeline step gets the previous step's mail in its inbox, hashed on the runner.
      const mailbox = job.pipelineId ? dependencies.mailbox : undefined;
      if (mailbox) {
        const delivered = await mailbox.deliver(job, runner, job.afterJobId);
        if (delivered.kind === 'offline') {
          await waitForRunner(job.jobId, delivered.detail);
          continue;
        }
        if (delivered.kind === 'failed') {
          return finish(job.jobId, { status: 'failed', error: delivered.error });
        }
      }

      const environment = mailbox ? mailbox.environment(runner, job.projectPath) : [];
      const started = await transport.runScript(runner, buildStartScript(jobDir, job.remoteDir, job.command, environment));
      if (isConnectionFailure(started.exitCode, 'ssh')) {
        // The start may or may not have happened; the start script is safe to repeat.
        await waitForRunner(job.jobId, started.stderr || 'ssh failed');
        continue;
      }
      if (started.exitCode !== 0 || !started.stdout.toString('utf8').includes('STARTED')) {
        return finish(job.jobId, { status: 'failed', error: `Could not start the command: ${started.stderr || `exit ${started.exitCode}`}` });
      }
      return update(job.jobId, { status: 'running', note: null, startedAt: now().toISOString() });
    }
  }

  async function follow(job: RemoteRunJob, runner: RemoteRunner): Promise<void> {
    const jobDir = remoteJobDir(runner, job.jobId);
    let killSent = false;
    while (!stopped) {
      const current = store.get(job.jobId);
      if (!current) return;
      if (current.cancelRequested && !killSent) {
        const killed = await transport.runScript(runner, buildKillScript(jobDir));
        killSent = killed.exitCode === 0;
      }

      const polled = await transport.runScript(runner, buildPollScript(jobDir, current.logBytes), { maxStdoutBytes: MAXIMUM_POLL_BYTES + 256 });
      if (isConnectionFailure(polled.exitCode, 'ssh')) {
        update(job.jobId, { note: `Runner unreachable (${polled.stderr || 'ssh failed'}); the job keeps running there, output resumes on reconnect` });
        await sleep(retryIntervalMs);
        continue;
      }
      const newlineAt = polled.stdout.indexOf(0x0a);
      const stateLine = (newlineAt >= 0 ? polled.stdout.subarray(0, newlineAt) : polled.stdout).toString('utf8').trim();
      const chunk = newlineAt >= 0 ? polled.stdout.subarray(newlineAt + 1) : Buffer.alloc(0);
      await appendLog(job.jobId, chunk);
      const logBytes = current.logBytes + chunk.length;
      if (chunk.length > 0 || current.note) {
        update(job.jobId, { logBytes, note: null });
      }

      if (stateLine === 'LOST') {
        finish(job.jobId, { status: 'lost', logBytes, error: 'The runner no longer has this process and it left no exit status (was the runner restarted?).' });
        return;
      }
      if (stateLine.startsWith('EXIT')) {
        // Keep reading until the log is drained, then record the result.
        if (chunk.length >= MAXIMUM_POLL_BYTES) continue;
        const exitCode = Number.parseInt(stateLine.slice(5), 10);
        const latest = store.get(job.jobId);
        const status = latest?.cancelRequested ? 'cancelled' : exitCode === 0 ? 'succeeded' : 'failed';
        // A pipeline step's outbox reaches la25 before the step counts as
        // succeeded, which is what lets the next step start.
        const mailbox = job.pipelineId ? dependencies.mailbox : undefined;
        if (status === 'succeeded' && mailbox) {
          update(job.jobId, { note: 'Collecting the outbox' });
          const collected = await mailbox.collect(job, runner);
          if (collected.kind === 'offline') {
            update(job.jobId, { note: `Runner unreachable (${collected.detail}); collecting the outbox on reconnect` });
            await sleep(retryIntervalMs);
            continue;
          }
          if (collected.kind === 'failed') {
            finish(job.jobId, { status: 'failed', exitCode, logBytes, error: collected.error });
            void transport.runScript(runner, `rm -rf ${shellQuote(jobDir)}`).catch(() => undefined);
            return;
          }
        }
        finish(job.jobId, { status, exitCode: Number.isFinite(exitCode) ? exitCode : null, logBytes });
        // The log is copied; the runner's job folder is no longer needed.
        void transport.runScript(runner, `rm -rf ${shellQuote(jobDir)}`).catch(() => undefined);
        return;
      }
      if (stateLine !== 'RUNNING') {
        logger.warn(`[remote-run] unexpected poll reply for ${job.jobId}: ${stateLine.slice(0, 200)} ${polled.stderr}`);
        await sleep(retryIntervalMs);
        continue;
      }
      if (chunk.length < MAXIMUM_POLL_BYTES) {
        await sleep(pollIntervalMs);
      }
    }
  }

  async function runJob(job: RemoteRunJob): Promise<void> {
    const runner = findRunner(job.runner);
    if (!runner) {
      finish(job.jobId, { status: 'failed', error: `Runner "${job.runner}" is no longer configured` });
      return;
    }
    let current: RemoteRunJob | null = job;
    if (job.status !== 'running') {
      current = await syncAndStart(job, runner);
    }
    if (current?.status === 'running') {
      await follow(current, runner);
    }
  }

  /**
   * For a job that waits on another: 'wait' until that one ends, 'go' once it
   * succeeded, or the reason to skip it.
   */
  function prerequisite(job: RemoteRunJob): 'go' | 'wait' | { skip: string } {
    if (!job.afterJobId) return 'go';
    const before = store.get(job.afterJobId);
    if (!before) return { skip: `the job it waits for (${job.afterJobId}) no longer exists` };
    if (!isTerminalJob(before)) return 'wait';
    if (before.status === 'succeeded') return 'go';
    return { skip: `${before.pipelineStep ? `step "${before.pipelineStep}"` : `job ${before.jobId}`} ${before.status}` };
  }

  /** Starts every queued job whose runner folder is free and whose prerequisite succeeded. */
  function pump(): void {
    if (stopped) return;
    // Lanes with an earlier job still waiting on a prerequisite: later jobs keep their place behind it.
    const heldLanes = new Set<string>();
    for (const job of store.listUnfinished()) {
      const lane = laneKey(job);
      if (busyLanes.has(lane) || heldLanes.has(lane)) continue;
      if (job.status === 'queued' && !activeJobIds.has(job.jobId)) {
        const ready = prerequisite(job);
        if (ready === 'wait') {
          heldLanes.add(lane);
          continue;
        }
        if (ready !== 'go') {
          finish(job.jobId, { status: 'cancelled', error: `Skipped: ${ready.skip}` });
          continue;
        }
      }
      busyLanes.add(lane);
      activeJobIds.add(job.jobId);
      runJob(job)
        .catch((error: unknown) => {
          logger.error(`[remote-run] job ${job.jobId} failed unexpectedly:`, error);
          try {
            finish(job.jobId, { status: 'failed', error: error instanceof Error ? error.message : String(error) });
          } catch {
            // The store itself failed; nothing more to record.
          }
        })
        .finally(() => {
          busyLanes.delete(lane);
          activeJobIds.delete(job.jobId);
          pump();
        });
    }
  }

  return {
    /** Configured runners and the default, for the tools' descriptions and the UI. */
    getRunners() {
      return { runners: runnerList.runners, defaultRunner: runnerList.defaultRunner };
    },

    /**
     * Swaps in a new runner list (the settings page added or removed one).
     * Queued jobs whose runner is gone fail when their turn comes; a job
     * already running keeps following the runner it started on.
     */
    replaceRunners(runners: RemoteRunner[], defaultRunner: string | null): void {
      runnerList = { runners, defaultRunner };
    },

    /** True when at least one runner is configured. */
    isEnabled(): boolean {
      return runnerList.runners.length > 0;
    },

    /** Picks up jobs a previous server process left queued or running. */
    async start(): Promise<void> {
      stopped = false;
      pump();
    },

    /** Stops scheduling new work (tests and shutdown); running jobs keep going on the runner. */
    stop(): void {
      stopped = true;
      for (const controller of abortControllers.values()) controller.abort();
    },

    /** Queues a command for the project; it runs as soon as the runner folder is free. */
    async submit(input: SubmitJobInput): Promise<RemoteRunJob> {
      const command = input.command.trim();
      if (!command) throw new Error('The command is empty');
      if (command.length > MAXIMUM_COMMAND_LENGTH) throw new Error(`The command is longer than ${MAXIMUM_COMMAND_LENGTH} characters`);
      if (!path.isAbsolute(input.projectPath) || path.resolve(input.projectPath) === '/') {
        throw new Error('Remote Run needs an absolute project folder');
      }
      const runnerName = input.runnerName || runnerList.defaultRunner;
      const runner = runnerName ? findRunner(runnerName) : undefined;
      if (!runner) {
        const known = runnerList.runners.map((entry) => entry.name).join(', ') || 'none';
        throw new Error(`Unknown runner "${runnerName ?? ''}" (configured: ${known})`);
      }
      const projectPath = path.resolve(input.projectPath);
      const job: RemoteRunJob = {
        jobId: randomUUID(),
        runner: runner.name,
        projectPath,
        remoteDir: remoteProjectDir(runner, projectPath),
        command,
        status: 'queued',
        exitCode: null,
        error: null,
        note: null,
        logBytes: 0,
        cancelRequested: false,
        sessionId: input.sessionId ?? null,
        createdAt: now().toISOString(),
        syncStartedAt: null,
        startedAt: null,
        finishedAt: null,
        commit: input.commit ?? null,
        pipelineId: input.pipelineId ?? null,
        pipelineStep: input.pipelineStep ?? null,
        afterJobId: input.afterJobId ?? null,
      };
      // Inserted without awaiting anything first, so jobs keep submission order.
      store.insert(job);
      const inserted = store.get(job.jobId) ?? job;
      // Listeners see the new job before any worker moves it on.
      notify(inserted);
      pump();
      return store.get(job.jobId) ?? inserted;
    },

    getJob(jobId: string): RemoteRunJob | null {
      return store.get(jobId);
    },

    listJobs(options: { limit?: number; projectPath?: string } = {}): RemoteRunJob[] {
      return store.list({ limit: Math.min(Math.max(options.limit ?? 50, 1), 500), projectPath: options.projectPath });
    },

    /**
     * Reads the local copy of a job's output, with runner paths shown as the
     * local project paths. Give `offset` to continue a previous read, or
     * `tailBytes` for only the end.
     */
    async readLog(jobId: string, options: { offset?: number; tailBytes?: number; maxBytes?: number } = {}): Promise<JobLogSlice | null> {
      const job = store.get(jobId);
      if (!job) return null;
      let handle: Awaited<ReturnType<typeof fsPromises.open>> | null = null;
      try {
        handle = await fsPromises.open(logPath(jobId), 'r');
      } catch {
        return { text: '', nextOffset: 0, totalBytes: 0, truncated: false };
      }
      try {
        const { size } = await handle.stat();
        const maxBytes = Math.min(options.maxBytes ?? 256 * 1024, 4 * 1024 * 1024);
        let start = Math.max(0, Math.min(options.offset ?? 0, size));
        let truncated = false;
        if (options.tailBytes !== undefined && size - start > options.tailBytes) {
          start = size - options.tailBytes;
          truncated = true;
        }
        const length = Math.min(size - start, maxBytes);
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, start);
        const text = buffer.toString('utf8').split(job.remoteDir).join(job.projectPath);
        return { text, nextOffset: start + length, totalBytes: size, truncated };
      } finally {
        await handle.close();
      }
    },

    /** What a pipeline step sent through its outbox, or null (none, or not collected). For the channel log and tools. */
    async readMail(jobId: string): Promise<MailManifest | null> {
      return dependencies.mailbox ? dependencies.mailbox.readManifest(jobId) : null;
    },

    /** Cancels a job: a queued one at once, a running one by signalling its process group. */
    cancel(jobId: string): RemoteRunJob | null {
      const job = store.get(jobId);
      if (!job) return null;
      if (isTerminalJob(job)) return job;
      // Not picked up by a worker yet: nothing has reached the runner.
      if (!activeJobIds.has(jobId)) {
        const cancelled = finish(jobId, { status: 'cancelled', cancelRequested: true });
        // Jobs waiting on this one are skipped now rather than on the next pump.
        pump();
        return cancelled;
      }
      const updated = update(jobId, { cancelRequested: true });
      abortControllers.get(jobId)?.abort();
      return updated;
    },

    /** Resolves when the job finishes or after `timeoutMs`, whichever is first. */
    waitForJob(jobId: string, timeoutMs: number, signal?: AbortSignal): Promise<RemoteRunJob | null> {
      return new Promise((resolve) => {
        const initial = store.get(jobId);
        if (!initial || isTerminalJob(initial) || timeoutMs <= 0) {
          resolve(initial);
          return;
        }
        const done = () => {
          clearTimeout(timer);
          listeners.delete(onUpdate);
          signal?.removeEventListener('abort', done);
          resolve(store.get(jobId));
        };
        const onUpdate = (job: RemoteRunJob) => {
          if (job.jobId === jobId && isTerminalJob(job)) done();
        };
        const timer = setTimeout(done, timeoutMs);
        listeners.add(onUpdate);
        signal?.addEventListener('abort', done, { once: true });
      });
    },

    /** Calls `listener` when a job is submitted and after every change to any job (live UI updates, the channel log). */
    onJobUpdate(listener: (job: RemoteRunJob) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The job service's public shape, used by the tools, routes and module composition. */
export type RemoteRunService = ReturnType<typeof createRemoteRunService>;
