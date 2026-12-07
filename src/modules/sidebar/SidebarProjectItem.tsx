import { memo, useEffect, useRef, useState } from 'react';
import { Check, CheckSquare, ChevronRight, Edit3, Folder, FolderOpen, MoreHorizontal, Plus, Star, Trash2, X } from 'lucide-react';
import type { TFunction } from 'i18next';

import { ActionMenu } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { LLMProvider, MCPServerStatus, Project, ProjectSession, SessionWithProvider, SidebarSessionSelection } from '@/shared/types';
import { getTaskIndicatorStatus } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import TaskIndicator from '@/modules/sidebar/TaskIndicator';
import SidebarProjectSessions from '@/modules/sidebar/SidebarProjectSessions';
import { useCompactSidebar } from '@/modules/sidebar/hooks/useCompactSidebar';

type SidebarProjectItemProps = {
  project: Project;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  isExpanded: boolean;
  isDeleting: boolean;
  isStarred: boolean;
  /** Resolved for this row: only the project being renamed re-renders on a keystroke. */
  isEditing: boolean;
  renameDraft: string;
  includeOffPagePins?: boolean;
  sessions: SessionWithProvider[];
  initialSessionsLoaded: boolean;
  isLoadingMoreSessions: boolean;
  currentTime: Date;
  /** The session being renamed, when it belongs to this project. */
  sessionRenameId: string | null;
  sessionRenameDraft: string;
  tasksEnabled: boolean;
  mcpServerStatus: MCPServerStatus;
  onRenameDraftChange: (name: string) => void;
  onToggleProject: (projectId: string) => void;
  onProjectSelect: (project: Project) => void;
  onToggleStarProject: (projectId: string) => void;
  onStartEditingProject: (project: Project) => void;
  onCancelEditingProject: () => void;
  onSaveProjectName: (projectId: string, nextName: string) => void;
  onDeleteProject: (project: Project) => void;
  onSessionSelect: (session: SessionWithProvider, projectName: string) => void;
  onArchiveSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string, sessionTitle: string) => void;
  onForkSession?: (session: SessionWithProvider) => void;
  onLoadMoreSessions: (projectId: string) => void;
  activeSessions: ReadonlySet<string>;
  backgroundSessionIds: ReadonlySet<string>;
  attentionSessionIds: ReadonlySet<string>;
  onNewSession: (project: Project) => void;
  onStartEditingSession: (projectId: string, sessionId: string, initialName: string) => void;
  onCancelEditingSession: () => void;
  onSaveEditingSession: (projectName: string, sessionId: string, summary: string, provider: LLMProvider) => void;
  /** The sessions ticked in this project's list, or null when it is not the one selecting. */
  selectedSessionIds: ReadonlySet<string> | null;
  onSetSessionSelection: (selection: SidebarSessionSelection) => void;
  onToggleSessionSelected: (projectId: string, sessionId: string) => void;
  onCancelSessionSelection: () => void;
  onDeleteSelectedSessions: (sessionIds: string[]) => void;
  t: TFunction;
};

const getSessionCountDisplay = (project: Project, sessions: SessionWithProvider[]): string => {
  const total = Number(project.sessionMeta?.total ?? sessions.length);
  return String(total);
};

/**
 * Rendered by SidebarProjectList for one project, drawn as a folder in a file
 * tree: a one-line row (chevron, folder, name, session count) that opens to its
 * sessions, and one "…" menu holding new session, select, favourite, rename and
 * remove.
 */
