import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { ChannelEvent } from '@/shared/types';

const PAGE_SIZE = 200;
// A catch-up after a long disconnect reads at most this many pages.
const MAXIMUM_CATCH_UP_PAGES = 10;
// The timeline keeps at most this many events in memory, newest kept.
const MAXIMUM_EVENTS = 2000;

function isChannelEvent(value: unknown): value is ChannelEvent {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.channel === 'string' && typeof record.seq === 'number' && typeof record.kind === 'string';
}

/** Adds events to a seq-ordered list, dropping ones already there. */
function mergeEvents(previous: ChannelEvent[], incoming: ChannelEvent[]): ChannelEvent[] {
  if (incoming.length === 0) return previous;
  const bySeq = new Map(previous.map((event) => [event.seq, event]));
  let added = false;
  for (const event of incoming) {
    if (!bySeq.has(event.seq)) {
      bySeq.set(event.seq, event);
      added = true;
    }
  }
  if (!added) return previous;
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-MAXIMUM_EVENTS);
}

async function readPage(channel: string, afterSeq?: number): Promise<ChannelEvent[]> {
  const response = await api.channels.events(channel, afterSeq, PAGE_SIZE);
  const data = await response.json() as { events?: unknown[]; error?: string };
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return (data.events ?? []).filter(isChannelEvent);
}

/**
 * The Channel tab's data: a session's channel log. Loads the newest events
 * when the tab first shows the session, then follows the server's
 * `channel_event` frames; after a reconnect (or when the tab shows again) it
 * reads whatever came after the last seq it has, so nothing is missed.
 */
export function useChannelEvents(channel: string | null, isVisible: boolean) {
  const { subscribe } = useWebSocket();
  const [events, setEvents] = useState<ChannelEvent[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const eventsRef = useRef<ChannelEvent[]>([]);
  eventsRef.current = events;
  const loadedRef = useRef(false);
  loadedRef.current = loaded;
  const channelRef = useRef(channel);
  channelRef.current = channel;

  // Seqs count per channel, so another channel starts from a full load. The
  // refs are reset here too: the load effect below runs in this same commit,
  // before a render could refresh them.
  useEffect(() => {
    loadedRef.current = false;
    eventsRef.current = [];
    setEvents([]);
    setLoaded(false);
    setError(null);
  }, [channel]);

  const catchUp = useCallback(async (target: string) => {
    try {
      if (!loadedRef.current) {
        const latest = await readPage(target);
        if (channelRef.current !== target) return;
        setEvents((previous) => mergeEvents(previous, latest));
        setLoaded(true);
      } else {
        let afterSeq = eventsRef.current.at(-1)?.seq ?? 0;
        for (let page = 0; page < MAXIMUM_CATCH_UP_PAGES; page += 1) {
          const next = await readPage(target, afterSeq);
          if (channelRef.current !== target) return;
          setEvents((previous) => mergeEvents(previous, next));
          if (next.length < PAGE_SIZE) break;
          afterSeq = next[next.length - 1].seq;
        }
      }
      setError(null);
    } catch (loadError) {
      if (channelRef.current === target) {
        setError(loadError instanceof Error ? loadError.message : String(loadError));
      }
    }
  }, []);

  useEffect(() => {
    if (channel && isVisible) void catchUp(channel);
  }, [channel, isVisible, catchUp]);

  useEffect(() => subscribe((frame) => {
    const target = channelRef.current;
    if (!target) return;
    if (frame.kind === 'websocket_reconnected') {
      // Also retries a first load that failed.
      void catchUp(target);
      return;
    }
    if (frame.kind !== 'channel_event') return;
    const event = (frame as Record<string, unknown>).event;
    if (isChannelEvent(event) && event.channel === target) {
      setEvents((previous) => mergeEvents(previous, [event]));
    }
  }), [subscribe, catchUp]);

  return { events, loaded, error };
}
