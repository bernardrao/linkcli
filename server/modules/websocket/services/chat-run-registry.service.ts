import { sessionsDb } from '@/modules/database/index.js';
import { ChatSessionWriter } from '@/modules/websocket/services/chat-session-writer.service.js';
import { trackPendingInput } from '@/modules/websocket/services/pending-input.service.js';
import { broadcastSessionUpserted } from '@/modules/websocket/services/session-upsert-broadcast.service.js';
import { generateMessageId, readMegabytesFromEnv } from '@/shared/utils.js';
import type {
  LLMProvider,
  NormalizedMessage,
  RealtimeClientConnection,
} from '@/shared/types.js';

type ChatRunStatus = 'running' | 'completed';

/**
 * One live (or recently finished) provider run for a single app session.
 *
 * State notes — why each mutable field is essential:
 * - `providerSessionId`: the provider-native id captured mid-run. The abort
 *   handler needs it to address the provider runtime, and the DB mapping is
 *   written from it so history/resume work after the run.
 * - `status`: drives `chat_subscribed.isProcessing`, prevents double sends
 *   into the same session, and guards the synthetic-complete fallback in the
 *   chat handler (only emitted when a runtime died without completing).
 * - `lastSeq` / `events`: the per-run event log. Every live event gets a
 *   monotonically increasing `seq` and is buffered so a reconnecting client
 *   can replay exactly the events it missed via `chat.subscribe`.
 * - `eventSizes` / `bufferedBytes`: the serialized size of each buffered event
 *   and their sum, so the buffer can be bounded by memory, not only by count.
 */
type ChatRun = {
  appSessionId: string;
  provider: LLMProvider;
  providerSessionId: string | null;
  status: ChatRunStatus;
  lastSeq: number;
  events: NormalizedMessage[];
  eventSizes: number[];
  bufferedBytes: number;
  writer: ChatSessionWriter;
  startedAt: number;
  completedAt: number | null;
};

/**
 * How long a completed run stays available for replay. Covers the window
 * between a run finishing and the client refreshing history over REST (for
 * example when the browser tab was asleep while the run completed).
 */
const COMPLETED_RUN_RETENTION_MS = 5 * 60 * 1000;

/**
 * Upper bound on buffered events per run so a very long tool-heavy run cannot
 * grow memory unbounded. When exceeded, the oldest events are dropped —
 * a reconnecting client whose `lastSeq` predates the buffer falls back to a
 * REST history refresh, which is always the authoritative source.
 */
const MAX_BUFFERED_EVENTS_PER_RUN = 5000;

/**
 * Upper bound on the serialized size of one run's buffered events
 * (LINKCLI_CHAT_REPLAY_BUFFER_MB, default 8). A count cap alone let a
 * tool-heavy run hold hundreds of MB (a single event can carry a whole file
 * read), and a finished run keeps its buffer for the retention window. Same
 * trimming rule as the count cap: oldest first, REST covers the rest.
 */
const MAX_BUFFERED_EVENT_BYTES_PER_RUN = readMegabytesFromEnv('LINKCLI_CHAT_REPLAY_BUFFER_MB', 8);

/** Serialized size of an event, the unit the byte cap counts in. */
function measureEventSize(event: NormalizedMessage): number {
  try {
    return JSON.stringify(event)?.length ?? 0;
  } catch {
    // Not serializable means it cannot be sent either; count it as empty.
    return 0;
  }
}

/**
 * Drops the oldest buffered events until the run is within both caps. The
 * newest event is always kept, even when it alone exceeds the byte cap, so a
 * replay still ends at the latest state.
 */
function trimEventBuffer(run: ChatRun): void {
  let dropCount = 0;
  let droppedBytes = 0;
  while (
    run.events.length - dropCount > 1
    && (run.events.length - dropCount > MAX_BUFFERED_EVENTS_PER_RUN
      || run.bufferedBytes - droppedBytes > MAX_BUFFERED_EVENT_BYTES_PER_RUN)
  ) {
    droppedBytes += run.eventSizes[dropCount] ?? 0;
    dropCount += 1;
  }
  if (dropCount > 0) {
    run.events.splice(0, dropCount);
    run.eventSizes.splice(0, dropCount);
    run.bufferedBytes -= droppedBytes;
  }
}

/**
 * Active and recently-completed runs keyed by app session id.
 *
 * This map is the single in-memory source of truth for "is something running
 * for this session" — the chat websocket handler, abort path, and subscribe
 * path all consult it instead of asking each provider runtime individually.
 */
const runs = new Map<string, ChatRun>();

