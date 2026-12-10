import express from 'express';

import type { readMemoryReport } from './system-memory.service.js';
import type { createSystemUpdateService } from './system.service.js';

/** Creates thin system routes that delegate update execution and memory reporting to services. */
export function createSystemRouter(
  systemUpdateService: ReturnType<typeof createSystemUpdateService>,
  readMemory: typeof readMemoryReport,
): express.Router {
  const router = express.Router();

  router.get('/memory', (_request, response) => {
    response.json(readMemory());
  });

  router.post('/update', async (_request, response, next) => {
    try {
      const result = await systemUpdateService.updateSystem();
      response.status(result.success ? 200 : 500).json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
