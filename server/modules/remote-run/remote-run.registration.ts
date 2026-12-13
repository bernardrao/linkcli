import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseRunnerEntry, type RemoteRunConfig } from '@/modules/remote-run/remote-run.config.js';
import { runProcess, type ProcessResult } from '@/modules/remote-run/remote-run.transport.js';
import type { RemoteRunner } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

/**
 * Runners added from the settings page, next to the ones in the environment
 * (LINKCLI_RUNNERS). A runner's install script (scripts/runner/install-*.sh)
 * prints a registration line,
 *
 *   linkcli-runner:<base64 of {"v":1,"name","role","user","host","root","hostKey"}>
 *
 * which the page posts here. Accepting it
 *   - checks every field with the same rules as LINKCLI_RUNNERS,
 *   - pins the runner's ssh host key in <stateDir>/known_hosts (so the first
 *     connection is not trust-on-first-use), and
 *   - stores the runner in <stateDir>/runners.json and swaps the job service's
 *     runner list, so no restart and no root on the server are needed.
 *
 * The server's own key: LINKCLI_RUNNER_SSH_KEY when set, else
 * <stateDir>/runner_ed25519, created by the service user on first request
 * (the same file linkcli-runner-kit creates).
 */

export const REGISTRATION_PREFIX = 'linkcli-runner:';
const SERVER_KEY_NAME = 'runner_ed25519';
const RUNNERS_FILE_NAME = 'runners.json';
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const USER_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
const HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HOST_KEY_PATTERN = /^(ssh-ed25519|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|ssh-rsa) ([A-Za-z0-9+/]+={0,2})$/;
const MAXIMUM_REGISTRATION_LENGTH = 8192;

export type RegisteredRunner = RemoteRunner & {
  /** The runner's ssh host key, `type base64`, pinned in known_hosts. */
  hostKey: string;
  registeredAt: string;
};

export type ServerKey = {
  publicKey: string;
  keyPath: string;
  /** True when LINKCLI_RUNNER_SSH_KEY chose the key. */
  fromEnvironment: boolean;
};

type RunProcess = (command: string, args: string[]) => Promise<ProcessResult>;

export type RunnerRegistrationDependencies = {
  /** <appDataDir>/remote-run: known_hosts, runners.json and the default key live here. */
  stateDir: string;
  /** The runners and key settings read from the environment. */
  envConfig: RemoteRunConfig;
  now?: () => Date;
  runProcess?: RunProcess;
};

function invalid(message: string): AppError {
  return new AppError(message, { code: 'INVALID_RUNNER_REGISTRATION', statusCode: 400 });
}

/** A host key line is `type base64` whose blob itself starts with that type. */
export function isValidHostKey(hostKey: string): boolean {
  const match = HOST_KEY_PATTERN.exec(hostKey);
  if (!match) return false;
  const blob = Buffer.from(match[2], 'base64');
  if (blob.length < 4) return false;
  const typeLength = blob.readUInt32BE(0);
  return typeLength === match[1].length && blob.subarray(4, 4 + typeLength).toString('latin1') === match[1];
}

/**
 * Turns pasted or uploaded registration text into a runner (not yet stored).
 * `hostOverride` replaces the address the runner guessed for itself.
 */
