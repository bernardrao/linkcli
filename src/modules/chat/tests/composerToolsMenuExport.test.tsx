import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useCallback } from 'react';
import { beforeEach, describe, it, vi } from 'vitest';

import ComposerToolsMenu from '@/modules/chat/composer/ComposerToolsMenu';
import { useTranscriptExport } from '@/modules/chat/hooks/useTranscriptExport';
import type { ChatMessage } from '@/shared/types';
import type * as ReactI18nextModule from 'react-i18next';
import type * as ChatExportModule from '@/modules/chat/utils/chatExport';

/**
 * The transcript is exported from the composer's tools menu. The export leaves
 * side-question asides out unless the operator asks for them, with one
 * option in the menu, off until it is turned on.
 */

const downloadTranscriptExport = vi.fn();

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18nextModule>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

vi.mock('@/modules/chat/utils/chatExport', async (importOriginal) => {
  const actual = await importOriginal<typeof ChatExportModule>();
  return { ...actual, downloadTranscriptExport: (...args: unknown[]) => downloadTranscriptExport(...args) };
});

const messages: ChatMessage[] = [{ id: 'm1', type: 'user', content: 'hello', timestamp: '2026-10-26T10:00:00.000Z' }];

/** Wires the menu to the export hook the way ChatInterface does. */
function Harness() {
  const exportState = useTranscriptExport({ messages, sessionTitle: 'S', provider: 'claude', createDiff: () => [] });
  const { runExport } = exportState;
  const onExport = useCallback((format: Parameters<typeof runExport>[0]) => { void runExport(format); }, [runExport]);
  return (
    <ComposerToolsMenu
      isClearContextDisabled={false}
      onToggleCommandMenu={() => {}}
      slashCommandsCount={0}
      onExportTranscript={onExport}
      exportingFormat={exportState.busyFormat}
      includeSideQuestions={exportState.includeSideQuestions}
      onIncludeSideQuestionsChange={exportState.setIncludeSideQuestions}
    />
  );
}

const openMenu = () => {
  fireEvent.click(screen.getByRole('button', { name: 'composer.toolsMenu' }));
  screen.getByText('export.markdown.label');
};

const option = () => screen.getByRole('checkbox', { name: 'export.includeSideQuestions' }) as HTMLInputElement;

const includeFlags = () => downloadTranscriptExport.mock.calls.map(([, input]) => String((input as { includeSideQuestions?: unknown }).includeSideQuestions ?? false));

beforeEach(() => {
  downloadTranscriptExport.mockReset();
  downloadTranscriptExport.mockResolvedValue(undefined);
});

describe('ComposerToolsMenu transcript export', () => {
  it('offers the side-question option, off by default, and exports without them', async () => {
    render(<Harness />);
    openMenu();

    assert.equal(option().checked, false);

    await act(async () => { fireEvent.click(screen.getByText('export.markdown.label')); });
    await waitFor(() => assert.equal(downloadTranscriptExport.mock.calls.length, 1));
    assert.deepEqual(includeFlags(), ['false']);
  });

  it('turned on, keeps the menu open and exports with includeSideQuestions: true', async () => {
    render(<Harness />);
    openMenu();

    await act(async () => { fireEvent.click(option()); });
    assert.equal(option().checked, true, 'the option is on and the menu still open');

    await act(async () => { fireEvent.click(screen.getByText('export.markdown.label')); });
    await waitFor(() => assert.equal(downloadTranscriptExport.mock.calls.length, 1));
    assert.deepEqual(includeFlags(), ['true']);
  });
});
