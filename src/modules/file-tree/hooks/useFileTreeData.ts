import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { FileTreeDirectoryListing, FileTreeNode, Project } from '@/shared/types';

type UseFileTreeDataResult = {
  files: FileTreeNode[];
  loading: boolean;
  error: string | null;
  refreshFiles: () => void;
  // Bumped on every refresh, so data derived from the whole project (the search index) can follow.
  version: number;
};

type LoadedDirectory = {
  entries: FileTreeNode[];
  truncated: boolean;
};

const DEFAULT_LOAD_ERROR = 'Unable to load the file tree for this project.';

// The API reports refusals as { error: message } or { error: { message } }.
// Surfacing that message tells the user why the tree is missing and what to do
// about it, instead of leaving them with an unexplained empty tree.
function readResponseErrorMessage(responseBody: string): string | null {
  try {
    const parsedBody = JSON.parse(responseBody) as unknown;
    const error = typeof parsedBody === 'object' && parsedBody !== null && 'error' in parsedBody
      ? (parsedBody as { error: unknown }).error
      : null;
    const message = typeof error === 'object' && error !== null && 'message' in error
      ? (error as { message: unknown }).message
      : error;
    return typeof message === 'string' && message.trim() ? message : null;
  } catch {
    return null;
  }
}

async function fetchDirectory(
  projectId: string,
  directoryPath: string | null,
  signal: AbortSignal,
): Promise<LoadedDirectory> {
  const response = await api.listDirectory(projectId, directoryPath, { signal });
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(readResponseErrorMessage(errorText) ?? DEFAULT_LOAD_ERROR);
  }
  const listing = (await response.json()) as FileTreeDirectoryListing;
  return { entries: listing.entries ?? [], truncated: Boolean(listing.truncated) };
}

/**
 * The project's file tree, loaded one directory at a time.
 *
 * The root level loads with the project; a directory's entries load the first
 * time it appears in `expandedDirs`. `files` is assembled from what is loaded, so
 * an unloaded directory has no `children` and a loading one is flagged
 * `isLoadingChildren`. A refresh reloads the root and every expanded directory,
 * and forgets collapsed ones so they reload when opened again.
 */
export function useFileTreeData(selectedProject: Project | null, expandedDirs: Set<string>): UseFileTreeDataResult {
  // The project root's entries; everything below hangs off `loadedDirectories`.
  const [rootEntries, setRootEntries] = useState<FileTreeNode[]>([]);
  // Entries of every directory loaded so far, keyed by its absolute path.
  const [loadedDirectories, setLoadedDirectories] = useState<Map<string, LoadedDirectory>>(() => new Map());
  // Directories with a request in flight, so each is fetched once and shows a loading row.
  const [loadingDirectories, setLoadingDirectories] = useState<Set<string>>(() => new Set());
  // True while the root level of a newly selected project (or a refresh) is loading.
  const [loading, setLoading] = useState(false);
  // Why the root level could not be loaded; null when it loaded.
  const [error, setError] = useState<string | null>(null);
  // Bumped by refreshFiles to rerun the root load.
  const [refreshKey, setRefreshKey] = useState(0);

  const projectId = selectedProject?.projectId;
  // Read inside the root effect without making expansion changes rerun it.
  const expandedDirsRef = useRef(expandedDirs);
  const loadedDirectoriesRef = useRef(loadedDirectories);
  // Declared before the root effect, so it sees the values of the same render.
  useEffect(() => {
    expandedDirsRef.current = expandedDirs;
    loadedDirectoriesRef.current = loadedDirectories;
  });
  // One controller per project load; aborting it drops every late response of that load.
  const abortControllerRef = useRef<AbortController | null>(null);

  const refreshFiles = useCallback(() => {
    setRefreshKey((previous) => previous + 1);
  }, []);

  // A different project starts from an empty cache.
  useEffect(() => {
    setRootEntries([]);
    setLoadedDirectories(new Map());
    setLoadingDirectories(new Set());
  }, [projectId]);

  useEffect(() => {
    abortControllerRef.current?.abort();
    if (!projectId) {
      setRootEntries([]);
      setLoading(false);
      setError(null);
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;
    // Expanded directories reload with the root; collapsed ones are forgotten.
    const reloadPaths = [...loadedDirectoriesRef.current.keys()].filter((path) => expandedDirsRef.current.has(path));

    setLoading(true);
    setError(null);
    setLoadingDirectories(new Set());

    void (async () => {
      try {
        const root = await fetchDirectory(projectId, null, controller.signal);
        const reloaded = await Promise.all(reloadPaths.map(async (path) => {
          try {
            return [path, await fetchDirectory(projectId, path, controller.signal)] as const;
          } catch {
            // Deleted or renamed since it was opened: it simply drops out.
            return null;
          }
        }));
        if (controller.signal.aborted) return;
        setRootEntries(root.entries);
        setLoadedDirectories(new Map(reloaded.filter((entry): entry is NonNullable<typeof entry> => entry !== null)));
      } catch (loadError) {
        if (controller.signal.aborted) return;
        console.error('Error fetching files:', loadError);
        setRootEntries([]);
        setLoadedDirectories(new Map());
        setError(loadError instanceof Error ? loadError.message : DEFAULT_LOAD_ERROR);
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [projectId, refreshKey]);

  // Load each expanded directory the first time it is opened.
  useEffect(() => {
    const controller = abortControllerRef.current;
    if (!projectId || !controller || loading) return;

    // Only directories visible in the loaded tree: an expansion left over from
    // another project, or one whose parent is still loading, waits.
    const pending: string[] = [];
    const visit = (nodes: FileTreeNode[]) => {
      for (const node of nodes) {
        if (node.type !== 'directory' || !expandedDirs.has(node.path)) continue;
        const loaded = loadedDirectories.get(node.path);
        if (loaded) {
          visit(loaded.entries);
        } else if (!loadingDirectories.has(node.path)) {
          pending.push(node.path);
        }
      }
    };
    visit(rootEntries);
    if (pending.length === 0) return;

    setLoadingDirectories((previous) => new Set([...previous, ...pending]));
    for (const path of pending) {
      void fetchDirectory(projectId, path, controller.signal)
        .catch((loadError: unknown) => {
          if (!controller.signal.aborted) {
            console.error(`Error loading directory "${path}":`, loadError);
          }
          // Stored as empty so a failing directory is not retried on every render.
          return { entries: [], truncated: false };
        })
        .then((directory) => {
          if (controller.signal.aborted) return;
          setLoadedDirectories((previous) => new Map(previous).set(path, directory));
          setLoadingDirectories((previous) => {
            const next = new Set(previous);
            next.delete(path);
            return next;
          });
        });
    }
  }, [projectId, rootEntries, expandedDirs, loadedDirectories, loadingDirectories, loading]);

  const files = useMemo(() => {
    const attach = (nodes: FileTreeNode[]): FileTreeNode[] => nodes.map((node) => {
      if (node.type !== 'directory') return node;
      const loaded = loadedDirectories.get(node.path);
      if (loaded) {
        return { ...node, children: attach(loaded.entries), childrenTruncated: loaded.truncated };
      }
      return loadingDirectories.has(node.path) ? { ...node, isLoadingChildren: true } : node;
    });
    return attach(rootEntries);
  }, [rootEntries, loadedDirectories, loadingDirectories]);

  return {
    files,
    loading,
    error,
    refreshFiles,
    version: refreshKey,
  };
}