export function decodeRegistration(text: string, hostOverride?: string): Omit<RegisteredRunner, 'registeredAt'> {
  if (text.length > MAXIMUM_REGISTRATION_LENGTH) throw invalid('The registration is too long');
  // Terminals may wrap or re-flow the long line on copy; whitespace carries nothing.
  const compact = text.replace(/\s+/g, '');
  const prefixAt = compact.indexOf(REGISTRATION_PREFIX);
  if (prefixAt < 0) throw invalid(`Not a runner registration (it starts with "${REGISTRATION_PREFIX}")`);
  const encoded = compact.slice(prefixAt + REGISTRATION_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw invalid('The registration is damaged (not base64); copy it again');

  let data: unknown;
  try {
    data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  } catch {
    throw invalid('The registration is damaged (not JSON); copy it again');
  }
  if (typeof data !== 'object' || data === null) throw invalid('The registration is damaged');
  const fields = data as Record<string, unknown>;
  if (fields.v !== 1) throw invalid('Unsupported registration version; update LinkCli or the runner scripts');
  const read = (key: string) => (typeof fields[key] === 'string' ? (fields[key] as string).trim() : '');

  const name = read('name');
  const roleText = read('role');
  const user = read('user');
  const host = hostOverride?.trim() || read('host');
  const root = read('root');
  const hostKey = read('hostKey');

  if (!NAME_PATTERN.test(name)) throw invalid(`Invalid runner name "${name}"`);
  if (!USER_PATTERN.test(user)) throw invalid(`Invalid runner user "${user}"`);
  if (!HOST_PATTERN.test(host)) throw invalid(`Invalid address "${host}" (an IP address or host name)`);
  if (!roleText) throw invalid('The registration names no role');
  const parsed = parseRunnerEntry(`${name}:${roleText}=${user}@${host}:${root}`);
  if (typeof parsed === 'string') throw invalid(parsed);
  if (!isValidHostKey(hostKey)) throw invalid('The runner host key is not a valid ssh public key');
  return { ...parsed, hostKey };
}

function readStoredRunners(file: string): RegisteredRunner[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as { runners?: unknown };
    if (!Array.isArray(parsed.runners)) return [];
    const runners: RegisteredRunner[] = [];
    for (const entry of parsed.runners as Record<string, unknown>[]) {
      // Re-checked on every load: the file is ours, but a hand edit must not slip past the rules.
      const runner = parseRunnerEntry(`${entry.name}:${entry.role}=${entry.destination}:${entry.root}`);
      if (typeof runner === 'string' || typeof entry.hostKey !== 'string' || !isValidHostKey(entry.hostKey)) continue;
      runners.push({ ...runner, hostKey: entry.hostKey, registeredAt: String(entry.registeredAt ?? '') });
    }
    return runners;
  } catch {
    return [];
  }
}

