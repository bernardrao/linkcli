import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import {
  DEFAULT_PLAN_RUNS,
  MAXIMUM_PLAN_RUNS,
  PIPELINE_SUBMIT_TOOL_NAME,
  PLAN_LIFETIME_HOURS,
  REMOTE_RUN_MCP_SERVER_NAME,
} from '@/modules/remote-run/remote-run.names.js';
import {
  findPipelineJobs,
  isPipelineFinished,
  planPipeline,
  PIPELINE_CONFIG_FILE,
  submitPipeline,
  waitForPipeline,
  type PipelineGit,
} from '@/modules/remote-run/remote-run.pipeline.js';
import type { WorkPlans } from '@/modules/remote-run/remote-run.plans.js';
import { isTerminalJob, type RemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import type { RemoteRunJob, RemoteRunner } from '@/shared/types.js';

// Re-exported for callers that already import them from here.
export { PIPELINE_SUBMIT_TOOL_NAME, REMOTE_RUN_MCP_SERVER_NAME };

// A full commit id (SHA-1 or SHA-256 repositories): the approval and the run
// must resolve to the same commit, which a branch name or HEAD cannot promise.
const FULL_COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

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

function formatSeconds(job: RemoteRunJob): string {
  if (!job.startedAt || !job.finishedAt) return '';
  const seconds = Math.round((Date.parse(job.finishedAt) - Date.parse(job.startedAt)) / 1000);
  return seconds >= 60 ? `, ran ${Math.floor(seconds / 60)}m ${seconds % 60}s` : `, ran ${seconds}s`;
}

/** One line per step, then the output of the step that matters: the failed one, the running one or the last. */
async function describePipeline(service: RemoteRunService, pipelineId: string, jobs: RemoteRunJob[]): Promise<string> {
  const commit = jobs[0]?.commit ?? '';
  const lines = [`Pipeline ${pipelineId} for commit ${commit.slice(0, 12)}:`];
  jobs.forEach((job, index) => {
    const exit = job.exitCode !== null ? ` (exit ${job.exitCode})` : '';
    const reason = job.error ? ` - ${job.error}` : job.note ? ` - ${job.note}` : '';
    lines.push(`  ${index + 1}. ${job.pipelineStep} on "${job.runner}": ${job.status}${exit}${formatSeconds(job)}${reason} [job ${job.jobId}]`);
  });
  const failed = jobs.find((job) => isTerminalJob(job) && job.status !== 'succeeded' && !job.error?.startsWith('Skipped:'));
  const focus = failed ?? jobs.find((job) => !isTerminalJob(job)) ?? jobs.at(-1);
  if (isPipelineFinished(jobs)) {
    lines.push(failed ? `Result: FAILED at step "${failed.pipelineStep}".` : 'Result: all steps succeeded.');
  } else {
    lines.push(`Still going. Call pipeline_status with pipeline_id="${pipelineId}" to wait for the rest.`);
  }
  if (focus && (focus.status !== 'queued' || isTerminalJob(focus))) {
    lines.push('', `Step "${focus.pipelineStep}":`, await describeJob(service, focus));
  }
  return lines.join('\n');
}

const signalOf = (extra: unknown): AbortSignal | undefined =>
  (extra && typeof extra === 'object' && 'signal' in extra ? (extra as { signal?: AbortSignal }).signal : undefined);

const clampWait = (seconds: number | undefined) =>
  Math.min(Math.max(seconds ?? DEFAULT_WAIT_SECONDS, 0), MAXIMUM_WAIT_SECONDS) * 1000;

/**
 * The runners Claude's remote_run may use, and which of them it defaults to.
 * Runners with a pipeline role (builder, tester) are left out for now: a sync
 * copies the whole working folder, and those roles are meant to get only a
 * commit (builder) or build artifacts (tester). Until the pipeline hands them
 * that, only the user runs commands on them, from the Runner tab, and Claude
 * reaches them only through pipeline_submit. Used below.
 */
export function runnersForTools(service: RemoteRunService): { runners: RemoteRunner[]; defaultRunner: string | null } {
  const { runners, defaultRunner } = service.getRunners();
  const usable = runners.filter((runner) => !runner.role);
  const fallback = usable.find((runner) => runner.name === defaultRunner) ?? usable[0];
  return { runners: usable, defaultRunner: fallback ? fallback.name : null };
}

/**
 * The runner a remote_run call goes to: the one asked for, else the tools'
 * default. A builder/tester runner is refused with a message for Claude; an
 * unknown name is left for service.submit to reject. Used by remote_run.
 */
export function chooseToolRunner(service: RemoteRunService, requested: string | undefined): { runnerName: string | undefined } | { refusal: string } {
  const open = runnersForTools(service);
  const others = open.runners.map((runner) => `"${runner.name}"`).join(', ');
  const alternative = [
    others ? `For other commands use ${others}.` : '',
    `Builds and tests on build-pipeline runners go through pipeline_submit: commit, then pass the commit id; the steps come from ${PIPELINE_CONFIG_FILE}.`,
  ].filter(Boolean).join(' ');
  // Without a general runner, leaving the name out must not fall through to
  // the service's default, which is then a builder or tester.
  if (!requested && !open.defaultRunner) {
    return { refusal: `No runner is open to remote_run (only build-pipeline runners are configured). ${alternative}` };
  }
  const runnerName = requested ?? open.defaultRunner ?? undefined;
  const roleRunner = service.getRunners().runners.find((runner) => runner.name === runnerName && runner.role);
  if (!roleRunner) return { runnerName };
  return {
    refusal: `Runner "${roleRunner.name}" serves the ${roleRunner.role} role of the build pipeline and is not open to remote_run. ${alternative}`,
  };
}

const APPROVAL_ID_FIELD = z.string().optional()
  .describe('Filled in by LinkCli when the user approves the prompt; leave it out.');

/**
 * Builds the in-process MCP server for one Claude run in `projectPath`. A new
 * instance per run: an MCP server object belongs to a single connection.
 * With `plans`, the pipeline tools come with plan_propose and decision_request.
 */
export function createRemoteRunMcpServer(
  service: RemoteRunService,
  git: PipelineGit,
  run: { projectPath: string; sessionId?: string | null },
  plans?: WorkPlans,
) {
  const { runners, defaultRunner } = runnersForTools(service);
  const runnerList = runners
    .map((runner) => `"${runner.name}"${runner.name === defaultRunner ? ' (default)' : ''}`)
    .join(', ');
  const roleRunners = service.getRunners().runners.filter((runner) => runner.role);
  const roleList = roleRunners.map((runner) => `"${runner.name}" (${runner.role})`).join(', ');

  const instructions: string[] = [];
  if (runners.length > 0) {
    instructions.push(
      `Runners available for building and running this project: ${runnerList}.`,
      'Use remote_run for builds, tests and programs the user wants run on a runner rather than on this server.',
    );
  }
  if (roleRunners.length > 0) {
    instructions.push(
      `Build pipeline runners: ${roleList}. They only run the steps of ${PIPELINE_CONFIG_FILE} for a commit:`,
      'commit your change, then call pipeline_submit with the full commit id (git rev-parse HEAD).',
    );
    if (plans) {
      instructions.push(
        'Before changing code for a task, propose your plan with plan_propose: once the user approves it, pipeline runs inside the plan start without asking.',
        'When a pipeline has finished and the change is ready for the user\'s verdict, call decision_request.',
      );
    }
  }

  const remoteRunTool = tool(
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
      const choice = chooseToolRunner(service, args.runner);
      if ('refusal' in choice) return textResult(choice.refusal, true);
      const { runnerName } = choice;
      let job: RemoteRunJob;
      try {
        job = await service.submit({
          command: args.command,
          runnerName,
          projectPath: run.projectPath,
          sessionId: run.sessionId ?? null,
        });
      } catch (error) {
        return textResult(`Could not start: ${error instanceof Error ? error.message : String(error)}`, true);
      }
      const settled = (await service.waitForJob(job.jobId, clampWait(args.wait_seconds), signalOf(extra))) ?? job;
      return textResult(await describeJob(service, settled), settled.status === 'failed' || settled.status === 'lost');
    },
  );

  const context = () => ({ sessionId: run.sessionId ?? null, projectPath: run.projectPath });
  // After a finished pipeline: how to hand it to the user.
  const decisionHint = (jobs: RemoteRunJob[], pipelineId: string) => (plans && isPipelineFinished(jobs)
    ? `\n\nIf this is ready for the user's verdict, call decision_request with pipeline_id="${pipelineId}" and a short summary; otherwise fix, commit and submit again.`
    : '');

  const planTools = plans ? [
    tool(
      'plan_propose',
      [
        'Asks the user to approve your plan once, before you change code for a task: the goal and what you will touch.',
        `The approval covers the pipeline steps of ${PIPELINE_CONFIG_FILE} as HEAD has them now (shown to the user with their commands):`,
        `while the plan is open, pipeline_submit runs of exactly those steps start without asking, up to max_runs (default ${DEFAULT_PLAN_RUNS}) within ${PLAN_LIFETIME_HOURS} hours.`,
        'A commit that changes the pipeline steps, and anything else (remote_run, other tools), still asks.',
        'A new plan replaces the open one. If the user rejects the plan, the reason comes back as the answer: revise and propose again.',
      ].join(' '),
      {
        goal: z.string().min(1).max(2000).describe('What the change is for and what it will do, in a few sentences'),
        scope: z.array(z.string().min(1).max(300)).max(50).describe('Files, modules or areas you expect to change'),
        max_runs: z.number().int().min(1).max(MAXIMUM_PLAN_RUNS).optional()
          .describe(`How many pipeline runs the plan allows (default ${DEFAULT_PLAN_RUNS})`),
        approval_id: APPROVAL_ID_FIELD,
      },
      async (args) => {
        const plan = plans.confirmPlan(args.approval_id, context());
        if (!plan) {
          return textResult([
            'The plan was not recorded: only the user answering the approval prompt records a plan, and this call was not answered by a person',
            '(for example because the session skips permission prompts). Each pipeline_submit will ask the user instead.',
          ].join(' '), true);
        }
        return textResult([
          `Plan ${plan.planId} approved.`,
          `Until ${plan.expiresAt}, up to ${plan.maxRuns} pipeline runs of these steps start without asking: ${plan.steps.map((step) => `${step.name} (${step.run})`).join('; ')}.`,
          'Make the change, commit it and call pipeline_submit with the full commit id. When a pipeline has finished, call decision_request.',
        ].join('\n'));
      },
    ),
    tool(
      'decision_request',
      [
        'Hands a finished pipeline run to the user for the final verdict.',
        'The user sees the commit, its diffstat, each step\'s result and the test counts as LinkCli read them, and your summary.',
        'Approving closes the plan. Rejecting returns the user\'s reason as the answer: change the code accordingly, commit, run pipeline_submit again (the open plan still covers it) and ask again.',
      ].join(' '),
      {
        pipeline_id: z.string().min(1),
        summary: z.string().min(1).max(4000).describe('What changed and why, and anything the user should check'),
        approval_id: APPROVAL_ID_FIELD,
      },
      async (args) => {
        const jobs = findPipelineJobs(service, run.projectPath, args.pipeline_id);
        if (jobs.length === 0) return textResult(`No pipeline ${args.pipeline_id} in this project`, true);
        if (!plans.confirmDecision(args.approval_id, { ...context(), pipelineId: args.pipeline_id })) {
          return textResult('The decision was not recorded: only the user answering the approval prompt makes a decision, and this call was not answered by a person.', true);
        }
        return textResult(`The user approved commit ${jobs[0].commit ?? ''} (pipeline ${args.pipeline_id}). The plan is closed; propose a new plan for further work.`);
      },
    ),
  ] : [];

  const pipelineTools = [
    tool(
      'pipeline_submit',
      [
        `Runs the build pipeline for one commit: the steps of ${PIPELINE_CONFIG_FILE} as that commit has it, in order, each on a runner of its role (${roleList || 'none configured'}).`,
        'Every step gets that commit\'s files (not the working folder; uncommitted changes are not included), and a step starts only when the one before succeeded.',
        'Commit first and pass the full commit id from `git rev-parse HEAD`. The user approves the run with the commands shown.',
        `Waits up to wait_seconds (default ${DEFAULT_WAIT_SECONDS}); if steps are still going, pipeline_status continues waiting.`,
      ].join(' '),
      {
        commit: z.string().regex(FULL_COMMIT_ID, 'the full commit id (git rev-parse HEAD)'),
        wait_seconds: z.number().int().min(0).max(MAXIMUM_WAIT_SECONDS).optional()
          .describe('How long to wait for the pipeline to finish before returning'),
      },
      async (args, extra) => {
        let submitted: Awaited<ReturnType<typeof submitPipeline>>;
        let plan: Awaited<ReturnType<typeof planPipeline>>;
        try {
          plan = await planPipeline(service, git, run.projectPath, args.commit);
          if (plan.commit !== args.commit) {
            return textResult(`"${args.commit}" resolves to ${plan.commit}; pass the full commit id.`, true);
          }
          submitted = await submitPipeline(service, plan, run);
        } catch (error) {
          return textResult(`Could not start the pipeline: ${error instanceof Error ? error.message : String(error)}`, true);
        }
        const jobs = await waitForPipeline(service, submitted.jobs, clampWait(args.wait_seconds), signalOf(extra));
        const failed = jobs.some((job) => job.status === 'failed' || job.status === 'lost');
        const omitted = plan.omittedSubmodules.length > 0
          ? `Note: submodules are not sent to runners; these paths are empty there: ${plan.omittedSubmodules.join(', ')}\n`
          : '';
        return textResult(omitted + await describePipeline(service, submitted.pipelineId, jobs) + decisionHint(jobs, submitted.pipelineId), failed);
      },
    ),
    tool(
      'pipeline_status',
      'Shows a pipeline run started by pipeline_submit: each step\'s status and the output of the failed (or current) step. Waits up to wait_seconds for it to finish first.',
      {
        pipeline_id: z.string().min(1),
        wait_seconds: z.number().int().min(0).max(MAXIMUM_WAIT_SECONDS).optional()
          .describe(`How long to wait for the pipeline to finish (default ${DEFAULT_WAIT_SECONDS}; 0 to just look)`),
      },
      async (args, extra) => {
        const found = findPipelineJobs(service, run.projectPath, args.pipeline_id);
        if (found.length === 0) return textResult(`No pipeline ${args.pipeline_id} in this project`, true);
        const jobs = await waitForPipeline(service, found, clampWait(args.wait_seconds), signalOf(extra));
        const failed = jobs.some((job) => job.status === 'failed' || job.status === 'lost');
        return textResult(await describePipeline(service, args.pipeline_id, jobs) + decisionHint(jobs, args.pipeline_id), failed);
      },
    ),
  ];

  return createSdkMcpServer({
    name: REMOTE_RUN_MCP_SERVER_NAME,
    version: '1.0.0',
    instructions: instructions.join(' '),
    tools: [
      ...(runners.length > 0 ? [remoteRunTool] : []),
      ...(roleRunners.length > 0 ? [...pipelineTools, ...planTools] : []),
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
