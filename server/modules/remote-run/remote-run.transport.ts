import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';

import type { MailTransport } from '@/modules/remote-run/remote-run.mailbox.js';
import type { RemoteRunner } from '@/shared/types.js';

/**
 * Everything that crosses to a runner goes through ssh or rsync-over-ssh. Shell
 * text for the runner is always sent on stdin to `bash -s`, never placed in the
 * ssh argument list, so a command can contain any characters.
 */

export type ProcessResult = {
  exitCode: number;
  stdout: Buffer;
  stderr: string;
};

export type TransportSettings = {
  /** Folder for known_hosts and ssh control sockets (under the app data dir). */
  stateDir: string;
  /**
   * Private key passed to ssh with -i; null leaves key choice to ssh. A
   * function is asked on every connection (the key may be created later).
   */
  sshKeyPath: string | null | (() => string | null);
};

/** ssh's own "could not connect / connection dropped" exit code. */
export const SSH_CONNECTION_FAILED = 255;
// rsync: 10 socket I/O, 12 protocol stream (usually the ssh link), 30 timeout,
// 35 daemon timeout, 255 from ssh itself.
const RSYNC_CONNECTION_FAILURES = new Set([10, 12, 30, 35, 255]);

/** True when an ssh or rsync exit code means the runner was not reachable. */
export function isConnectionFailure(exitCode: number, tool: 'ssh' | 'rsync'): boolean {
  return tool === 'ssh' ? exitCode === SSH_CONNECTION_FAILED : RSYNC_CONNECTION_FAILURES.has(exitCode);
}

/** Single-quotes a value for bash. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The runner directory a project syncs into: `<root>/<basename>-<hash>`. The
 * hash of the full local path keeps two projects with the same folder name
 * apart, since a sync deletes files the source no longer has.
 */
export function remoteProjectDir(runner: RemoteRunner, localProjectPath: string): string {
  const base = path.basename(localProjectPath).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '') || 'project';
  const hash = createHash('sha256').update(localProjectPath).digest('hex').slice(0, 8);
  const name = `${base.slice(0, 48)}-${hash}`;
  // The sync deletes inside this directory, so it must be strictly <root>/<name>.
  if (name.includes('/') || name === '.' || name === '..') {
    throw new Error(`Refusing unsafe runner directory name "${name}"`);
  }
  return `${runner.root}/${name}`;
}

/** The runner directory holding one job's script, log, pid and exit files. */
export function remoteJobDir(runner: RemoteRunner, jobId: string): string {
  if (!/^[A-Za-z0-9-]+$/.test(jobId)) {
    throw new Error(`Refusing unsafe job id "${jobId}"`);
  }
  return `${runner.root}/.linkcli-jobs/${jobId}`;
}

/** ssh options shared by every connection; ControlMaster reuses one link per runner. */
export function sshOptionArgs(settings: TransportSettings): string[] {
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    // A new runner is trusted on first contact; a changed key is refused.
    '-o', 'StrictHostKeyChecking=accept-new',
    // New keys go to our own file; keys the user already trusts are still honoured.
    '-o', `UserKnownHostsFile=${path.join(settings.stateDir, 'known_hosts')} ~/.ssh/known_hosts`,
  ];
  // %C expands to 40 characters and ssh appends a 17-character temporary
  // suffix; a Unix socket path must stay under ~104 bytes. A data dir too deep
  // for that just goes without connection sharing.
  const controlPath = path.join(settings.stateDir, 'cm-%C');
  if (Buffer.byteLength(controlPath) - 2 + 40 + 17 < 104) {
    args.push('-o', 'ControlMaster=auto', '-o', `ControlPath=${controlPath}`, '-o', 'ControlPersist=120');
  }
  const sshKeyPath = typeof settings.sshKeyPath === 'function' ? settings.sshKeyPath() : settings.sshKeyPath;
  if (sshKeyPath) {
    args.push('-i', sshKeyPath, '-o', 'IdentitiesOnly=yes');
  }
  return args;
}

