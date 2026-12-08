import { useCallback, useEffect, useRef } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';

import { useTheme } from '@/shared/context/ThemeContext';
import type { Project, ProjectSession } from '@/shared/types';
import { useShellConnection } from '@/modules/shell/hooks/useShellConnection';
import { useShellTerminal } from '@/modules/shell/hooks/useShellTerminal';

type UseShellRuntimeOptions = {
  selectedProject: Project | null | undefined;
  selectedSession: ProjectSession | null | undefined;
  initialCommand: string | null | undefined;
  isPlainShell: boolean;
  // Terminal mode: an interactive shell instead of the agent CLI (Shell tab switch).
  terminalMode: boolean;
  bypassPermissions: boolean;
  minimal: boolean;
  autoConnect: boolean;
  isRestarting: boolean;
  onProcessComplete?: ((exitCode: number) => void) | null;
  onOutputRef?: MutableRefObject<(() => void) | null>;
};

type UseShellRuntimeResult = {
  terminalContainerRef: RefObject<HTMLDivElement>;
  terminalRef: MutableRefObject<Terminal | null>;
  wsRef: MutableRefObject<WebSocket | null>;
  isConnected: boolean;
  isInitialized: boolean;
  isConnecting: boolean;
  // A live Claude CLI was launched in the other theme and keeps those colours
  // until it is restarted.
  isClaudeThemeOutdated: boolean;
  connectToShell: (options?: { forceRestart?: boolean }) => void;
  disconnectFromShell: (options?: { suppressAutoConnect?: boolean }) => void;
};

export function useShellRuntime({
  selectedProject,
  selectedSession,
  initialCommand,
  isPlainShell,
  terminalMode,
  bypassPermissions,
  minimal,
  autoConnect,
  isRestarting,
  onProcessComplete,
  onOutputRef,
}: UseShellRuntimeOptions): UseShellRuntimeResult {
  const { isDarkMode } = useTheme();
  const terminalContainerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const selectedProjectRef = useRef(selectedProject);
  const selectedSessionRef = useRef(selectedSession);
  const initialCommandRef = useRef(initialCommand);
  const isPlainShellRef = useRef(isPlainShell);
  const terminalModeRef = useRef(terminalMode);
  const bypassPermissionsRef = useRef(bypassPermissions);
  const isDarkModeRef = useRef(isDarkMode);
  const onProcessCompleteRef = useRef(onProcessComplete);
  const lastSessionIdRef = useRef<string | null>(selectedSession?.id ?? null);

  // Keep mutable values in refs so websocket handlers always read current data.
  useEffect(() => {
    selectedProjectRef.current = selectedProject;
    selectedSessionRef.current = selectedSession;
    initialCommandRef.current = initialCommand;
    isPlainShellRef.current = isPlainShell;
    terminalModeRef.current = terminalMode;
    bypassPermissionsRef.current = bypassPermissions;
    isDarkModeRef.current = isDarkMode;
    onProcessCompleteRef.current = onProcessComplete;
  }, [selectedProject, selectedSession, initialCommand, isPlainShell, terminalMode, bypassPermissions, isDarkMode, onProcessComplete]);

  const closeSocket = useCallback(() => {
    const activeSocket = wsRef.current;
    if (!activeSocket) {
      return;
    }

    if (
      activeSocket.readyState === WebSocket.OPEN ||
      activeSocket.readyState === WebSocket.CONNECTING
    ) {
      activeSocket.close();
    }

    wsRef.current = null;
  }, []);

  const { isInitialized, clearTerminalScreen, disposeTerminal } = useShellTerminal({
    terminalContainerRef,
    terminalRef,
    fitAddonRef,
    wsRef,
    selectedProject,
    minimal,
    isRestarting,
    closeSocket,
  });

  const {
    isConnected,
    isConnecting,
    claudeLaunchColorScheme,
    connectToShell,
    disconnectFromShell,
  } = useShellConnection({
    wsRef,
    terminalRef,
    fitAddonRef,
    selectedProjectRef,
    selectedSessionRef,
    initialCommandRef,
    isPlainShellRef,
    terminalModeRef,
    bypassPermissionsRef,
    isDarkModeRef,
    onProcessCompleteRef,
    isInitialized,
    autoConnect,
    closeSocket,
    clearTerminalScreen,
    onOutputRef,
  });

  const isClaudeThemeOutdated =
    isConnected &&
    claudeLaunchColorScheme !== null &&
    claudeLaunchColorScheme !== (isDarkMode ? 'dark' : 'light');

  useEffect(() => {
    if (!isRestarting) {
      return;
    }

    disconnectFromShell({ suppressAutoConnect: true });
    disposeTerminal();
  }, [disconnectFromShell, disposeTerminal, isRestarting]);

  useEffect(() => {
    if (selectedProject) {
      return;
    }

    disconnectFromShell();
    disposeTerminal();
  }, [disconnectFromShell, disposeTerminal, selectedProject]);

  useEffect(() => {
    const currentSessionId = selectedSession?.id ?? null;
    // The terminal belongs to the project, not to a session: leave it attached.
    if (lastSessionIdRef.current !== currentSessionId && isInitialized && !terminalModeRef.current) {
      disconnectFromShell();
    }

    lastSessionIdRef.current = currentSessionId;
  }, [disconnectFromShell, isInitialized, selectedSession?.id]);

  // Switching between the agent CLI and the terminal drops this socket; the
  // auto-connect then attaches to the other pty (each keeps running on the
  // server, so switching back finds it as it was).
  const lastTerminalModeRef = useRef(terminalMode);
  useEffect(() => {
    if (lastTerminalModeRef.current === terminalMode) {
      return;
    }
    lastTerminalModeRef.current = terminalMode;
    if (isInitialized) {
      disconnectFromShell();
    }
  }, [disconnectFromShell, isInitialized, terminalMode]);

  return {
    terminalContainerRef,
    terminalRef,
    wsRef,
    isConnected,
    isInitialized,
    isConnecting,
    isClaudeThemeOutdated,
    connectToShell,
    disconnectFromShell,
  };
}
