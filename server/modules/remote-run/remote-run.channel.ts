import { isTerminalJob, type RemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import { REMOTE_RUN_MCP_SERVER_NAME } from '@/modules/remote-run/remote-run.tools.js';
import type { ChannelEvent, ChannelEventInput, RemoteRunJob } from '@/shared/types.js';

/**
 * Writes each Remote Run job's life into its session's channel:
 *
 *   job.requested  when Claude (or a page) submits it, linked to the permission
 *                  answer that allowed it when there was one
 *   job.started    when the command is running on the runner
 *   job.finished   with the status, exit code, duration and the end of the output
 *
 * Jobs without a session (submitted from the Remote Run page) have no channel
 * and are not recorded. The job id is the correlation id of all three.
 */

type ChannelWriter = {
  append(input: ChannelEventInput): ChannelEvent | null;
  findLatest(channel: string, matches: (event: ChannelEvent) => boolean, lookback?: number): ChannelEvent | null;
};

const REMOTE_RUN_TOOL_NAME = `mcp__${REMOTE_RUN_MCP_SERVER_NAME}__remote_run`;
// How much of the end of the output goes into job.finished; the full log stays in Remote Run.
const OUTPUT_TAIL_BYTES = 4 * 1024;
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

function readCommand(event: ChannelEvent): string | null {
  const input = event.body.input;
  if (!input || typeof input !== 'object') return null;
  const command = (input as Record<string, unknown>).command;
  return typeof command === 'string' ? command.trim() : null;
}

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

  const findApproval = (job: RemoteRunJob, sessionId: string): ChannelEvent | null => channel.findLatest(
    sessionId,
    (event) => event.kind === 'input.answered'
      && event.body.toolName === REMOTE_RUN_TOOL_NAME
      && event.body.allow === true
      && readCommand(event) === job.command,
    APPROVAL_LOOKBACK_EVENTS,
  );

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
    channel.append({
      channel: sessionId,
      fromNode: job.runner,
      fromRole: 'system',
      kind: 'job.finished',
      correlationId: job.jobId,
      body: {
        jobId: job.jobId,
        runner: job.runner,
        status: job.status,
        exitCode: job.exitCode,
        error: job.error,
        durationMs: Number.isFinite(startedMs) && Number.isFinite(finishedMs) ? finishedMs - startedMs : null,
        outputBytes,
        outputTail,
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
          jobId: job.jobId,
          runner: job.runner,
          command: job.command,
          projectPath: job.projectPath,
          approval: approval
            ? { seq: approval.seq, answeredBy: approval.body.answeredBy ?? null, device: approval.body.device ?? null, ts: approval.ts }
            : null,
        },
      });
    }
    if (stage !== 'requested' && (!previous || STAGE_ORDER[previous] < STAGE_ORDER.started) && (job.startedAt || stage === 'started')) {
      channel.append({
        channel: sessionId,
        fromNode: job.runner,
        fromRole: 'system',
        kind: 'job.started',
        correlationId: job.jobId,
        body: { jobId: job.jobId, runner: job.runner, remoteDir: job.remoteDir },
      });
    }
    if (stage === 'finished') {
      void writeFinished(job, sessionId);
    }
  });
}
