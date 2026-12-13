import type { RemoteRunner, RemoteRunnerRole } from '@/shared/types.js';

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
 * (which also supplies ports, jump hosts and so on). A runner that serves one
 * role of the pipeline names it after its name, `name:role=...`, e.g.
 *
 *   LINKCLI_RUNNERS="homepc-builder:builder=linkcli-builder@100.64.0.156:/srv/linkcli/builder,
 *                    homepc-tester:tester=linkcli-tester@100.64.0.156:/srv/linkcli/tester"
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
const RUNNER_ROLES: readonly RemoteRunnerRole[] = ['builder', 'tester'];
// No whitespace, quotes, shell metacharacters or a leading dash (an ssh option).
const DESTINATION_PATTERN = /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_PATH_PATTERN = /^\/[A-Za-z0-9._/+-]*$/;

function isSafeAbsolutePath(candidate: string): boolean {
  if (!SAFE_PATH_PATTERN.test(candidate)) return false;
  const segments = candidate.split('/').filter(Boolean);
  // The root itself would make every sync target a top-level system directory.
  return segments.length > 0 && !segments.some((segment) => segment === '.' || segment === '..');
}

/**
 * One `name[:role]=[user@]host:/root` entry: the runner, or why it was refused.
 * Also used by the runner registration so page-added runners obey the same rules.
 */
export function parseRunnerEntry(entry: string): RemoteRunner | string {
  const equalsAt = entry.indexOf('=');
  if (equalsAt <= 0) return `"${entry}": expected name=[user@]host:/path`;
  const label = entry.slice(0, equalsAt);
  const target = entry.slice(equalsAt + 1);
  const colonInLabel = label.indexOf(':');
  const name = colonInLabel < 0 ? label : label.slice(0, colonInLabel);
  const roleText = colonInLabel < 0 ? null : label.slice(colonInLabel + 1);
  if (!RUNNER_NAME_PATTERN.test(name)) return `"${entry}": invalid runner name`;
  const role = RUNNER_ROLES.find((candidate) => candidate === roleText) ?? null;
  if (roleText !== null && role === null) return `"${entry}": unknown role "${roleText}" (expected ${RUNNER_ROLES.join(' or ')})`;
  const colonAt = target.indexOf(':');
  if (colonAt <= 0) return `"${entry}": expected [user@]host:/path after "="`;
  const destination = target.slice(0, colonAt);
  const root = target.slice(colonAt + 1).replace(/\/+$/, '');
  if (!DESTINATION_PATTERN.test(destination)) return `"${entry}": invalid ssh destination`;
  if (!isSafeAbsolutePath(root)) return `"${entry}": the runner directory must be an absolute path below / without spaces or ".."`;
  return { name, role, destination, root };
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
