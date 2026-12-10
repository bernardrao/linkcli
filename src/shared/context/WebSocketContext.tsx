import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { useAuth } from '@/modules/auth';
import { IS_PLATFORM, withBasePath } from '@/shared/utils';
import { expireAuthSession, isAuthTokenExpired } from '@/shared/authToken';
import type { ServerEvent } from '@/shared/types';


type ServerEventListener = (event: ServerEvent) => void;

// Liveness probing. A socket whose network path died (phone locked, Wi-Fi
// switched, laptop asleep, a proxy or NAT dropping idle connections) usually
// still reads as open in the browser and never fires `close`, so the page
// would stop updating until reloaded. The page therefore pings on its own and
// treats a socket that stays silent after a ping as dead.
const HEARTBEAT_INTERVAL_MS = 25_000;
// How long a ping may go unanswered; any frame counts as an answer.
const PROBE_TIMEOUT_MS = 10_000;
// After the page comes back (shown again, back online), answer faster than a
// regular heartbeat would, since that is exactly when the socket is likely dead.
const RESUME_PROBE_TIMEOUT_MS = 5_000;
// A handshake that has not completed by then is abandoned and retried.
const CONNECT_TIMEOUT_MS = 15_000;
const RECONNECT_DELAY_MS = 3_000;

/**
 * Where the chat socket stands. `connecting` covers a handshake the provider
 * started on purpose (after sign-in, or with a refreshed token) and the time
 * signed out; `disconnected` a socket that closed on its own (it dropped, or an
 * attempt failed) until a reconnect opens again.
 */
type ConnectionStatus = 'connecting' | 'connected' | 'disconnected';

type WebSocketContextType = {
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  /**
   * Subscribes to every websocket frame. Returns an unsubscribe function.
   *
   * This is the primary consumption API: events are dispatched synchronously
   * to every listener, so rapid back-to-back frames cannot be coalesced or
   * dropped. Frames are deliberately not copied into React state; each
   * listener updates only the state owned by the feature that handles it.
   */
  subscribe: (listener: ServerEventListener) => () => void;
  isConnected: boolean;
  /**
   * Lets the UI tell a lost connection (`disconnected`, reconnecting every few
   * seconds) apart from the first handshake (`connecting`), so it can show the
   * former without flashing on every page load. A socket the provider replaces
   * on purpose, such as on a token refresh, reports `connecting` until the new
   * one opens, never `disconnected`.
   */
  connectionStatus: ConnectionStatus;
};

const WebSocketContext = createContext<WebSocketContextType | null>(null);

export const useWebSocket = () => {
  const context = useContext(WebSocketContext);
  if (!context) {
    throw new Error('useWebSocket must be used within a WebSocketProvider');
  }
  return context;
};

const buildWebSocketUrl = (token: string | null) => {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (IS_PLATFORM) return `${protocol}//${window.location.host}${withBasePath('/ws')}`; // Platform mode: Use same domain as the page (goes through proxy)
  if (!token) return null;
  if (isAuthTokenExpired(token)) {
    expireAuthSession();
    return null;
  }
  return `${protocol}//${window.location.host}${withBasePath('/ws')}?token=${encodeURIComponent(token)}`; // OSS mode: Use same host:port that served the page
};

