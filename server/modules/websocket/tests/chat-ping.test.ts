import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

type Frame = Record<string, unknown>;

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: Frame[];
    send: (data: string) => void;
  };
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(JSON.parse(data) as Frame);
  return socket;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('chat.ping is answered with a pong, not a protocol error', { timeout: 5000 }, async () => {
  const socket = createFakeSocket();
  handleChatConnection(socket as never, { user: { id: 1 } } as never, { runtime: {} as never });
  try {
    socket.frames.length = 0;
    socket.emit('message', JSON.stringify({ type: 'chat.ping' }));
    await settle();

    assert.equal(socket.frames.length, 1);
    assert.equal(socket.frames[0].kind, 'pong');
    assert.equal(typeof socket.frames[0].timestamp, 'string');
  } finally {
    socket.emit('close');
    connectedClients.delete(socket as never);
  }
});