/**
 * Sockets following a session across runs, by app session id.
 *
 * `attachConnection` only reaches a run that exists when the socket
 * subscribes, so a run started later from somewhere else — the terminal
 * client, another browser, a scheduled message — would stream to nobody but
 * its sender. A socket that subscribes with `watch: true` is listed here and
 * joins every new run of that session the moment it starts, which is what
 * lets the web page and the terminal share one conversation live.
 */
const sessionWatchers = new Map<string, Set<RealtimeClientConnection>>();
/** The sessions each watching socket follows, so a new watch list replaces the old one. */
const watchedSessionsByConnection = new Map<RealtimeClientConnection, Set<string>>();
const OPEN_READY_STATE = 1;

function unwatchAll(connection: RealtimeClientConnection): void {
  for (const sessionId of watchedSessionsByConnection.get(connection) ?? []) {
    const watchers = sessionWatchers.get(sessionId);
    watchers?.delete(connection);
    if (watchers && watchers.size === 0) {
      sessionWatchers.delete(sessionId);
    }
  }
  watchedSessionsByConnection.delete(connection);
}

/**
 * Answers whether a completed run must stay registered a while longer. Set by
 * the composition root to the provider runtimes' background-work check: a
 * session whose turn ended but whose agents, workflows or commands are still
 * running keeps sending live events through this run's writer, and a tab that
 * subscribes meanwhile needs the run to attach to.
 */
let retainCompletedRun: (appSessionId: string) => boolean = () => false;

/**
 * Schedules one run's eviction. The timer is bound to the run it was armed
 * for: a later run can take the session's slot while this one's retention —
 * re-armed for as long as the guard holds — is still pending, and firing on
 * the slot alone would evict that newer run early.
 */
function evictRunLater(run: ChatRun): void {
  const timer = setTimeout(() => {
    if (runs.get(run.appSessionId) !== run || run.status !== 'completed') {
      return;
    }
    if (retainCompletedRun(run.appSessionId)) {
      evictRunLater(run);
      return;
    }
    runs.delete(run.appSessionId);
  }, COMPLETED_RUN_RETENTION_MS);

  // Never keep the process alive just to evict a buffered run.
  timer.unref?.();
}

/**
 * Decorates one outbound live event for a run and records it in the event log.
 *
 * Responsibilities:
 * 1. Remap `sessionId` (and `actualSessionId` on `complete`) to the stable
 *    app session id — provider-native ids never leave the backend.
 * 2. Assign the next `seq` so clients can detect/replay gaps.
 * 3. Buffer the event for `chat.subscribe` replay.
 * 4. Flip the run to `completed` when the terminal `complete` event passes by.
 */
function decorateAndRecordEvent(run: ChatRun, message: NormalizedMessage): NormalizedMessage | null {
  // Exactly-one-complete contract: when a run is aborted the chat handler
  // emits the terminal `complete` immediately, but the killed runtime may
  // still emit its own `complete` from its exit handler moments later.
  // Whichever arrives first wins; the duplicate is dropped here.
  if (message.kind === 'complete' && run.status === 'completed') {
    return null;
  }

  run.lastSeq += 1;

  const outbound: NormalizedMessage = {
    ...message,
    // Clients key every transcript row by id; one event without it (a
    // runtime that sent a bare object instead of createNormalizedMessage)
    // used to break every later update of the conversation on the page.
    id: typeof message.id === 'string' && message.id ? message.id : generateMessageId(message.kind || 'event'),
    sessionId: run.appSessionId,
    seq: run.lastSeq,
  };

  if (message.kind === 'complete') {
    // The provider may report its own id here; the frontend only ever knows
    // the app id, so the "actual" id is by definition the app id as well.
    outbound.actualSessionId = run.appSessionId;
    run.status = 'completed';
    run.completedAt = Date.now();
    evictRunLater(run);
    notifyRunSettled(run.appSessionId);
  }

  // Every page, not only this run's subscribers, learns what is waiting for the user.
  // The events so far let a request carry what the agent said before it.
  trackPendingInput(outbound, run.events);

  const size = measureEventSize(outbound);
  run.events.push(outbound);
  run.eventSizes.push(size);
  run.bufferedBytes += size;
  trimEventBuffer(run);

  return outbound;
}

/**
 * Fired when a run reaches its terminal `complete` and the session goes idle.
 *
 * The queued-message dispatcher subscribes so a message the user queued during
 * a turn is sent as soon as that turn ends, instead of waiting for the next
 * poll. Listeners run on a microtask so a throwing subscriber cannot break the
 * event that settled the run.
 */
