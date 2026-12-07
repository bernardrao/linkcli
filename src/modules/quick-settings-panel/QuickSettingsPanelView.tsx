import { memo, useCallback, useEffect, useMemo } from 'react';

import { usePaletteOpsRegister } from '@/modules/command-palette';
import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';
import { useUiPreferences, useSetUiPreference } from '@/shared/context/UiPreferencesContext';
import { useTheme } from '@/shared/context/ThemeContext';
import { useQuickSettingsPanelState } from '@/modules/quick-settings-panel/hooks/useQuickSettingsPanelState';
import type { PreferenceToggleKey, QuickSettingsPreferences } from '@/shared/types';
import QuickSettingsContent from '@/modules/quick-settings-panel/QuickSettingsContent';
import QuickSettingsPanelHeader from '@/modules/quick-settings-panel/QuickSettingsPanelHeader';

/**
 * Exported as QuickSettingsPanel and rendered by the project-workspace module as
 * its quick settings drawer — an overlay by default, docked into the workspace
 * row when pinned. Desktop toggles it from the workspace header
 * (`toggleQuickSettings` palette op); phones open it from the sidebar menu
 * (`openQuickSettings`).
 */
function QuickSettingsPanelView() {
  const { isMobile } = useDeviceSettings({ trackPWA: false });
  const canPin = !isMobile;
  const {
    isOpen,
    isPinned,
    close,
    open,
    toggle,
    togglePin,
  } = useQuickSettingsPanelState({ canPin });
  usePaletteOpsRegister({ openQuickSettings: open, toggleQuickSettings: toggle });
  const { isDarkMode } = useTheme();
  const preferences = useUiPreferences();
  const setPreference = useSetUiPreference();
  const quickSettingsPreferences = useMemo<QuickSettingsPreferences>(() => ({
    showRawParameters: preferences.showRawParameters,
    showThinking: preferences.showThinking,
    sendByCtrlEnter: preferences.sendByCtrlEnter,
    voiceEnabled: preferences.voiceEnabled,
  }), [
    preferences.sendByCtrlEnter,
    preferences.showRawParameters,
    preferences.showThinking,
    preferences.voiceEnabled,
  ]);

  const handlePreferenceChange = useCallback(
    (key: PreferenceToggleKey, value: boolean) => {
      setPreference(key, value);
    },
    [setPreference],
  );

  // Escape dismisses an open overlay. The overlay is the topmost layer, so it
  // must see the key before the handlers underneath it — the chat's
  // capture-phase abort-on-Escape and the editor's close-on-Escape — and
  // consume it; window capture runs ahead of both. Keys another layer already
  // consumed (e.g. the composer's own `/` menu closing) are left alone.
  useEffect(() => {
    if (!isOpen || isPinned) {
      return undefined;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      close();
    };

    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => {
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
    };
  }, [close, isOpen, isPinned]);

  const panelBody = (
    <div className="flex h-full flex-col">
      <QuickSettingsPanelHeader
        isPinned={isPinned}
        canPin={canPin}
        onTogglePin={togglePin}
        onClose={close}
      />
      <div className="flex min-h-0 flex-1 flex-col">
        <QuickSettingsContent
          isDarkMode={isDarkMode}
          preferences={quickSettingsPreferences}
          onPreferenceChange={handlePreferenceChange}
        />
      </div>
    </div>
  );

  return (
    <>
      {/* Docked: a layout column while open, gone while collapsed from the header button (the pin is kept). */}
      {isPinned ? (
        isOpen && (
          <div className="relative h-full w-64 flex-shrink-0 border-l border-border bg-background">
            {panelBody}
          </div>
        )
      ) : (
        <div
          className={`fixed right-0 top-0 z-[9999] h-full w-64 transform border-l border-border bg-background shadow-xl transition-transform duration-150 ease-out ${isOpen ? 'translate-x-0' : 'translate-x-full'} ${isMobile ? 'h-screen' : ''}`}
        >
          {panelBody}
        </div>
      )}

      {isOpen && !isPinned && (
        <div
          className="fixed inset-0 z-[9998] bg-background/80 backdrop-blur-sm transition-opacity duration-150 ease-out"
          onClick={close}
        />
      )}
    </>
  );
}

export default memo(QuickSettingsPanelView);
