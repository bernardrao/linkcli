import express from 'express';
import type { Request, Response } from 'express';

import type { ChannelService } from '@/modules/channel/channel.service.js';

const CHANNEL_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;

function readOptionalInteger(value: unknown): number | undefined | null {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * The Channel HTTP API, mounted at `/api/channels` by the server composition
 * root behind authentication:
 *
 *   GET /:channel/events?afterSeq=N&limit=M
 *
 * Without `afterSeq` it returns the newest `limit` events; with it, the events
 * after that seq. Both oldest first.
 */
export function createChannelRouter(service: ChannelService): express.Router {
  const router = express.Router();

  router.get('/:channel/events', (request: Request, response: Response) => {
    const channel = String(request.params.channel ?? '');
    if (!CHANNEL_PATTERN.test(channel)) {
      response.status(400).json({ error: 'Invalid channel' });
      return;
    }
    const afterSeq = readOptionalInteger(request.query.afterSeq);
    const limit = readOptionalInteger(request.query.limit);
    if (afterSeq === null || limit === null) {
      response.status(400).json({ error: 'afterSeq and limit must be non-negative integers' });
      return;
    }
    try {
      response.json({ events: service.read(channel, { afterSeq, limit }) });
    } catch (error) {
      console.error('[channel] API error', error);
      response.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  return router;
}
