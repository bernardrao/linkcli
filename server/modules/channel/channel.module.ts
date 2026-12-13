import os from 'node:os';

import { createChannelRouter } from '@/modules/channel/channel.routes.js';
import { createChannelService, type ChannelService } from '@/modules/channel/channel.service.js';
import { channelEventsDb } from '@/modules/database/index.js';
import type { ChannelEvent, ChannelEventInput } from '@/shared/types.js';

const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

function readPositiveNumber(name: string, fallback: number, allowZero: boolean): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) {
    console.warn(`[config] ignoring ${name}=${raw}; using ${fallback}`);
    return fallback;
  }
  return value;
}

let service: ChannelService | null = null;

/** The one production channel service, built on first use (after the environment is loaded). */
function getService(): ChannelService {
  service ??= createChannelService({
    store: channelEventsDb,
    nodeName: os.hostname(),
    // LINKCLI_CHANNEL_EVENT_MAX_KB: largest event body kept (default 64 KB).
    maxBodyBytes: Math.round(readPositiveNumber('LINKCLI_CHANNEL_EVENT_MAX_KB', 64, false) * 1024),
    // LINKCLI_CHANNEL_RETENTION_DAYS: how long events are kept (default 180; 0 keeps them forever).
    retentionDays: readPositiveNumber('LINKCLI_CHANNEL_RETENTION_DAYS', 180, true),
  });
  return service;
}

/**
 * Server startup: prunes expired events now and once a day. Used by the
 * server entrypoint once the database is ready.
 */
export function startChannel(): void {
  const channel = getService();
  const removed = channel.pruneExpired();
  if (removed > 0) console.log(`[channel] pruned ${removed} expired events`);
  setInterval(() => channel.pruneExpired(), PRUNE_INTERVAL_MS).unref();
}

/**
 * Records one event in a session's channel. Used by Remote Run (job lifecycle)
 * and WebSocket (permission requests and answers). Never throws.
 */
export function appendChannelEvent(input: ChannelEventInput): ChannelEvent | null {
  return getService().append(input);
}

/** Used by Remote Run to link a job to the permission answer that allowed it. */
export function findLatestChannelEvent(channel: string, matches: (event: ChannelEvent) => boolean, lookback?: number): ChannelEvent | null {
  return getService().findLatest(channel, matches, lookback);
}

/**
 * Used by the server entrypoint at startup to find permission requests a
 * previous process left unanswered (they were only held in its memory).
 */
export function listUnclosedChannelEvents(openKind: string, closingKinds: readonly string[]): ChannelEvent[] {
  return getService().listUnclosed(openKind, closingKinds);
}

/** Used by the server entrypoint to push every new event to connected pages. */
export function onChannelEvent(listener: (event: ChannelEvent) => void): () => void {
  return getService().onEvent(listener);
}

/** The `/api/channels` router, mounted by the server entrypoint behind authentication. */
export function createChannelRoutes() {
  return createChannelRouter(getService());
}
