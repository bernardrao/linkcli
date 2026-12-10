import { useEffect, useRef } from 'react';

import { CHAT_CATCH_UP_REQUESTED_EVENT } from '@/shared/constants';
import type { ServerEvent } from '@/shared/types';

// A running session that has said nothing for this long gets a catch-up. Claude
// can legitimately be silent this long (writing a large file), so the catch-up
// must be harmless when nothing was missed: it is the same fetch-and-resubscribe
// a reconnect does.
const STALL_AFTER_MS = 60_000;
const CHECK_EVERY_MS = 10_000;

type UseStalledSessionRecoveryArgs = {
  sessionId: string | null;
  isProcessing: boolean;
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  /** Re-fetches the latest messages and re-subscribes to the session's live stream. */
  onRecover: () => void;
};

/**
 * Heals a view that stopped receiving a running session's updates while the
 * WebSocket itself stayed healthy (so the heartbeat sees nothing wrong): when
 * the viewed session is processing and no event for it has arrived for a
 * minute, it runs the reconnect catch-up. Without this only a page reload
 * brought the conversation back. The same catch-up also runs on demand when
 * the sidebar's refresh button dispatches `CHAT_CATCH_UP_REQUESTED_EVENT`.
 */
export function useStalledSessionRecovery({ sessionId, isProcessing, subscribe, onRecover }: UseStalledSessionRecoveryArgs) {
  // Both effects below set this before any check reads it.
  const lastEventAtRef = useRef(0);
  const onRecoverRef = useRef(onRecover);
  useEffect(() => {
    onRecoverRef.current = onRecover;
  }, [onRecover]);

  useEffect(() => {
    lastEventAtRef.current = Date.now();
    if (!sessionId) return undefined;
    return subscribe((event) => {
      if (event.sessionId === sessionId) {
        lastEventAtRef.current = Date.now();
      }
    });
  }, [sessionId, subscribe]);

  // Manual catch-up: works whether or not the session looks like it is running,
  // since a view stuck before the run's first event may not know it is.
  useEffect(() => {
    if (!sessionId) return undefined;
    const handleCatchUpRequest = () => {
      lastEventAtRef.current = Date.now();
      onRecoverRef.current();
    };
    window.addEventListener(CHAT_CATCH_UP_REQUESTED_EVENT, handleCatchUpRequest);
    return () => window.removeEventListener(CHAT_CATCH_UP_REQUESTED_EVENT, handleCatchUpRequest);
  }, [sessionId]);

  useEffect(() => {
    // Silence before the run started (or while idle) says nothing about this run.
    lastEventAtRef.current = Date.now();
    if (!sessionId || !isProcessing) return undefined;
    const timer = setInterval(() => {
      // A hidden tab is caught up by the visibility probe when it is shown again.
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (Date.now() - lastEventAtRef.current < STALL_AFTER_MS) return;
      console.info(`[chat] no updates for session ${sessionId} in ${Math.round(STALL_AFTER_MS / 1000)}s while it is running; catching up`);
      lastEventAtRef.current = Date.now();
      onRecoverRef.current();
    }, CHECK_EVERY_MS);
    return () => clearInterval(timer);
  }, [sessionId, isProcessing]);
}
