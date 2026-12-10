import { useCallback, useEffect, useMemo, useState } from 'react';

import { api } from '@/shared/api';
import type { FileIndex, FileIndexEntry, FileTreeNode } from '@/shared/types';

type UseFileTreeSearchArgs = {
  projectId: string | undefined;
  // Changes whenever the tree reloads, so the next search reads a fresh index.
  indexVersion: number;
};

type UseFileTreeSearchResult = {
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  // True while a query is typed: the tree shows `searchResults` instead of the lazy tree.
  isSearching: boolean;
  searchResults: FileTreeNode[];
  // Directories shown open in the results; the user can still fold one.
  searchExpandedDirs: Set<string>;
  toggleSearchDirectory: (path: string) => void;
  // True until the index for the current search has arrived.
  searchLoading: boolean;
  // The project had more files than the index holds, so results may be incomplete.
  indexTruncated: boolean;
  // Matches beyond MAX_SEARCH_MATCHES were left out of the results.
  resultsTruncated: boolean;
};

const MAX_SEARCH_MATCHES = 1000;

type MatchTree = {
  nodes: FileTreeNode[];
  directoryPaths: string[];
  truncated: boolean;
};

const compareNodes = (left: FileTreeNode, right: FileTreeNode) => {
  if (left.type !== right.type) {
    return left.type === 'directory' ? -1 : 1;
  }
  return left.name.localeCompare(right.name);
};

/**
 * Builds the result tree for a query from the flat file index: every file or
 * directory whose name contains the query, with the directories leading to it.
 * Paths stay absolute, as the server built them, so every row action works on a
 * result exactly as on the lazy tree.
 */
function buildMatchTree(files: FileIndexEntry[], query: string): MatchTree {
  const root: FileTreeNode[] = [];
  const directories = new Map<string, FileTreeNode>();
  let matchCount = 0;
  let truncated = false;

  const ensureDirectory = (siblings: FileTreeNode[], name: string, absolutePath: string) => {
    const existing = directories.get(absolutePath);
    if (existing) return existing;
    const directory: FileTreeNode = { name, type: 'directory', path: absolutePath, children: [] };
    directories.set(absolutePath, directory);
    siblings.push(directory);
    return directory;
  };

  for (const file of files) {
    const segments = file.relativePath.split('/').filter(Boolean);
    if (segments.length === 0) continue;

    // The deepest segment whose name matches; everything above it is kept as context.
    let deepestMatch = -1;
    segments.forEach((segment, index) => {
      if (segment.toLowerCase().includes(query)) deepestMatch = index;
    });
    if (deepestMatch === -1) continue;

    // A matching directory is one result however many files sit below it.
    const matchIsDirectory = deepestMatch < segments.length - 1;
    if (matchIsDirectory) {
      const tail = segments.slice(deepestMatch + 1).join('/').length + 1;
      if (directories.has(file.path.slice(0, file.path.length - tail))) continue;
    }

    if (matchCount >= MAX_SEARCH_MATCHES) {
      truncated = true;
      break;
    }
    matchCount += 1;

    let siblings = root;
    for (let index = 0; index <= deepestMatch; index += 1) {
      const isFile = index === segments.length - 1;
      // Each separator is one character on every platform, so the absolute path
      // of an ancestor is the file path minus the remaining relative tail.
      const tailLength = segments.slice(index + 1).join('/').length + (isFile ? 0 : 1);
      const absolutePath = file.path.slice(0, file.path.length - tailLength);
      if (isFile) {
        siblings.push({ name: file.name, type: 'file', path: file.path });
      } else {
        siblings = ensureDirectory(siblings, segments[index], absolutePath).children as FileTreeNode[];
      }
    }
  }

  const sortTree = (nodes: FileTreeNode[]) => {
    nodes.sort(compareNodes);
    nodes.forEach((node) => node.children && sortTree(node.children));
  };
  sortTree(root);

  const directoryPaths = [...directories.values()]
    .filter((directory) => (directory.children?.length ?? 0) > 0)
    .map((directory) => directory.path);
  return { nodes: root, directoryPaths, truncated };
}

/**
 * File-tree search. The tree itself only holds the directories the user opened,
 * so a query searches the project's flat file index instead, fetched once per
 * tree load and only when the user actually searches.
 */
export function useFileTreeSearch({ projectId, indexVersion }: UseFileTreeSearchArgs): UseFileTreeSearchResult {
  const [searchQuery, setSearchQuery] = useState('');
  // The index the current results are built from, tagged with what it was fetched for.
  const [index, setIndex] = useState<{ key: string; data: FileIndex } | null>(null);
  // Result directories the user folded, tagged with the query they were folded under.
  const [collapsed, setCollapsed] = useState<{ query: string; paths: Set<string> }>(() => ({ query: '', paths: new Set() }));

  const query = searchQuery.trim().toLowerCase();
  const isSearching = query.length > 0;
  const indexKey = projectId ? `${projectId}:${indexVersion}` : '';
  const currentIndex = index?.key === indexKey ? index.data : null;

  useEffect(() => {
    if (!isSearching || !projectId || currentIndex) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await api.getFileIndex(projectId, { signal: controller.signal });
        const data = response.ok ? ((await response.json()) as Partial<FileIndex>) : null;
        if (controller.signal.aborted) return;
        setIndex({
          key: indexKey,
          data: { files: Array.isArray(data?.files) ? data.files : [], truncated: Boolean(data?.truncated) },
        });
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error('Error loading the file index:', error);
          setIndex({ key: indexKey, data: { files: [], truncated: false } });
        }
      }
    })();
    return () => controller.abort();
  }, [isSearching, projectId, indexKey, currentIndex]);

  const matchTree = useMemo(
    () => (isSearching && currentIndex ? buildMatchTree(currentIndex.files, query) : null),
    [isSearching, currentIndex, query],
  );

  // A new query opens every result directory again.
  const collapsedSearchDirs = collapsed.query === query ? collapsed.paths : null;
  const searchExpandedDirs = useMemo(
    () => new Set((matchTree?.directoryPaths ?? []).filter((path) => !collapsedSearchDirs?.has(path))),
    [matchTree, collapsedSearchDirs],
  );

  const toggleSearchDirectory = useCallback((path: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous.query === query ? previous.paths : []);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return { query, paths: next };
    });
  }, [query]);

  return {
    searchQuery,
    setSearchQuery,
    isSearching,
    searchResults: matchTree?.nodes ?? [],
    searchExpandedDirs,
    toggleSearchDirectory,
    searchLoading: isSearching && !currentIndex,
    indexTruncated: Boolean(currentIndex?.truncated),
    resultsTruncated: Boolean(matchTree?.truncated),
  };
}
