import { useState } from 'react';

import { cn } from '@/shared/utils';

type ReasonPromptProps = {
  /** Shown in the empty box, e.g. "Why? (optional)". */
  placeholder: string;
  confirmLabel: string;
  cancelLabel: string;
  /** Gets the trimmed text; empty when nothing was typed. */
  onConfirm: (reason: string) => void;
  onCancel: () => void;
  className?: string;
};

/**
 * A small box for a few words of explanation with confirm / cancel buttons.
 * Rendered by project-workspace's PendingInputAlerts and chat's
 * PermissionRequestsBanner for "Deny with a reason". Enter confirms,
 * Shift+Enter starts a new line, Escape cancels.
 */
export function ReasonPrompt({ placeholder, confirmLabel, cancelLabel, onConfirm, onCancel, className }: ReasonPromptProps) {
  const [reason, setReason] = useState('');
  const confirm = () => onConfirm(reason.trim());

  return (
    <div className={cn('w-full space-y-2', className)}>
      <textarea
        autoFocus
        rows={2}
        value={reason}
        maxLength={2000}
        placeholder={placeholder}
        onChange={(event) => setReason(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            confirm();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            onCancel();
          }
        }}
        className="w-full resize-y rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          {cancelLabel}
        </button>
        <button
          type="button"
          onClick={confirm}
          className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
        >
          {confirmLabel}
        </button>
      </div>
    </div>
  );
}
