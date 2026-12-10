import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import { isTerminalJob, type RemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import type { RemoteRunJob } from '@/shared/types.js';

/** The MCP server name; Claude sees the tools as mcp__linkcli__remote_run etc. */
export const REMOTE_RUN_MCP_SERVER_NAME = 'linkcli';

const DEFAULT_WAIT_SECONDS = 300;
const MAXIMUM_WAIT_SECONDS = 1800;
// How much output a tool result carries; the full log stays available in the UI.
const RESULT_TAIL_BYTES = 24 * 1024;

type ToolText = { content: [{ type: 'text'; text: string }]; isError?: boolean };

const textResult = (text: string, isError = false): ToolText => ({
  content: [{ type: 'text', text }],
  ...(isError ? { isError: true } : {}),
});

function describeStatus(job: RemoteRunJob): string {
  const parts = [`Job ${job.jobId} on runner "${job.runner}": ${job.status}`];
  if (job.exitCode !== null) parts.push(`(exit code ${job.exitCode})`);
  const lines = [parts.join(' ')];
  if (job.note) lines.push(`Note: ${job.note}`);
  if (job.error) lines.push(`Error: ${job.error}`);
  return lines.join('\n');
}

async function describeJob(service: RemoteRunService, job: RemoteRunJob, fromOffset?: number): Promise<string> {
  const log = await service.readLog(job.jobId, fromOffset !== undefined
    ? { offset: fromOffset, maxBytes: RESULT_TAIL_BYTES }
    : { tailBytes: RESULT_TAIL_BYTES });
  const lines = [describeStatus(job)];
  if (log && log.totalBytes > 0) {
    const heading = log.truncated || (fromOffset ?? 0) > 0
      ? `--- output, bytes ${log.nextOffset - Buffer.byteLength(log.text)}..${log.nextOffset} of ${log.totalBytes} ---`
      : '--- output ---';
    lines.push(heading, log.text.trimEnd());
  } else if (job.status === 'running' || isTerminalJob(job)) {
    lines.push('(no output yet)');
  }
  if (!isTerminalJob(job)) {
    const offsetHint = log ? ` and offset=${log.nextOffset} to get only new output` : '';
    lines.push(`Still ${job.status}. Call remote_job with job_id="${job.jobId}"${offsetHint} to wait for more.`);
  }
  return lines.join('\n');
}

const signalOf = (extra: unknown): AbortSignal | undefined =>
  (extra && typeof extra === 'object' && 'signal' in extra ? (extra as { signal?: AbortSignal }).signal : undefined);

const clampWait = (seconds: number | undefined) =>
  Math.min(Math.max(seconds ?? DEFAULT_WAIT_SECONDS, 0), MAXIMUM_WAIT_SECONDS) * 1000;

/**
 * Builds the in-process MCP server for one Claude run in `projectPath`. A new
 * instance per run: an MCP server object belongs to a single connection.
 */
export function createRemoteRunMcpServer(service: RemoteRunService, run: { projectPath: string; sessionId?: string | null }) {
  const { runners, defaultRunner } = service.getRunners();
  const runnerList = runners.map((runner) => `"${runner.name}"${runner.name === defaultRunner ? ' (default)' : ''}`).join(', ');

  return createSdkMcpServer({
    name: REMOTE_RUN_MCP_SERVER_NAME,
    version: '1.0.0',
    instructions: [
      `Runners available for building and running this project: ${runnerList}.`,
      'Use remote_run for builds, tests and programs the user wants run on a runner rather than on this server.',
    ].join(' '),
    tools: [
      tool(
        'remote_run',
        [
          `Runs a shell command on a runner machine (${runnerList}) in a synced copy of the current project.`,
          'First mirrors the project folder to the runner with rsync (.git, node_modules and .gitignore\'d paths are not copied; files the runner created in those paths are kept, so installed dependencies and build caches persist between runs).',
          'Then runs the command with bash in a login shell in that copy, detached, so it survives network drops between this server and the runner.',
          'Jobs for the same project run one at a time. If the runner is offline the job waits and starts when it is back.',
          'Returns the exit code and the end of the output; runner paths in the output are shown as the local project paths.',
          `Waits up to wait_seconds (default ${DEFAULT_WAIT_SECONDS}); if the job is still going, the result says so and remote_job continues waiting.`,
        ].join(' '),
        {
          command: z.string().min(1).describe('Shell command (bash), e.g. "make -j8 && ./run_tests"'),
          runner: z.string().optional().describe(`Runner name; defaults to ${defaultRunner ? `"${defaultRunner}"` : 'the first runner'}`),
          wait_seconds: z.number().int().min(0).max(MAXIMUM_WAIT_SECONDS).optional()
            .describe('How long to wait for the job to finish before returning'),
        },
        async (args, extra) => {
          let job: RemoteRunJob;
          try {
            job = await service.submit({
              command: args.command,
              runnerName: args.runner,
              projectPath: run.projectPath,
              sessionId: run.sessionId ?? null,
            });
          } catch (error) {
            return textResult(`Could not start: ${error instanceof Error ? error.message : String(error)}`, true);
          }
          const settled = (await service.waitForJob(job.jobId, clampWait(args.wait_seconds), signalOf(extra))) ?? job;
          return textResult(await describeJob(service, settled), settled.status === 'failed' || settled.status === 'lost');
        },
      ),
      tool(
        'remote_job',
        'Shows a Remote Run job: its status, exit code and output. Waits up to wait_seconds for it to finish first. Pass offset (from a previous result) to get only the output after it.',
        {
          job_id: z.string().min(1),
          wait_seconds: z.number().int().min(0).max(MAXIMUM_WAIT_SECONDS).optional()
            .describe(`How long to wait for the job to finish (default ${DEFAULT_WAIT_SECONDS}; 0 to just look)`),
          offset: z.number().int().min(0).optional().describe('Byte offset to read output from'),
        },
        async (args, extra) => {
          const job = await service.waitForJob(args.job_id, clampWait(args.wait_seconds), signalOf(extra));
          if (!job) return textResult(`No job ${args.job_id}`, true);
          return textResult(await describeJob(service, job, args.offset));
        },
      ),
      tool(
        'remote_cancel',
        'Cancels a Remote Run job: a queued job is dropped, a running one gets SIGTERM (its whole process group).',
        { job_id: z.string().min(1) },
        async (args) => {
          const job = service.cancel(args.job_id);
          if (!job) return textResult(`No job ${args.job_id}`, true);
          return textResult(describeStatus(job));
        },
      ),
    ],
  });
}
