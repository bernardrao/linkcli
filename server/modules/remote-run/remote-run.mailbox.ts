import { createHash } from 'node:crypto';
import { createReadStream, promises as fsPromises } from 'node:fs';
import path from 'node:path';

import {
  isConnectionFailure,
  remoteJobDir,
  remoteProjectDir,
  shellQuote,
  type ProcessResult,
  type RunnerTransport,
} from '@/modules/remote-run/remote-run.transport.js';
import type { RemoteRunJob, RemoteRunner } from '@/shared/types.js';

/**
 * The mailbox (D6 in docs/roadmap.md): the only way files pass between
 * pipeline steps.
 *
 * Each runner identity has `<root>/mailbox/<project folder>/{outbox,inbox}`,
 * outside the project folder so a sync's --delete never touches it. A step's
 * command finds both through LINKCLI_OUTBOX and LINKCLI_INBOX.
 *
 *   before a step   its outbox and inbox are emptied, and the previous step's
 *                   mail is copied into its inbox and hashed there; a file
 *                   that does not match the hash recorded on la25 fails the step
 *   after a step    (exit 0) the outbox is listed on the runner, checked
 *                   (regular files only, no `..`, no control characters,
 *                   count and size limits), copied to la25 and hashed on both
 *                   sides; the step only succeeds once its manifest is stored
 *
 * la25 keeps every step's mail under `<storeDir>/<jobId>/` (files/ and
 * manifest.json), so the last step's outbox stays there for the person.
 */

/** One delivered file, as recorded in the manifest and the channel. */
export type MailFile = { name: string; size: number; sha256: string };

/** What a step sent: stored as manifest.json next to its files. Read by the job service and the channel log. */
export type MailManifest = {
  jobId: string;
  files: MailFile[];
  totalBytes: number;
  collectedAt: string;
};

/** The copying the mailbox needs on top of running scripts; the ssh transport provides it. */
export type MailTransport = Pick<RunnerTransport, 'runScript'> & {
  /** Copies a runner folder's regular files (no symlinks) into a local folder. */
  pullDir(runner: RemoteRunner, remoteDir: string, localDir: string, signal?: AbortSignal): Promise<ProcessResult>;
  /** Copies a local folder into a runner folder. */
  pushDir(runner: RemoteRunner, localDir: string, remoteDir: string, signal?: AbortSignal): Promise<ProcessResult>;
};

export type MailLimits = { maxFiles: number; maxTotalBytes: number; maxNameLength: number };

// The file list also goes into channel events (64 KB each by default), so the count stays modest.
const DEFAULT_LIMITS: MailLimits = { maxFiles: 100, maxTotalBytes: 1024 * 1024 * 1024, maxNameLength: 200 };
// Mail older than this is removed from la25 when new mail arrives.
const STORE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const LIST_OUTPUT_LIMIT = 1024 * 1024;

/** A step outcome: done, the runner was unreachable (try again later), or a reason to fail the step. */
export type MailOutcome<T> = { kind: 'ok'; value: T } | { kind: 'offline'; detail: string } | { kind: 'failed'; error: string };

/** The runner folder holding a project's outbox and inbox. Used by the job service for LINKCLI_OUTBOX / LINKCLI_INBOX. */
export function remoteMailboxDir(runner: RemoteRunner, projectPath: string): string {
  return `${runner.root}/mailbox/${path.posix.basename(remoteProjectDir(runner, projectPath))}`;
}

/** Why a name from a runner's listing may not be mail, or null when it is fine. */
export function checkMailName(name: string, maxLength = DEFAULT_LIMITS.maxNameLength): string | null {
  if (!name) return 'empty name';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'control character in name';
  if (name.startsWith('/')) return 'absolute path';
  if (name.split('/').some((part) => part === '' || part === '.' || part === '..')) return 'name with an empty, "." or ".." part';
  if (name.length > maxLength) return `name longer than ${maxLength} characters`;
  return null;
}

type ListedEntry = { type: string; size: number; name: string; sha256: string };

/**
 * Lists a runner folder: type (find's %y), size, relative path and, with
 * `hash`, the sha256 of regular files. NUL-separated, so any name survives.
 */
