import path from 'node:path';

import { appendChannelEvent, findLatestChannelEvent } from '@/modules/channel/index.js';
import { projectFileTreeIgnoresDb, projectsDb, remoteRunJobsDb } from '@/modules/database/index.js';
import { recordRemoteRunJobsInChannel } from '@/modules/remote-run/remote-run.channel.js';
import { readRemoteRunConfig } from '@/modules/remote-run/remote-run.config.js';
import { clearCommitExports, createCommitExporter, listSubmodules, readFileAtCommit, resolveCommit } from '@/modules/remote-run/remote-run.git.js';
import { planPipeline, type PipelineGit } from '@/modules/remote-run/remote-run.pipeline.js';
import { createRunnerRegistration, type RunnerRegistration } from '@/modules/remote-run/remote-run.registration.js';
import { createRemoteRunRouter } from '@/modules/remote-run/remote-run.routes.js';
import { createRemoteRunService, type RemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import { createRemoteRunMcpServer, PIPELINE_SUBMIT_TOOL_NAME } from '@/modules/remote-run/remote-run.tools.js';
import { createSshTransport } from '@/modules/remote-run/remote-run.transport.js';
import { getAppDataDir } from '@/shared/app-data-dir.js';

let service: RemoteRunService | null = null;
let registration: RunnerRegistration | null = null;

const pipelineGit: PipelineGit = { resolveCommit, readFileAtCommit, listSubmodules };
const exportsDir = () => path.join(getAppDataDir(), 'remote-run', 'exports');

/** The one production job service, built on first use (after the environment is loaded). */
function getService(): RemoteRunService {
  if (!service) {
    const config = readRemoteRunConfig();
    const stateDir = path.join(getAppDataDir(), 'remote-run');
    const runners = createRunnerRegistration({ stateDir, envConfig: config });
    registration = runners;
    service = createRemoteRunService({
      config: { ...config, ...runners.merged() },
      transport: createSshTransport({ stateDir, sshKeyPath: () => runners.sshKeyPath() }),
      store: remoteRunJobsDb,
      logDir: path.join(stateDir, 'logs'),
      getProjectIgnorePatterns: (projectPath) => {
        const project = projectsDb.getProjectPath(projectPath);
        return project ? projectFileTreeIgnoresDb.getPatterns(project.project_id) : [];
      },
      exportCommit: createCommitExporter(exportsDir()),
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
  return createRemoteRunMcpServer(remoteRun, pipelineGit, { projectPath: run.projectPath, sessionId: run.sessionId });
}

/**
 * What the approval prompt shows for a Remote Run tool call, or null to show
 * the call's own input. For pipeline_submit that is the commit and every step
 * with its runner and command, read from the commit exactly as the run will
 * read them, so the user approves the commands and not just a commit id.
 * Used by the Claude provider's permission callback.
 */
export async function describeRemoteRunToolForApproval(toolName: string, input: unknown, projectPath: string | undefined): Promise<Record<string, unknown> | null> {
  if (toolName !== PIPELINE_SUBMIT_TOOL_NAME || !projectPath || !input || typeof input !== 'object') return null;
  const call = input as Record<string, unknown>;
  if (typeof call.commit !== 'string') return null;
  try {
    const plan = await planPipeline(getService(), pipelineGit, projectPath, call.commit);
    return {
      ...call,
      commit: plan.commit,
      steps: plan.steps.map((step) => ({ step: step.name, runner: step.runner, run: step.command })),
      ...(plan.omittedSubmodules.length > 0 ? { omittedSubmodules: plan.omittedSubmodules } : {}),
    };
  } catch (error) {
    return { ...call, problem: error instanceof Error ? error.message : String(error) };
  }
}

/** The `/api/remote-run` router, mounted by the server entrypoint behind authentication. */
export function createRemoteRunRoutes() {
  const remoteRun = getService();
  return createRemoteRunRouter(remoteRun, (projectId) => projectsDb.getProjectPathById(projectId), registration!);
}