function SidebarProjectItem({
  project,
  selectedProject,
  selectedSession,
  isExpanded,
  isDeleting,
  isStarred,
  isEditing,
  renameDraft,
  includeOffPagePins = true,
  sessions,
  initialSessionsLoaded,
  isLoadingMoreSessions,
  currentTime,
  sessionRenameId,
  sessionRenameDraft,
  tasksEnabled,
  mcpServerStatus,
  onRenameDraftChange,
  onToggleProject,
  onProjectSelect,
  onToggleStarProject,
  onStartEditingProject,
  onCancelEditingProject,
  onSaveProjectName,
  onDeleteProject,
  onSessionSelect,
  onArchiveSession,
  onDeleteSession,
  onForkSession,
  onLoadMoreSessions,
  activeSessions,
  backgroundSessionIds,
  attentionSessionIds,
  onNewSession,
  onStartEditingSession,
  onCancelEditingSession,
  onSaveEditingSession,
  selectedSessionIds,
  onSetSessionSelection,
  onToggleSessionSelected,
  onCancelSessionSelection,
  onDeleteSelectedSessions,
  t,
}: SidebarProjectItemProps) {
  // Project identity is tracked by the DB-assigned `projectId` everywhere
  // after the projectName → projectId migration.
  const isSelected = selectedProject?.projectId === project.projectId;
  const totalSessionCount = Number(project.sessionMeta?.total ?? sessions.length);
  const sessionCountDisplay = getSessionCountDisplay(project, sessions);
  const taskStatus = getTaskIndicatorStatus(project, mcpServerStatus);
  const mobileRenameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isEditing || !mobileRenameInputRef.current) {
      return;
    }

    let animationFrame = 0;
    const revealInput = () => {
      window.cancelAnimationFrame(animationFrame);
      animationFrame = window.requestAnimationFrame(() => {
        mobileRenameInputRef.current?.scrollIntoView({ block: 'center', inline: 'nearest' });
      });
    };

    revealInput();
    window.visualViewport?.addEventListener('resize', revealInput);

    return () => {
      window.cancelAnimationFrame(animationFrame);
      window.visualViewport?.removeEventListener('resize', revealInput);
    };
  }, [isEditing]);

  const isCompact = useCompactSidebar();

  const toggleProject = () => onToggleProject(project.projectId);
  const toggleStarProject = () => onToggleStarProject(project.projectId);

  const saveProjectName = () => {
    onSaveProjectName(project.projectId, renameDraft);
  };

  // Keeps the desktop "…" visible while its menu is open, not only on hover.
  const [isMenuOpen, setIsMenuOpen] = useState(false);

  const startNewSession = () => {
    onProjectSelect(project);
    onNewSession(project);
  };

  // Selecting works on the listed rows, so the list opens if it was folded.
  // Unfold first: toggling a project drops any open selection.
  const startSelectingSessions = () => {
    if (!isExpanded) {
      toggleProject();
    }
    onSetSessionSelection({ projectId: project.projectId, sessionIds: new Set() });
  };

  const projectMenu = (
    // The menu is portalled, but React still bubbles its clicks through here;
    // stopping them keeps a menu pick from also folding or opening the project.
    <span
      className="flex"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <ActionMenu
        label={t('projects.options')}
        ariaLabel={`${t('projects.options')}: ${project.displayName}`}
        icon={MoreHorizontal}
        iconOnly
        portal
        variant="ghost"
        size="icon"
        onOpenChange={setIsMenuOpen}
        triggerClassName={isCompact
          ? 'h-8 w-8 rounded-lg text-muted-foreground hover:bg-muted'
          : 'h-6 w-6 rounded text-muted-foreground hover:bg-accent hover:text-foreground'}
        menuClassName="w-[240px] rounded-xl p-1.5 shadow-xl"
        header={(
          <div className="mb-1 border-b border-border px-3 py-2">
            <p className="truncate text-xs font-medium text-foreground" title={project.displayName}>{project.displayName}</p>
            <p className="mt-0.5 truncate text-[11px] text-muted-foreground" title={project.fullPath}>{project.fullPath}</p>
          </div>
        )}
        items={[
          { key: 'new-session', label: t('projects.newSession'), icon: Plus, onSelect: startNewSession },
          {
            key: 'select',
            label: t('projects.selectSessions'),
            icon: CheckSquare,
            disabled: totalSessionCount === 0,
            onSelect: startSelectingSessions,
          },
          {
            key: 'star',
            label: isStarred ? t('tooltips.removeFromFavorites') : t('tooltips.addToFavorites'),
            icon: Star,
            onSelect: toggleStarProject,
          },
          {
            key: 'rename',
            label: t('projects.renameProject'),
            icon: Edit3,
            showDividerBefore: true,
            onSelect: () => onStartEditingProject(project),
          },
          {
            key: 'delete',
            label: t('projects.deleteProject'),
            icon: Trash2,
            isDanger: true,
            onSelect: () => onDeleteProject(project),
          },
        ]}
      />
    </span>
  );

  const selectAndToggleProject = () => {
    if (selectedProject?.projectId !== project.projectId) {
      onProjectSelect(project);
    }

    toggleProject();
  };

  const activateRow = isCompact ? toggleProject : selectAndToggleProject;
  const FolderIcon = isExpanded ? FolderOpen : Folder;

  return (
    <div className={cn(isDeleting && 'pointer-events-none opacity-50')}>
      {/* Sticky so an open folder keeps its name in view while its sessions scroll. */}
      <div className={cn('group sticky top-0 z-10 bg-background', isCompact && 'px-2')}>
        <div
          role="button"
          tabIndex={0}
          aria-expanded={isExpanded}
          className={cn(
            'flex w-full cursor-pointer select-none items-center gap-1.5 rounded-md px-1.5 text-left outline-none transition-colors',
            'hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring',
            isCompact ? 'h-11 active:bg-accent' : 'h-8',
            isSelected && 'bg-accent/50',
          )}
          onClick={isEditing ? undefined : activateRow}
          onKeyDown={(event) => {
            if (isEditing || event.target !== event.currentTarget) return;
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              activateRow();
            }
          }}
        >
          {/* On a phone the open/closed folder says it all; the arrow would only cost width. */}
          {!isCompact && (
            <ChevronRight
              className={cn('h-3.5 w-3.5 flex-shrink-0 text-muted-foreground transition-transform duration-150', isExpanded && 'rotate-90')}
              aria-hidden="true"
            />
          )}
          <FolderIcon
            className={cn('flex-shrink-0 fill-amber-400/25 text-amber-500 dark:text-amber-400', isCompact ? 'h-[18px] w-[18px]' : 'h-4 w-4')}
            aria-hidden="true"
          />

          {isEditing ? (
            <div className="flex min-w-0 flex-1 items-center gap-1" onClick={(event) => event.stopPropagation()}>
              <input
                ref={isCompact ? mobileRenameInputRef : undefined}
                type="text"
                value={renameDraft}
                onChange={(event) => onRenameDraftChange(event.target.value)}
                className={cn(
                  'min-w-0 flex-1 rounded border border-primary/40 bg-background px-1.5 text-foreground focus:border-primary focus:outline-none',
                  // 16px keeps iOS from zooming into the field.
                  isCompact ? 'h-8 text-base' : 'h-6 text-sm',
                )}
                placeholder={t('projects.projectNamePlaceholder')}
                autoFocus
                autoComplete="off"
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    saveProjectName();
                  }
                  if (event.key === 'Escape') {
                    // Cancelling the rename must not also close the code editor.
                    event.stopPropagation();
                    onCancelEditingProject();
                  }
                }}
              />
              <button
                type="button"
                className={cn('flex flex-shrink-0 items-center justify-center rounded text-green-600 hover:bg-green-50 dark:text-green-400 dark:hover:bg-green-900/20', isCompact ? 'h-8 w-8' : 'h-6 w-6')}
                onClick={saveProjectName}
                title={t('tooltips.save')}
              >
                <Check className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                className={cn('flex flex-shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent', isCompact ? 'h-8 w-8' : 'h-6 w-6')}
                onClick={onCancelEditingProject}
                title={t('tooltips.cancel')}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <>
              <span className="min-w-0 flex-1 truncate text-sm text-foreground" title={project.fullPath}>
                {project.displayName}
              </span>
              {isStarred && (
                <Star className="h-3 w-3 flex-shrink-0 fill-current text-yellow-500 dark:text-yellow-400" aria-label={t('projects.starred')} />
              )}
              {tasksEnabled && (
                <TaskIndicator status={taskStatus} size="xs" className="hidden flex-shrink-0 md:inline-flex" />
              )}
              {isCompact ? (
                <>
                  <span className="flex-shrink-0 text-[11px] tabular-nums text-muted-foreground">{sessionCountDisplay}</span>
                  {projectMenu}
                </>
              ) : (
                // Desktop: the count, swapped for the "…" on hover (or while its menu is open).
                <span className="relative flex h-6 w-7 flex-shrink-0 items-center justify-end">
                  <span
                    className={cn(
                      'text-[11px] tabular-nums text-muted-foreground transition-opacity',
                      isMenuOpen ? 'opacity-0' : 'group-focus-within:opacity-0 group-hover:opacity-0',
                    )}
                  >
                    {sessionCountDisplay}
                  </span>
                  <span
                    className={cn(
                      'absolute inset-y-0 right-0 flex items-center transition-opacity',
                      isMenuOpen ? 'opacity-100' : 'touch:opacity-100 opacity-0 focus-within:opacity-100 group-hover:opacity-100',
                    )}
                  >
                    {projectMenu}
                  </span>
                </span>
              )}
            </>
          )}
        </div>
      </div>

      <SidebarProjectSessions
        project={project}
        isExpanded={isExpanded}
        includeOffPagePins={includeOffPagePins}
        sessions={sessions}
        selectedSession={selectedSession}
        initialSessionsLoaded={initialSessionsLoaded}
        hasMoreSessions={Boolean(project.sessionMeta?.hasMore)}
        isLoadingMoreSessions={isLoadingMoreSessions}
        activeSessions={activeSessions}
        backgroundSessionIds={backgroundSessionIds}
        attentionSessionIds={attentionSessionIds}
        currentTime={currentTime}
        sessionRenameId={sessionRenameId}
        sessionRenameDraft={sessionRenameDraft}
        onRenameDraftChange={onRenameDraftChange}
        onStartEditingSession={onStartEditingSession}
        onCancelEditingSession={onCancelEditingSession}
        onSaveEditingSession={onSaveEditingSession}
        onProjectSelect={onProjectSelect}
        onSessionSelect={onSessionSelect}
        onArchiveSession={onArchiveSession}
        onDeleteSession={onDeleteSession}
        onForkSession={onForkSession}
        onLoadMoreSessions={onLoadMoreSessions}
        onNewSession={onNewSession}
        selectedSessionIds={selectedSessionIds}
        onSetSessionSelection={onSetSessionSelection}
        onToggleSessionSelected={onToggleSessionSelected}
        onCancelSessionSelection={onCancelSessionSelection}
        onDeleteSelectedSessions={onDeleteSelectedSessions}
        t={t}
      />
    </div>
  );
}

/**
 * Memoized: a websocket session delta re-renders the sidebar roughly every
 * 0.5-2s during a run, and a rename keystroke re-renders it per character.
 *
 * Both renames are resolved to scalars by SidebarProjectList and the sorted
 * session array is cached per project, so a keystroke changes props on exactly
 * one row and every other row's compare succeeds. See sidebarRowProps.test.tsx.
 */
export default memo(SidebarProjectItem);
