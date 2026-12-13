import type { ChannelEvent, ChannelEventInput, NormalizedMessage, RealtimeClientConnection } from '@/shared/types.js';
import { WS_OPEN_STATE, broadcastToConnectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * Which sessions are waiting for the user right now — a tool permission,
 * AskUserQuestion, an MCP elicitation — announced to every open page, not only
 * to the sockets watching that session. A page showing another session, or
 * the Shell/Files tab, can then badge and pop up "needs your input" instead of
 * the request sitting unseen in a chat nobody is looking at.
 *
 * The run's own `permission_request` still goes only to its subscribers (that
 * is what draws the answer UI). This service adds separate frames under their
 * own kinds, so a chat view never mistakes one for a request of its own. They
 * carry the request's input and context (its long strings cut when the input
 * is large) so the pop-up can say what the agent wants to do and answer it in
 * place:
 *   - `input_pending`   { requestId, sessionId, provider, toolName, input, context, inputTruncated, reason }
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
  /** The tool input, with long strings cut when it is large; see `inputTruncated`. */
  input: unknown;
  /** Provider extras (OpenCode's patterns, the question answer format). */
  context: unknown;
  /** True when `input` was cut, so it must not be sent back as an answer's updatedInput. */
  inputTruncated: boolean;
  /**
   * What the agent said just before asking (its last words of the turn so
   * far), which usually explains why; null when it said nothing first.
   */
  reason: string | null;
  createdAt: string;
  /**
   * True for a request a previous server process recorded but never saw
   * answered: the run that asked is gone, so answering "allow" starts a new
   * turn asking the agent to redo the step (see `takeStaleInput`).
   */
  stale?: boolean;
};

/** The reason is cut to its last this-many characters; its end is what leads into the call. */
const MAX_REASON_CHARS = 400;
/** How far back through the run's events the reason is looked for. */
const MAX_REASON_LOOKBACK = 200;
/** Events that may sit between the agent's words and its request without ending them. */
const REASON_TRANSPARENT_KINDS = new Set([
  'tool_use',
  'thinking',
  'status',
  'stream_end',
  'permission_request',
  'permission_resolved',
  'permission_cancelled',
]);

function cutReason(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length <= MAX_REASON_CHARS) {
    return trimmed;
  }
  const tail = trimmed.slice(-MAX_REASON_CHARS);
  // Start at a line or sentence when one is near, not mid-word.
  const breakAt = tail.search(/[\n。.!?！？]\s*/);
  return `…${breakAt >= 0 && breakAt < 150 ? tail.slice(breakAt + 1).trimStart() : tail}`;
}

/**
 * The agent's own words just before a request, from the run's earlier
 * events: the last assistant text (or the streamed pieces of it) since the
 * previous tool result or user turn. Tool calls and thinking in between are
 * passed over, so "Let me run the tests" before a Bash call is found.
 */
export function findRequestReason(events: readonly NormalizedMessage[]): string | null {
  const deltas: string[] = [];
  const stop = Math.max(0, events.length - MAX_REASON_LOOKBACK);
  for (let index = events.length - 1; index >= stop; index -= 1) {
    const event = events[index];
    if (event.kind === 'stream_delta' && typeof event.content === 'string') {
      deltas.unshift(event.content);
      continue;
    }
    if (deltas.length > 0) {
      break;
    }
    if (event.kind === 'text' && event.role !== 'user' && !event.parentToolUseId) {
      if (typeof event.content === 'string' && event.content.trim()) {
        return cutReason(event.content);
      }
      continue;
    }
    if (!event.kind || !REASON_TRANSPARENT_KINDS.has(event.kind)) {
      break;
    }
  }
  return deltas.length > 0 ? cutReason(deltas.join('')) : null;
}

/** Inputs up to this JSON size are broadcast whole. */
const MAX_WHOLE_INPUT_CHARS = 16_000;
/** Above it, every string in the input is cut to this length. */
const MAX_STRING_CHARS = 2_000;

function cutStrings(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return value.length > MAX_STRING_CHARS ? `${value.slice(0, MAX_STRING_CHARS)}…` : value;
  }
  if (depth > 6 || !value || typeof value !== 'object') {
    return depth > 6 ? null : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((entry) => cutStrings(entry, depth + 1));
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, cutStrings(entry, depth + 1)]),
  );
}

/** The input as broadcast: whole when small, otherwise with its strings cut. */
function boundInput(input: unknown): { input: unknown; inputTruncated: boolean } {
  let size: number;
  try {
    size = JSON.stringify(input ?? null).length;
  } catch {
    return { input: null, inputTruncated: true };
  }
  if (size <= MAX_WHOLE_INPUT_CHARS) {
    return { input: input ?? null, inputTruncated: false };
  }
  return { input: cutStrings(input), inputTruncated: true };
}

const pendingInputs = new Map<string, PendingInput>();

/** Where requests and answers are recorded; set by the server entrypoint to the Channel module's writer. */
let channelWriter: ((input: ChannelEventInput) => unknown) | null = null;

/**
 * Sets the channel writer that records each request, answer and cancellation
 * in the session's channel log. Used by the server entrypoint (and tests);
 * without one nothing is recorded.
 */
