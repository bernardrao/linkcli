import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * One session, two windows: the web page and the terminal chat client both
 * talk to the server's run instead of running an agent of their own. A window
 * that subscribed with `watch: true` while the session was idle must still see
 * a turn the other window starts — its prompt, its stream and its end — and
 * the window that sent the turn must not get its own prompt back.
 */

const SESSION_ID = 'shared-session';
type AnyRecord = Record<string, any>;

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: AnyRecord[];
    send: (data: string) => void;
  };
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(JSON.parse(data) as AnyRecord);
  return socket;
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 30); });

async function withSharedSession(
  runTest: (context: {
    connect: () => ReturnType<typeof createFakeSocket>;
    runs: Array<{ command: string; options: AnyRecord }>;
  }) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-shared-session-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  const runs: Array<{ command: string; options: AnyRecord }> = [];
  const dependencies = {
    runtime: {
      hasRuntime: () => true,
      hasBackgroundWork: () => false,
      getPendingApprovalsForSession: () => [],
      run: async (_provider: string, command: string, options: AnyRecord, writer: AnyRecord) => {
        runs.push({ command, options });
        writer.send({ kind: 'text', role: 'assistant', content: `echo: ${command}`, provider: 'claude', sessionId: SESSION_ID });
        writer.send({ kind: 'complete', provider: 'claude', sessionId: SESSION_ID, exitCode: 0 });
      },
    } as never,
  };
  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory);
    const connect = () => {
      const socket = createFakeSocket();
      handleChatConnection(socket as never, { user: { id: 1 } } as never, dependencies);
      return socket;
    };
    await runTest({ connect, runs });
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

const subscribe = (socket: ReturnType<typeof createFakeSocket>, watch: boolean) => {
  socket.emit('message', JSON.stringify({
    type: 'chat.subscribe',
    sessions: [{ sessionId: SESSION_ID, lastSeq: 0, ...(watch ? { watch: true } : {}) }],
  }));
};

test('a watching page sees a turn the terminal starts, from its prompt to its end', async () => {
  await withSharedSession(async ({ connect }) => {
    const page = connect();
    const terminal = connect();
    subscribe(page, true);
    subscribe(terminal, true);
    await settle();
    page.frames.length = 0;
    terminal.frames.length = 0;

    terminal.emit('message', JSON.stringify({ type: 'chat.send', sessionId: SESSION_ID, content: 'hello', useSessionSettings: true, options: {} }));
    await settle();

    const kinds = page.frames.map((frame) => frame.kind);
    assert.equal(page.frames[0]?.kind, 'chat_subscribed');
    assert.equal(page.frames[0]?.isProcessing, true, 'the page shows the turn as running');
    const prompt = page.frames.find((frame) => frame.kind === 'text' && frame.role === 'user');
    assert.equal(prompt?.content, 'hello');
    assert.ok(String(prompt?.id).startsWith('local_'), 'retired against the persisted turn like an optimistic echo');
    assert.ok(kinds.includes('complete'));
    assert.ok(page.frames.some((frame) => frame.kind === 'text' && frame.content === 'echo: hello'));

    // The sender streams the run but is not told what it just sent.
    assert.ok(terminal.frames.some((frame) => frame.kind === 'complete'));
    assert.ok(!terminal.frames.some((frame) => frame.kind === 'text' && frame.role === 'user'));
  });
});

test('a page that subscribed without watch is not pulled into later turns', async () => {
  await withSharedSession(async ({ connect }) => {
    const page = connect();
    const terminal = connect();
    subscribe(page, false);
    await settle();
    page.frames.length = 0;

    terminal.emit('message', JSON.stringify({ type: 'chat.send', sessionId: SESSION_ID, content: 'hello', options: {} }));
    await settle();

    assert.deepEqual(page.frames, []);
  });
});

test('a closed socket stops following the session', async () => {
  await withSharedSession(async ({ connect }) => {
    const page = connect();
    subscribe(page, true);
    await settle();
    page.emit('close');
    assert.deepEqual(chatRunRegistry.listWatchers(SESSION_ID), []);
  });
});

test('useSessionSettings runs the turn with what the session last ran with', async () => {
  await withSharedSession(async ({ connect, runs }) => {
    sessionsDb.setSessionModel(SESSION_ID, 'opus');
    const terminal = connect();
    terminal.emit('message', JSON.stringify({ type: 'chat.send', sessionId: SESSION_ID, content: 'hi', useSessionSettings: true, options: {} }));
    await settle();
    assert.equal(runs[0]?.options.model, 'opus');

    const page = connect();
    page.emit('message', JSON.stringify({ type: 'chat.send', sessionId: SESSION_ID, content: 'hi', options: { model: 'sonnet' } }));
    await settle();
    assert.equal(runs[1]?.options.model, 'sonnet', 'a composer that names its model keeps it');
  });
});
