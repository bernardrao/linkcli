import type { FileTreeNode } from '@/shared/types';

// A reference written inside a chat message carries neither a canonical
// separator nor a canonical shape, so trailing slashes, `./` prefixes and
// Windows separators are levelled before anything is compared.
const normalizePath = (value: string): string =>
  value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');

const isAbsolutePath = (value: string): boolean => /^(\/|[A-Za-z]:\/)/.test(value);

export type DirectoryRevealProgress = {
  // The directories to expand, root first.
  paths: string[];
  // Nothing more can be revealed: every level was found, or the next one is
  // missing from a directory whose entries are already loaded.
  complete: boolean;
};

/**
 * How far `reference` can be revealed in the tree loaded so far.
 *
 * Each level is looked up by name in the tree that is already loaded, rather
 * than composed as a string: an in-chat reference is usually relative
 * (`decisions/`, as the model wrote it) while every node is keyed by the
 * absolute path the server built with its own platform separator. The tree
 * loads a directory only once it is expanded, so a deep reference is revealed
 * one level per load until `complete`.
 */
export function directoryRevealProgress(
  files: FileTreeNode[],
  projectPath: string,
  reference: string,
): DirectoryRevealProgress {
  const root = normalizePath(projectPath);
  const target = normalizePath(reference);

  let relative = target;
  if (isAbsolutePath(target)) {
    if (!target.startsWith(`${root}/`)) {
      // Either the project root itself (nothing to expand) or a path outside
      // it — `/workspace/apple` must not be read as a child of `/workspace/app`.
      return { paths: [], complete: true };
    }
    relative = target.slice(root.length + 1);
  }

  const paths: string[] = [];
  let level: FileTreeNode[] | undefined = files;
  for (const segment of relative.split('/').filter(Boolean)) {
    // `undefined` children: that directory has not loaded yet, so more may follow.
    if (!level) {
      return { paths, complete: false };
    }
    const directory: FileTreeNode | undefined = level.find((node) => node.type === 'directory' && node.name === segment);
    if (!directory) {
      // Hidden by an ignore rule, or not there: open as far as the tree goes.
      return { paths, complete: paths.length > 0 };
    }
    paths.push(directory.path);
    level = directory.children;
  }

  return { paths, complete: true };
}

/**
 * The paths to expand, root first, so `reference` becomes visible in the
 * loaded file tree; empty when the reference is not inside it. Expansion stops
 * at the last level actually present, so a folder hidden by an ignore rule
 * still opens as far as the tree goes.
 */
export function directoryRevealPaths(
  files: FileTreeNode[],
  projectPath: string,
  reference: string,
): string[] {
  return directoryRevealProgress(files, projectPath, reference).paths;
}
