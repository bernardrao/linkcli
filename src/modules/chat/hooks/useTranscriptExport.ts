import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Braces, FileCode2, FileText } from 'lucide-react';

import type { ChatMessage, DiffLine, LLMProvider, Project } from '@/shared/types';
import {
  downloadTranscriptExport,
  type TranscriptExportFormat,
} from '@/modules/chat/utils/chatExport';

/** The download formats, in menu order, with the chat-namespace keys that label them. */
export const TRANSCRIPT_EXPORT_FORMATS: Array<{
  id: TranscriptExportFormat;
  icon: typeof FileText;
  labelKey: string;
  descriptionKey: string;
}> = [
  { id: 'html', icon: FileCode2, labelKey: 'export.html.label', descriptionKey: 'export.html.description' },
  { id: 'markdown', icon: FileText, labelKey: 'export.markdown.label', descriptionKey: 'export.markdown.description' },
  { id: 'json', icon: Braces, labelKey: 'export.json.label', descriptionKey: 'export.json.description' },
];

type UseTranscriptExportOptions = {
  messages: ChatMessage[];
  sessionTitle?: string;
  provider: LLMProvider | string;
  selectedProject?: Project | null;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  /**
   * Loads the rest of the conversation before exporting. The transcript is
   * paged, so `messages` is usually only its tail; without this a long session
   * would export as its last twenty messages.
   */
  onLoadFullTranscript?: () => Promise<ChatMessage[]>;
};

/**
 * Used by chat's ChatExportMenu (desktop transcript header) and ChatInterface
 * (the phone composer's tools menu) to download the open conversation as a web
 * page, Markdown or JSON, tracking which format is still being built.
 */
export function useTranscriptExport({
  messages,
  sessionTitle,
  provider,
  selectedProject,
  createDiff,
  onLoadFullTranscript,
}: UseTranscriptExportOptions) {
  const { t } = useTranslation('chat');
  // Building a large transcript takes long enough to notice, and the download
  // only appears at the end — without this the trigger looks unresponsive.
  const [busyFormat, setBusyFormat] = useState<TranscriptExportFormat | null>(null);
  // Whether the side-question asides go into the file. Off by default, so a plain export
  // matches what the session itself saw.
  const [includeSideQuestions, setIncludeSideQuestions] = useState(false);

  const runExport = useCallback(async (format: TranscriptExportFormat) => {
    setBusyFormat(format);
    try {
      const fullMessages = (await onLoadFullTranscript?.()) ?? messages;
      await downloadTranscriptExport(format, {
        messages: fullMessages.length > 0 ? fullMessages : messages,
        sessionTitle: sessionTitle?.trim() || t('export.untitled'),
        provider,
        selectedProject,
        createDiff,
        includeSideQuestions,
      });
    } catch (error) {
      console.error('Failed to export conversation:', error);
    } finally {
      setBusyFormat(null);
    }
  }, [createDiff, includeSideQuestions, messages, onLoadFullTranscript, provider, selectedProject, sessionTitle, t]);

  return {
    canExport: messages.length > 0,
    busyFormat,
    includeSideQuestions,
    setIncludeSideQuestions,
    runExport,
  };
}