const useWebSocketProviderState = (): WebSocketContextType => {
  const wsRef = useRef<WebSocket | null>(null);
  const unmountedRef = useRef(false); // Track if component is unmounted
  const hasConnectedRef = useRef(false); // Track if we've ever connected (to detect reconnects)
  /**
   * Listener registry for the subscribe API. A ref (not state) because the
   * set must be readable synchronously inside `onmessage` and never trigger
   * re-renders of the provider tree.
   */
  const listenersRef = useRef(new Set<ServerEventListener>());
  // Drives `isConnected` and the workspace header's "Reconnecting" indicator.
  // Three values rather than a boolean: a first handshake still in flight must
  // not read as a lost connection, or every page load would flash the indicator.
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');
  const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  // Frames received so far; a probe passes if this moves after its ping was
  // sent. A count rather than a time, so a frame in the same millisecond counts.
  const framesReceivedRef = useRef(0);
  const heartbeatTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const probeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const connectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Set by `connect` for the socket it opened: checks that socket now (or
  // reconnects at once if there is none). Called when the page is shown again
  // or the network comes back.
  const checkConnectionNowRef = useRef<() => void>(() => {});
  const { isLoading: isAuthLoading, token, user } = useAuth();

  const stopLivenessTimers = useCallback(() => {
    for (const ref of [probeTimeoutRef, connectTimeoutRef]) {
      if (ref.current) clearTimeout(ref.current);
      ref.current = null;
    }
    if (heartbeatTimerRef.current) clearInterval(heartbeatTimerRef.current);
    heartbeatTimerRef.current = null;
  }, []);

  const dispatch = useCallback((event: ServerEvent) => {
    for (const listener of listenersRef.current) {
      try {
        listener(event);
      } catch (error) {
        console.error('WebSocket listener error:', error);
      }
    }
  }, []);

  // Named function expression so the reconnect timer below can call itself
  // without reading the `connect` binding while it is still initializing.
  const connect = useCallback(function connect() {
    if (unmountedRef.current) return; // Prevent connection if unmounted
    if (!IS_PLATFORM && (isAuthLoading || !user)) return;
    try {
      // Construct WebSocket URL
      const wsUrl = buildWebSocketUrl(token);

      if (!wsUrl) return console.warn('No authentication token found for WebSocket connection');

      const websocket = new WebSocket(wsUrl);
      // Store connecting sockets too, so a token refresh can close them before
      // their handshake completes with stale credentials.
      wsRef.current = websocket;

      // Gives up on this socket, whether it closed by itself or went silent,
      // and schedules the next attempt. The `websocket_reconnected` event of
      // that attempt then lets every feature catch up on what it missed.
      const dropSocket = (reconnectDelayMs: number) => {
        if (wsRef.current !== websocket) return;
        websocket.onopen = null;
        websocket.onmessage = null;
        websocket.onclose = null;
        websocket.onerror = null;
        try {
          websocket.close();
        } catch {
          // Already closing; nothing else to release.
        }
        wsRef.current = null;
        stopLivenessTimers();
        setConnectionStatus('disconnected');
        if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = setTimeout(() => {
          reconnectTimeoutRef.current = null;
          if (unmountedRef.current) return; // Prevent reconnection if unmounted
          connect();
        }, reconnectDelayMs);
      };

      // Pings and expects any frame back within `timeoutMs`. A newer probe
      // replaces an older one, so a probe made after a long freeze judges the
      // socket by fresh evidence rather than by a ping sent before it.
      const probe = (timeoutMs: number) => {
        if (wsRef.current !== websocket || websocket.readyState !== WebSocket.OPEN) return;
        const framesAtPing = framesReceivedRef.current;
        try {
          websocket.send(JSON.stringify({ type: 'chat.ping' }));
        } catch {
          dropSocket(0);
          return;
        }
        if (probeTimeoutRef.current) clearTimeout(probeTimeoutRef.current);
        probeTimeoutRef.current = setTimeout(() => {
          probeTimeoutRef.current = null;
          if (framesReceivedRef.current === framesAtPing) {
            console.warn('WebSocket went silent; reconnecting');
            dropSocket(0);
          }
        }, timeoutMs);
      };

      checkConnectionNowRef.current = () => {
        if (wsRef.current === websocket && websocket.readyState === WebSocket.OPEN) {
          probe(RESUME_PROBE_TIMEOUT_MS);
        }
      };

      connectTimeoutRef.current = setTimeout(() => {
        connectTimeoutRef.current = null;
        if (websocket.readyState === WebSocket.CONNECTING) {
          dropSocket(0);
        }
      }, CONNECT_TIMEOUT_MS);

      websocket.onopen = () => {
        if (connectTimeoutRef.current) clearTimeout(connectTimeoutRef.current);
        connectTimeoutRef.current = null;
        if (heartbeatTimerRef.current) clearInterval(heartbeatTimerRef.current);
        heartbeatTimerRef.current = setInterval(() => probe(PROBE_TIMEOUT_MS), HEARTBEAT_INTERVAL_MS);
        setConnectionStatus('connected');
        if (hasConnectedRef.current) {
          // This is a reconnect — signal so components can catch up on missed messages
          dispatch({ kind: 'websocket_reconnected', timestamp: Date.now() });
        }
        hasConnectedRef.current = true;
      };

      websocket.onmessage = (event) => {
        framesReceivedRef.current += 1;
        try {
          const data = JSON.parse(event.data) as ServerEvent;
          // A heartbeat answer has done its job by arriving.
          if (data.kind === 'pong') return;
          dispatch(data);
        } catch (error) {
          console.error('Error parsing WebSocket message:', error);
        }
      };

      websocket.onclose = () => {
        // Also reached when the very first attempt fails, which is a lost
        // connection too. The effect cleanup detaches this handler before
        // closing a socket on purpose, so a token refresh never gets here.
        dropSocket(RECONNECT_DELAY_MS);
      };

      websocket.onerror = (error) => {
        console.error('WebSocket error:', error);
      };

    } catch (error) {
      console.error('Error creating WebSocket connection:', error);
    }
  }, [dispatch, isAuthLoading, stopLivenessTimers, token, user]); // reconnect with current authentication state

  // Declared after `connect` so the effect body does not reference it before
  // initialization. `connect` is memoized on [dispatch, isAuthLoading, token,
  // user] and `dispatch` is stable, so depending on it reconnects on exactly
  // the same transitions as the previous [isAuthLoading, token, user] list.
  useEffect(() => {
    // The cleanup below sets unmountedRef = true. Without this reset, every
    // re-run of the effect (e.g. on token refresh) would short-circuit connect()
    // at its unmounted guard and leave the socket permanently disconnected.
    unmountedRef.current = false;
    if (!IS_PLATFORM && (isAuthLoading || !user)) {
      return undefined;
    }
    connect();

    return () => {
      unmountedRef.current = true;
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }
      stopLivenessTimers();
      checkConnectionNowRef.current = () => {};
      const activeSocket = wsRef.current;
      if (activeSocket) {
        // Prevent the intentionally closed, old-token socket from scheduling
        // a reconnect after the refreshed-token effect has already started.
        activeSocket.onopen = null;
        activeSocket.onmessage = null;
        activeSocket.onclose = null;
        activeSocket.onerror = null;
        activeSocket.close();
        wsRef.current = null;
      }
      // What comes next is a socket with a refreshed token, or none after a
      // sign-out or session expiry. Either way it starts from a fresh
      // handshake: the socket closed here is no longer live, and a drop seen
      // before must not show as "Reconnecting" after the next sign-in.
      setConnectionStatus('connecting');
    };
  }, [connect, isAuthLoading, stopLivenessTimers, user]); // reconnect after authentication or token refresh

  // Background tabs get their timers throttled and phones freeze them, so the
  // heartbeat alone can take minutes to notice a dead socket after the page
  // comes back. Check right away instead: probe a socket that looks open, and
  // skip the remaining wait when a reconnect is already scheduled.
  useEffect(() => {
    if (!IS_PLATFORM && (isAuthLoading || !user)) {
      return undefined;
    }

    const checkNow = () => {
      if (document.visibilityState === 'hidden' || unmountedRef.current) return;
      if (wsRef.current) {
        checkConnectionNowRef.current();
      } else if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
        connect();
      }
    };

    document.addEventListener('visibilitychange', checkNow);
    window.addEventListener('online', checkNow);
    // A page restored from the back/forward cache fires neither of the above.
    window.addEventListener('pageshow', checkNow);
    return () => {
      document.removeEventListener('visibilitychange', checkNow);
      window.removeEventListener('online', checkNow);
      window.removeEventListener('pageshow', checkNow);
    };
  }, [connect, isAuthLoading, user]);

  const sendMessage = useCallback((message: unknown) => {
    const socket = wsRef.current;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    } else {
      console.warn('WebSocket not connected');
    }
  }, []);

  const subscribe = useCallback((listener: ServerEventListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const value: WebSocketContextType = useMemo(() =>
  ({
    ws: wsRef.current,
    sendMessage,
    subscribe,
    isConnected: connectionStatus === 'connected',
    connectionStatus,
  }), [sendMessage, subscribe, connectionStatus]);

  return value;
};

/** Mounted once by App; owns the single chat websocket that the chat, project-workspace and task-master modules subscribe to. */
export const WebSocketProvider = ({ children }: { children: React.ReactNode }) => {
  const webSocketData = useWebSocketProviderState();

  return (
    <WebSocketContext.Provider value={webSocketData}>
      {children}
    </WebSocketContext.Provider>
  );
};

export default WebSocketContext;
