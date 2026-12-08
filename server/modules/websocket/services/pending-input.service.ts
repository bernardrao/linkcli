import type { NormalizedMessage, RealtimeClientConnection } from '@/shared/types.js';
import { WS_OPEN_STATE, broadcastToConnectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * Which sessions are waiting for the user right now — a tool permission,
 * AskUserQuestion, an MCP elicitation — announced to every open page, not only
 * to the sockets watching that session. A page showing another session, or
 * the Shell/Files tab, can then badge and pop up "needs your input" instead of
 * the request sitting unseen in a chat nobody is looking at.
 *
 * The run's own `permission_request` still goes only to its subscribers (that
 * is what draws the answer UI). This service adds separate, content-free
 * frames under their own kinds, so a chat view never mistakes one for a
 * request of its own:
 *   - `input_pending`   { requestId, sessionId, provider, toolName }
 *   - `input_cleared`   { requestId | null, sessionId }  (null: every request of the session)
 *   - `input_pending_snapshot` { items } — sent to a socket as it connects, if any wait
 *
 * Fed by the chat run registry, which every provider's live events pass
 * through with the app session id already applied.
 */

export type PendingInput = {
  requestId: string;
  sessionId: string;
  provider: string;
  toolName: string;
  createdAt: string;
};

const pendingInputs = new Map<string, PendingInput>();

function frame(kind: string, body: Record<string, unknown>): string {
  return JSON.stringify({ kind, ...body, timestamp: new Date().toISOString() });
}

function clearSession(sessionId: string): void {
  let cleared = false;
  for (const [requestId, item] of pendingInputs) {
    if (item.sessionId === sessionId) {
      pendingInputs.delete(requestId);
      cleared = true;
    }
  }
  if (cleared) {
    broadcastToConnectedClients(frame('input_cleared', { requestId: null, sessionId }));
  }
}

/**
 * Follows one outbound run event. A request adds an entry; its resolution or
 * cancellation removes it; the run's terminal `complete` (also sent for
 * aborts and crashed runtimes) clears whatever the session still had open.
 */
export function trackPendingInput(message: NormalizedMessage): void {
  const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
  if (!sessionId) {
    return;
  }

  if (message.kind === 'permission_request') {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    if (!requestId) {
      return;
    }
    const item: PendingInput = {
      requestId,
      sessionId,
      provider: String(message.provider ?? ''),
      toolName: typeof message.toolName === 'string' ? message.toolName : '',
      createdAt: new Date().toISOString(),
    };
    pendingInputs.set(requestId, item);
    broadcastToConnectedClients(frame('input_pending', { ...item }));
    return;
  }

  if (message.kind === 'permission_resolved' || message.kind === 'permission_cancelled') {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    if (requestId && pendingInputs.delete(requestId)) {
      broadcastToConnectedClients(frame('input_cleared', { requestId, sessionId }));
    }
    return;
  }

  if (message.kind === 'complete') {
    clearSession(sessionId);
  }
}

/**
 * Tells a newly connected page what is already waiting. Nothing is sent when
 * nothing waits: a reconnecting page drops its own list on reconnect, so
 * silence already means "none".
 */
export function sendPendingInputSnapshot(connection: RealtimeClientConnection): void {
  if (connection.readyState !== WS_OPEN_STATE || pendingInputs.size === 0) {
    return;
  }
  connection.send(frame('input_pending_snapshot', { items: [...pendingInputs.values()] }));
}

/** For tests. */
export function resetPendingInputs(): void {
  pendingInputs.clear();
}
