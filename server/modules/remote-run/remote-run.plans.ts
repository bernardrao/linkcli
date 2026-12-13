import { randomUUID } from 'node:crypto';

import { findPipelineJobs, isPipelineFinished, planPipeline, type PipelineGit, type PipelinePlan } from '@/modules/remote-run/remote-run.pipeline.js';
import { isTerminalJob, type RemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import {
  DECISION_REQUEST_TOOL_NAME,
  DEFAULT_PLAN_RUNS,
  MAXIMUM_PLAN_RUNS,
  PERSON_ONLY_TOOL_NAMES,
  PIPELINE_SUBMIT_TOOL_NAME,
  PLAN_LIFETIME_HOURS,
  PLAN_PROPOSE_TOOL_NAME,
} from '@/modules/remote-run/remote-run.names.js';
import type { ChannelEvent, ChannelEventInput, RemoteRunJob, WorkPlan, WorkPlanStep, WorkPlanStore } from '@/shared/types.js';

/**
 * Plan-level approval (roadmap D3) and the final decision.
 *
 *   plan_propose      the architect session describes the change and the user
 *                     approves it once; the plan keeps the pipeline steps
 *                     (name, role, command) as they were at HEAD
 *   pipeline_submit   inside an active plan, with exactly those steps, runs
 *                     without asking (job.auto_approved in the channel)
 *   decision_request  after a pipeline finished: the user approves the result
 *                     (the plan closes) or rejects it with a reason, which the
 *                     architect gets as the tool's answer; the plan stays open
 *                     for the next attempt
 *
 * Plans and decisions are recorded only where a person answered the prompt
 * (the provider's permission callback), never in the tool handlers: in a mode
 * that skips the prompt the handler runs with nobody having approved anything.
 * The handlers learn of the approval from an `approval_id` that the callback
 * writes into the call's input.
 */

type ChannelWriter = { append(input: ChannelEventInput): ChannelEvent | null };

type WorkPlanDependencies = {
  store: WorkPlanStore;
  channel: ChannelWriter;
  now?: () => Date;
  newId?: () => string;
};

/** Where a call was made: the app session (its channel) and the project folder. */
export type CallContext = { sessionId: string | null; projectPath: string | undefined };

/** What the person answered on the prompt. */
export type PromptAnswer = { allow: boolean; reason?: string | null };

type Record_ = Record<string, unknown>;

const asRecord = (value: unknown): Record_ | null => (value && typeof value === 'object' ? value as Record_ : null);
const readString = (record: Record_ | null, key: string): string => (record && typeof record[key] === 'string' ? (record[key] as string) : '');
const readStrings = (record: Record_ | null, key: string): string[] => {
  const value = record?.[key];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
};

/** The steps of a described pipeline or plan prompt: [{ step, role, run }]. */
function readShownSteps(record: Record_ | null): WorkPlanStep[] {
  const value = record?.steps;
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const step = asRecord(entry);
    const name = readString(step, 'step');
    const run = readString(step, 'run');
    return name && run ? [{ name, role: readString(step, 'role'), run }] : [];
  });
}

/** True when the pipeline's steps are exactly the plan's: same names, roles and commands, in order. */
export function stepsMatchPlan(steps: WorkPlanStep[], plan: WorkPlan): boolean {
  return steps.length === plan.steps.length
    && steps.every((step, index) => step.name === plan.steps[index].name
      && step.run === plan.steps[index].run
      && (!step.role || !plan.steps[index].role || step.role === plan.steps[index].role));
}

