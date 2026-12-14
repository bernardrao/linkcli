import path from 'node:path';

import { appendChannelEvent, findLatestChannelEvent } from '@/modules/channel/index.js';
import { projectFileTreeIgnoresDb, projectsDb, remoteRunJobsDb, workPlansDb } from '@/modules/database/index.js';
import { recordRemoteRunJobsInChannel } from '@/modules/remote-run/remote-run.channel.js';
import { readRemoteRunConfig } from '@/modules/remote-run/remote-run.config.js';
import { clearCommitExports, createCommitExporter, describeCommit, listSubmodules, readFileAtCommit, resolveCommit } from '@/modules/remote-run/remote-run.git.js';
import {
  DECISION_REQUEST_TOOL_NAME,
  PERSON_ONLY_TOOL_NAMES,
  PIPELINE_SUBMIT_TOOL_NAME,
  PLAN_PROPOSE_TOOL_NAME,
} from '@/modules/remote-run/remote-run.names.js';
import { createRunnerMailbox } from '@/modules/remote-run/remote-run.mailbox.js';
import type { PipelineGit } from '@/modules/remote-run/remote-run.pipeline.js';
import {
  createWorkPlans,
  describeDecisionRequest,
  describePipelineSubmit,
  describePlanProposal,
  type CallContext,
  type PromptAnswer,
  type WorkPlans,
} from '@/modules/remote-run/remote-run.plans.js';
import { createRunnerRegistration, type RunnerRegistration } from '@/modules/remote-run/remote-run.registration.js';
import { createRemoteRunRouter } from '@/modules/remote-run/remote-run.routes.js';
import { createRemoteRunService, type RemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import { createRemoteRunMcpServer } from '@/modules/remote-run/remote-run.tools.js';
import { createSshTransport } from '@/modules/remote-run/remote-run.transport.js';
import { getAppDataDir } from '@/shared/app-data-dir.js';

let service: RemoteRunService | null = null;
let registration: RunnerRegistration | null = null;
let workPlans: WorkPlans | null = null;

function getWorkPlans(): WorkPlans {
  if (!workPlans) workPlans = createWorkPlans({ store: workPlansDb, channel: { append: appendChannelEvent } });
  return workPlans;
}

const pipelineGit: PipelineGit = { resolveCommit, readFileAtCommit, listSubmodules };
const exportsDir = () => path.join(getAppDataDir(), 'remote-run', 'exports');

/** The one production job service, built on first use (after the environment is loaded). */
function getService(): RemoteRunService {
  if (!service) {
    const config = readRemoteRunConfig();
    const stateDir = path.join(getAppDataDir(), 'remote-run');
    const runners = createRunnerRegistration({ stateDir, envConfig: config });
    registration = runners;
    const transport = createSshTransport({ stateDir, sshKeyPath: () => runners.sshKeyPath() });
    service = createRemoteRunService({
      config: { ...config, ...runners.merged() },
      transport,
      store: remoteRunJobsDb,
      logDir: path.join(stateDir, 'logs'),
      getProjectIgnorePatterns: (projectPath) => {
        const project = projectsDb.getProjectPath(projectPath);
        return project ? projectFileTreeIgnoresDb.getPatterns(project.project_id) : [];
      },
      exportCommit: createCommitExporter(exportsDir()),
      // Every pipeline step's outbox is kept here, one folder per job.
      mailbox: createRunnerMailbox({ transport, storeDir: path.join(stateDir, 'mail') }),
    });
    // Each job's request, start and result go into its session's channel log.
    recordRemoteRunJobsInChannel(service, { append: appendChannelEvent, findLatest: findLatestChannelEvent });
    // Runners added or removed on the settings page take effect at once.
    const jobs = service;
    runners.onChange((next) => {
      const wasEnabled = jobs.isEnabled();
      jobs.replaceRunners(next.runners, next.defaultRunner);
      if (!wasEnabled && jobs.isEnabled()) void jobs.start();
    });
    for (const problem of config.problems) {
      console.warn(`[remote-run] ignoring runner setting ${problem}`);
    }
  }
  return service;
}

/**
 * Server startup: resumes jobs a previous process left queued or running.
 * Used by the server entrypoint once the database is ready.
 */
export async function startRemoteRun(): Promise<void> {
  const remoteRun = getService();
  // Nothing is syncing yet, so any export left here belongs to a dead process.
  await clearCommitExports(exportsDir()).catch(() => undefined);
  if (!remoteRun.isEnabled()) return;
  const { runners } = remoteRun.getRunners();
  console.log(`[remote-run] runners: ${runners.map((runner) => `${runner.name}${runner.role ? ` [${runner.role}]` : ''} (${runner.destination}:${runner.root})`).join(', ')}`);
  await remoteRun.start();
}

/**
 * The Claude provider calls this for each attended run: the in-process MCP
 * server with the Remote Run tools for that run's project (remote_run for
 * general runners, pipeline_submit for builder/tester ones), or null when no
 * runner is configured or the run has no usable project folder.
 */
export function createRemoteRunToolsForRun(run: { projectPath: string | undefined; sessionId?: string | null }) {
  const remoteRun = getService();
  if (!remoteRun.isEnabled() || !run.projectPath || !path.isAbsolute(run.projectPath) || path.resolve(run.projectPath) === '/') {
    return null;
  }
  return createRemoteRunMcpServer(remoteRun, pipelineGit, { projectPath: run.projectPath, sessionId: run.sessionId }, getWorkPlans());
}

/**
 * What the approval prompt shows for a Remote Run tool call, or null to show
 * the call's own input. For pipeline_submit that is the commit and every step
 * with its role, runner and command, read from the commit exactly as the run
 * will read them, so the user approves the commands and not just a commit id.
 * For plan_propose it adds the steps the plan would cover (from HEAD); for
 * decision_request the commit, diffstat, step results and test counts as the
 * server read them. Used by the Claude provider's permission callback.
 */
export async function describeRemoteRunToolForApproval(toolName: string, input: unknown, run: CallContext): Promise<Record<string, unknown> | null> {
  const projectPath = run.projectPath;
  if (!projectPath || !input || typeof input !== 'object') return null;
  const call = input as Record<string, unknown>;
  if (toolName === PLAN_PROPOSE_TOOL_NAME) {
    return describePlanProposal(getService(), pipelineGit, call, projectPath);
  }
  if (toolName === DECISION_REQUEST_TOOL_NAME) {
    return describeDecisionRequest(getService(), describeCommit, workPlansDb, call, {
      sessionId: run.sessionId, projectPath, now: new Date().toISOString(),
    });
  }
  if (toolName !== PIPELINE_SUBMIT_TOOL_NAME) return null;
  return describePipelineSubmit(getService(), pipelineGit, call, projectPath);
}

/**
 * True for the tools only a person may approve (plan_propose,
 * decision_request): the Claude provider asks for them even when an allow
 * rule, a remembered answer or the permission mode would let them through.
 */
export function isPersonOnlyRemoteRunTool(toolName: string): boolean {
  return PERSON_ONLY_TOOL_NAMES.has(toolName);
}

/**
 * Whether the session's approved plan lets this call through without asking
 * (a pipeline_submit of exactly the plan's steps, within its run limit). When
 * it does, the run is counted and logged in the channel. `shown` is what
 * describeRemoteRunToolForApproval returned. Used by the Claude provider's
 * permission callback before it asks the user.
 */
export function autoApproveRemoteRunTool(toolName: string, shown: Record<string, unknown> | null, run: CallContext): boolean {
  try {
    return getWorkPlans().autoApprove(toolName, shown, run) !== null;
  } catch (error) {
    console.warn('[remote-run] plan check failed:', error);
    return false;
  }
}

/**
 * Records a person's answer to a plan or decision prompt (plan.approved,
 * plan.rejected, decision) and returns the input the tool should run with,
 * or null to keep the call's own. Used by the Claude provider's permission
 * callback once the user answered.
 */
export function recordRemoteRunToolAnswer(
  toolName: string,
  shown: Record<string, unknown> | null,
  answer: PromptAnswer,
  run: CallContext,
): Record<string, unknown> | null {
  try {
    return getWorkPlans().recordAnswer(toolName, shown, answer, run);
  } catch (error) {
    console.warn('[remote-run] could not record the answer:', error);
    return null;
  }
}

/** The `/api/remote-run` router, mounted by the server entrypoint behind authentication. */
export function createRemoteRunRoutes() {
  const remoteRun = getService();
  return createRemoteRunRouter(remoteRun, (projectId) => projectsDb.getProjectPathById(projectId), registration!);
}