/** The same options as one string for rsync's `-e`, which honours single quotes. */
export function rsyncShellCommand(settings: TransportSettings): string {
  return ['ssh', ...sshOptionArgs(settings)]
    .map((arg) => (/^[A-Za-z0-9._,=%/:+-]+$/.test(arg) ? arg : `'${arg}'`))
    .join(' ');
}

export type RunProcessOptions = {
  input?: string;
  signal?: AbortSignal;
  /** Stop reading stdout beyond this many bytes (the process is left to finish). */
  maxStdoutBytes?: number;
};

/** Spawns a process without a shell and collects its output. */
export function runProcess(command: string, args: string[], options: RunProcessOptions = {}): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], signal: options.signal });
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (options.maxStdoutBytes !== undefined && stdoutBytes >= options.maxStdoutBytes) return;
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 16_384) stderr += chunk.toString('utf8');
    });
    let settled = false;
    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      resolve({ exitCode, stdout: Buffer.concat(stdoutChunks), stderr: stderr.trim() });
    };
    child.on('error', (error) => {
      stderr += String(error.message);
      finish(error.name === 'AbortError' ? 130 : 127);
    });
    child.on('close', (code, signal) => finish(code ?? (signal ? 128 : 1)));
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
  });
}

/** The parts of the transport the job service uses; replaced by a fake in tests. */
export type RunnerTransport = {
  /** Runs a bash script on the runner (sent on stdin). */
  runScript(runner: RemoteRunner, script: string, options?: RunProcessOptions): Promise<ProcessResult>;
  /** Mirrors a local folder into a runner folder. */
  /**
   * Mirrors `localDir` into `remoteDir`. With `compareContent` files are
   * compared by checksum and modification times are not copied: for a commit
   * export, whose files all carry the export time, so unchanged files keep
   * their runner timestamps and an incremental build stays incremental.
   */
  syncProject(
    runner: RemoteRunner,
    localDir: string,
    remoteDir: string,
    filterRules: string[],
    signal?: AbortSignal,
    options?: { compareContent?: boolean },
  ): Promise<ProcessResult>;
};

/** The real transport: the system ssh and rsync. Also does the mailbox's copying (remote-run.mailbox.ts). */
export function createSshTransport(settings: TransportSettings): RunnerTransport & MailTransport {
  return {
    // -r without -l: symbolic links are skipped, never copied (the mailbox refuses them anyway).
    pullDir(runner, remoteDir, localDir, signal) {
      return runProcess('rsync', [
        '-rt', '--partial', '-e', rsyncShellCommand(settings),
        '--', `${runner.destination}:${remoteDir.replace(/\/+$/, '')}/`, `${localDir.replace(/\/+$/, '')}/`,
      ], { signal });
    },
    pushDir(runner, localDir, remoteDir, signal) {
      return runProcess('rsync', [
        '-rt', '--partial', '-e', rsyncShellCommand(settings),
        '--', `${localDir.replace(/\/+$/, '')}/`, `${runner.destination}:${remoteDir.replace(/\/+$/, '')}/`,
      ], { signal });
    },
    runScript(runner, script, options) {
      return runProcess('ssh', [...sshOptionArgs(settings), '--', runner.destination, 'bash -s'], { ...options, input: script });
    },
    syncProject(runner, localDir, remoteDir, filterRules, signal, options) {
      const args = [
        ...(options?.compareContent ? ['-rlpzc'] : ['-rlptz']), '--delete', '--partial',
        // Excluded paths are never deleted on the runner (no --delete-excluded),
        // so its own build output and installed dependencies survive a sync.
        ...filterRules.flatMap((rule) => ['--filter', rule]),
        '-e', rsyncShellCommand(settings),
        '--', `${localDir.replace(/\/+$/, '')}/`, `${runner.destination}:${remoteDir}/`,
      ];
      return runProcess('rsync', args, { signal });
    },
  };
}