export function setPendingInputChannelWriter(writer: ((input: ChannelEventInput) => unknown) | null): void {
  channelWriter = writer;
}

function record(item: PendingInput, kind: string, fromRole: ChannelEventInput['fromRole'], body: Record<string, unknown>): void {
  channelWriter?.({
    channel: item.sessionId,
    fromNode: '',
    fromRole,
    kind,
    correlationId: item.requestId,
    body: { requestId: item.requestId, provider: item.provider, toolName: item.toolName, ...body },
  });
}

/** The channel kinds of a request, and the kinds that close one. */
export const INPUT_REQUESTED_KIND = 'input.requested';
export const INPUT_CLOSING_KINDS = ['input.answered', 'input.cancelled'] as const;

/**
 * Server startup: waiting requests live only in memory, so the ones a
 * previous process recorded but never saw answered would silently vanish.
 * They are put back as stale entries, so pages still pop them up and the user
 * decides: allowing one asks the agent (in a new turn) to redo the step,
 * denying it just records the answer. Returns how many were restored.
 */
export function restoreInputsLeftOpen(openRequests: readonly ChannelEvent[]): number {
  let restored = 0;
  for (const event of openRequests) {
    const requestId = event.correlationId;
    if (!requestId || pendingInputs.has(requestId)) continue;
    const body = event.body;
    pendingInputs.set(requestId, {
      requestId,
      sessionId: event.channel,
      provider: typeof body.provider === 'string' ? body.provider : '',
      toolName: typeof body.toolName === 'string' ? body.toolName : '',
      input: body.input ?? null,
      // Never sent back as updatedInput: a stale answer starts a new turn instead.
      inputTruncated: true,
      context: null,
      reason: typeof body.reason === 'string' ? body.reason : null,
      createdAt: event.ts,
      stale: true,
    });
    restored += 1;
  }
  return restored;
}

/**
 * Used by the chat websocket's permission handler: when the answered request
 * is stale (its run died with the previous process), removes it, tells every
 * page, and returns it so the caller can start the retry turn. Null for a
 * live request, which its runtime resolves as usual.
 */
export function takeStaleInput(requestId: string): PendingInput | null {
  const item = pendingInputs.get(requestId);
  if (!item?.stale) return null;
  pendingInputs.delete(requestId);
  broadcastToConnectedClients(frame('input_cleared', { requestId, sessionId: item.sessionId }));
  return item;
}

/** Records whether the retry turn for an allowed stale request could start. */
export function recordStaleRetry(item: PendingInput, result: { started: boolean; error: string | null }): void {
  record(item, 'input.retried', 'system', { started: result.started, error: result.error });
}

/** Who answered a request, as far as the server can tell. */
export type PermissionAnswerer = {
  /** The signed-in user's name, when known. */
  user: string | null;
  /** A rough device label from the page's user agent ("iPad", "Mac"...). */
  device: string | null;
};

/**
 * Records a page's answer to a waiting request in its session's channel,
 * before the answer is handed to the runtime. Used by the chat websocket's
 * `chat.permission-response` handler. Unknown request ids are ignored.
 */
export function recordPermissionAnswer(
  requestId: string,
  decision: { allow: boolean; message?: string; reason?: string; rememberEntry?: unknown; updatedInput?: unknown },
  answeredBy: PermissionAnswerer,
): void {
  const item = pendingInputs.get(requestId);
  if (!item) {
    return;
  }
  const updated = decision.updatedInput && typeof decision.updatedInput === 'object'
    ? decision.updatedInput as Record<string, unknown>
    : null;
  record(item, 'input.answered', 'decider', {
    allow: decision.allow,
    message: decision.message ?? null,
    reason: decision.reason ?? null,
    rememberEntry: decision.rememberEntry ?? null,
    answers: updated?.answers ?? null,
    input: item.input,
    answeredBy: answeredBy.user,
    device: answeredBy.device,
  });
}

function frame(kind: string, body: Record<string, unknown>): string {
  return JSON.stringify({ kind, ...body, timestamp: new Date().toISOString() });
}

function clearSession(sessionId: string): void {
  let cleared = false;
  for (const [requestId, item] of pendingInputs) {
    // A stale request outlives runs: only the user's answer removes it.
    if (item.sessionId === sessionId && !item.stale) {
      pendingInputs.delete(requestId);
      record(item, 'input.cancelled', 'system', { reason: 'run ended' });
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
export function trackPendingInput(message: NormalizedMessage, earlierEvents: readonly NormalizedMessage[] = []): void {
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
      ...boundInput(message.input),
      context: boundInput(message.context).input,
      reason: findRequestReason(earlierEvents),
      createdAt: new Date().toISOString(),
    };
    pendingInputs.set(requestId, item);
    record(item, 'input.requested', 'architect', {
      input: item.input,
      inputTruncated: item.inputTruncated,
      reason: item.reason,
    });
    broadcastToConnectedClients(frame('input_pending', { ...item }));
    return;
  }

  if (message.kind === 'permission_resolved' || message.kind === 'permission_cancelled') {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const item = requestId ? pendingInputs.get(requestId) : undefined;
    if (item && pendingInputs.delete(requestId)) {
      if (message.kind === 'permission_cancelled') {
        record(item, 'input.cancelled', 'system', { reason: 'cancelled by the agent' });
      }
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
