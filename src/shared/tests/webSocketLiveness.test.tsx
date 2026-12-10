import assert from 'node:assert/strict';

import { act, cleanup, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { ServerEvent } from '@/shared/types';

/**
 * A socket whose network path died (phone locked, Wi-Fi switched, laptop
 * asleep, an idle proxy timeout) often stays "open" in the browser and never
 * fires `close`, so the page silently stopped updating until it was reloaded.
 * The provider now pings on its own, treats a socket that stays silent after a
 * ping as dead, reconnects, and checks straight away when the page comes back.
 */

const AUTH = vi.hoisted(() => {
  const user = { id: 1 };
  return { current: { user, token: 'token-1', isLoading: false } };
});

vi.mock('@/modules/auth', () => ({
  useAuth: () => AUTH.current,
}));

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  // A dead network path never delivers `close` to the page, so closing here
  // only flips the state; the provider must not wait for the event.
  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }

  serverOpens() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  serverSends(frame: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  pings() {
    return this.sent.filter((frame) => frame.type === 'chat.ping').length;
  }
}

const { WebSocketProvider, useWebSocket } = await import('@/shared/context/WebSocketContext');

let events: ServerEvent[] = [];
let status = '';

function Recorder() {
  const { subscribe, connectionStatus } = useWebSocket();
  status = connectionStatus;
  useEffect(() => subscribe((event) => { events.push(event); }), [subscribe]);
  return null;
}

const renderProvider = () => render(<WebSocketProvider><Recorder /></WebSocketProvider>);
const socket = (index: number) => FakeWebSocket.instances[index] as FakeWebSocket;
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  events = [];
  status = '';
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
});

afterEach(() => {
  // Unmount first, so a provider left from this test cannot open sockets in the next.
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a socket that goes silent is replaced, and the page is told to catch up', () => {
  renderProvider();
  act(() => socket(0).serverOpens());

  advance(25_000);
  assert.equal(socket(0).pings(), 1, 'a heartbeat ping was sent');

  // No answer at all: the network path is gone, though the socket looks open.
  advance(10_000);
  assert.equal(status, 'disconnected');
  assert.equal(socket(0).readyState, FakeWebSocket.CLOSED);

  advance(1);
  assert.equal(FakeWebSocket.instances.length, 2, 'a new socket is opened at once');
  act(() => socket(1).serverOpens());
  assert.equal(status, 'connected');
  assert.ok(events.some((event) => event.kind === 'websocket_reconnected'));
});

test('a socket that answers keeps running, and pongs are not passed on', () => {
  renderProvider();
  act(() => socket(0).serverOpens());

  // Each heartbeat is answered before the next one is due.
  for (let round = 0; round < 3; round += 1) {
    advance(25_000);
    act(() => socket(0).serverSends({ kind: 'pong' }));
  }
  advance(10_000);
  assert.equal(socket(0).pings(), 3);

  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(status, 'connected');
  assert.ok(!events.some((event) => event.kind === 'pong'));
});

test('any frame counts as an answer to a ping', () => {
  renderProvider();
  act(() => socket(0).serverOpens());

  advance(25_000);
  act(() => socket(0).serverSends({ kind: 'session_upserted', sessionId: 's1' }));
  advance(10_000);

  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(status, 'connected');
});

test('coming back to the page probes the socket straight away', () => {
  renderProvider();
  act(() => socket(0).serverOpens());

  setVisibility('hidden');
  assert.equal(socket(0).pings(), 0, 'nothing is checked while hidden');

  setVisibility('visible');
  assert.equal(socket(0).pings(), 1, 'shown again: probed without waiting for the heartbeat');

  advance(5_000);
  assert.equal(status, 'disconnected', 'no answer within the short resume timeout');
  advance(1);
  assert.equal(FakeWebSocket.instances.length, 2);
});

test('coming back while a reconnect is pending skips the rest of the wait', () => {
  renderProvider();
  act(() => socket(0).serverOpens());
  act(() => {
    socket(0).readyState = FakeWebSocket.CLOSED;
    socket(0).onclose?.();
  });
  assert.equal(status, 'disconnected');
  assert.equal(FakeWebSocket.instances.length, 1, 'the retry waits a few seconds');

  act(() => { window.dispatchEvent(new Event('online')); });
  assert.equal(FakeWebSocket.instances.length, 2, 'back online: retried at once');
});

test('a handshake that never completes is abandoned and retried', () => {
  renderProvider();
  advance(15_000);
  assert.equal(status, 'disconnected');
  advance(1);
  assert.equal(FakeWebSocket.instances.length, 2);
});
