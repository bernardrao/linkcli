import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import type { AppTab, ServerEvent } from '@/shared/types';
import type { buildClaudeToolPermissionEntry as BuildClaudeToolPermissionEntry } from '@/modules/chat';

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

const sendMessage = vi.fn();
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ sendMessage }),
}));

const grantClaudeToolPermission = vi.fn();
vi.mock('@/modules/chat', async () => {
  const permissions = await vi.importActual<{ buildClaudeToolPermissionEntry: typeof BuildClaudeToolPermissionEntry }>(
    '@/modules/chat/utils/chatPermissions',
  );
  return {
    buildClaudeToolPermissionEntry: permissions.buildClaudeToolPermissionEntry,
    grantClaudeToolPermission: (entry: string) => grantClaudeToolPermission(entry),
  };
});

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
  sendMessage.mockReset();
  grantClaudeToolPermission.mockReset();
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
  assert.ok(screen.getByText('Run a command'));
  assert.equal(badgeText(), '1');

  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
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

test('a permission says what it will do and is answered in place', () => {
  render(app());
  emit({
    kind: 'input_pending',
    requestId: 'r1',
    sessionId: 's1',
    provider: 'claude',
    toolName: 'Bash',
    input: { command: 'git status --short', description: 'Show changed files' },
    inputTruncated: false,
    reason: 'Let me see what is uncommitted.',
  });
  assert.ok(screen.getByText('Agent: Let me see what is uncommitted.'));
  assert.ok(screen.getByText('Show changed files'));
  assert.ok(screen.getByText('git status --short'));
  assert.ok(screen.getByText('Always allow covers: Bash(git status:*)'));

  fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
  assert.deepEqual(grantClaudeToolPermission.mock.calls, [['Bash(git status:*)']]);
  assert.deepEqual(sendMessage.mock.calls, [[{
    type: 'chat.permission-response',
    requestId: 'r1',
    allow: true,
    rememberEntry: 'Bash(git status:*)',
    // jsdom's user agent names no device; the server then labels it itself.
    device: null,
  }]]);
  // Answered: gone from the pop-up; the badge waits for the server to clear it.
  assert.equal(alertCount(), 0);
});

test('deny and allow once send their answers', () => {
  render(app());
  emit({ kind: 'input_pending', requestId: 'r1', sessionId: 's1', provider: 'claude', toolName: 'Edit', input: { file_path: '/src/a.ts' }, inputTruncated: false });
  emit({ kind: 'input_pending', requestId: 'r2', sessionId: 's2', provider: 'claude', toolName: 'Write', input: { file_path: '/src/b.ts' }, inputTruncated: false });
  assert.ok(screen.getByText('/src/a.ts'));
  assert.ok(screen.getByText('Write a file'));

  fireEvent.click(screen.getAllByRole('button', { name: 'Deny' })[0]);
  fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
  assert.deepEqual(sendMessage.mock.calls.map(([message]) => [message.requestId, message.allow]), [['r1', false], ['r2', true]]);
  assert.equal(alertCount(), 0);
});

