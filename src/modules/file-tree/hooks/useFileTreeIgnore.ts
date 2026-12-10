import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import type { FileTreeIgnoreSettings, FileTreeNode, Project } from '@/shared/types';

type UseFileTreeIgnoreArgs = {
  selectedProject: Project | null;
  // Reloads the tree once the rules changed.
  onChanged: () => void;
  showToast: (message: string, type: 'success' | 'error') => void;
};

type UseFileTreeIgnoreResult = {
  // The rules shown in the dialog; null until they are loaded.
  settings: FileTreeIgnoreSettings | null;
  dialogOpen: boolean;
  openDialog: () => void;
  closeDialog: () => void;
  savePatterns: (patterns: string[]) => Promise<boolean>;
  ignoreItem: (item: FileTreeNode) => Promise<void>;
  saving: boolean;
};

// Characters gitignore would read as wildcards or escapes inside a name.
const escapeIgnoreSegment = (value: string) => value.replace(/[\\*?[\]]/g, (character) => `\\${character}`);

/**
 * The gitignore-style rule that hides exactly `item`: anchored to the project
 * root, with a trailing `/` for a directory so a same-named file elsewhere stays.
 */
export function ignorePatternFor(item: FileTreeNode, projectRoot: string): string {
  const root = projectRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const itemPath = item.path.replace(/\\/g, '/');
  const relative = itemPath.startsWith(`${root}/`) ? itemPath.slice(root.length + 1) : item.name;
  const pattern = `/${relative.split('/').map(escapeIgnoreSegment).join('/')}`;
  return item.type === 'directory' ? `${pattern}/` : pattern;
}

async function readSettings(response: Response): Promise<FileTreeIgnoreSettings> {
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const data = (await response.json()) as Partial<FileTreeIgnoreSettings>;
  return {
    patterns: Array.isArray(data.patterns) ? data.patterns : [],
    builtIn: Array.isArray(data.builtIn) ? data.builtIn : [],
  };
}

/** The project's file-tree ignore rules: the rules dialog and the "Hide from file tree" action. */
export function useFileTreeIgnore({ selectedProject, onChanged, showToast }: UseFileTreeIgnoreArgs): UseFileTreeIgnoreResult {
  const { t } = useTranslation();
  // Rules as last read from or saved to the server.
  const [settings, setSettings] = useState<FileTreeIgnoreSettings | null>(null);
  // Whether the rules dialog is open.
  const [dialogOpen, setDialogOpen] = useState(false);
  // True while a change is being saved, so it cannot be sent twice.
  const [saving, setSaving] = useState(false);

  const projectId = selectedProject?.projectId;
  const projectRoot = selectedProject?.fullPath || selectedProject?.path || '';

  const openDialog = useCallback(() => {
    if (!projectId) return;
    setSettings(null);
    setDialogOpen(true);
    void api.getFileTreeIgnore(projectId)
      .then(readSettings)
      .then(setSettings)
      .catch((error: unknown) => {
        console.error('Error loading ignore rules:', error);
        setDialogOpen(false);
        showToast(t('fileTree.ignore.loadFailed', 'Could not load the ignore rules'), 'error');
      });
  }, [projectId, showToast, t]);

  const closeDialog = useCallback(() => setDialogOpen(false), []);

  const savePatterns = useCallback(async (patterns: string[]) => {
    if (!projectId) return false;
    setSaving(true);
    try {
      setSettings(await readSettings(await api.setFileTreeIgnore(projectId, patterns)));
      onChanged();
      return true;
    } catch (error) {
      console.error('Error saving ignore rules:', error);
      showToast(t('fileTree.ignore.saveFailed', 'Could not save the ignore rules'), 'error');
      return false;
    } finally {
      setSaving(false);
    }
  }, [projectId, onChanged, showToast, t]);

  const ignoreItem = useCallback(async (item: FileTreeNode) => {
    if (!projectId) return;
    const pattern = ignorePatternFor(item, projectRoot);
    setSaving(true);
    try {
      // Read first: the stored list is replaced as a whole.
      const current = await readSettings(await api.getFileTreeIgnore(projectId));
      if (!current.patterns.includes(pattern)) {
        setSettings(await readSettings(await api.setFileTreeIgnore(projectId, [...current.patterns, pattern])));
      }
      onChanged();
      showToast(t('fileTree.ignore.added', 'Hidden "{{name}}" from the file tree', { name: item.name }), 'success');
    } catch (error) {
      console.error('Error adding ignore rule:', error);
      showToast(t('fileTree.ignore.saveFailed', 'Could not save the ignore rules'), 'error');
    } finally {
      setSaving(false);
    }
  }, [projectId, projectRoot, onChanged, showToast, t]);

  return { settings, dialogOpen, openDialog, closeDialog, savePatterns, ignoreItem, saving };
}
