import { memo, useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { EllipsisIcon, EraserIcon, Loader2Icon, MessageSquareIcon, XIcon } from 'lucide-react';

import { cn } from '@/shared/utils';
import { useComposerMenuAnchor } from '@/modules/chat/hooks/useComposerMenuAnchor';
import { TRANSCRIPT_EXPORT_FORMATS } from '@/modules/chat/hooks/useTranscriptExport';
import {
  ComposerMenuHeading,
  ComposerMenuItem,
  ComposerMenuSeparator,
  ComposerMenuSurface,
} from '@/modules/chat/composer/ComposerMenuPrimitives';
import type { TranscriptExportFormat } from '@/modules/chat/utils/chatExport';

type ComposerToolsMenuProps = {
  /** Clears the session's context; absent when the session cannot be cleared. */
  onClearContext?: () => void;
  /** A running turn is still writing to the context, so clearing waits for it. */
  isClearContextDisabled: boolean;
  onToggleCommandMenu: () => void;
  slashCommandsCount: number;
  /** Shown only while the composer holds text, as the desktop clear button is. */
  onClearInput?: () => void;
  /** Downloads the conversation; absent while there is nothing to export. */
  onExportTranscript?: (format: TranscriptExportFormat) => void;
  /** The format still being built, shown with a spinner. */
  exportingFormat?: TranscriptExportFormat | null;
  /** Whether the export keeps side-question asides (off by default). */
  includeSideQuestions?: boolean;
  onIncludeSideQuestionsChange?: (include: boolean) => void;
  className?: string;
};

/**
 * Rendered by chat's ChatComposer (phones and desktop): the less frequent
 * footer tools — commands, clear context, clear input and the transcript
 * export — in one popover. Attaching files stays a separate button.
 */
function ComposerToolsMenu({
  onClearContext,
  isClearContextDisabled,
  onToggleCommandMenu,
  slashCommandsCount,
  onClearInput,
  onExportTranscript,
  exportingFormat = null,
  includeSideQuestions = false,
  onIncludeSideQuestionsChange,
  className,
}: ComposerToolsMenuProps) {
  const { t } = useTranslation('chat');
  // Whether the popover is showing; the trigger toggles it and every row closes it.
  const [isOpen, setIsOpen] = useState(false);
  const close = useCallback(() => setIsOpen(false), []);
  const { triggerRef, menuRef, anchor, updateAnchor } = useComposerMenuAnchor(isOpen, close, 16 * 16, 'left');
  const ariaLabel = t('composer.toolsMenu', { defaultValue: 'More tools' });

  const runAndClose = (action: () => void) => () => {
    setIsOpen(false);
    action();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          updateAnchor();
          setIsOpen((current) => !current);
        }}
        className={cn(
          'relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
          isOpen && 'bg-accent text-foreground',
          className,
        )}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-label={ariaLabel}
        title={ariaLabel}
      >
        {exportingFormat ? <Loader2Icon className="h-4 w-4 animate-spin" /> : <EllipsisIcon className="h-4 w-4" />}
      </button>

      {isOpen && anchor && createPortal(
        <ComposerMenuSurface anchor={anchor} menuRef={menuRef} ariaLabel={ariaLabel}>
          <ComposerMenuItem
            role="menuitem"
            icon={<MessageSquareIcon className="h-4 w-4" />}
            label={t('input.showAllCommands')}
            isSelected={false}
            onSelect={runAndClose(onToggleCommandMenu)}
            trailing={slashCommandsCount > 0 ? (
              <span className="rounded-full bg-primary px-1.5 text-[10px] font-bold leading-4 text-primary-foreground">
                {slashCommandsCount}
              </span>
            ) : undefined}
          />
          {onClearContext && (
            <ComposerMenuItem
              role="menuitem"
              icon={<EraserIcon className="h-4 w-4" />}
              label={t('misc.clearContext')}
              isSelected={false}
              disabled={isClearContextDisabled}
              onSelect={runAndClose(onClearContext)}
            />
          )}
          {onClearInput && (
            <ComposerMenuItem
              role="menuitem"
              icon={<XIcon className="h-4 w-4" />}
              label={t('input.clearInput', { defaultValue: 'Clear input' })}
              isSelected={false}
              onSelect={runAndClose(onClearInput)}
            />
          )}
          {onExportTranscript && (
            <>
              <ComposerMenuSeparator />
              <ComposerMenuHeading>{t('export.heading')}</ComposerMenuHeading>
              {onIncludeSideQuestionsChange && (
                // Side-question asides are not part of the session, so the file
                // leaves them out unless this is on. A checkbox, not a menu row,
                // so toggling it keeps the menu open.
                <label className="flex cursor-pointer select-none items-center gap-2 px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground">
                  <input
                    type="checkbox"
                    className="h-3.5 w-3.5 accent-primary"
                    checked={includeSideQuestions}
                    onChange={(event) => onIncludeSideQuestionsChange(event.target.checked)}
                  />
                  {t('export.includeSideQuestions')}
                </label>
              )}
              {TRANSCRIPT_EXPORT_FORMATS.map((format) => {
                const FormatIcon = format.icon;
                return (
                  <ComposerMenuItem
                    key={format.id}
                    role="menuitem"
                    icon={<FormatIcon className="h-4 w-4" />}
                    label={t(format.labelKey)}
                    isSelected={false}
                    disabled={exportingFormat !== null}
                    onSelect={runAndClose(() => onExportTranscript(format.id))}
                    trailing={exportingFormat === format.id
                      ? <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
                      : undefined}
                  />
                );
              })}
            </>
          )}
        </ComposerMenuSurface>,
        document.body,
      )}
    </>
  );
}

/** Memoized: the composer re-renders on every keystroke and these props only change when input empties or fills. */
export default memo(ComposerToolsMenu);
