import { api } from '@/shared/api';
import { useApiSource } from '@/modules/command-palette/hooks/useApiSource';
import type { FileIndex } from '@/shared/types';

export type FileResult = {
  path: string;
  name: string;
};

const MAX_FILES = 500;

export function useFilesSource(projectId: string | undefined, enabled: boolean) {
  return useApiSource<FileResult, unknown>({
    enabled: enabled && !!projectId,
    deps: [projectId],
    fetcher: (signal) => api.getFileIndex(projectId!, { signal }),
    parse: (data) => {
      const files = (data as Partial<FileIndex> | null)?.files;
      return Array.isArray(files)
        ? files.slice(0, MAX_FILES).map(({ path, name }) => ({ path, name }))
        : [];
    },
  });
}