/** Test counts read from the end of a test step's output (node --test TAP, vitest), or null when none are found. */
export function readTestCounts(text: string): { passed: number; failed: number; skipped: number } | null {
  let found = false;
  const counts = { passed: 0, failed: 0, skipped: 0 };
  const tap = (name: string) => {
    const match = text.match(new RegExp(`^# ${name} (\\d+)\\s*$`, 'm'));
    return match ? Number(match[1]) : null;
  };
  const tapPass = tap('pass');
  if (tapPass !== null) {
    found = true;
    counts.passed += tapPass;
    counts.failed += tap('fail') ?? 0;
    counts.skipped += (tap('skipped') ?? 0) + (tap('todo') ?? 0);
  }
  // vitest: " Tests  3 failed | 120 passed | 2 skipped (125)"
  const vitest = text.match(/^\s*Tests\s+([^\n(]*)\(\d+\)/m);
  if (vitest) {
    for (const part of vitest[1].matchAll(/(\d+)\s+(passed|failed|skipped|todo)/g)) {
      found = true;
      const value = Number(part[1]);
      if (part[2] === 'passed') counts.passed += value;
      else if (part[2] === 'failed') counts.failed += value;
      else counts.skipped += value;
    }
  }
  return found ? counts : null;
}

const secondsOf = (job: RemoteRunJob): number | null => (job.startedAt && job.finishedAt
  ? Math.round((Date.parse(job.finishedAt) - Date.parse(job.startedAt)) / 1000)
  : null);

/** The steps as both prompts show them, and as plans are matched against. */
const describeSteps = (pipeline: PipelinePlan) =>
  pipeline.steps.map((step) => ({ step: step.name, role: step.role, runner: step.runner, run: step.command }));

/**
 * What the plan prompt shows: the plan as Claude wrote it plus the pipeline
 * steps it would cover, read from HEAD exactly as a run would read them.
 */
export async function describePlanProposal(
  service: RemoteRunService,
  git: PipelineGit,
  input: Record_,
  projectPath: string,
): Promise<Record_> {
  const maxRunsAsked = typeof input.max_runs === 'number' ? input.max_runs : DEFAULT_PLAN_RUNS;
  const shown: Record_ = {
    goal: readString(input, 'goal'),
    scope: readStrings(input, 'scope'),
    maxRuns: Math.min(Math.max(Math.trunc(maxRunsAsked), 1), MAXIMUM_PLAN_RUNS),
    expiresInHours: PLAN_LIFETIME_HOURS,
  };
  try {
    const pipeline = await planPipeline(service, git, projectPath, 'HEAD');
    return {
      ...shown,
      baseCommit: pipeline.commit,
      steps: describeSteps(pipeline),
    };
  } catch (error) {
    return { ...shown, problem: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * What a pipeline_submit prompt shows: the commit and each step's role,
 * runner and command, read from that commit. Plans compare these same steps,
 * so a plan approved from describePlanProposal matches a later submit.
 * Null when the call names no commit.
 */
export async function describePipelineSubmit(
  service: RemoteRunService,
  git: PipelineGit,
  input: Record_,
  projectPath: string,
): Promise<Record_ | null> {
  if (typeof input.commit !== 'string') return null;
  try {
    const pipeline = await planPipeline(service, git, projectPath, input.commit);
    return {
      ...input,
      commit: pipeline.commit,
      steps: describeSteps(pipeline),
      ...(pipeline.omittedSubmodules.length > 0 ? { omittedSubmodules: pipeline.omittedSubmodules } : {}),
    };
  } catch (error) {
    return { ...input, problem: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * What the decision prompt shows, all read by the server rather than taken
 * from the architect: the commit, its diffstat, each step's result and the
 * test counts, plus the plan it belongs to. The architect's own summary is
 * shown as such.
 */
export async function describeDecisionRequest(
  service: RemoteRunService,
  describeCommit: (projectPath: string, commit: string) => Promise<{ subject: string; stat: string }>,
  plans: WorkPlanStore,
  input: Record_,
  context: { sessionId: string | null; projectPath: string; now: string },
): Promise<Record_> {
  const pipelineId = readString(input, 'pipeline_id');
  const shown: Record_ = { pipelineId, summary: readString(input, 'summary') };
  const jobs = pipelineId ? findPipelineJobs(service, context.projectPath, pipelineId) : [];
  if (jobs.length === 0) return { ...shown, problem: `No pipeline ${pipelineId || '(none given)'} in this project` };
  if (!isPipelineFinished(jobs)) return { ...shown, problem: 'The pipeline is still running; ask for a decision once it has finished.' };
  const commit = jobs[0].commit ?? '';
  const steps = await Promise.all(jobs.map(async (job) => {
    let tests: ReturnType<typeof readTestCounts> = null;
    if (isTerminalJob(job) && job.status !== 'cancelled') {
      const log = await service.readLog(job.jobId, { tailBytes: 8 * 1024 }).catch(() => null);
      tests = log ? readTestCounts(log.text) : null;
    }
    return {
      step: job.pipelineStep ?? '',
      runner: job.runner,
      status: job.status,
      exitCode: job.exitCode,
      seconds: secondsOf(job),
      ...(job.error ? { error: job.error } : {}),
      ...(tests ? { tests } : {}),
    };
  }));
  let commitInfo: { subject: string; stat: string } | null = null;
  try {
    commitInfo = commit ? await describeCommit(context.projectPath, commit) : null;
  } catch {
    // The card still shows the results.
  }
  const plan = context.sessionId ? plans.getActive(context.sessionId, context.projectPath, context.now) : null;
  return {
    ...shown,
    commit,
    ...(commitInfo ? { subject: commitInfo.subject, stat: commitInfo.stat } : {}),
    steps,
    succeeded: steps.every((step) => step.status === 'succeeded'),
    ...(plan ? { plan: { planId: plan.planId, goal: plan.goal, runsUsed: plan.runsUsed, maxRuns: plan.maxRuns } } : {}),
  };
}

/** The plan bookkeeping for one server, over a store and the channel log. Built once by the Remote Run module. */
export function createWorkPlans(dependencies: WorkPlanDependencies) {
  const { store, channel } = dependencies;
  const now = () => (dependencies.now ? dependencies.now() : new Date());
  const newId = () => (dependencies.newId ? dependencies.newId() : randomUUID());
  // Decisions a person approved, waiting for their decision_request handler (one use each).
  const approvedDecisions = new Map<string, { sessionId: string; pipelineId: string }>();

  return {
    /**
     * A pipeline_submit the session's active plan covers: counts the run,
     * writes job.auto_approved and returns the plan; otherwise null and the
     * person is asked as usual. `shown` is the described call (commit, steps).
     */
    autoApprove(toolName: string, shown: Record_ | null, context: CallContext): WorkPlan | null {
      if (toolName !== PIPELINE_SUBMIT_TOOL_NAME || !shown || shown.problem || !context.sessionId || !context.projectPath) return null;
      const at = now().toISOString();
      const plan = store.getActive(context.sessionId, context.projectPath, at);
      if (!plan) return null;
      const steps = readShownSteps(shown);
      if (steps.length === 0 || !stepsMatchPlan(steps, plan)) return null;
      if (!store.useRun(plan.planId, at)) return null;
      channel.append({
        channel: context.sessionId,
        fromNode: '',
        fromRole: 'system',
        kind: 'job.auto_approved',
        correlationId: plan.planId,
        body: {
          planId: plan.planId,
          commit: readString(shown, 'commit'),
          steps: steps.map((step) => step.name),
          run: plan.runsUsed + 1,
          maxRuns: plan.maxRuns,
        },
      });
      return { ...plan, runsUsed: plan.runsUsed + 1 };
    },

    /**
     * Records what a person answered on a plan or decision prompt. Returns the
     * input the tool should then run with (carrying the approval id), or null
     * to leave it as it was. `shown` is what the prompt showed.
     */
    recordAnswer(toolName: string, shown: Record_ | null, answer: PromptAnswer, context: CallContext): Record_ | null {
      if (!PERSON_ONLY_TOOL_NAMES.has(toolName) || !shown || !context.sessionId || !context.projectPath) return null;
      const at = now();
      const reason = answer.reason?.trim() || null;
      if (toolName === PLAN_PROPOSE_TOOL_NAME) {
        if (!answer.allow) {
          channel.append({
            channel: context.sessionId, fromNode: '', fromRole: 'decider', kind: 'plan.rejected',
            body: { goal: readString(shown, 'goal'), reason },
          });
          return null;
        }
        const steps = readShownSteps(shown);
        if (shown.problem || steps.length === 0) return null;
        const plan: WorkPlan = {
          planId: newId(),
          sessionId: context.sessionId,
          projectPath: context.projectPath,
          goal: readString(shown, 'goal'),
          scope: readStrings(shown, 'scope'),
          steps,
          baseCommit: readString(shown, 'baseCommit'),
          maxRuns: typeof shown.maxRuns === 'number' ? shown.maxRuns : DEFAULT_PLAN_RUNS,
          runsUsed: 0,
          status: 'active',
          closeReason: null,
          createdAt: at.toISOString(),
          expiresAt: new Date(at.getTime() + PLAN_LIFETIME_HOURS * 3600 * 1000).toISOString(),
          closedAt: null,
        };
        store.insertActive(plan);
        channel.append({
          channel: context.sessionId, fromNode: '', fromRole: 'decider', kind: 'plan.approved', correlationId: plan.planId,
          body: {
            planId: plan.planId, goal: plan.goal, scope: plan.scope, steps: plan.steps,
            baseCommit: plan.baseCommit, maxRuns: plan.maxRuns, expiresAt: plan.expiresAt,
          },
        });
        return { approval_id: plan.planId };
      }

      // decision_request
      const pipelineId = readString(shown, 'pipelineId');
      if (shown.problem || !pipelineId) {
        return null;
      }
      const plan = store.getActive(context.sessionId, context.projectPath, at.toISOString());
      channel.append({
        channel: context.sessionId, fromNode: '', fromRole: 'decider', kind: 'decision', correlationId: pipelineId,
        body: {
          verdict: answer.allow ? 'approved' : 'rejected',
          reason: answer.allow ? null : reason,
          pipelineId,
          commit: readString(shown, 'commit'),
          planId: plan?.planId ?? null,
        },
      });
      if (!answer.allow) return null;
      if (plan) store.close(plan.planId, 'approved', at.toISOString());
      const approvalId = newId();
      approvedDecisions.set(approvalId, { sessionId: context.sessionId, pipelineId });
      return { approval_id: approvalId };
    },

    /** The plan a plan_propose handler was approved with, or null when no person approved this call. */
    confirmPlan(approvalId: string | undefined, context: CallContext): WorkPlan | null {
      if (!approvalId || !context.sessionId) return null;
      const plan = store.get(approvalId);
      return plan && plan.sessionId === context.sessionId && plan.projectPath === context.projectPath ? plan : null;
    },

    /** True once for a decision a person approved; false when nobody did. */
    confirmDecision(approvalId: string | undefined, context: CallContext & { pipelineId: string }): boolean {
      if (!approvalId) return false;
      const approved = approvedDecisions.get(approvalId);
      if (!approved || approved.sessionId !== context.sessionId || approved.pipelineId !== context.pipelineId) return false;
      approvedDecisions.delete(approvalId);
      return true;
    },
  };
}

export type WorkPlans = ReturnType<typeof createWorkPlans>;