function writeFileAtomic(file: string, content: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, content, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function hostOf(destination: string): string {
  return destination.slice(destination.indexOf('@') + 1);
}

/**
 * Builds the registration store. Remote Run's module composition creates the
 * production instance; tests create their own over a temporary folder.
 */
export function createRunnerRegistration(dependencies: RunnerRegistrationDependencies) {
  const { stateDir, envConfig } = dependencies;
  const now = dependencies.now ?? (() => new Date());
  const run: RunProcess = dependencies.runProcess ?? ((command, args) => runProcess(command, args));
  const runnersFile = path.join(stateDir, RUNNERS_FILE_NAME);
  const knownHostsFile = path.join(stateDir, 'known_hosts');
  const defaultKeyPath = path.join(stateDir, SERVER_KEY_NAME);
  const listeners = new Set<(merged: Pick<RemoteRunConfig, 'runners' | 'defaultRunner'>) => void>();
  let registered = readStoredRunners(runnersFile).filter(
    (runner) => !envConfig.runners.some((envRunner) => envRunner.name === runner.name),
  );
  // One change at a time: each rewrites runners.json and known_hosts.
  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation, operation);
    queue = result.catch(() => undefined);
    return result;
  };

  const merged = () => {
    const runners: RemoteRunner[] = [
      ...envConfig.runners,
      ...registered.map(({ name, role, destination, root }) => ({ name, role, destination, root })),
    ];
    const requestedDefault = envConfig.defaultRunner;
    const defaultRunner = requestedDefault && runners.some((runner) => runner.name === requestedDefault)
      ? requestedDefault
      : runners[0]?.name ?? null;
    return { runners, defaultRunner };
  };

  const ensureStateDir = () => fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  async function pinHostKey(host: string, hostKey: string): Promise<void> {
    ensureStateDir();
    if (fs.existsSync(knownHostsFile)) {
      // ssh-keygen -R also finds hashed entries a plain text filter would miss.
      const removed = await run('ssh-keygen', ['-R', host, '-f', knownHostsFile]);
      if (removed.exitCode !== 0) throw new AppError(`Could not update known_hosts: ${removed.stderr}`, { statusCode: 500 });
      fs.rmSync(`${knownHostsFile}.old`, { force: true });
    }
    fs.appendFileSync(knownHostsFile, `${host} ${hostKey}\n`, { mode: 0o600 });
  }

  function save(): void {
    ensureStateDir();
    writeFileAtomic(runnersFile, `${JSON.stringify({ runners: registered }, null, 2)}\n`);
    const next = merged();
    for (const listener of listeners) listener(next);
  }

  return {
    /** Environment runners plus page-added ones, and the default among them. */
    merged,

    /** Called whenever the merged list changes (the module swaps the job service's list). */
    onChange(listener: (next: Pick<RemoteRunConfig, 'runners' | 'defaultRunner'>) => void): void {
      listeners.add(listener);
    },

    /** Runners added from the page (the only ones the page may remove). */
    listRegistered(): RegisteredRunner[] {
      return registered;
    },

    /** The key ssh should use now: the configured one, else the default once it exists. */
    sshKeyPath(): string | null {
      if (envConfig.sshKeyPath) return envConfig.sshKeyPath;
      return fs.existsSync(defaultKeyPath) ? defaultKeyPath : null;
    },

    /** The server's public key for runners' authorized_keys, creating the default key if needed. */
    async serverKey(): Promise<ServerKey> {
      const fromEnvironment = Boolean(envConfig.sshKeyPath);
      const keyPath = envConfig.sshKeyPath ?? defaultKeyPath;
      if (!fromEnvironment && !fs.existsSync(keyPath)) {
        await serialize(async () => {
          if (fs.existsSync(keyPath)) return;
          ensureStateDir();
          const created = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', `linkcli@${os.hostname()}`, '-f', keyPath]);
          if (created.exitCode !== 0) throw new AppError(`Could not create the runner key: ${created.stderr}`, { statusCode: 500 });
        });
      }
      let publicKey: string;
      try {
        publicKey = fs.readFileSync(`${keyPath}.pub`, 'utf8').trim();
      } catch {
        throw new AppError(
          `LINKCLI_RUNNER_SSH_KEY is ${keyPath}, but the service cannot read ${keyPath}.pub`,
          { code: 'RUNNER_KEY_UNREADABLE', statusCode: 500 },
        );
      }
      return { publicKey, keyPath, fromEnvironment };
    },

    /**
     * Checks a registration and, unless `dryRun`, stores it (replacing an
     * earlier page-added runner of the same name) and pins its host key.
     */
    async register(text: string, options: { host?: string; dryRun?: boolean } = {}): Promise<RegisteredRunner> {
      const runner: RegisteredRunner = { ...decodeRegistration(text, options.host), registeredAt: now().toISOString() };
      if (envConfig.runners.some((envRunner) => envRunner.name === runner.name)) {
        throw new AppError(
          `"${runner.name}" is already set in LINKCLI_RUNNERS on the server; pick another name (--name) or remove it there`,
          { code: 'RUNNER_NAME_TAKEN', statusCode: 409 },
        );
      }
      if (options.dryRun) return runner;
      return serialize(async () => {
        await pinHostKey(hostOf(runner.destination), runner.hostKey);
        registered = [...registered.filter((entry) => entry.name !== runner.name), runner];
        save();
        return runner;
      });
    },

    /** Removes a page-added runner; false when there is none by that name. */
    remove(name: string): Promise<boolean> {
      return serialize(async () => {
        if (!registered.some((entry) => entry.name === name)) return false;
        registered = registered.filter((entry) => entry.name !== name);
        save();
        return true;
      });
    },
  };
}

export type RunnerRegistration = ReturnType<typeof createRunnerRegistration>;
