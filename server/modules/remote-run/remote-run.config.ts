import type { RemoteRunner } from '@/shared/types.js';

/**
 * Runner configuration, read from the environment. In the packaged service the
 * values come from /etc/default/linkcli (a systemd EnvironmentFile):
 *
 *   LINKCLI_RUNNERS="bkk156=linkcli@100.64.0.156:/projects/runner"
 *   LINKCLI_RUNNER_DEFAULT=bkk156          # optional; else the first runner
 *   LINKCLI_RUNNER_SSH_KEY=/root/.ssh/id_linkcli_runner   # optional
 *
 * Several runners are separated by commas or whitespace. Each entry is
 * `name=[user@]host:/absolute/root`; the host may be an alias from ~/.ssh/config
 * (which also supplies ports, jump hosts and so on).
 */

export type RemoteRunConfig = {
  runners: RemoteRunner[];
  defaultRunner: string | null;
  /** Private key passed to ssh with -i; null leaves key choice to ssh. */
  sshKeyPath: string | null;
  /** Entries that could not be parsed, for a startup warning. */
  problems: string[];
};

const RUNNER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// No whitespace, quotes, shell metacharacters or a leading dash (an ssh option).
const DESTINATION_PATTERN = /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_PATH_PATTERN = /^\/[A-Za-z0-9._/+-]*$/;

function isSafeAbsolutePath(candidate: string): boolean {
  if (!SAFE_PATH_PATTERN.test(candidate)) return false;
  const segments = candidate.split('/').filter(Boolean);
  // The root itself would make every sync target a top-level system directory.
  return segments.length > 0 && !segments.some((segment) => segment === '.' || segment === '..');
}

function parseRunnerEntry(entry: string): RemoteRunner | string {
  const equalsAt = entry.indexOf('=');
  if (equalsAt <= 0) return `"${entry}": expected name=[user@]host:/path`;
  const name = entry.slice(0, equalsAt);
  const target = entry.slice(equalsAt + 1);
  if (!RUNNER_NAME_PATTERN.test(name)) return `"${entry}": invalid runner name`;
  const colonAt = target.indexOf(':');
  if (colonAt <= 0) return `"${entry}": expected [user@]host:/path after "="`;
  const destination = target.slice(0, colonAt);
  const root = target.slice(colonAt + 1).replace(/\/+$/, '');
  if (!DESTINATION_PATTERN.test(destination)) return `"${entry}": invalid ssh destination`;
  if (!isSafeAbsolutePath(root)) return `"${entry}": the runner directory must be an absolute path below / without spaces or ".."`;
  return { name, destination, root };
}

/** Reads the runner settings; an unset LINKCLI_RUNNERS yields no runners (the feature is off). */
export function readRemoteRunConfig(env: NodeJS.ProcessEnv = process.env): RemoteRunConfig {
  const problems: string[] = [];
  const runners: RemoteRunner[] = [];
  for (const entry of (env.LINKCLI_RUNNERS ?? '').split(/[\s,]+/).filter(Boolean)) {
    const parsed = parseRunnerEntry(entry);
    if (typeof parsed === 'string') {
      problems.push(parsed);
    } else if (runners.some((runner) => runner.name === parsed.name)) {
      problems.push(`"${entry}": duplicate runner name`);
    } else {
      runners.push(parsed);
    }
  }

  let defaultRunner = runners[0]?.name ?? null;
  const requestedDefault = env.LINKCLI_RUNNER_DEFAULT?.trim();
  if (requestedDefault) {
    if (runners.some((runner) => runner.name === requestedDefault)) {
      defaultRunner = requestedDefault;
    } else {
      problems.push(`LINKCLI_RUNNER_DEFAULT="${requestedDefault}" names no configured runner`);
    }
  }

  let sshKeyPath: string | null = null;
  const requestedKey = env.LINKCLI_RUNNER_SSH_KEY?.trim();
  if (requestedKey) {
    if (isSafeAbsolutePath(requestedKey)) {
      sshKeyPath = requestedKey;
    } else {
      problems.push('LINKCLI_RUNNER_SSH_KEY must be an absolute path without spaces');
    }
  }

  return { runners, defaultRunner, sshKeyPath, problems };
}
