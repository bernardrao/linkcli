import { randomUUID } from 'node:crypto';

import type { ChannelEvent, ChannelEventInput, ChannelEventStore } from '@/shared/types.js';

/**
 * The Channel service: each chat session is a channel with an append-only,
 * ordered event log that survives restarts. Other modules write what happened
 * (a Remote Run job was requested, a permission was answered...) and pages read
 * it back as a timeline. Writing never throws: a failed write is logged and
 * the caller's own work goes on, because the log records work, it does not
 * gate it.
 */

export type ChannelServiceDependencies = {
  store: ChannelEventStore;
  /** This machine's name, stamped on events whose writer does not give one. */
  nodeName: string;
  /** Largest serialized body kept; bigger bodies have their strings cut. */
  maxBodyBytes: number;
  /** Events older than this many days are deleted by `pruneExpired`; 0 keeps them forever. */
  retentionDays: number;
  logger?: Pick<Console, 'warn' | 'error'>;
  now?: () => Date;
};

const DEFAULT_READ_LIMIT = 200;
const MAXIMUM_READ_LIMIT = 1000;
// Strings longer than this are cut first when a body is over the size limit.
const CUT_STRING_LENGTH = 2000;
const CUT_ARRAY_LENGTH = 50;
const CUT_DEPTH = 6;

function cutValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return value.length > CUT_STRING_LENGTH ? `${value.slice(0, CUT_STRING_LENGTH)}…` : value;
  }
  if (!value || typeof value !== 'object') return value;
  if (depth >= CUT_DEPTH) return '[…]';
  if (Array.isArray(value)) {
    const items = value.slice(0, CUT_ARRAY_LENGTH).map((item) => cutValue(item, depth + 1));
    return value.length > CUT_ARRAY_LENGTH ? [...items, `… ${value.length - CUT_ARRAY_LENGTH} more`] : items;
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) result[key] = cutValue(item, depth + 1);
  return result;
}

/** Keeps a body under `maxBytes`: whole if it fits, strings cut if that is enough, else a stub. */
function boundBody(body: Record<string, unknown>, maxBytes: number): Record<string, unknown> {
  if (Buffer.byteLength(JSON.stringify(body)) <= maxBytes) return body;
  const cut = { ...(cutValue(body) as Record<string, unknown>), truncated: true };
  if (Buffer.byteLength(JSON.stringify(cut)) <= maxBytes) return cut;
  return { truncated: true, note: 'The event body was larger than the channel event limit and was dropped' };
}

export function createChannelService(dependencies: ChannelServiceDependencies) {
  const { store, nodeName, maxBodyBytes, retentionDays } = dependencies;
  const logger = dependencies.logger ?? console;
  const now = dependencies.now ?? (() => new Date());
  const listeners = new Set<(event: ChannelEvent) => void>();

  return {
    /** Appends an event and tells every listener; null (and a log line) when the write failed. */
    append(input: ChannelEventInput): ChannelEvent | null {
      if (!input.channel) return null;
      let event: ChannelEvent;
      try {
        event = store.append({
          ...input,
          fromNode: input.fromNode || nodeName,
          body: boundBody(input.body ?? {}, maxBodyBytes),
          id: randomUUID(),
          ts: now().toISOString(),
        });
      } catch (error) {
        logger.error(`[channel] could not record ${input.kind} in ${input.channel}:`, error);
        return null;
      }
      for (const listener of listeners) {
        try {
          listener(event);
        } catch (error) {
          logger.error('[channel] event listener failed:', error);
        }
      }
      return event;
    },

    /**
     * Reads a channel: with `afterSeq`, the events after it (to catch up);
     * without, the newest `limit` (to open the timeline). Oldest first.
     */
    read(channel: string, options: { afterSeq?: number; limit?: number } = {}): ChannelEvent[] {
      const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_READ_LIMIT), 1), MAXIMUM_READ_LIMIT);
      return options.afterSeq === undefined
        ? store.listLatest(channel, limit)
        : store.listAfter(channel, Math.max(0, Math.trunc(options.afterSeq)), limit);
    },

    /** The newest event among the last `lookback` that matches, or null. */
    findLatest(channel: string, matches: (event: ChannelEvent) => boolean, lookback = 100): ChannelEvent | null {
      const recent = store.listLatest(channel, lookback);
      for (let index = recent.length - 1; index >= 0; index -= 1) {
        if (matches(recent[index])) return recent[index];
      }
      return null;
    },

    /** Requests (`openKind`) that never got one of `closingKinds`, across all channels. */
    listUnclosed(openKind: string, closingKinds: readonly string[]): ChannelEvent[] {
      return store.listUnclosed(openKind, closingKinds);
    },

    /** Calls `listener` after every appended event (the live websocket push). */
    onEvent(listener: (event: ChannelEvent) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** Deletes events past the retention period; returns how many went. */
    pruneExpired(): number {
      if (retentionDays <= 0) return 0;
      const cutoff = new Date(now().getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
      try {
        return store.deleteOlderThan(cutoff);
      } catch (error) {
        logger.error('[channel] could not prune old events:', error);
        return 0;
      }
    },
  };
}

/** The Channel service's public shape, used by the module composition and routes. */
export type ChannelService = ReturnType<typeof createChannelService>;
