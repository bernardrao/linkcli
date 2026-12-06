import { useTranslation } from 'react-i18next';
import { Download, Loader2 } from 'lucide-react';

import { ActionMenu } from '@/shared/ui';
import type { ChatMessage, DiffLine, LLMProvider, Project } from '@/shared/types';
import { TRANSCRIPT_EXPORT_FORMATS, useTranscriptExport } from '@/modules/chat/hooks/useTranscriptExport';

type ChatExportMenuProps = {
  messages: ChatMessage[];
  sessionTitle?: string;
  provider: LLMProvider | string;
  selectedProject?: Project | null;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  /** Loads the rest of the paged conversation before exporting. */
  onLoadFullTranscript?: () => Promise<ChatMessage[]>;
};

/**
 * Rendered by chat's ChatMessagesPane header on desktop so the open
 * conversation can be downloaded as a self-contained web page, as Markdown, or
 * as JSON. Phones export from the composer's tools menu instead.
 */
export default function ChatExportMenu(props: ChatExportMenuProps) {
  const { t } = useTranslation('chat');
  const {
    canExport,
    busyFormat,
    includeSideQuestions,
    setIncludeSideQuestions,
    runExport,
  } = useTranscriptExport(props);

  if (!canExport) {
    return null;
  }

  return (
    <ActionMenu
      icon={busyFormat ? Loader2 : Download}
      iconOnly
      label={t('export.trigger')}
      ariaLabel={t('export.trigger')}
      triggerClassName="h-8 w-8 rounded-lg border border-border/50 text-muted-foreground hover:bg-accent hover:text-foreground"
      menuClassName="w-[260px] rounded-xl p-1.5 shadow-xl"
      header={(
        <div className="space-y-1.5 border-b border-border px-3 py-2">
          <p className="text-xs font-medium text-foreground">{t('export.heading')}</p>
          {/*
            The side-question asides are not part of the session, so the file leaves them
            out unless this stays on. It is drawn as a checkbox (not a menu
            item) so it does not close the menu when it is toggled.
          */}
          <label className="flex cursor-pointer select-none items-center gap-2 rounded-md px-1 py-0.5 text-xs text-muted-foreground hover:text-foreground">
            <input
              type="checkbox"
              className="h-3.5 w-3.5 accent-primary"
              checked={includeSideQuestions}
              onChange={(event) => setIncludeSideQuestions(event.target.checked)}
            />
            {t('export.includeSideQuestions')}
          </label>
        </div>
      )}
      items={TRANSCRIPT_EXPORT_FORMATS.map((format) => ({
        key: format.id,
        label: t(format.labelKey),
        description: t(format.descriptionKey),
        icon: format.icon,
        loading: busyFormat === format.id,
        onSelect: () => { void runExport(format.id); },
      }))}
    />
  );
}
