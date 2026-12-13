import { createContext, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import type { PendingInputItem, ServerEvent } from '@/shared/types';

const PendingInputContext = createContext<PendingInputItem[]>([]);

function readItem(value: unknown): PendingInputItem | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.requestId !== 'string' || typeof record.sessionId !== 'string') return null;
  return {
    requestId: record.requestId,
    sessionId: record.sessionId,
    provider: typeof record.provider === 'string' ? record.provider : '',
    toolName: typeof record.toolName === 'string' ? record.toolName : '',
    input: record.input ?? null,
    context: record.context ?? null,
    // Older servers send no input at all; treat that as cut too.
    inputTruncated: record.inputTruncated !== false,
    reason: typeof record.reason === 'string' && record.reason.trim() ? record.reason.trim() : null,
    ...(record.stale === true ? { stale: true } : {}),
  };
}

/**
 * Rendered by ProjectWorkspaceRoute around the workspace: keeps the list of
 * requests (tool permissions, questions) that any of the user's sessions is
 * waiting on, from the server's `input_pending` / `input_cleared` /
 * `input_pending_snapshot` frames, so the header badge and the pop-up can
 * show them whichever session or tab is on screen.
 */
export function PendingInputProvider({
  subscribe,
  children,
}: {
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  children: ReactNode;
}) {
  // Every request the server says is waiting, oldest first; the server is the
  // source of truth (a reconnect brings a fresh snapshot).
  const [items, setItems] = useState<PendingInputItem[]>([]);

  useEffect(() => subscribe((event) => {
    const record = event as unknown as Record<string, unknown>;
    if (event.kind === 'websocket_reconnected') {
      // Whatever changed while offline is unknown; the server re-sends a
      // snapshot right after connecting when anything still waits.
      setItems((previous) => (previous.length === 0 ? previous : []));
    } else if (event.kind === 'input_pending_snapshot') {
      const snapshot = Array.isArray(record.items) ? record.items : [];
      setItems(snapshot.map(readItem).filter((item): item is PendingInputItem => item !== null));
    } else if (event.kind === 'input_pending') {
      const item = readItem(record);
      if (!item) return;
      setItems((previous) => [...previous.filter((entry) => entry.requestId !== item.requestId), item]);
    } else if (event.kind === 'input_cleared') {
      const sessionId = typeof record.sessionId === 'string' ? record.sessionId : '';
      const requestId = typeof record.requestId === 'string' ? record.requestId : null;
      setItems((previous) => {
        const next = previous.filter((entry) => (requestId
          ? entry.requestId !== requestId
          : entry.sessionId !== sessionId));
        return next.length === previous.length ? previous : next;
      });
    }
  }), [subscribe]);

  return <PendingInputContext.Provider value={items}>{children}</PendingInputContext.Provider>;
}

/** Requests the user's sessions are waiting on; empty outside the provider. */
export function usePendingInputs(): PendingInputItem[] {
  return useContext(PendingInputContext);
}
