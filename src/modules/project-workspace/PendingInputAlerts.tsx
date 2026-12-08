import { useState } from 'react';
import { BellRing, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { NavigateFunction } from 'react-router-dom';

import { MCP_ELICITATION_TOOL_NAME } from '@/shared/constants';
import type { AppTab, PendingInputItem, Project } from '@/shared/types';
import {
  useOptionalProjectActions,
  useProjectMainState,
} from '@/modules/project-workspace/context/ProjectsStateContext';
import { usePendingInputs } from '@/modules/project-workspace/context/PendingInputContext';

const MAX_VISIBLE_ALERTS = 3;

/**
 * The pending requests the user cannot see right now: every one except those
 * of the session on screen while the Chat tab is showing, where the answer UI
 * is already in front of them. Shared by the pop-up and WorkspaceHeader's badge.
 */
export function filterUnseenPendingInputs(
  items: PendingInputItem[],
  activeTab: AppTab,
  viewedSessionId: string | null | undefined,
): PendingInputItem[] {
  return items.filter((item) => !(activeTab === 'chat' && item.sessionId === viewedSessionId));
}

function findSessionTitle(projects: Project[] | undefined, sessionId: string): string | null {
  for (const project of projects ?? []) {
    const session = project.sessions?.find((candidate) => candidate.id === sessionId);
    if (session) {
      const title = String(session.summary || session.name || '').trim();
      return title ? `${project.displayName} · ${title}` : project.displayName;
    }
  }
  return null;
}

/**
 * Rendered by ProjectWorkspaceShell over the whole workspace: a pop-up for each
 * request a session is waiting on that is not on screen (another session, or
 * the Shell/Files/Git tab), so it is not missed. "Go" opens that session's
 * chat, where it is answered; "Later" hides that one request from the pop-up
 * (the Chat tab keeps its badge until it is answered).
 */
export default function PendingInputAlerts({ navigate }: { navigate: NavigateFunction }) {
  const { t } = useTranslation('common');
  const { activeTab, setActiveTab, selectedSession, routeSessionId } = useProjectMainState();
  const viewedSessionId = selectedSession?.id ?? routeSessionId;
  const unseen = filterUnseenPendingInputs(usePendingInputs(), activeTab, viewedSessionId);
  const projectActions = useOptionalProjectActions();
  // Requests the user put off with "Later"; they stay badged but stop popping up.
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());

  const visible = unseen.filter((item) => !dismissedIds.has(item.requestId));
  if (visible.length === 0) {
    return null;
  }

  const goTo = (item: PendingInputItem) => {
    if (item.sessionId !== viewedSessionId) {
      navigate(`/session/${item.sessionId}`);
    }
    setActiveTab('chat');
  };
  const dismiss = (item: PendingInputItem) => {
    setDismissedIds((previous) => new Set(previous).add(item.requestId));
  };

  const describe = (item: PendingInputItem) => {
    if (item.toolName === 'AskUserQuestion') {
      return t('inputAlert.question', { defaultValue: 'has a question for you' });
    }
    if (item.toolName === MCP_ELICITATION_TOOL_NAME) {
      return t('inputAlert.elicitation', { defaultValue: 'needs information from you' });
    }
    return t('inputAlert.permission', { defaultValue: 'wants permission to use {{tool}}', tool: item.toolName || 'a tool' });
  };

  return (
    <div
      className="pointer-events-none fixed inset-x-0 top-14 z-[60] flex flex-col items-center gap-2 px-3"
      role="region"
      aria-label={t('inputAlert.region', { defaultValue: 'Waiting for your input' })}
    >
      {visible.slice(0, MAX_VISIBLE_ALERTS).map((item) => (
        <div
          key={item.requestId}
          role="alert"
          className="animate-in fade-in-0 slide-in-from-top-2 pointer-events-auto flex w-full max-w-md items-start gap-3 rounded-xl border border-amber-500/40 bg-card/95 p-3 shadow-lg backdrop-blur"
        >
          <BellRing className="mt-0.5 h-4 w-4 shrink-0 animate-pulse text-amber-500" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-foreground">{t('inputAlert.title', { defaultValue: 'Waiting for your input' })}</p>
            <p className="mt-0.5 truncate text-xs text-muted-foreground" title={findSessionTitle(projectActions?.projects, item.sessionId) ?? undefined}>
              {findSessionTitle(projectActions?.projects, item.sessionId) ?? t('inputAlert.aSession', { defaultValue: 'A session' })}
            </p>
            <p className="mt-0.5 text-xs text-foreground/80">{describe(item)}</p>
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                onClick={() => goTo(item)}
                className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
              >
                {t('inputAlert.go', { defaultValue: 'Go' })}
              </button>
              <button
                type="button"
                onClick={() => dismiss(item)}
                className="rounded-md px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                {t('inputAlert.later', { defaultValue: 'Later' })}
              </button>
            </div>
          </div>
          <button
            type="button"
            onClick={() => dismiss(item)}
            aria-label={t('inputAlert.later', { defaultValue: 'Later' })}
            className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
      {visible.length > MAX_VISIBLE_ALERTS && (
        <p className="pointer-events-auto rounded-full bg-card/95 px-3 py-1 text-xs text-muted-foreground shadow">
          {t('inputAlert.more', { defaultValue: '+{{count}} more', count: visible.length - MAX_VISIBLE_ALERTS })}
        </p>
      )}
    </div>
  );
}
