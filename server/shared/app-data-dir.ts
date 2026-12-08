import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Where LinkCli keeps per-user data: the account database, HTTPS
 * certificates, `.env` settings, uploaded images and browser profiles.
 *
 * It used to be `~/.vlink` (briefly) and before that `~/.cloudcli`. The first
 * start of a build that knows about `~/.linkcli` copies the newest old folder
 * across (`copyLegacyDataDir`) and leaves the original untouched, so going back
 * to an older build still finds its data.
 *
 * This module imports nothing from the app: `load-env.ts` calls it before any
 * other module reads the environment.
 */

export const APP_DATA_DIR_NAME = '.linkcli';
/** Earlier names of the folder, newest first; the first one present is copied. */
export const LEGACY_DATA_DIR_NAMES = ['.vlink', '.cloudcli'] as const;
/** Set once resolved, so every module and child process agrees on the folder. */
export const APP_DATA_DIR_ENV = 'LINKCLI_DATA_DIR';

/**
 * Entries of the old folder that are not copied. `runtime/` is the single
 * executable's unpack cache (hundreds of MB, rebuilt on demand); `server/` is
 * the desktop app's downloaded server, also a cache.
 */
const SKIPPED_TOP_LEVEL_ENTRIES = new Set(['runtime', 'server']);

type CopyResult =
  | { status: 'copied'; from: string; to: string }
  | { status: 'skipped' }
  | { status: 'failed'; from: string; to: string; error: string };

function findLegacyDataDir(homeDirectory: string): string | null {
  for (const name of LEGACY_DATA_DIR_NAMES) {
    const candidate = path.join(homeDirectory, name);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Copies `~/.vlink` (else `~/.cloudcli`) to `~/.linkcli` when only an old folder exists. Copies
 * into a temporary sibling and renames it into place, so a copy cut short
 * (or two processes starting at once) never leaves a half-filled `~/.linkcli`
 * that would then be taken for the real thing.
 */
export function copyLegacyDataDir(homeDirectory = os.homedir()): CopyResult {
  const target = path.join(homeDirectory, APP_DATA_DIR_NAME);
  const legacy = findLegacyDataDir(homeDirectory);
  if (fs.existsSync(target) || !legacy) {
    return { status: 'skipped' };
  }

  const staging = `${target}.copying-${process.pid}`;
  try {
    fs.cpSync(legacy, staging, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      filter: (source) => {
        if (path.dirname(source) === legacy && SKIPPED_TOP_LEVEL_ENTRIES.has(path.basename(source))) {
          return false;
        }
        // Sockets, FIFOs and devices cannot be copied (and mean nothing in a copy).
        const stats = fs.lstatSync(source);
        return stats.isDirectory() || stats.isFile() || stats.isSymbolicLink();
      },
    });
    fs.chmodSync(staging, fs.statSync(legacy).mode & 0o777);
    try {
      fs.renameSync(staging, target);
    } catch (error) {
      // Another process finished its copy first; theirs stands.
      fs.rmSync(staging, { recursive: true, force: true });
      if (!fs.existsSync(target)) {
        throw error;
      }
      return { status: 'skipped' };
    }
    return { status: 'copied', from: legacy, to: target };
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    return { status: 'failed', from: legacy, to: target, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The data folder in use: `$LINKCLI_DATA_DIR` when set, else `~/.linkcli`. Falls
 * back to an old folder only when `~/.linkcli` is missing and an old one
 * exists, i.e. when the copy above failed: the old login and certificates
 * beat a fresh, empty folder.
 */
export function getAppDataDir(homeDirectory = os.homedir()): string {
  const configured = process.env[APP_DATA_DIR_ENV];
  if (configured) {
    return path.resolve(configured);
  }
  const target = path.join(homeDirectory, APP_DATA_DIR_NAME);
  const legacy = findLegacyDataDir(homeDirectory);
  if (!fs.existsSync(target) && legacy) {
    return legacy;
  }
  return target;
}

/**
 * Runs the one-time copy, reports it, and pins the result in
 * `$LINKCLI_DATA_DIR`. Called first thing by `load-env.ts`.
 */
export function initAppDataDir(log: (message: string) => void = console.log): string {
  if (!process.env[APP_DATA_DIR_ENV]) {
    const result = copyLegacyDataDir();
    if (result.status === 'copied') {
      log(`[INFO] Copied ${result.from} to ${result.to}; the old folder is left as it was.`);
    } else if (result.status === 'failed') {
      log(`[WARN] Could not copy ${result.from} to ${result.to} (${result.error}); still using ${result.from}.`);
    }
  }
  const dataDir = getAppDataDir();
  process.env[APP_DATA_DIR_ENV] = dataDir;
  return dataDir;
}
