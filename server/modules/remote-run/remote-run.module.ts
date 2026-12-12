import path from 'node:path';

import { appendChannelEvent, findLatestChannelEvent } from '@/modules/channel/index.js';
import { projectFileTreeIgnoresDb, projectsDb, remoteRunJobsDb } from '@/modules/database/index.js';
import { recordRemoteRunJobsInChannel } from '@/modules/remote-run/remote-run.channel.js';
import { readRemoteRunConfig } from '@/modules/remote-run/remote-run.config.js';
import { createRemoteRunRouter } from '@/modules/remote-run/remote-run.routes.js';
import { createRemoteRunService, type RemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import { createRemoteRunMcpServer } from '@/modules/remote-run/remote-run.tools.js';
import { createSshTransport } from '@/modules/remote-run/remote-run.transport.js';
import { getAppDataDir } from '@/shared/app-data-dir.js';

let service: RemoteRunService | null = null;

/** The one production job service, built on first use (after the environment is loaded). */
function getService(): RemoteRunService {
  if (!service) {
    const config = readRemoteRunConfig();
    const stateDir = path.join(getAppDataDir(), 'remote-run');
    service = createRemoteRunService({
      config,
      transport: createSshTransport({ stateDir, sshKeyPath: config.sshKeyPath }),
      store: remoteRunJobsDb,
      logDir: path.join(stateDir, 'logs'),
      getProjectIgnorePatterns: (projectPath) => {
        const project = projectsDb.getProjectPath(projectPath);
        return project ? projectFileTreeIgnoresDb.getPatterns(project.project_id) : [];
      },
    });
    // Each job's request, start and result go into its session's channel log.
    recordRemoteRunJobsInChannel(service, { append: appendChannelEvent, findLatest: findLatestChannelEvent });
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
  if (!remoteRun.isEnabled()) return;
  const { runners } = remoteRun.getRunners();
  console.log(`[remote-run] runners: ${runners.map((runner) => `${runner.name} (${runner.destination}:${runner.root})`).join(', ')}`);
  await remoteRun.start();
}

/**
 * The Claude provider calls this for each attended run: the in-process MCP
 * server with the remote_run tools for that run's project, or null when no
 * runner is configured or the run has no usable project folder.
 */
export function createRemoteRunToolsForRun(run: { projectPath: string | undefined; sessionId?: string | null }) {
  const remoteRun = getService();
  if (!remoteRun.isEnabled() || !run.projectPath || !path.isAbsolute(run.projectPath) || path.resolve(run.projectPath) === '/') {
    return null;
  }
  return createRemoteRunMcpServer(remoteRun, { projectPath: run.projectPath, sessionId: run.sessionId });
}

/** The `/api/remote-run` router, mounted by the server entrypoint behind authentication. */
export function createRemoteRunRoutes() {
  return createRemoteRunRouter(getService(), (projectId) => projectsDb.getProjectPathById(projectId));
}