function buildListScript(dir: string, hash: boolean): string {
  return [
    // The box itself must not be a link either: cd and rsync would follow it.
    `if [ -L ${shellQuote(dir)} ]; then echo 'the mailbox folder is a symbolic link' >&2; exit 3; fi`,
    `cd -- ${shellQuote(dir)} 2>/dev/null || exit 0`,
    "find . -mindepth 1 -printf '%y\\0%s\\0%P\\0' | while IFS= read -r -d '' y && IFS= read -r -d '' s && IFS= read -r -d '' p; do",
    hash
      ? '  h=; if [ "$y" = f ]; then h=$(sha256sum < "$p" | cut -c1-64) || exit 1; fi'
      : '  h=',
    `  printf '%s\\0%s\\0%s\\0%s\\0' "$y" "$s" "$p" "$h"`,
    'done',
  ].join('\n');
}

function parseListing(stdout: Buffer): ListedEntry[] {
  const fields = stdout.toString('utf8').split('\0');
  const entries: ListedEntry[] = [];
  for (let index = 0; index + 3 < fields.length; index += 4) {
    entries.push({ type: fields[index], size: Number(fields[index + 1]), name: fields[index + 2], sha256: fields[index + 3] });
  }
  return entries;
}

/** The regular files of a listing, or why the listing cannot be mail. */
function checkListing(entries: ListedEntry[], limits: MailLimits): { files: ListedEntry[] } | { error: string } {
  const files: ListedEntry[] = [];
  let totalBytes = 0;
  for (const entry of entries) {
    const problem = checkMailName(entry.name, limits.maxNameLength);
    if (problem) return { error: `${problem}: ${JSON.stringify(entry.name.slice(0, 120))}` };
    if (entry.type === 'd') continue;
    if (entry.type !== 'f') {
      return { error: `${entry.type === 'l' ? 'symbolic link' : 'not a regular file'}: ${entry.name}` };
    }
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) return { error: `unreadable size for ${entry.name}` };
    files.push(entry);
    totalBytes += entry.size;
    if (files.length > limits.maxFiles) return { error: `more than ${limits.maxFiles} files` };
    if (totalBytes > limits.maxTotalBytes) {
      const max = limits.maxTotalBytes;
      return { error: `more than ${max >= 1024 * 1024 ? `${Math.round(max / 1024 / 1024)} MB` : `${max} bytes`} in all` };
    }
  }
  files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { files };
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Every entry under `dir` relative to it, refusing anything but folders and regular files. */
async function walkLocal(dir: string, prefix = ''): Promise<{ name: string; size: number }[]> {
  const result: { name: string; size: number }[] = [];
  for (const entry of await fsPromises.readdir(dir, { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...await walkLocal(full, name));
    else if (entry.isFile()) result.push({ name, size: (await fsPromises.lstat(full)).size });
    else throw new Error(`not a regular file after copying: ${name}`);
  }
  return result;
}

const detailOf = (result: ProcessResult, fallback: string) => result.stderr.split('\n').pop() || fallback;

export type RunnerMailboxDependencies = {
  transport: MailTransport;
  /** Local folder for every step's mail (one sub-folder per job). */
  storeDir: string;
  limits?: Partial<MailLimits>;
  now?: () => Date;
};

/**
 * Builds the mailbox. Remote Run's module composition creates the production
 * one and hands it to the job service; tests build their own on a local folder.
 */
export function createRunnerMailbox(dependencies: RunnerMailboxDependencies) {
  const { transport, storeDir } = dependencies;
  const limits: MailLimits = { ...DEFAULT_LIMITS, ...dependencies.limits };
  const now = dependencies.now ?? (() => new Date());

  const jobStore = (jobId: string) => {
    if (!/^[A-Za-z0-9-]+$/.test(jobId)) throw new Error(`Refusing unsafe job id "${jobId}"`);
    return path.join(storeDir, jobId);
  };
  const manifestPath = (jobId: string) => path.join(jobStore(jobId), 'manifest.json');

  async function readManifest(jobId: string): Promise<MailManifest | null> {
    try {
      return JSON.parse(await fsPromises.readFile(manifestPath(jobId), 'utf8')) as MailManifest;
    } catch {
      return null;
    }
  }

  async function pruneOldMail(): Promise<void> {
    const cutoff = now().getTime() - STORE_RETENTION_MS;
    let names: string[] = [];
    try {
      names = await fsPromises.readdir(storeDir);
    } catch {
      return;
    }
    for (const name of names) {
      const stat = await fsPromises.stat(path.join(storeDir, name)).catch(() => null);
      if (stat && stat.mtimeMs < cutoff) await fsPromises.rm(path.join(storeDir, name), { recursive: true, force: true });
    }
  }

  return {
    readManifest,

    /** Shell lines for a step's cmd.sh: where its outbox and inbox are. */
    environment(runner: RemoteRunner, projectPath: string): string[] {
      const box = remoteMailboxDir(runner, projectPath);
      return [`export LINKCLI_OUTBOX=${shellQuote(`${box}/outbox`)}`, `export LINKCLI_INBOX=${shellQuote(`${box}/inbox`)}`];
    },

    /**
     * Before a step starts: empties its outbox and inbox, then copies in the
     * mail of `previousJobId` (if it sent any) and checks every hash on the
     * runner. Does nothing once the step was started (a retry after a dropped
     * link must not empty the inbox under a running command). The value is the
     * manifest that was delivered, or null when there was nothing to deliver.
     */
    async deliver(job: RemoteRunJob, runner: RemoteRunner, previousJobId: string | null): Promise<MailOutcome<MailManifest | null>> {
      const box = remoteMailboxDir(runner, job.projectPath);
      const J = shellQuote(remoteJobDir(runner, job.jobId));
      const prepared = await transport.runScript(runner, [
        `if [ -f ${J}/wpid ]; then echo STARTED; exit 0; fi`,
        `rm -rf -- ${shellQuote(`${box}/outbox`)} ${shellQuote(`${box}/inbox`)}`,
        `mkdir -p -- ${shellQuote(`${box}/outbox`)} ${shellQuote(`${box}/inbox`)}`,
        'echo READY',
      ].join('\n'));
      if (isConnectionFailure(prepared.exitCode, 'ssh')) return { kind: 'offline', detail: detailOf(prepared, 'ssh failed') };
      if (prepared.exitCode !== 0) return { kind: 'failed', error: `Could not prepare the mailbox: ${prepared.stderr || `exit ${prepared.exitCode}`}` };
      if (prepared.stdout.toString('utf8').includes('STARTED')) return { kind: 'ok', value: null };

      const mail = previousJobId ? await readManifest(previousJobId) : null;
      if (!mail || mail.files.length === 0) return { kind: 'ok', value: null };

      const pushed = await transport.pushDir(runner, path.join(jobStore(mail.jobId), 'files'), `${box}/inbox`);
      if (isConnectionFailure(pushed.exitCode, 'rsync')) return { kind: 'offline', detail: detailOf(pushed, 'rsync failed') };
      if (pushed.exitCode !== 0) return { kind: 'failed', error: `Could not deliver the mail: rsync exit ${pushed.exitCode}: ${pushed.stderr}` };

      // The receiving side's own hashes, compared with what la25 recorded.
      const listed = await transport.runScript(runner, buildListScript(`${box}/inbox`, true), { maxStdoutBytes: LIST_OUTPUT_LIMIT });
      if (isConnectionFailure(listed.exitCode, 'ssh')) return { kind: 'offline', detail: detailOf(listed, 'ssh failed') };
      if (listed.exitCode !== 0) return { kind: 'failed', error: `Could not check the inbox: ${listed.stderr || `exit ${listed.exitCode}`}` };
      const received = new Map(parseListing(listed.stdout).filter((entry) => entry.type === 'f').map((entry) => [entry.name, entry.sha256]));
      for (const file of mail.files) {
        if (received.get(file.name) !== file.sha256) {
          return { kind: 'failed', error: `Inbox file ${file.name} does not match the sha256 recorded when it was sent` };
        }
      }
      if (received.size !== mail.files.length) return { kind: 'failed', error: 'The inbox holds files that were not sent' };
      return { kind: 'ok', value: mail };
    },

    /**
     * After a step exited 0: checks its outbox, copies it to la25, hashes it
     * on both sides and stores the manifest. Safe to repeat (a restart in the
     * middle collects again); a stored manifest is returned as it is.
     */
    async collect(job: RemoteRunJob, runner: RemoteRunner): Promise<MailOutcome<MailManifest>> {
      const existing = await readManifest(job.jobId);
      if (existing) return { kind: 'ok', value: existing };
      const outbox = `${remoteMailboxDir(runner, job.projectPath)}/outbox`;

      const listed = await transport.runScript(runner, buildListScript(outbox, false), { maxStdoutBytes: LIST_OUTPUT_LIMIT });
      if (isConnectionFailure(listed.exitCode, 'ssh')) return { kind: 'offline', detail: detailOf(listed, 'ssh failed') };
      if (listed.exitCode !== 0) return { kind: 'failed', error: `Could not list the outbox: ${listed.stderr || `exit ${listed.exitCode}`}` };
      if (listed.stdout.length >= LIST_OUTPUT_LIMIT) return { kind: 'failed', error: `Outbox refused: more than ${limits.maxFiles} files` };
      const checked = checkListing(parseListing(listed.stdout), limits);
      if ('error' in checked) return { kind: 'failed', error: `Outbox refused: ${checked.error}` };

      const target = jobStore(job.jobId);
      const filesDir = path.join(target, 'files');
      await fsPromises.rm(target, { recursive: true, force: true });
      await fsPromises.mkdir(filesDir, { recursive: true });
      const files: MailFile[] = [];
      if (checked.files.length > 0) {
        const pulled = await transport.pullDir(runner, outbox, filesDir);
        if (isConnectionFailure(pulled.exitCode, 'rsync')) return { kind: 'offline', detail: detailOf(pulled, 'rsync failed') };
        if (pulled.exitCode !== 0) return { kind: 'failed', error: `Could not copy the outbox: rsync exit ${pulled.exitCode}: ${pulled.stderr}` };

        const hashed = await transport.runScript(runner, buildListScript(outbox, true), { maxStdoutBytes: LIST_OUTPUT_LIMIT });
        if (isConnectionFailure(hashed.exitCode, 'ssh')) return { kind: 'offline', detail: detailOf(hashed, 'ssh failed') };
        if (hashed.exitCode !== 0) return { kind: 'failed', error: `Could not hash the outbox: ${hashed.stderr || `exit ${hashed.exitCode}`}` };
        const runnerHashes = new Map(parseListing(hashed.stdout).filter((entry) => entry.type === 'f').map((entry) => [entry.name, entry.sha256]));

        let local: { name: string; size: number }[];
        try {
          local = await walkLocal(filesDir);
        } catch (error) {
          return { kind: 'failed', error: `Outbox refused: ${error instanceof Error ? error.message : String(error)}` };
        }
        const localSizes = new Map(local.map((entry) => [entry.name, entry.size]));
        if (localSizes.size !== checked.files.length) return { kind: 'failed', error: 'The outbox changed while it was copied' };
        for (const file of checked.files) {
          if (localSizes.get(file.name) !== file.size) return { kind: 'failed', error: `The outbox changed while it was copied (${file.name})` };
          const sha256 = await hashFile(path.join(filesDir, file.name));
          if (runnerHashes.get(file.name) !== sha256) {
            return { kind: 'failed', error: `${file.name} arrived with a different sha256 than the runner has` };
          }
          files.push({ name: file.name, size: file.size, sha256 });
        }
      }

      const manifest: MailManifest = {
        jobId: job.jobId,
        files,
        totalBytes: files.reduce((sum, file) => sum + file.size, 0),
        collectedAt: now().toISOString(),
      };
      await fsPromises.writeFile(`${manifestPath(job.jobId)}.tmp`, JSON.stringify(manifest, null, 2));
      await fsPromises.rename(`${manifestPath(job.jobId)}.tmp`, manifestPath(job.jobId));
      void pruneOldMail().catch(() => undefined);
      return { kind: 'ok', value: manifest };
    },
  };
}

/** The mailbox's public shape, used by the job service and module composition. */
export type RunnerMailbox = ReturnType<typeof createRunnerMailbox>;
