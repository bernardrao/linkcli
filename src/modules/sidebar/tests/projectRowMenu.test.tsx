import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, describe, it, vi } from 'vitest';

import type { Project, SidebarSessionSelection } from '@/shared/types';

/**
 * A project is drawn as a folder: a one-line row that opens to its sessions,
 * with one "…" menu for everything else — new session, select sessions,
 * favourite, rename and remove. Picking from the menu must not also fold or
 * open the folder.
 */

let isCompactLayout = false;

vi.mock('@/modules/sidebar/hooks/useCompactSidebar', () => ({
  useCompactSidebar: () => isCompactLayout,
}));

vi.mock('@/modules/sidebar/SidebarProjectSessions', () => ({ default: () => null }));

const { default: SidebarProjectItem } = await import('@/modules/sidebar/SidebarProjectItem');

const t = ((key: string) => key) as unknown as TFunction;

const PROJECT: Project = {
  projectId: 'p1',
  path: '/work/my-app',
  fullPath: '/work/my-app',
  displayName: 'my-app',
  isStarred: false,
  sessions: [],
  sessionMeta: { hasMore: false, total: 3 },
};

const handlers = {
  onToggleProject: vi.fn(),
  onProjectSelect: vi.fn(),
  onToggleStarProject: vi.fn(),
  onNewSession: vi.fn(),
  onStartEditingProject: vi.fn(),
  onDeleteProject: vi.fn(),
  onSetSessionSelection: vi.fn(),
};

const renderRow = (overrides: { isExpanded?: boolean; isStarred?: boolean; project?: Project } = {}) => {
  const noop = () => {};
  return render(
    <SidebarProjectItem
      project={overrides.project ?? PROJECT}
      selectedProject={null}
      selectedSession={null}
      isExpanded={overrides.isExpanded ?? false}
      isDeleting={false}
      isStarred={overrides.isStarred ?? false}
      isEditing={false}
      renameDraft=""
      sessions={[]}
      initialSessionsLoaded
      isLoadingMoreSessions={false}
      currentTime={new Date('2026-12-07T00:00:00Z')}
      sessionRenameId={null}
      sessionRenameDraft=""
      tasksEnabled={false}
      mcpServerStatus={null}
      onRenameDraftChange={noop}
      onToggleProject={handlers.onToggleProject}
      onProjectSelect={handlers.onProjectSelect}
      onToggleStarProject={handlers.onToggleStarProject}
      onStartEditingProject={handlers.onStartEditingProject}
      onCancelEditingProject={noop}
      onSaveProjectName={noop}
      onDeleteProject={handlers.onDeleteProject}
      onSessionSelect={noop}
      onArchiveSession={noop}
      onDeleteSession={noop}
      onLoadMoreSessions={noop}
      activeSessions={new Set()}
      backgroundSessionIds={new Set()}
      attentionSessionIds={new Set()}
      onNewSession={handlers.onNewSession}
      onStartEditingSession={noop}
      onCancelEditingSession={noop}
      onSaveEditingSession={noop}
      selectedSessionIds={null}
      onSetSessionSelection={handlers.onSetSessionSelection}
      onToggleSessionSelected={noop}
      onCancelSessionSelection={noop}
      onDeleteSelectedSessions={noop}
      t={t}
    />,
  );
};

// The row itself, not the "…" trigger inside it (which also has aria-expanded).
const folderRow = () => document.querySelector<HTMLElement>('[role="button"][tabindex="0"]')!;
const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'projects.options: my-app' }));
const menuItem = (label: string) => screen.getByRole('menuitem', { name: label }) as HTMLButtonElement;

beforeEach(() => {
  isCompactLayout = false;
  Object.values(handlers).forEach((handler) => handler.mockReset());
});

describe.each([false, true])('project folder row (compact: %s)', (compact) => {
  beforeEach(() => {
    isCompactLayout = compact;
  });

  it('opens and closes the folder from the row, by click or keyboard', () => {
    renderRow();
    fireEvent.click(folderRow());
    fireEvent.keyDown(folderRow(), { key: 'Enter' });
    assert.deepEqual(handlers.onToggleProject.mock.calls, [['p1'], ['p1']]);
  });

  it('keeps every action in one menu instead of separate buttons', () => {
    renderRow();
    assert.equal(screen.queryByTitle('tooltips.renameProject'), null);
    assert.equal(screen.queryByTitle('tooltips.deleteProject'), null);

    openMenu();
    assert.deepEqual(
      screen.getAllByRole('menuitem').map((item) => item.textContent),
      ['projects.newSession', 'projects.selectSessions', 'tooltips.addToFavorites', 'projects.renameProject', 'projects.deleteProject'],
    );
    assert.equal(handlers.onToggleProject.mock.calls.length, 0, 'opening the menu does not fold the project');
  });

  it('starts a new session in the project', () => {
    renderRow();
    openMenu();
    fireEvent.click(menuItem('projects.newSession'));
    assert.equal(handlers.onNewSession.mock.calls[0][0], PROJECT);
    assert.equal(handlers.onToggleProject.mock.calls.length, 0);
  });

  it('selecting opens an empty selection and unfolds a folded project', () => {
    renderRow({ isExpanded: false });
    openMenu();
    fireEvent.click(menuItem('projects.selectSessions'));
    const selection = handlers.onSetSessionSelection.mock.calls[0][0] as SidebarSessionSelection;
    assert.equal(selection.projectId, 'p1');
    assert.equal(selection.sessionIds.size, 0);
    assert.deepEqual(handlers.onToggleProject.mock.calls, [['p1']]);
  });

  it('selecting leaves an unfolded project open', () => {
    renderRow({ isExpanded: true });
    openMenu();
    fireEvent.click(menuItem('projects.selectSessions'));
    assert.equal(handlers.onToggleProject.mock.calls.length, 0);
  });

  it('offers no selection in a project without sessions', () => {
    renderRow({ project: { ...PROJECT, sessionMeta: { hasMore: false, total: 0 } } });
    openMenu();
    assert.equal(menuItem('projects.selectSessions').disabled, true);
  });

  it('stars and unstars from the menu', () => {
    renderRow({ isStarred: true });
    openMenu();
    fireEvent.click(menuItem('tooltips.removeFromFavorites'));
    assert.deepEqual(handlers.onToggleStarProject.mock.calls, [['p1']]);
  });

  it('renames and removes from the menu', () => {
    renderRow();
    openMenu();
    fireEvent.click(menuItem('projects.renameProject'));
    assert.equal(handlers.onStartEditingProject.mock.calls[0][0], PROJECT);

    openMenu();
    fireEvent.click(menuItem('projects.deleteProject'));
    assert.equal(handlers.onDeleteProject.mock.calls[0][0], PROJECT);
    assert.equal(handlers.onToggleProject.mock.calls.length, 0);
  });
});
