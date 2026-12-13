import { Check, ChevronDown, MessageSquare, Terminal, Folder, GitBranch, ClipboardCheck, MonitorPlay, Server, UsersRound, type LucideIcon } from 'lucide-react';
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import type { Dispatch, KeyboardEvent, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';

import { Tooltip, PillBar, Pill } from '@/shared/ui';
import type { AppTab } from '@/shared/types';
import { cn, getLocalizedPluginText } from '@/shared/utils';
import { usePlugins, PluginIcon } from '@/modules/plugins';

type WorkspaceTabsProps = {
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
  shouldShowTasksTab: boolean;
  shouldShowBrowserTab: boolean;
  /** True when runners are configured (LINKCLI_RUNNERS); shows the Runner tab. */
  shouldShowRunnerTab?: boolean;
  /**
   * `bar` is the scrollable pill strip; `menu` collapses the tabs into one
   * trigger that opens a dropdown, so on a phone they fit on the title row.
   */
  layout?: 'bar' | 'menu';
  /** Requests waiting for the user that are not on screen; badges the Chat tab (and the phone menu's trigger). */
  pendingInputCount?: number;
};

/** The amber count shown next to the Chat tab while requests wait for the user. */
function PendingInputBadge({ count, label }: { count: number; label: string }) {
  if (count <= 0) return null;
  return (
    <span
      className="inline-flex h-4 min-w-4 shrink-0 animate-pulse items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-semibold leading-none text-white"
      aria-label={label}
      title={label}
    >
      {count}
    </span>
  );
}

type BuiltInTab = {
  kind: 'builtin';
  id: AppTab;
  labelKey: string;
  icon: LucideIcon;
};

type PluginTab = {
  kind: 'plugin';
  id: AppTab;
  label: string;
  pluginName: string;
  iconFile: string;
};

type TabDefinition = BuiltInTab | PluginTab;

const BASE_TABS: BuiltInTab[] = [
  { kind: 'builtin', id: 'chat',  labelKey: 'tabs.chat',  icon: MessageSquare },
  { kind: 'builtin', id: 'shell', labelKey: 'tabs.shell', icon: Terminal },
  { kind: 'builtin', id: 'files', labelKey: 'tabs.files', icon: Folder },
  { kind: 'builtin', id: 'git',   labelKey: 'tabs.git',   icon: GitBranch },
];

const BROWSER_TAB: BuiltInTab = {
  kind: 'builtin',
  id: 'browser',
  labelKey: 'tabs.browser',
  icon: MonitorPlay,
};

const RUNNER_TAB: BuiltInTab = {
  kind: 'builtin',
  id: 'runner',
  labelKey: 'tabs.runner',
  icon: Server,
};

// The session's channel log (the "collaboration log"); every session has one.
const CHANNEL_TAB: BuiltInTab = {
  kind: 'builtin',
  id: 'channel',
  labelKey: 'tabs.channel',
  icon: UsersRound,
};

const TASKS_TAB: BuiltInTab = {
  kind: 'builtin',
  id: 'tasks',
  labelKey: 'tabs.tasks',
  icon: ClipboardCheck,
};

function TabIcon({ tab, className, strokeWidth }: { tab: TabDefinition; className: string; strokeWidth?: number }) {
  if (tab.kind === 'builtin') {
    return <tab.icon className={className} strokeWidth={strokeWidth} />;
  }
  return (
    <PluginIcon
      pluginName={tab.pluginName}
      iconFile={tab.iconFile}
      className={cn('flex items-center justify-center [&>svg]:h-full [&>svg]:w-full', className)}
    />
  );
}

type WorkspaceTabsMenuProps = {
  tabs: TabDefinition[];
  builtInTabCount: number;
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
  getLabel: (tab: TabDefinition) => string;
  menuLabel: string;
  pendingInputCount: number;
  pendingInputLabel: string;
};

/** The phone layout: one trigger showing the active tab's icon, opening a dropdown of every tab. */
function WorkspaceTabsMenu({
  tabs,
  builtInTabCount,
  activeTab,
  setActiveTab,
  getLabel,
  menuLabel,
  pendingInputCount,
  pendingInputLabel,
}: WorkspaceTabsMenuProps) {
  const [isOpen, setIsOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const activeDefinition = tabs.find((tab) => tab.id === activeTab) ?? tabs[0];

  useEffect(() => {
    if (!isOpen) return;

    // pointerdown rather than click so a tap outside closes the menu before it
    // lands on whatever sits underneath (e.g. a message action in the chat).
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setIsOpen(false);
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
        triggerRef.current?.focus();
      }
    };

    document.addEventListener('pointerdown', closeOnOutsidePointer);
    document.addEventListener('keydown', closeOnEscape);
    // Start keyboard users on the active tab, matching the bar's roving focus.
    menuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus({ preventScroll: true });

    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [isOpen]);

  const selectTab = (tabId: AppTab) => {
    setActiveTab(tabId);
    setIsOpen(false);
  };

  const handleItemKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    const currentIndex = items.indexOf(event.currentTarget);
    let nextIndex: number;

    if (event.key === 'ArrowDown') nextIndex = (currentIndex + 1) % items.length;
    else if (event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + items.length) % items.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = items.length - 1;
    else return;

    event.preventDefault();
    items[nextIndex]?.focus();
  };

  if (!activeDefinition) return null;

  return (
    <div ref={rootRef} className="relative flex-shrink-0">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setIsOpen((open) => !open)}
        aria-label={`${menuLabel}: ${getLabel(activeDefinition)}`}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
        className={cn(
          'flex h-9 touch-manipulation items-center gap-1 rounded-lg border border-border/50 bg-muted/50 px-2.5 text-foreground outline-none transition-colors',
          'hover:bg-accent/60 active:bg-accent focus-visible:ring-2 focus-visible:ring-primary/60',
          isOpen && 'bg-accent',
        )}
      >
        <TabIcon tab={activeDefinition} className="h-4 w-4 shrink-0" strokeWidth={2.2} />
        <PendingInputBadge count={pendingInputCount} label={pendingInputLabel} />
        <ChevronDown className={cn('h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform', isOpen && 'rotate-180')} />
      </button>

      {isOpen && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={menuLabel}
          data-escape-layer
          className="animate-in fade-in-0 zoom-in-95 absolute right-0 top-full z-50 mt-1.5 max-h-[70vh] min-w-44 overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          {tabs.map((tab, index) => {
            const isActive = tab.id === activeTab;
            return (
              <Fragment key={`${tab.id}-${index}`}>
                {index === builtInTabCount && index > 0 && <div className="mx-2 my-1 h-px bg-border" />}
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={isActive}
                  onClick={() => selectTab(tab.id)}
                  onKeyDown={handleItemKeyDown}
                  className={cn(
                    'flex w-full touch-manipulation items-center gap-3 rounded-md px-3 py-2.5 text-left text-sm outline-none transition-colors',
                    'hover:bg-accent focus-visible:bg-accent',
                    isActive ? 'font-medium text-foreground' : 'text-muted-foreground',
                  )}
                >
                  <TabIcon tab={tab} className="h-4 w-4 shrink-0" strokeWidth={isActive ? 2.2 : 1.8} />
                  <span className="min-w-0 flex-1 truncate">{getLabel(tab)}</span>
                  {tab.id === 'chat' && <PendingInputBadge count={pendingInputCount} label={pendingInputLabel} />}
                  {isActive && <Check className="h-4 w-4 shrink-0 text-primary" />}
                </button>
              </Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Rendered by WorkspaceHeader to show the built-in workspace tabs plus any enabled plugin tabs, as a pill bar or (on phones) a dropdown menu. */
export default function WorkspaceTabs({
  activeTab,
  setActiveTab,
  shouldShowTasksTab,
  shouldShowBrowserTab,
  shouldShowRunnerTab = false,
  layout = 'bar',
  pendingInputCount = 0,
}: WorkspaceTabsProps) {
  const { t, i18n } = useTranslation(['common', 'settings']);
  const { plugins } = usePlugins();

  const builtInTabs: BuiltInTab[] = [
    ...BASE_TABS,
    ...(shouldShowRunnerTab ? [RUNNER_TAB] : []),
    CHANNEL_TAB,
    ...(shouldShowBrowserTab ? [BROWSER_TAB] : []),
    ...(shouldShowTasksTab ? [TASKS_TAB] : []),
  ];

  const pluginTabs: PluginTab[] = plugins
    .filter((p) => p.enabled)
    .map((p) => ({
      kind: 'plugin',
      id: `plugin:${p.name}` as AppTab,
      label: getLocalizedPluginText(p, i18n).name,
      pluginName: p.name,
      iconFile: p.icon,
    }));

  const tabs: TabDefinition[] = [...builtInTabs, ...pluginTabs];
  const getLabel = (tab: TabDefinition) => (tab.kind === 'builtin' ? t(tab.labelKey) : tab.label);
  const menuLabel = t('tabs.views', { defaultValue: 'Workspace views' });
  const pendingInputLabel = t('inputAlert.badge', { defaultValue: '{{count}} waiting for your input', count: pendingInputCount });

  if (layout === 'menu') {
    return (
      <WorkspaceTabsMenu
        tabs={tabs}
        builtInTabCount={builtInTabs.length}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        getLabel={getLabel}
        menuLabel={menuLabel}
        pendingInputCount={pendingInputCount}
        pendingInputLabel={pendingInputLabel}
      />
    );
  }

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const tabList = event.currentTarget.closest('[role="tablist"]');
    if (!tabList) return;

    const tabButtons = Array.from(tabList.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const currentIndex = tabButtons.indexOf(event.currentTarget);
    let nextIndex: number;

    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % tabButtons.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + tabButtons.length) % tabButtons.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = tabButtons.length - 1;
    else return;

    event.preventDefault();
    tabButtons[nextIndex]?.focus();
    tabButtons[nextIndex]?.click();
  };

  return (
    <PillBar
      role="tablist"
      aria-label={menuLabel}
      className="min-w-max border border-border/40 bg-muted/50 shadow-inner shadow-black/[0.025] dark:shadow-black/10"
    >
      {tabs.map((tab, index) => {
        const isActive = tab.id === activeTab;
        const displayLabel = getLabel(tab);

        return (
          <Fragment key={`${tab.id}-${index}`}>
            {index === builtInTabs.length && pluginTabs.length > 0 && (
              <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border" />
            )}
            <Tooltip content={displayLabel} position="bottom">
              <Pill
                role="tab"
                aria-label={displayLabel}
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                isActive={isActive}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={handleTabKeyDown}
                className="h-8 max-w-44 px-2.5 py-[5px]"
              >
                <TabIcon tab={tab} className="h-3.5 w-3.5 shrink-0" strokeWidth={isActive ? 2.2 : 1.8} />
                <span className={`${isActive ? 'inline max-w-28' : 'hidden'} truncate sm:max-w-36 lg:inline`}>
                  {displayLabel}
                </span>
                {tab.id === 'chat' && <PendingInputBadge count={pendingInputCount} label={pendingInputLabel} />}
              </Pill>
            </Tooltip>
          </Fragment>
        );
      })}
    </PillBar>
  );
}
