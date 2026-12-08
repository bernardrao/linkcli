import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { WebSocket } from 'ws';

import {
  buildTerminalLaunch,
  handleShellConnection,
  readTerminalAuthMode,
} from '@/modules/websocket/services/shell-websocket.service.js';

/**
 * The Shell tab's Terminal mode: an interactive shell instead of an agent CLI.
 * By default the OS asks for a password first (TERMINAL_AUTH=os); only the
 * server's own setting can turn that off (TERMINAL_AUTH=none).
 */

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: string[];
    send: (data: string) => void;
  };
  socket.readyState = WebSocket.OPEN;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(data);
  return socket;
}

function createFakePty() {
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;
  return {
    onData() {
      return { dispose: () => undefined };
    },
    onExit(listener: (event: { exitCode: number; signal?: number }) => void) {
      exitListener = listener;
      return { dispose: () => undefined };
    },
    exit(exitCode: number) {
      exitListener?.({ exitCode });
    },
    write() {},
    resize() {},
    kill() {},
  };
}

function recorder() {
  const spawned: Array<{ file: string; args: string[]; cwd?: string; pty: ReturnType<typeof createFakePty> }> = [];
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: (file: string, args: string | string[], options?: { cwd?: string }) => {
      const pty = createFakePty();
      spawned.push({ file, args: Array.isArray(args) ? args : [args], cwd: options?.cwd, pty });
      return pty as never;
    },
  };
  return { spawned, dependencies };
}

function withTerminalAuth(value: string | undefined, body: () => void) {
  const previous = process.env.TERMINAL_AUTH;
  if (value === undefined) delete process.env.TERMINAL_AUTH;
  else process.env.TERMINAL_AUTH = value;
  try {
    body();
  } finally {
    if (previous === undefined) delete process.env.TERMINAL_AUTH;
    else process.env.TERMINAL_AUTH = previous;
  }
}

function makeProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-mode-'));
}

const outputText = (socket: ReturnType<typeof createFakeSocket>) => socket.frames
  .map((frame) => JSON.parse(frame) as { type: string; data?: string })
  .filter((frame) => frame.type === 'output')
  .map((frame) => frame.data ?? '')
  .join('');

test('TERMINAL_AUTH is "os" unless it says exactly "none"', () => {
  assert.equal(readTerminalAuthMode({}), 'os');
  assert.equal(readTerminalAuthMode({ TERMINAL_AUTH: 'os' }), 'os');
  assert.equal(readTerminalAuthMode({ TERMINAL_AUTH: ' None ' }), 'none');
  assert.equal(readTerminalAuthMode({ TERMINAL_AUTH: 'off' }), 'os', 'an unknown value keeps the password');
});

test('with "os", root gets login and any other user su to itself; "none" gets a login shell', () => {
  assert.deepEqual(buildTerminalLaunch('os', { platform: 'linux', uid: 0 }), { file: 'login', args: [], authMode: 'os' });
  assert.deepEqual(
    buildTerminalLaunch('os', { platform: 'linux', uid: 1000, username: 'alice' }),
    { file: 'su', args: ['alice'], authMode: 'os' },
  );
  assert.deepEqual(
    buildTerminalLaunch('none', { platform: 'linux', uid: 1000, shell: '/bin/zsh' }),
    { file: '/bin/zsh', args: ['-l'], authMode: 'none' },
  );
  assert.equal(buildTerminalLaunch('os', { platform: 'win32' }).file, 'powershell.exe');
});

test('terminal mode runs what the server chooses in the project, never a command from the client', () => {
  withTerminalAuth(undefined, () => {
    const project = makeProject();
    const { spawned, dependencies } = recorder();
    const socket = createFakeSocket();
    handleShellConnection(socket as never, dependencies);
    socket.emit('message', JSON.stringify({
      type: 'init',
      terminal: true,
      projectPath: project,
      provider: 'plain-shell',
      initialCommand: 'echo sneaky',
      isPlainShell: true,
    }));

    assert.equal(spawned.length, 1);
    const expected = buildTerminalLaunch('os');
    assert.equal(spawned[0].file, expected.file);
    assert.deepEqual(spawned[0].args, expected.args);
    assert.equal(spawned[0].cwd, project);
    assert.ok(!spawned[0].args.join(' ').includes('sneaky'));
    assert.match(outputText(socket), /TERMINAL_AUTH=none/);
  });
});

test('TERMINAL_AUTH=none opens a shell straight away', () => {
  withTerminalAuth('none', () => {
    const { spawned, dependencies } = recorder();
    const socket = createFakeSocket();
    handleShellConnection(socket as never, dependencies);
    socket.emit('message', JSON.stringify({ type: 'init', terminal: true, projectPath: makeProject() }));
    assert.deepEqual(spawned[0].args, ['-l']);
    assert.doesNotMatch(outputText(socket), /Sign in/);
  });
});

test('the terminal and the Claude CLI of a project are separate ptys, each reattached on return', () => {
  withTerminalAuth('none', () => {
    const project = makeProject();
    const { spawned, dependencies } = recorder();
    const init = (fields: Record<string, unknown>) => {
      const socket = createFakeSocket();
      handleShellConnection(socket as never, dependencies);
      socket.emit('message', JSON.stringify({ type: 'init', projectPath: project, ...fields }));
      // No 'close': that arms the 30-minute detached-pty timer; a new init
      // reattaches to a live pty either way.
      return socket;
    };

    init({ terminal: true });
    init({ provider: 'claude', sessionId: 'abc' });
    assert.equal(spawned.length, 2, 'switching to Claude starts its own CLI');

    const back = init({ terminal: true, sessionId: 'another-session' });
    assert.equal(spawned.length, 2, 'the terminal is reattached, whichever session is selected');
    assert.match(outputText(back), /Reconnected to existing session/);
  });
});

test('a failed sign-in ends with the hint for turning the password off', () => {
  withTerminalAuth('os', () => {
    const { spawned, dependencies } = recorder();
    const socket = createFakeSocket();
    handleShellConnection(socket as never, dependencies);
    socket.emit('message', JSON.stringify({ type: 'init', terminal: true, projectPath: makeProject() }));
    socket.frames.length = 0;

    spawned[0].pty.exit(1);
    const text = outputText(socket);
    assert.match(text, /Process exited with code 1/);
    assert.match(text, /TERMINAL_AUTH=none/);
  });
});
