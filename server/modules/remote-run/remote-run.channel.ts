import { isTerminalJob, type RemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import { PIPELINE_SUBMIT_TOOL_NAME, REMOTE_RUN_MCP_SERVER_NAME } from '@/modules/remote-run/remote-run.names.js';
import type { ChannelEvent, ChannelEventInput, ChannelRole, RemoteRunJob } from '@/shared/types.js';

/**
 * Writes each Remote Run job's life into its session's channel:
 *
 *   job.requested  when Claude (or a page) submits it, linked to the permission
 *                  answer that allowed it when there was one, or to the
 *                  approved plan that let a pipeline run through
 *   job.started    when the command is running on the runner
 *   job.finished   with the status, exit code, duration and the end of the output
 *
 * Jobs without a session (submitted from the Remote Run page) have no channel
 * and are not recorded. The job id is the correlation id of all three.
 *
 * A pipeline step's events also carry the pipeline id, step and commit, and
 * its started/finished events come from the runner's role (builder, tester).
 * A pipeline step also writes, under the same correlation id:
 *
 *   mail.received  after job.started, when the previous step's mail was put
 *                  in its inbox and every sha256 matched on the runner
 *   mail.sent      after job.finished, when it left files in its outbox
 *                  (name, size, sha256; to the next step's role, or to the
 *                  architect on la25 for the last step)
 *   build.result   after job.finished, for a builder step: status, duration,
 *                  artifacts (the outbox's files) and the end of the log
 */

type ChannelWriter = {
  append(input: ChannelEventInput): ChannelEvent | null;
  findLatest(channel: string, matches: (event: ChannelEvent) => boolean, lookback?: number): ChannelEvent | null;
};

const REMOTE_RUN_TOOL_NAME = `mcp__${REMOTE_RUN_MCP_SERVER_NAME}__remote_run`;
// How much of the end of the output goes into job.finished; the full log stays in Remote Run.
const OUTPUT_TAIL_BYTES = 4 * 1024;
// How much of the end of the output build.result keeps as its log summary.
const LOG_SUMMARY_BYTES = 1024;
// How far back to look for the permission answer that allowed a job.
const APPROVAL_LOOKBACK_EVENTS = 50;

type Stage = 'requested' | 'started' | 'finished';

const STAGE_BY_KIND: Record<string, Stage> = {
  'job.requested': 'requested',
  'job.started': 'started',
  'job.finished': 'finished',
};

function stageOf(job: RemoteRunJob): Stage {
  if (isTerminalJob(job)) return 'finished';
  return job.status === 'running' ? 'started' : 'requested';
}

const STAGE_ORDER: Record<Stage, number> = { requested: 0, started: 1, finished: 2 };

function readInputField(event: ChannelEvent, field: string): string | null {
  const input = event.body.input;
  if (!input || typeof input !== 'object') return null;
  const value = (input as Record<string, unknown>)[field];
  return typeof value === 'string' ? value.trim() : null;
}

const pipelineOf = (job: RemoteRunJob) => (job.pipelineId
  ? { pipeline: { id: job.pipelineId, step: job.pipelineStep, commit: job.commit } }
  : {});

/** Wires a Remote Run service to the channel log. Used once by the Remote Run module composition. */
export function recordRemoteRunJobsInChannel(service: RemoteRunService, channel: ChannelWriter): () => void {
  // The last stage written per job in this process; seeded from the log for jobs a restart resumed.
  const written = new Map<string, Stage>();

  const lastWrittenStage = (job: RemoteRunJob, sessionId: string): Stage | null => {
    if (written.has(job.jobId)) return written.get(job.jobId) ?? null;
    const latest = channel.findLatest(sessionId, (event) => event.correlationId === job.jobId && event.kind in STAGE_BY_KIND, 200);
    const stage = latest ? STAGE_BY_KIND[latest.kind] : null;
    if (stage) written.set(job.jobId, stage);
    return stage;
  };

  // A pipeline step was allowed by the pipeline_submit answer for its commit, or
  // by the approved plan (job.auto_approved); a plain job by the remote_run answer for its command.
  const findApproval = (job: RemoteRunJob, sessionId: string): ChannelEvent | null => channel.findLatest(
    sessionId,
    (event) => (event.kind === 'input.answered'
      && event.body.allow === true
      && (job.pipelineId
        ? event.body.toolName === PIPELINE_SUBMIT_TOOL_NAME && readInputField(event, 'commit') === job.commit
        : event.body.toolName === REMOTE_RUN_TOOL_NAME && readInputField(event, 'command') === job.command))
      || (Boolean(job.pipelineId) && event.kind === 'job.auto_approved' && event.body.commit === job.commit),
    APPROVAL_LOOKBACK_EVENTS,
  );

  const describeApproval = (approval: ChannelEvent) => (approval.kind === 'job.auto_approved'
    ? { seq: approval.seq, planId: approval.body.planId ?? null, auto: true, ts: approval.ts }
    : { seq: approval.seq, answeredBy: approval.body.answeredBy ?? null, device: approval.body.device ?? null, ts: approval.ts });

  const roleOf = (job: RemoteRunJob): ChannelRole => (job.pipelineId
    ? service.getRunners().runners.find((runner) => runner.name === job.runner)?.role ?? 'system'
    : 'system');

  const writeFinished = async (job: RemoteRunJob, sessionId: string) => {
    let outputTail = '';
    let outputBytes = 0;
    try {
      const log = await service.readLog(job.jobId, { tailBytes: OUTPUT_TAIL_BYTES });
      outputTail = log?.text ?? '';
      outputBytes = log?.totalBytes ?? 0;
    } catch {
      // No local log: the event still records the result.
    }
    const startedMs = job.startedAt ? Date.parse(job.startedAt) : Number.NaN;
    const finishedMs = job.finishedAt ? Date.parse(job.finishedAt) : Number.NaN;
    const durationMs = Number.isFinite(startedMs) && Number.isFinite(finishedMs) ? finishedMs - startedMs : null;
    channel.append({
      channel: sessionId,
      fromNode: job.runner,
      fromRole: roleOf(job),
      kind: 'job.finished',
      correlationId: job.jobId,
      body: {
        ...pipelineOf(job),
        jobId: job.jobId,
        runner: job.runner,
        status: job.status,
        exitCode: job.exitCode,
        error: job.error,
        durationMs,
        outputBytes,
        outputTail,
      },
    });
    if (!job.pipelineId) return;

    const mail = job.status === 'succeeded' ? await service.readMail(job.jobId).catch(() => null) : null;
    const role = roleOf(job);
    if (mail && mail.files.length > 0) {
      const next = service.listJobs({ projectPath: job.projectPath, limit: 500 }).find((other) => other.afterJobId === job.jobId);
      const nextRole = next ? roleOf(next) : 'architect';
      channel.append({
        channel: sessionId,
        fromNode: job.runner,
        fromRole: role,
        kind: 'mail.sent',
        correlationId: job.jobId,
        body: {
          ...pipelineOf(job),
          jobId: job.jobId,
          fromRole: role,
          toRole: nextRole,
          toRunner: next ? next.runner : null,
          files: mail.files,
          totalBytes: mail.totalBytes,
        },
      });
    }
    if (role === 'builder') {
      // Whole lines only: the summary starts after the first newline of the tail.
      const tail = outputTail.slice(-LOG_SUMMARY_BYTES);
      const cut = outputTail.length > LOG_SUMMARY_BYTES ? tail.indexOf('\n') : -1;
      channel.append({
        channel: sessionId,
        fromNode: job.runner,
        fromRole: role,
        kind: 'build.result',
        correlationId: job.jobId,
        body: {
          ...pipelineOf(job),
          jobId: job.jobId,
          status: job.status,
          exitCode: job.exitCode,
          error: job.error,
          durationMs,
          artifacts: mail?.files ?? [],
          artifactsBytes: mail?.totalBytes ?? 0,
          logSummary: cut >= 0 ? tail.slice(cut + 1) : tail,
        },
      });
    }
  };

  const writeReceived = async (job: RemoteRunJob, sessionId: string) => {
    if (!job.afterJobId) return;
    const mail = await service.readMail(job.afterJobId).catch(() => null);
    if (!mail || mail.files.length === 0) return;
    channel.append({
      channel: sessionId,
      fromNode: job.runner,
      fromRole: roleOf(job),
      kind: 'mail.received',
      correlationId: job.jobId,
      body: {
        ...pipelineOf(job),
        jobId: job.jobId,
        fromJobId: mail.jobId,
        files: mail.files.length,
        totalBytes: mail.totalBytes,
        verified: true,
      },
    });
  };

  return service.onJobUpdate((job) => {
    const sessionId = job.sessionId;
    if (!sessionId) return;
    const stage = stageOf(job);
    const previous = lastWrittenStage(job, sessionId);
    if (previous && STAGE_ORDER[stage] <= STAGE_ORDER[previous]) return;
    // Kept after "finished" too (one small entry per job), so a late update never writes it twice.
    written.set(job.jobId, stage);

    // A job seen for the first time already past "requested" (resumed by a restart
    // with nothing in the log) still gets its request recorded first.
    if (!previous) {
      const approval = findApproval(job, sessionId);
      channel.append({
        channel: sessionId,
        fromNode: '',
        fromRole: 'architect',
        kind: 'job.requested',
        correlationId: job.jobId,
        body: {
          ...pipelineOf(job),
          jobId: job.jobId,
          runner: job.runner,
          command: job.command,
          projectPath: job.projectPath,
          approval: approval ? describeApproval(approval) : null,
        },
      });
    }
    if (stage !== 'requested' && (!previous || STAGE_ORDER[previous] < STAGE_ORDER.started) && (job.startedAt || stage === 'started')) {
      channel.append({
        channel: sessionId,
        fromNode: job.runner,
        fromRole: roleOf(job),
        kind: 'job.started',
        correlationId: job.jobId,
        body: { ...pipelineOf(job), jobId: job.jobId, runner: job.runner, remoteDir: job.remoteDir },
      });
      // The step only started after its inbox checked out.
      if (job.pipelineId) void writeReceived(job, sessionId);
    }
    if (stage === 'finished') {
      void writeFinished(job, sessionId);
    }
  });
}