const settledListeners = new Set<(appSessionId: string) => void>();

export function onRunSettled(listener: (appSessionId: string) => void): () => void {
  settledListeners.add(listener);
  return () => {
    settledListeners.delete(listener);
  };
}

function notifyRunSettled(appSessionId: string): void {
  for (const listener of settledListeners) {
    queueMicrotask(() => {
      // Unsubscribed between the settle and this microtask: stay quiet.
      if (!settledListeners.has(listener)) {
        return;
      }
      try {
        listener(appSessionId);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[ChatRunRegistry] run-settled listener failed', { error: message });
      }
    });
  }
}

/**
 * Records the provider-native session id for a run and persists the
 * app-id-to-provider-id mapping so history fetches and future resumes can
 * address the provider transcript.
 *
 * Called from the gateway writer when the runtime either calls
 * `setSessionId(...)` or emits its `session_created` event — whichever
 * happens first wins; later calls with the same id are no-ops.
 */
function recordProviderSessionId(run: ChatRun, providerSessionId: string): void {
  if (!providerSessionId || run.providerSessionId === providerSessionId) {
    return;
  }

  run.providerSessionId = providerSessionId;

  try {
    sessionsDb.assignProviderSessionId(run.appSessionId, providerSessionId);
    void broadcastSessionUpserted(run.appSessionId).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ChatRunRegistry] Failed to broadcast canonical session mapping', {
        appSessionId: run.appSessionId,
        providerSessionId,
        error: message,
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[ChatRunRegistry] Failed to persist provider session id mapping', {
      appSessionId: run.appSessionId,
      providerSessionId,
      error: message,
    });
  }
}

/**
 * Registry of live provider runs keyed by the stable app session id.
 *
 * The registry is what makes the websocket protocol provider-independent:
 * every run gets a `ChatSessionWriter` that remaps provider-native session
 * ids to the app id, assigns `seq` numbers, and buffers events for replay —
 * regardless of which provider runtime produced them.
 */
