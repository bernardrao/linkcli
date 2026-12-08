import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import type { AppTab, ServerEvent } from '@/shared/types';

/**
 * A question or tool permission waiting in a session nobody is looking at (or
 * behind the Shell/Files tab) used to go unseen. The server now announces every
 * pending request to every page; the workspace pops up an alert for each one
 * that is not on screen and badges the Chat tab until it is answered.
 */

// What the workspace would be showing; each test sets it before rendering.
const mainState: {
  activeTab: AppTab;
  selectedSession: { id: string } | null;
  routeSessionId: string | null;
  setActiveTab: ReturnType<typeof vi.fn>;
} = { activeTab: 'chat', selectedSession: null, routeSessionId: null, setActiveTab: vi.fn() };

vi.mock('@/modules/project-workspace/context/ProjectsStateContext', () => ({
  useProjectMainState: () => mainState,
  useOptionalProjectActions: () => ({
    projects: [{ name: 'p', displayName: 'Demo', sessions: [{ id: 's1', summary: 'Fix the build' }] }],
  }),
}));

const { PendingInputProvider } = await import('@/modules/project-workspace/context/PendingInputContext');
const { default: PendingInputAlerts } = await import('@/modules/project-workspace/PendingInputAlerts');
const { default: WorkspaceTabs } = await import('@/modules/project-workspace/WorkspaceTabs');
const { filterUnseenPendingInputs } = await import('@/modules/project-workspace/PendingInputAlerts');
const { usePendingInputs } = await import('@/modules/project-workspace/context/PendingInputContext');

let listeners: Array<(event: ServerEvent) => void> = [];
const subscribe = (listener: (event: ServerEvent) => void) => {
  listeners.push(listener);
  return () => {
    listeners = listeners.filter((entry) => entry !== listener);
  };
};
const emit = (frame: Record<string, unknown>) => {
  act(() => listeners.forEach((listener) => listener(frame as unknown as ServerEvent)));
};

function Badge() {
  const count = filterUnseenPendingInputs(usePendingInputs(), mainState.activeTab, mainState.selectedSession?.id).length;
  return (
    <WorkspaceTabs
      activeTab={mainState.activeTab}
      setActiveTab={() => undefined}
      shouldShowTasksTab={false}
      shouldShowBrowserTab={false}
      pendingInputCount={count}
    />
  );
}

const navigate = vi.fn();
const app = () => (
  <PendingInputProvider subscribe={subscribe}>
    <Badge />
    <PendingInputAlerts navigate={navigate} />
  </PendingInputProvider>
);

const alertCount = () => screen.queryAllByRole('alert').length;
const badgeText = () => document.querySelector('[aria-label$="waiting for your input"]')?.textContent ?? null;

vi.mock('@/modules/plugins', () => ({
  usePlugins: () => ({ plugins: [] }),
  PluginIcon: () => null,
}));

beforeEach(() => {
  listeners = [];
  navigate.mockReset();
  mainState.activeTab = 'shell';
  mainState.selectedSession = { id: 's1' };
  mainState.routeSessionId = 's1';
  mainState.setActiveTab = vi.fn();
});

afterEach(() => cleanup());

test('a request behind another tab pops up, badges Chat, and "Go" opens the chat', () => {
  render(app());
  assert.equal(alertCount(), 0);
  assert.equal(badgeText(), null);

  emit({ kind: 'input_pending', requestId: 'r1', sessionId: 's1', provider: 'claude', toolName: 'AskUserQuestion' });
  assert.equal(alertCount(), 1);
  assert.ok(screen.getByText('Demo · Fix the build'));
  assert.ok(screen.getByText('has a question for you'));
  assert.equal(badgeText(), '1');

  fireEvent.click(screen.getByRole('button', { name: 'Go' }));
  // Same session: only the tab changes.
  assert.equal(navigate.mock.calls.length, 0);
  assert.deepEqual(mainState.setActiveTab.mock.calls, [['chat']]);
});

test('a request in another session navigates there; "Later" hides it but keeps the badge', () => {
  mainState.activeTab = 'chat';
  render(app());
  emit({ kind: 'input_pending_snapshot', items: [
    { requestId: 'r1', sessionId: 's1', provider: 'claude', toolName: 'Bash' },
    { requestId: 'r2', sessionId: 's2', provider: 'claude', toolName: 'Bash' },
  ] });
  // s1 is on screen in Chat, where its own answer UI is showing.
  assert.equal(alertCount(), 1);
  assert.ok(screen.getByText('wants permission to use Bash'));
  assert.equal(badgeText(), '1');

  fireEvent.click(screen.getByRole('button', { name: 'Go' }));
  assert.deepEqual(navigate.mock.calls, [['/session/s2']]);

  fireEvent.click(screen.getAllByRole('button', { name: 'Later' })[0]);
  assert.equal(alertCount(), 0);
  assert.equal(badgeText(), '1');

  emit({ kind: 'input_cleared', requestId: 'r2', sessionId: 's2' });
  assert.equal(badgeText(), null);
});

test('the end of a run clears all of its session\'s requests', () => {
  render(app());
  emit({ kind: 'input_pending', requestId: 'r1', sessionId: 's1', provider: 'claude', toolName: 'Bash' });
  emit({ kind: 'input_pending', requestId: 'r2', sessionId: 's1', provider: 'claude', toolName: 'Edit' });
  assert.equal(alertCount(), 2);
  emit({ kind: 'input_cleared', requestId: null, sessionId: 's1' });
  assert.equal(alertCount(), 0);
  assert.equal(badgeText(), null);
});

test('a reconnect drops the list until the server snapshot refills it', () => {
  render(app());
  emit({ kind: 'input_pending', requestId: 'r1', sessionId: 's1', provider: 'claude', toolName: 'Bash' });
  emit({ kind: 'input_pending', requestId: 'r2', sessionId: 's2', provider: 'claude', toolName: 'Bash' });
  assert.equal(alertCount(), 2);
  emit({ kind: 'websocket_reconnected' });
  assert.equal(alertCount(), 0);
  emit({ kind: 'input_pending_snapshot', items: [{ requestId: 'r2', sessionId: 's2', provider: 'claude', toolName: 'Bash' }] });
  assert.equal(alertCount(), 1);
});
