import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EyeOff, Loader2 } from 'lucide-react';

import type { FileTreeIgnoreSettings } from '@/shared/types';

type FileTreeIgnoreDialogProps = {
  // null while the rules are loading.
  settings: FileTreeIgnoreSettings | null;
  saving: boolean;
  onSave: (patterns: string[]) => Promise<boolean>;
  onClose: () => void;
};

/** Rendered by FileTree: edits the project's gitignore-style rules for what the file tree hides. */
export default function FileTreeIgnoreDialog({ settings, saving, onSave, onClose }: FileTreeIgnoreDialogProps) {
  const { t } = useTranslation();
  // The rules being edited, one per line. FileTree remounts the dialog when the
  // stored rules arrive, so this starts from them.
  const [draft, setDraft] = useState(() => settings?.patterns.join('\n') ?? '');

  const handleSave = async () => {
    const saved = await onSave(draft.split('\n'));
    if (saved) onClose();
  };

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="file-tree-ignore-title"
        className="mx-4 flex max-h-[85vh] w-full max-w-md flex-col rounded-lg border border-border bg-background p-4 shadow-lg"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onClose();
        }}
      >
        <div className="mb-3 flex items-center gap-2">
          <EyeOff className="h-4 w-4 text-muted-foreground" />
          <h3 id="file-tree-ignore-title" className="font-medium text-foreground">
            {t('fileTree.ignore.title', 'Hidden files and folders')}
          </h3>
        </div>
        <p className="mb-2 text-xs text-muted-foreground">
          {t(
            'fileTree.ignore.help',
            'One rule per line, in .gitignore syntax, applied on top of the project .gitignore. "/dist/" hides the top-level dist folder, "*.log" every log file, and "!build/" shows a folder hidden by default.',
          )}
        </p>
        {settings ? (
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={8}
            spellCheck={false}
            autoFocus
            placeholder={'/dist/\n*.log'}
            className="min-h-32 w-full flex-1 resize-y rounded-md border border-input bg-background px-2 py-1.5 font-mono text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            disabled={saving}
          />
        ) : (
          <div className="flex h-32 items-center justify-center">
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          </div>
        )}
        {settings && settings.builtIn.length > 0 && (
          <p className="mt-2 text-xs text-muted-foreground">
            {t('fileTree.ignore.builtIn', 'Hidden by default:')}{' '}
            <span className="font-mono">{settings.builtIn.join(', ')}</span>
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded-md px-3 py-1.5 text-sm transition-colors hover:bg-accent"
          >
            {t('common.cancel', 'Cancel')}
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={saving || !settings}
            className="flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
          >
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {t('fileTree.ignore.save', 'Save')}
          </button>
        </div>
      </div>
    </div>
  );
}
