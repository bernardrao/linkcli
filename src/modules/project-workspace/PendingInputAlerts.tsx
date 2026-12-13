import { useState } from 'react';
import { BellRing, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { NavigateFunction } from 'react-router-dom';

import { PERSON_ONLY_TOOL_NAMES } from '@/shared/constants';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { ReasonPrompt } from '@/shared/ui';
import type { AppTab, PendingInputItem, Project } from '@/shared/types';
import { describeThisDevice } from '@/shared/utils';
import { buildClaudeToolPermissionEntry, grantClaudeToolPermission } from '@/modules/chat';
import {
  useOptionalProjectActions,
  useProjectMainState,
} from '@/modules/project-workspace/context/ProjectsStateContext';
import { usePendingInputs } from '@/modules/project-workspace/context/PendingInputContext';
import {
  getPendingInputKind,
  readQuestions,
  summarizePendingInput,
} from '@/modules/project-workspace/utils/pendingInputSummary';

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
  // A stale request is not in the chat's own approval bar, so it always pops up.
  return items.filter((item) => item.stale || !(activeTab === 'chat' && item.sessionId === viewedSessionId));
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

type PermissionDecision = {
  allow: boolean;
  message?: string;
  /** What the user typed when denying; recorded in the collaboration log. */
  reason?: string;
  rememberEntry?: string | null;
  updatedInput?: unknown;
};

const readAlwaysPatterns = (context: unknown): string[] | null => {
  const value = context && typeof context === 'object' ? (context as Record<string, unknown>).always : undefined;
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : null;
};

const wantsLabelLists = (context: unknown): boolean =>
  Boolean(context && typeof context === 'object'
    && (context as Record<string, unknown>).answerFormat === 'label-lists');

/**
 * What "Always allow" remembers for a request: OpenCode's own `always`
 * patterns, or for Claude an allow rule (`Bash(git status:*)`, `Edit`) that
 * is also saved in the Claude settings, as the chat's banner does. Null when
 * the request cannot be remembered.
 */
function readAlwaysRule(item: PendingInputItem): { label: string; rememberEntry: string; saveClaudeRule: boolean } | null {
  if (PERSON_ONLY_TOOL_NAMES.has(item.toolName)) {
    return null;
  }
  const always = readAlwaysPatterns(item.context);
  if (always) {
    return always.length > 0 ? { label: always.join(', '), rememberEntry: 'always', saveClaudeRule: false } : null;
  }
  if (item.provider !== 'claude') {
    return null;
  }
  const entry = buildClaudeToolPermissionEntry(item.toolName, item.input);
  return entry ? { label: entry, rememberEntry: entry, saveClaudeRule: true } : null;
}

const buttonBase = 'rounded-md px-3 py-1.5 text-xs font-medium transition-colors';
const primaryButton = `${buttonBase} bg-primary text-primary-foreground hover:bg-primary/90`;
const outlineButton = `${buttonBase} border border-border text-foreground hover:bg-muted`;
const quietButton = `${buttonBase} font-normal text-muted-foreground hover:bg-muted hover:text-foreground`;

/**
 * Rendered by ProjectWorkspaceShell over the whole workspace: a pop-up for each
 * request a session is waiting on that is not on screen (another session, or
 * the Shell/Files/Git tab), so it is not missed. It says roughly what the
 * agent wants to do (Bash's own description and the command, the file path,
 * the URL) with what the agent said just before asking, and offers the
 * answers in place: Allow once / Always allow / Deny / Deny with a reason
 * (a short note the agent gets back) for a tool permission,
 * Build / Revise for a plan (a LinkCli work plan or decision only links to its card in the chat), the options of a single single-choice question. "Open" goes to the
 * session's chat for anything richer; "Later" hides that one request from the
 * pop-up (the Chat tab keeps its badge until it is answered).
 */
export default function PendingInputAlerts({ navigate }: { navigate: NavigateFunction }) {
  const { t } = useTranslation('common');
  const { sendMessage } = useWebSocket();
  const { activeTab, setActiveTab, selectedSession, routeSessionId } = useProjectMainState();
  const viewedSessionId = selectedSession?.id ?? routeSessionId;
  const unseen = filterUnseenPendingInputs(usePendingInputs(), activeTab, viewedSessionId);
  const projectActions = useOptionalProjectActions();
  // Requests put off with "Later" or answered here; the server clears answered ones.
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());
  // The request whose "Deny with a reason" box is open, if any.
  const [reasonForId, setReasonForId] = useState<string | null>(null);

  const visible = unseen.filter((item) => !dismissedIds.has(item.requestId));
  if (visible.length === 0) {
    return null;
  }

  const dismiss = (item: PendingInputItem) => {
    setDismissedIds((previous) => new Set(previous).add(item.requestId));
  };
  const goTo = (item: PendingInputItem) => {
    if (item.sessionId !== viewedSessionId) {
      navigate(`/session/${item.sessionId}`);
    }
    setActiveTab('chat');
  };
  const answer = (item: PendingInputItem, decision: PermissionDecision) => {
    sendMessage({ type: 'chat.permission-response', requestId: item.requestId, ...decision, device: describeThisDevice() });
    dismiss(item);
  };

  const deny = (item: PendingInputItem, reason = '') => {
    answer(item, reason
      ? { allow: false, reason, message: t('inputAlert.deniedWithReason', { defaultValue: 'User denied tool use: {{reason}}', reason }) }
      : { allow: false, message: t('inputAlert.denied', { defaultValue: 'User denied tool use' }) });
  };

  const renderActions = (item: PendingInputItem) => {
    const kind = getPendingInputKind(item);
    const openButton = (primary: boolean) => (
      <button type="button" onClick={() => goTo(item)} className={primary ? primaryButton : quietButton}>
        {t(primary ? 'inputAlert.go' : 'inputAlert.open', { defaultValue: primary ? 'Go' : 'Open' })}
      </button>
    );
    const laterButton = (
      <button type="button" onClick={() => dismiss(item)} className={quietButton}>
        {t('inputAlert.later', { defaultValue: 'Later' })}
      </button>
    );

    if (item.stale) {
      // Nothing waits on this answer any more: allowing asks the agent to redo the step.
      return (
        <>
          <button type="button" onClick={() => answer(item, { allow: true })} className={primaryButton}>
            {t('inputAlert.retry', { defaultValue: 'Redo it' })}
          </button>
          <button type="button" onClick={() => deny(item)} className={outlineButton}>
            {t('inputAlert.deny', { defaultValue: 'Deny' })}
          </button>
          {laterButton}
          {openButton(false)}
        </>
      );
    }

    // A work plan or a decision is answered on its card in the chat, where all of it shows.
    if (kind === 'permission' && PERSON_ONLY_TOOL_NAMES.has(item.toolName)) {
      return (
        <>
          {openButton(true)}
          {laterButton}
        </>
      );
    }

    if (kind === 'permission' && reasonForId === item.requestId) {
      return (
        <ReasonPrompt
          placeholder={t('inputAlert.reasonPlaceholder', { defaultValue: 'Why? The agent will see this (optional)' })}
          confirmLabel={t('inputAlert.deny', { defaultValue: 'Deny' })}
          cancelLabel={t('buttons.cancel', { defaultValue: 'Cancel' })}
          onConfirm={(reason) => deny(item, reason)}
          onCancel={() => setReasonForId(null)}
        />
      );
    }

    if (kind === 'permission') {
      const always = readAlwaysRule(item);
      return (
        <>
          <button type="button" onClick={() => answer(item, { allow: true })} className={primaryButton}>
            {t('inputAlert.allowOnce', { defaultValue: 'Allow once' })}
          </button>
          {always && (
            <button
              type="button"
              title={always.label}
              onClick={() => {
                if (always.saveClaudeRule) {
                  grantClaudeToolPermission(always.rememberEntry);
                }
                answer(item, { allow: true, rememberEntry: always.rememberEntry });
              }}
              className={outlineButton}
            >
              {t('inputAlert.alwaysAllow', { defaultValue: 'Always allow' })}
            </button>
          )}
          <button type="button" onClick={() => deny(item)} className={outlineButton}>
            {t('inputAlert.deny', { defaultValue: 'Deny' })}
          </button>
          <button type="button" onClick={() => setReasonForId(item.requestId)} className={quietButton}>
            {t('inputAlert.denyWithReason', { defaultValue: 'Deny with reason…' })}
          </button>
          {laterButton}
          {openButton(false)}
        </>
      );
    }

    if (kind === 'plan') {
      // The same answers as the plan card in the chat (Build / Revise).
      return (
        <>
          <button type="button" onClick={() => answer(item, { allow: true })} className={primaryButton}>
            {t('inputAlert.approvePlan', { defaultValue: 'Build it' })}
          </button>
          <button
            type="button"
            onClick={() => answer(item, { allow: false, message: t('inputAlert.revisePlanMessage', { defaultValue: 'User asked to revise the plan' }) })}
            className={outlineButton}
          >
            {t('inputAlert.revisePlan', { defaultValue: 'Revise' })}
          </button>
          {laterButton}
          {openButton(false)}
        </>
      );
    }

    const questions = readQuestions(item);
    const [question] = questions;
    if (kind === 'question' && !item.inputTruncated && questions.length === 1 && !question.multiSelect && question.options.length > 0) {
      const pick = (label: string) => {
        const updatedInput = wantsLabelLists(item.context)
          ? { answers: [[label]] }
          : { ...(item.input as Record<string, unknown>), answers: { [question.question]: label } };
        answer(item, { allow: true, updatedInput });
      };
      return (
        <>
          {question.options.map((option) => (
            <button
              key={option.label}
              type="button"
              title={option.description}
              onClick={() => pick(option.label)}
              className={outlineButton}
            >
              {option.label}
            </button>
          ))}
          {laterButton}
          {openButton(false)}
        </>
      );
    }

    return (
      <>
        {openButton(true)}
        {laterButton}
      </>
    );
  };

  return (
    <div
      className="pointer-events-none fixed inset-x-0 top-14 z-[60] flex flex-col items-center gap-2 px-3"
      role="region"
      aria-label={t('inputAlert.region', { defaultValue: 'Waiting for your input' })}
    >
      {visible.slice(0, MAX_VISIBLE_ALERTS).map((item) => {
        const sessionTitle = findSessionTitle(projectActions?.projects, item.sessionId);
        const summary = summarizePendingInput(item, t);
        const always = getPendingInputKind(item) === 'permission' && !item.stale ? readAlwaysRule(item) : null;
        return (
          <div
            key={item.requestId}
            role="alert"
            className="animate-in fade-in-0 slide-in-from-top-2 pointer-events-auto flex w-full max-w-md items-start gap-3 rounded-xl border border-amber-500/40 bg-card/95 p-3 shadow-lg backdrop-blur"
          >
            <BellRing className="mt-0.5 h-4 w-4 shrink-0 animate-pulse text-amber-500" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">{t('inputAlert.title', { defaultValue: 'Waiting for your input' })}</p>
              <p className="mt-0.5 truncate text-xs text-muted-foreground" title={sessionTitle ?? undefined}>
                {sessionTitle ?? t('inputAlert.aSession', { defaultValue: 'A session' })}
                {item.toolName && getPendingInputKind(item) === 'permission' && (
                  <span className="ml-1">· {item.toolName}</span>
                )}
              </p>
              <p className="mt-1.5 text-sm text-foreground">{summary.action}</p>
              {item.stale && (
                <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">
                  {t('inputAlert.staleNote', { defaultValue: 'The server restarted before this was answered, so the request itself has lapsed. "Redo it" asks the agent to do this step again (it will ask once more).' })}
                </p>
              )}
              {item.reason && item.reason !== summary.action && (
                <p className="mt-1 line-clamp-3 text-xs italic text-muted-foreground" title={item.reason}>
                  {t('inputAlert.reason', { defaultValue: 'Agent: {{reason}}', reason: item.reason })}
                </p>
              )}
              {summary.detail && (
                <pre title={summary.detail} className="mt-1 line-clamp-4 max-h-24 overflow-hidden whitespace-pre-wrap break-all rounded-md bg-muted/60 px-2 py-1 font-mono text-[11px] text-foreground/80">
                  {summary.detail}
                </pre>
              )}
              {always && (
                <p className="mt-1 truncate text-[11px] text-muted-foreground" title={always.label}>
                  {t('inputAlert.alwaysCovers', { defaultValue: 'Always allow covers: {{rule}}', rule: always.label })}
                </p>
              )}
              <div className="mt-2 flex flex-wrap gap-2">{renderActions(item)}</div>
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
        );
      })}
      {visible.length > MAX_VISIBLE_ALERTS && (
        <p className="pointer-events-auto rounded-full bg-card/95 px-3 py-1 text-xs text-muted-foreground shadow">
          {t('inputAlert.more', { defaultValue: '+{{count}} more', count: visible.length - MAX_VISIBLE_ALERTS })}
        </p>
      )}
    </div>
  );
}
