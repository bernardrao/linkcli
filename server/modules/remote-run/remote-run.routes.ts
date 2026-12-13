import express from 'express';
import type { Request, RequestHandler, Response } from 'express';

import type { RunnerRegistration } from '@/modules/remote-run/remote-run.registration.js';
import type { RemoteRunService } from '@/modules/remote-run/remote-run.service.js';
import { AppError } from '@/shared/utils.js';

type ProjectPathLookup = (projectId: string) => string | null;

function badRequest(message: string): AppError {
  return new AppError(message, { code: 'INVALID_REMOTE_RUN_REQUEST', statusCode: 400 });
}

function readOptionalInteger(value: unknown, name: string): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw badRequest(`${name} must be a non-negative integer`);
  return parsed;
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function createRouteHandler(operation: (request: Request, response: Response) => void | Promise<void>): RequestHandler {
  return async (request, response) => {
    try {
      await operation(request, response);
    } catch (error) {
      if (error instanceof AppError) {
        response.status(error.statusCode).json({ error: error.message });
        return;
      }
      console.error('[remote-run] API error', error);
      response.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  };
}

/**
 * The Remote Run HTTP API, mounted at `/api/remote-run` by the server
 * composition root (and built directly by the route tests).
 */
export function createRemoteRunRouter(
  service: RemoteRunService,
  getProjectPath: ProjectPathLookup,
  registration: RunnerRegistration,
): express.Router {
  const router = express.Router();

  const resolveProjectPath = (projectId: string | undefined): string | undefined => {
    if (!projectId) return undefined;
    const projectPath = getProjectPath(projectId);
    if (!projectPath) throw new AppError('Project not found', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
    return projectPath;
  };

  const requireJob = (jobId: string) => {
    const job = service.getJob(jobId);
    if (!job) throw new AppError('Job not found', { code: 'REMOTE_RUN_JOB_NOT_FOUND', statusCode: 404 });
    return job;
  };

  router.get('/runners', createRouteHandler((_request, response) => {
    const { runners, defaultRunner } = service.getRunners();
    const registered = new Map(registration.listRegistered().map((runner) => [runner.name, runner]));
    response.json({
      enabled: service.isEnabled(),
      defaultRunner,
      runners: runners.map(({ name, role, destination, root }) => ({
        name,
        role,
        destination,
        root,
        // Added on the settings page (removable there) rather than in LINKCLI_RUNNERS.
        registeredAt: registered.get(name)?.registeredAt ?? null,
      })),
    });
  }));

  // The server's public key, for the runners' install scripts (created on first request).
  router.get('/server-key', createRouteHandler(async (_request, response) => {
    response.json(await registration.serverKey());
  }));

  // Adds a runner from its install script's registration line; `dryRun` only checks it.
  router.post('/runners', createRouteHandler(async (request, response) => {
    const body = (typeof request.body === 'object' && request.body !== null ? request.body : {}) as Record<string, unknown>;
    const text = typeof body.registration === 'string' ? body.registration : '';
    if (!text.trim()) throw badRequest('registration is required');
    const runner = await registration.register(text, { host: readOptionalString(body.host), dryRun: body.dryRun === true });
    const { name, role, destination, root, hostKey, registeredAt } = runner;
    response.status(body.dryRun === true ? 200 : 201).json({ runner: { name, role, destination, root, hostKey, registeredAt } });
  }));

  router.delete('/runners/:name', createRouteHandler(async (request, response) => {
    const name = String(request.params.name);
    if (!(await registration.remove(name))) {
      throw new AppError('Only runners added on this page can be removed here', { code: 'REMOTE_RUN_RUNNER_NOT_FOUND', statusCode: 404 });
    }
    response.json({ removed: name });
  }));

  router.get('/jobs', createRouteHandler((request, response) => {
    response.json({
      jobs: service.listJobs({
        limit: readOptionalInteger(request.query.limit, 'limit'),
        projectPath: resolveProjectPath(readOptionalString(request.query.projectId)),
      }),
    });
  }));

  router.post('/jobs', createRouteHandler(async (request, response) => {
    const body = (typeof request.body === 'object' && request.body !== null ? request.body : {}) as Record<string, unknown>;
    const command = readOptionalString(body.command);
    if (!command) throw badRequest('command is required');
    const projectPath = resolveProjectPath(readOptionalString(body.projectId));
    if (!projectPath) throw badRequest('projectId is required');
    try {
      const job = await service.submit({ command, projectPath, runnerName: readOptionalString(body.runner) ?? null });
      response.status(201).json({ job });
    } catch (error) {
      throw badRequest(error instanceof Error ? error.message : String(error));
    }
  }));

  router.get('/jobs/:jobId', createRouteHandler((request, response) => {
    response.json({ job: requireJob(String(request.params.jobId)) });
  }));

  router.get('/jobs/:jobId/log', createRouteHandler(async (request, response) => {
    const job = requireJob(String(request.params.jobId));
    const log = await service.readLog(job.jobId, {
      offset: readOptionalInteger(request.query.offset, 'offset'),
      tailBytes: readOptionalInteger(request.query.tailBytes, 'tailBytes'),
    });
    response.json({ job, log });
  }));

  router.post('/jobs/:jobId/cancel', createRouteHandler((request, response) => {
    requireJob(String(request.params.jobId));
    response.json({ job: service.cancel(String(request.params.jobId)) });
  }));

  return router;
}