export const chatRunRegistry = {
  /** Installs the check that keeps a completed run registered while its session still has background work. */
  setRetentionGuard(guard: (appSessionId: string) => boolean): void {
    retainCompletedRun = guard;
  },

  /**
   * Starts tracking a run and returns it, or `null` when a run is already in
   * progress for the session (callers must reject the duplicate send).
   */
  startRun(input: {
    appSessionId: string;
    provider: LLMProvider;
    providerSessionId: string | null;
    /**
     * The socket that asked for this run, or `null` for one nobody is watching
     * — a scheduled message fires with no browser attached. The writer's event
     * buffer still records everything, so a client that subscribes later
     * replays the run from its start.
     */
    connection: RealtimeClientConnection | null;
    userId: string | number | null;
  }): ChatRun | null {
    const existing = runs.get(input.appSessionId);
    if (existing && existing.status === 'running') {
      return null;
    }

    const run: ChatRun = {
      appSessionId: input.appSessionId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      status: 'running',
      lastSeq: 0,
      events: [],
      eventSizes: [],
      bufferedBytes: 0,
      writer: null as unknown as ChatSessionWriter,
      startedAt: Date.now(),
      completedAt: null,
    };

    run.writer = new ChatSessionWriter({
      connection: input.connection,
      userId: input.userId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      onProviderSessionId: (providerSessionId) => {
        recordProviderSessionId(run, providerSessionId);
      },
      decorateOutboundEvent: (message) => decorateAndRecordEvent(run, message),
    });

    runs.set(input.appSessionId, run);
    // Everyone following the session sees this run from its first event.
    for (const watcher of sessionWatchers.get(input.appSessionId) ?? []) {
      if (watcher !== input.connection && watcher.readyState === OPEN_READY_STATE) {
        run.writer.updateWebSocket(watcher);
      }
    }
    return run;
  },

  /**
   * Makes `connection` follow exactly `appSessionIds` (replacing what it
   * followed before): every run of those sessions that starts from now on is
   * streamed to it. Called for `chat.subscribe` frames that carry `watch`.
   */
  watchSessions(connection: RealtimeClientConnection, appSessionIds: string[]): void {
    unwatchAll(connection);
    if (appSessionIds.length === 0) {
      return;
    }
    watchedSessionsByConnection.set(connection, new Set(appSessionIds));
    for (const sessionId of appSessionIds) {
      let watchers = sessionWatchers.get(sessionId);
      if (!watchers) {
        watchers = new Set();
        sessionWatchers.set(sessionId, watchers);
      }
      watchers.add(connection);
    }
  },

  /** Drops a closed socket from every session it followed. */
  forgetConnection(connection: RealtimeClientConnection): void {
    unwatchAll(connection);
  },

  /**
   * The open sockets following a session, except `exclude` (usually the one
   * that just sent a message and already shows it).
   */
  listWatchers(appSessionId: string, exclude: RealtimeClientConnection | null = null): RealtimeClientConnection[] {
    return [...(sessionWatchers.get(appSessionId) ?? [])]
      .filter((watcher) => watcher !== exclude && watcher.readyState === OPEN_READY_STATE);
  },

  /**
   * What the replay buffers hold right now, for the memory diagnostics route:
   * runs still registered (running or within retention) and their buffered
   * events and serialized bytes.
   */
  getBufferStats(): { runs: number; runningRuns: number; bufferedEvents: number; bufferedBytes: number; largestRunBytes: number } {
    let runningRuns = 0;
    let bufferedEvents = 0;
    let bufferedBytes = 0;
    let largestRunBytes = 0;
    for (const run of runs.values()) {
      if (run.status === 'running') runningRuns += 1;
      bufferedEvents += run.events.length;
      bufferedBytes += run.bufferedBytes;
      largestRunBytes = Math.max(largestRunBytes, run.bufferedBytes);
    }
    return { runs: runs.size, runningRuns, bufferedEvents, bufferedBytes, largestRunBytes };
  },

  getRun(appSessionId: string): ChatRun | undefined {
    return runs.get(appSessionId);
  },

  isProcessing(appSessionId: string): boolean {
    return runs.get(appSessionId)?.status === 'running';
  },

  listRunningRuns(): Array<{
    sessionId: string;
    provider: LLMProvider;
    startedAt: number;
    lastSeq: number;
  }> {
    return Array.from(runs.values())
      .filter((run) => run.status === 'running')
      .map((run) => ({
        sessionId: run.appSessionId,
        provider: run.provider,
        startedAt: run.startedAt,
        lastSeq: run.lastSeq,
      }));
  },

  /**
   * Adds a websocket connection to a run's live audience.
   *
   * This is the generic replacement for the Claude-only writer reconnect:
   * after a page refresh the new socket subscribes and immediately starts
   * receiving the still-running stream, for every provider.
   *
   * Subscribing does not take the stream away from sockets that were already
   * watching — a session open in two places stays live in both, and the
   * refreshed tab's abandoned socket is dropped when the next event finds it
   * closed. Replay stays per-connection because each client sends its own
   * `lastSeq` with `chat.subscribe`.
   */
  attachConnection(appSessionId: string, connection: RealtimeClientConnection): boolean {
    const run = runs.get(appSessionId);
    if (!run) {
      return false;
    }

    run.writer.updateWebSocket(connection);
    return true;
  },

  /**
   * Returns buffered events with `seq` greater than `afterSeq` for replay.
   *
   * An empty array with `run.lastSeq > afterSeq` not covered by the buffer
   * means the buffer was truncated; the client should refresh over REST.
   */
  replayEvents(appSessionId: string, afterSeq: number): NormalizedMessage[] {
    const run = runs.get(appSessionId);
    if (!run) {
      return [];
    }

    return run.events.filter((event) => typeof event.seq === 'number' && event.seq > afterSeq);
  },

  /**
   * Emits a synthetic terminal `complete` if (and only if) the run is still
   * marked running. Used when a provider runtime throws or resolves without
   * having produced its own terminal event, and by the abort path.
   */
  completeRun(appSessionId: string, opts: { exitCode: number; aborted?: boolean }): void {
    const run = runs.get(appSessionId);
    if (!run || run.status !== 'running') {
      return;
    }

    run.writer.sendComplete(opts);
  },

  /**
   * Safety-net variant of `completeRun` scoped to one specific run: a no-op
   * unless `run` is still the session's current, running run. A runtime
   * promise can resolve after its own `complete` already streamed AND a new
   * run has replaced it in the registry (a queued message sends within
   * milliseconds of the previous turn ending) — the session-keyed
   * `completeRun` would terminate that newer run.
   */
  completeRunIfCurrent(run: ChatRun, opts: { exitCode: number; aborted?: boolean }): void {
    if (runs.get(run.appSessionId) !== run || run.status !== 'running') {
      return;
    }

    run.writer.sendComplete(opts);
  },

  /**
   * Test-only escape hatch: clears every tracked run.
   */
  clearAll(): void {
    runs.clear();
    sessionWatchers.clear();
    watchedSessionsByConnection.clear();
  },
};
