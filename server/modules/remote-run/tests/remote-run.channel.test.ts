import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { recordRemoteRunJobsInChannel } from '@/modules/remote-run/remote-run.channel.js';
import { readRemoteRunConfig } from '@/modules/remote-run/remote-run.config.js';
import { createRemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import type { RunnerTransport } from '@/modules/remote-run/remote-run.transport.js';
import type { ChannelEvent, ChannelEventInput, RemoteRunJob, RemoteRunJobStore } from '@/shared/types.js';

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

function createMemoryChannel() {
  const events: ChannelEvent[] = [];
  return {
    events,
    append(input: ChannelEventInput): ChannelEvent {
      const event: ChannelEvent = {
        id: `e${events.length + 1}`,
        channel: input.channel,
        seq: events.filter((entry) => entry.channel === input.channel).length + 1,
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

function createRunner(polls: string[]): RunnerTransport {
  return {
    async runScript(_runner, script) {
      if (script.includes('echo STARTED')) return { exitCode: 0, stdout: Buffer.from('STARTED\n'), stderr: '' };
      if (script.includes('tail -c')) return { exitCode: 0, stdout: Buffer.from(polls.shift() ?? 'RUNNING\n'), stderr: '' };
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: '' };
    },
    async syncProject() {
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: '' };
    },
  };
}

function setup(polls: string[], store = createMemoryStore()) {
  const logDir = mkdtempSync(path.join(os.tmpdir(), 'remote-run-channel-'));
  const service = createRemoteRunService({
    config: readRemoteRunConfig({ LINKCLI_RUNNERS: 'r=user@host:/runner' }),
    transport: createRunner(polls),
    store,
    logDir,
    getProjectIgnorePatterns: () => [],
    logger: { warn: () => undefined, error: () => undefined },
    pollIntervalMs: 1,
    retryIntervalMs: 20,
  });
  return { service, store, cleanup: () => { service.stop(); rmSync(logDir, { recursive: true, force: true }); } };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

test('a job writes requested, started and finished, linked to the answer that allowed it', async (t) => {
  const { service, cleanup } = setup(['RUNNING\nbuilding\n', 'EXIT 0\ndone\n']);
  t.after(cleanup);
  const channel = createMemoryChannel();
  channel.append({
    channel: 's1',
    fromNode: '',
    fromRole: 'decider',
    kind: 'input.answered',
    correlationId: 'req-1',
    body: { toolName: 'mcp__linkcli__remote_run', allow: true, input: { command: 'make deb' }, answeredBy: 'alice', device: 'iPad' },
  });
  recordRemoteRunJobsInChannel(service, channel);
  await service.start();

  const job = await service.submit({ command: 'make deb', projectPath: '/home/me/app', sessionId: 's1' });
  await service.waitForJob(job.jobId, 5000);
  await settle();

  const jobEvents = channel.events.filter((event) => event.correlationId === job.jobId);
  assert.deepEqual(jobEvents.map((event) => event.kind), ['job.requested', 'job.started', 'job.finished']);
  const [requested, started, finished] = jobEvents;
  assert.equal(requested.fromRole, 'architect');
  assert.deepEqual(requested.body.approval, { seq: 1, answeredBy: 'alice', device: 'iPad', ts: channel.events[0].ts });
  assert.equal(started.fromNode, 'r');
  assert.equal(finished.body.status, 'succeeded');
  assert.equal(finished.body.exitCode, 0);
  assert.equal(finished.body.outputTail, 'building\ndone\n');
  assert.equal(typeof finished.body.durationMs, 'number');
});

test('jobs without a session are not recorded', async (t) => {
  const { service, cleanup } = setup(['EXIT 0\n']);
  t.after(cleanup);
  const channel = createMemoryChannel();
  recordRemoteRunJobsInChannel(service, channel);
  await service.start();
  const job = await service.submit({ command: 'true', projectPath: '/p' });
  await service.waitForJob(job.jobId, 5000);
  await settle();
  assert.equal(channel.events.length, 0);
});

test('a job a restart resumes is not recorded twice', async (t) => {
  const store = createMemoryStore();
  const channel = createMemoryChannel();
  // The first process: the job is requested and starts, then the server stops.
  const first = setup(['RUNNING\n', 'RUNNING\n', 'RUNNING\n'], store);
  recordRemoteRunJobsInChannel(first.service, channel);
  await first.service.start();
  const job = await first.service.submit({ command: 'sleep 100', projectPath: '/p', sessionId: 's1' });
  for (let attempt = 0; attempt < 100 && store.get(job.jobId)?.status !== 'running'; attempt += 1) await settle();
  first.cleanup();

  // The second process picks it up and sees it finish.
  const second = setup(['EXIT 0\n'], store);
  t.after(second.cleanup);
  recordRemoteRunJobsInChannel(second.service, channel);
  await second.service.start();
  await second.service.waitForJob(job.jobId, 5000);
  await settle();
  assert.deepEqual(channel.events.map((event) => event.kind), ['job.requested', 'job.started', 'job.finished']);
});

test('a job cancelled before it ran is requested then finished, with no start', async (t) => {
  const { service, cleanup } = setup([]);
  t.after(cleanup);
  const channel = createMemoryChannel();
  recordRemoteRunJobsInChannel(service, channel);
  // Not started: the job stays queued until cancelled.
  const job = await service.submit({ command: 'make', projectPath: '/p', sessionId: 's1' });
  service.cancel(job.jobId);
  await settle();
  assert.deepEqual(channel.events.map((event) => event.kind), ['job.requested', 'job.finished']);
  assert.equal(channel.events[1].body.status, 'cancelled');
});