test('deny with a reason sends the reason to the agent and the log', () => {
  render(app());
  emit({ kind: 'input_pending', requestId: 'r1', sessionId: 's1', provider: 'claude', toolName: 'Bash', input: { command: 'rm -rf build' }, inputTruncated: false });

  fireEvent.click(screen.getByRole('button', { name: 'Deny with reason…' }));
  // The answer buttons give way to the reason box until it is cancelled or sent.
  assert.equal(screen.queryByRole('button', { name: 'Allow once' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByRole('button', { name: 'Deny with reason…' }));

  fireEvent.change(screen.getByRole('textbox'), { target: { value: '  use make clean  ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
  const [[message]] = sendMessage.mock.calls;
  assert.deepEqual([message.allow, message.reason, message.message], [false, 'use make clean', 'User denied tool use: use make clean']);
  assert.equal(alertCount(), 0);
});

test('a request left over from before a restart pops up even in its own chat, and "Redo it" allows it', () => {
  mainState.activeTab = 'chat';
  render(app());
  // A live request of the viewed chat is left to the chat's own approval bar...
  emit({ kind: 'input_pending', requestId: 'live', sessionId: 's1', provider: 'claude', toolName: 'Bash', input: { command: 'ls' }, inputTruncated: false });
  assert.equal(alertCount(), 0);
  // ...but a stale one is not in that bar, so it pops up here.
  emit({ kind: 'input_pending', requestId: 'r1', sessionId: 's1', provider: 'claude', toolName: 'Bash', input: { command: 'npm test' }, inputTruncated: true, stale: true });
  assert.equal(alertCount(), 1);
  assert.ok(screen.getByText(/server restarted before this was answered/));
  assert.equal(screen.queryByRole('button', { name: 'Allow once' }), null);
  assert.equal(screen.queryByRole('button', { name: 'Always allow' }), null);

  fireEvent.click(screen.getByRole('button', { name: 'Redo it' }));
  const [[message]] = sendMessage.mock.calls;
  assert.deepEqual([message.requestId, message.allow], ['r1', true]);
  assert.equal(alertCount(), 0);
});

test('OpenCode\'s "Always allow" approves its own patterns', () => {
  render(app());
  emit({
    kind: 'input_pending',
    requestId: 'r1',
    sessionId: 's1',
    provider: 'opencode',
    toolName: 'bash',
    input: { command: 'npm test', patterns: ['npm test'] },
    context: { patterns: ['npm test'], always: ['npm *'] },
    inputTruncated: false,
  });
  assert.ok(screen.getByText('npm test'));
  fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
  assert.equal(grantClaudeToolPermission.mock.calls.length, 0);
  assert.equal(sendMessage.mock.calls[0][0].rememberEntry, 'always');
});

test('a single question offers its options as buttons', () => {
  render(app());
  const question = { question: 'Which database?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] };
  emit({
    kind: 'input_pending',
    requestId: 'r1',
    sessionId: 's1',
    provider: 'claude',
    toolName: 'AskUserQuestion',
    input: { questions: [question] },
    inputTruncated: false,
  });
  assert.ok(screen.getByText('Which database?'));
  fireEvent.click(screen.getByRole('button', { name: 'Postgres' }));
  assert.deepEqual(sendMessage.mock.calls[0][0].updatedInput, {
    questions: [question],
    answers: { 'Which database?': 'Postgres' },
  });
});

test('a multi-select or cut question is answered in the chat instead', () => {
  render(app());
  emit({
    kind: 'input_pending',
    requestId: 'r1',
    sessionId: 's1',
    provider: 'claude',
    toolName: 'AskUserQuestion',
    input: { questions: [{ question: 'Which ones?', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }] },
    inputTruncated: false,
  });
  assert.equal(screen.queryByRole('button', { name: 'A' }), null);
  assert.ok(screen.getByRole('button', { name: 'Go' }));
});

test('a plan can be approved or sent back for revision in place', () => {
  render(app());
  emit({ kind: 'input_pending', requestId: 'r1', sessionId: 's1', provider: 'claude', toolName: 'ExitPlanMode', input: { plan: '1. Add the table' }, inputTruncated: false });
  emit({ kind: 'input_pending', requestId: 'r2', sessionId: 's2', provider: 'claude', toolName: 'ExitPlanMode', input: { plan: '1. Drop it' }, inputTruncated: false });
  assert.ok(screen.getByText('1. Add the table'));

  fireEvent.click(screen.getAllByRole('button', { name: 'Build it' })[0]);
  fireEvent.click(screen.getByRole('button', { name: 'Revise' }));
  assert.deepEqual(sendMessage.mock.calls.map(([message]) => [message.requestId, message.allow, message.message]), [
    ['r1', true, undefined],
    ['r2', false, 'User asked to revise the plan'],
  ]);
});

test('a work plan or decision only links to its card in the chat', () => {
  render(app());
  emit({ kind: 'input_pending', requestId: 'r1', sessionId: 's1', provider: 'claude', toolName: 'mcp__linkcli__decision_request', input: { pipelineId: 'p1' } });
  assert.equal(alertCount(), 1);
  assert.equal(screen.queryByRole('button', { name: 'Allow once' }), null);
  assert.equal(screen.queryByRole('button', { name: 'Always allow' }), null);
  assert.equal(screen.queryByText(/Always allow covers/), null);
  fireEvent.click(screen.getByRole('button', { name: 'Go' }));
  assert.deepEqual(mainState.setActiveTab.mock.calls, [['chat']]);
  assert.equal(sendMessage.mock.calls.length, 0);
});
