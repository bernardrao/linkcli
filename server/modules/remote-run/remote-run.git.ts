import { execFile } from 'node:child_process';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

/**
 * The git side of running a commit: resolving it, reading a file as that
 * commit has it, and writing its tree to a folder for a sync. A project may be
 * a subfolder of its repository; everything here is relative to the project.
 */

type GitOutput = { stdout: string; stderr: string };

function git(projectPath: string, args: string[], maxBuffer = 4 * 1024 * 1024): Promise<GitOutput> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', projectPath, ...args], { encoding: 'utf8', maxBuffer }, (error, stdout, stderr) => {
      if (error) {
        const detail = (stderr || error.message).trim().split('\n').pop() ?? error.message;
        reject(new Error(detail));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/** The project's path inside its repository, '' or ending in '/'. */
async function projectPrefix(projectPath: string): Promise<string> {
  try {
    return (await git(projectPath, ['rev-parse', '--show-prefix'])).stdout.trim();
  } catch {
    throw new Error(`${projectPath} is not inside a git repository`);
  }
}

/**
 * The full id of `revision` as a commit (a branch, tag, short or full id).
 * Used by the pipeline to pin a run to one commit before anything is shown or run.
 */
export async function resolveCommit(projectPath: string, revision: string): Promise<string> {
  if (!revision || revision.startsWith('-')) throw new Error(`"${revision}" is not a commit`);
  await projectPrefix(projectPath);
  try {
    return (await git(projectPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`])).stdout.trim();
  } catch {
    throw new Error(`No commit "${revision}" in the project's repository`);
  }
}

/**
 * What a decision card shows about a commit: its subject line and a short
 * diffstat of the project's files, against its first parent. Used by the
 * decision_request approval prompt.
 */
export async function describeCommit(projectPath: string, commit: string): Promise<{ subject: string; stat: string }> {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error(`"${commit}" is not a full commit id`);
  const subject = (await git(projectPath, ['log', '-1', '--format=%s', commit])).stdout.trim();
  const statLines = (await git(projectPath, ['show', '--stat=100', '--relative', '--format=', commit])).stdout
    .split('\n').filter((line) => line.trim());
  const shown = statLines.length > 30 ? [...statLines.slice(0, 25), '…', ...statLines.slice(-1)] : statLines;
  return { subject, stat: shown.join('\n') };
}

/**
 * A file of the project as `commit` has it (path relative to the project), or
 * null when that commit has no such file. Used for the pipeline config.
 */
export async function readFileAtCommit(projectPath: string, commit: string, relativePath: string): Promise<string | null> {
  const spec = `${commit}:${await projectPrefix(projectPath)}${relativePath}`;
  try {
    await git(projectPath, ['cat-file', '-e', spec]);
  } catch {
    return null;
  }
  return (await git(projectPath, ['show', spec], 1024 * 1024)).stdout;
}

/**
 * Paths of the submodules the commit records inside the project, relative to
 * the project. Used to warn that a pipeline run gets them empty.
 */
export async function listSubmodules(projectPath: string, commit: string): Promise<string[]> {
  const prefix = await projectPrefix(projectPath);
  const tree = `${commit}:${prefix}`;
  const { stdout } = await git(projectPath, ['ls-tree', '-r', '-z', '--full-tree', tree]);
  return stdout.split('\0')
    .filter((entry) => entry.startsWith('160000 commit '))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1));
}

const runTar = (args: string[]) => new Promise<void>((resolve, reject) => {
  execFile('tar', args, (error, _stdout, stderr) => (error ? reject(new Error((stderr || error.message).trim())) : resolve()));
});

/**
 * The Remote Run service's commit exporter: writes the project's part of a
 * commit (git archive, so untracked and ignored files are never included)
 * into a new folder under `baseDir`. Used by the module composition.
 */
export function createCommitExporter(baseDir: string) {
  return async (projectPath: string, commit: string): Promise<{ dir: string; cleanup(): Promise<void> }> => {
    const prefix = await projectPrefix(projectPath);
    await fsPromises.mkdir(baseDir, { recursive: true });
    const workDir = await fsPromises.mkdtemp(path.join(baseDir, 'commit-'));
    const cleanup = () => fsPromises.rm(workDir, { recursive: true, force: true });
    try {
      const archive = path.join(workDir, 'tree.tar');
      const tree = path.join(workDir, 'tree');
      await fsPromises.mkdir(tree);
      // From the repository root: run inside the subfolder, git archive would
      // narrow the already narrowed tree to that subfolder again.
      const root = (await git(projectPath, ['rev-parse', '--show-toplevel'])).stdout.trim();
      await git(root, ['archive', '--format=tar', '-o', archive, `${commit}:${prefix}`]);
      await runTar(['-xf', archive, '-C', tree]);
      await fsPromises.rm(archive, { force: true });
      return { dir: tree, cleanup };
    } catch (error) {
      await cleanup();
      throw error;
    }
  };
}

/** Removes exports a previous server process left behind. Used at startup. */
export async function clearCommitExports(baseDir: string): Promise<void> {
  await fsPromises.rm(baseDir, { recursive: true, force: true });
}
