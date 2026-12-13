import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { isTerminalJob, type RemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import type { RemoteRunJob, RemoteRunnerRole } from '@/shared/types.js';

/**
 * Build pipeline v1 (Phase 2 of docs/roadmap.md): one commit goes through the
 * steps of the project's pipeline config in order, each on a runner of the
 * step's role, each starting only when the one before succeeded.
 *
 * The steps are read from the config file *as that commit has it*, and every
 * step runs that commit's tree, so a run is fully pinned by its commit id:
 * what the user approved is what runs, and later edits change nothing.
 */

/** Where a project keeps its pipeline steps, relative to the project folder. */
export const PIPELINE_CONFIG_FILE = '.linkcli/pipeline.json';

const MAXIMUM_STEPS = 8;

const pipelineConfigSchema = z.object({
  steps: z.array(z.object({
    name: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, 'lowercase letters, digits, - and _'),
    role: z.enum(['builder', 'tester']),
    run: z.string().trim().min(1),
    /** Pins the step to one runner of its role; otherwise the first one configured. */
    runner: z.string().min(1).optional(),
  })).min(1).max(MAXIMUM_STEPS),
});

/** The git reads planning needs; the real ones are in remote-run.git.ts, tests pass fakes. */
export type PipelineGit = {
  resolveCommit(projectPath: string, revision: string): Promise<string>;
  readFileAtCommit(projectPath: string, commit: string, relativePath: string): Promise<string | null>;
  /** Submodule paths (relative to the project) the commit records. */
  listSubmodules(projectPath: string, commit: string): Promise<string[]>;
};

export type PipelineStepPlan = { name: string; role: RemoteRunnerRole; runner: string; command: string };

/** What a pipeline run will do: shown on the approval prompt, then submitted unchanged. */
/**
 * What a pipeline run will do: shown on the approval prompt, then submitted
 * unchanged. `omittedSubmodules` are paths the runners get empty (git archive
 * does not include submodules), shown so a build that needs them is expected to fail.
 */
export type PipelinePlan = { commit: string; steps: PipelineStepPlan[]; omittedSubmodules: string[] };

/**
 * Resolves `revision` and reads the steps from that commit's config, each
 * matched to a runner. Throws with a message meant for Claude and the user.
 * Used by pipeline_submit and by the approval prompt.
 */
export async function planPipeline(service: RemoteRunService, git: PipelineGit, projectPath: string, revision: string): Promise<PipelinePlan> {
  const commit = await git.resolveCommit(projectPath, revision);
  const text = await git.readFileAtCommit(projectPath, commit, PIPELINE_CONFIG_FILE);
  if (text === null) {
    throw new Error(`Commit ${commit.slice(0, 12)} has no ${PIPELINE_CONFIG_FILE}. Add one with the build and test steps, for example {"steps":[{"name":"build","role":"builder","run":"make -j8"},{"name":"test","role":"tester","run":"make test"}]}, and commit it.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${PIPELINE_CONFIG_FILE} in ${commit.slice(0, 12)} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const config = pipelineConfigSchema.safeParse(parsed);
  if (!config.success) {
    const problems = config.error.issues.map((issue) => `${issue.path.join('.') || '(top)'}: ${issue.message}`).join('; ');
    throw new Error(`${PIPELINE_CONFIG_FILE} in ${commit.slice(0, 12)} is not a valid pipeline: ${problems}`);
  }
  const names = new Set<string>();
  const { runners } = service.getRunners();
  const steps = config.data.steps.map((step): PipelineStepPlan => {
    if (names.has(step.name)) throw new Error(`${PIPELINE_CONFIG_FILE}: step "${step.name}" appears twice`);
    names.add(step.name);
    const candidates = runners.filter((runner) => runner.role === step.role);
    const runner = step.runner ? candidates.find((candidate) => candidate.name === step.runner) : candidates[0];
    if (!runner) {
      throw new Error(step.runner
        ? `Step "${step.name}" names runner "${step.runner}", which is not a configured ${step.role} runner`
        : `Step "${step.name}" needs a ${step.role} runner and none is configured (add one on the Runners settings page)`);
    }
    return { name: step.name, role: step.role, runner: runner.name, command: step.run.trim() };
  });
  return { commit, steps, omittedSubmodules: await git.listSubmodules(projectPath, commit) };
}

/**
 * Queues every step of `plan` at once, each waiting on the one before, so the
 * order survives a server restart (it is kept in the job records). Used by
 * pipeline_submit after the user approved the plan.
 */
export async function submitPipeline(
  service: RemoteRunService,
  plan: PipelinePlan,
  run: { projectPath: string; sessionId?: string | null },
): Promise<{ pipelineId: string; jobs: RemoteRunJob[] }> {
  const pipelineId = randomUUID();
  const jobs: RemoteRunJob[] = [];
  for (const step of plan.steps) {
    const job = await service.submit({
      command: step.command,
      projectPath: run.projectPath,
      runnerName: step.runner,
      sessionId: run.sessionId ?? null,
      commit: plan.commit,
      pipelineId,
      pipelineStep: step.name,
      afterJobId: jobs.at(-1)?.jobId ?? null,
    });
    jobs.push(job);
  }
  return { pipelineId, jobs };
}

/**
 * A pipeline run's jobs in step order, newest state. The order follows the
 * chain of prerequisites: the steps are queued within the same millisecond,
 * so their creation times cannot tell them apart. Used by pipeline_status.
 */
export function findPipelineJobs(service: RemoteRunService, projectPath: string, pipelineId: string): RemoteRunJob[] {
  const jobs = service.listJobs({ projectPath, limit: 500 }).filter((job) => job.pipelineId === pipelineId);
  const ids = new Set(jobs.map((job) => job.jobId));
  const nextOf = new Map(jobs.filter((job) => job.afterJobId).map((job) => [job.afterJobId!, job]));
  const ordered: RemoteRunJob[] = [];
  let current = jobs.find((job) => !job.afterJobId || !ids.has(job.afterJobId));
  while (current && ordered.length < jobs.length) {
    ordered.push(current);
    current = nextOf.get(current.jobId);
  }
  return ordered.length === jobs.length ? ordered : jobs;
}


/**
 * Waits until every step ended (a failed step ends the ones after it) or the
 * time is up, and returns the jobs as they are then. Used by the pipeline tools.
 */
export async function waitForPipeline(service: RemoteRunService, jobs: RemoteRunJob[], timeoutMs: number, signal?: AbortSignal): Promise<RemoteRunJob[]> {
  const deadline = Date.now() + timeoutMs;
  const latest: RemoteRunJob[] = [];
  for (const job of jobs) {
    const remaining = Math.max(deadline - Date.now(), 0);
    latest.push((signal?.aborted ? service.getJob(job.jobId) : await service.waitForJob(job.jobId, remaining, signal)) ?? job);
  }
  return latest;
}

/** True once no step of the run can change any more. */
export function isPipelineFinished(jobs: RemoteRunJob[]): boolean {
  return jobs.every(isTerminalJob);
}
