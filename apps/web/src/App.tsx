import { guardDrafts } from './desktopDrafts.ts';
import { ChatView, SessionChat } from './components/ChatView.tsx';
import { CodePreviewView } from './components/CodePreviewView.tsx';
import { GlobalSearch } from './components/GlobalSearch.tsx';
import { LiveRoutesView } from './components/LiveRoutesView.tsx';
import { normalizeProjectKey } from './liveRoutes.ts';
import { DEFAULT_ACTIVE_TAB_WINDOW_MINUTES, isActiveTab, isShellTerminal, needsAttention, type TerminalDTO } from '@agentvan/shared';
import { type DragEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './components/Icon.tsx';
import { Launcher } from './components/Launcher.tsx';
import { OrchestrationPanel } from './components/OrchestrationPanel.tsx';
import { MobilePending } from './components/MobilePanel.tsx';
import { SettingsDialog } from './components/SettingsDialog.tsx';
import { EmergencyBar } from './components/EmergencyBar.tsx';
import { ShortcutsDialog } from './components/ShortcutsDialog.tsx';
import { InstallUpdateDialog, ReleaseNotesDialog, UpdateNotification } from './components/UpdateNotification.tsx';
import { useUpdateStore } from './updates.ts';
import { SessionSwitcher } from './components/SessionSwitcher.tsx';
import { MemoryView } from './components/MemoryView.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import { StatusDot, TONE_BADGE, TONE_DOT } from './components/StatusDot.tsx';
import { TabContextMenu } from './components/TabContextMenu.tsx';
import { TabGroupDialog, TabGroupDot, TabScopeMenu } from './components/TabGroups.tsx';
import { TerminalSidePanel } from './components/TerminalSidePanel.tsx';
import { TerminalPane } from './components/TerminalPane.tsx';
import { ContextInspector } from './components/ContextInspector.tsx';
import { ProjectConfigView } from './components/ProjectConfigView.tsx';
import { TranscriptView } from './components/TranscriptView.tsx';
import { activeAgentTabs } from './sessionSwitching.ts';
import { IS_MAC, projectLabels, sessionTitle, statusTone } from './format.ts';
import {
  connect,
  currentSession,
  currentView,
  newChatPane,
  orderedAgentTerminals,
  orderedShellTerminals,
  type AgentTabFilter,
  type TabGroup,
  useStore,
} from './store.ts';

function Unauthorized() {
  return (
    <div className="flex h-full items-center justify-center p-6">
      <div className="max-w-md rounded-xl border border-border bg-panel p-6">
        <h1 className="text-base font-semibold">This browser is not authorized</h1>
        <p className="mt-2 text-sm text-muted">
          Open the panel with the link the daemon prints to the terminal on startup. The link carries a one-time token
          and leaves a cookie in this browser.
        </p>
        <pre className="mt-3 overflow-x-auto rounded-md bg-bg p-3 font-mono text-xs text-muted">
          http://127.0.0.1:4777/auth?token=…
        </pre>
      </div>
    </div>
  );
}

/** Short, disambiguated titles for plain shell terminals based on their current working directory. */
function shellTerminalTitles(terminals: TerminalDTO[]): Map<string, string> {
  const labels = projectLabels(terminals.map((t) => t.cwd));
  const counts = new Map<string, number>();
  const titles = new Map<string, string>();
  for (const terminal of terminals) {
    const base = labels.get(terminal.cwd) ?? 'Terminal';
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
    titles.set(terminal.id, n === 1 ? base : `${base} ${n}`);
  }
  return titles;
}

/** Status breakdown of the terminals in the grid: how many are waiting for you, working, or done. */
function GridSummary({
  terminals,
  isShell = false,
  onNewShell,
}: {
  terminals: TerminalDTO[];
  isShell?: boolean;
  onNewShell?: () => void;
}) {
  const sessions = useStore((s) => s.sessions);
  if (isShell) {
    return (
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
        <h2 className="text-lg font-semibold">Terminals</h2>
        <span className="text-xs tabular-nums text-faint">{terminals.length}</span>
        {onNewShell && (
          <button
            type="button"
            onClick={onNewShell}
            className="ml-auto flex h-8 items-center gap-1.5 rounded-[9px] border border-border bg-panel px-2.5 text-xs font-medium text-text hover:bg-raised disabled:opacity-50"
          >
            <Icon name="plus" size={14} />
            New terminal
          </button>
        )}
      </div>
    );
  }
  const counts = { attention: 0, working: 0, done: 0 };
  for (const terminal of terminals) {
    const session = currentSession(terminal, sessions);
    if (!session) continue;
    if (needsAttention(session)) counts.attention += 1;
    else {
      const tone = statusTone(session);
      if (tone === 'working' || tone === 'done') counts[tone] += 1;
    }
  }
  const chips = [
    { tone: 'attention' as const, count: counts.attention, label: 'waiting for you' },
    { tone: 'working' as const, count: counts.working, label: 'working' },
    { tone: 'done' as const, count: counts.done, label: 'done' },
  ].filter((chip) => chip.count > 0);
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
      <h2 className="text-lg font-semibold">Open sessions</h2>
      <span className="text-xs tabular-nums text-faint">{terminals.length}</span>
      <div className="flex flex-wrap gap-1.5">
        {chips.map((chip) => (
          <span
            key={chip.tone}
            className={`flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${TONE_BADGE[chip.tone]}`}
          >
            <span aria-hidden className={`size-1.5 rounded-full ${TONE_DOT[chip.tone]}`} />
            {chip.count} {chip.label}
          </span>
        ))}
      </div>
    </div>
  );
}

/**
 * A single terminal in the tab bar. Supports drag-and-drop reordering; the button on the right closes
 * the terminal (and its session), with a first-click / ⌘W confirmation that expires after a few seconds.
 */
function TerminalTab({
  terminal,
  shellTitle,
  tabGroup,
  selected,
  dragging,
  inPanel,
  pinned,
  dropIndicator,
  onSelect,
  onOpenMenu,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: {
  terminal: TerminalDTO;
  shellTitle?: string;
  tabGroup?: TabGroup;
  selected: boolean;
  dragging: boolean;
  /** Shell terminal shown in the right panel */
  inPanel: boolean;
  /** Pinned agent session */
  pinned: boolean;
  dropIndicator: 'before' | 'after' | null;
  onSelect: () => void;
  onOpenMenu?: (x: number, y: number) => void;
  onDragStart: (e: DragEvent<HTMLDivElement>) => void;
  onDragOver: (e: DragEvent<HTMLDivElement>) => void;
  onDrop: (e: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
}) {
  const shell = isShellTerminal(terminal);
  const session = useStore((s) => currentSession(terminal, s.sessions));
  const confirming = useStore((s) => s.confirmClose === terminal.id);
  const closing = useStore((s) => s.closing[terminal.id] === true);
  const requestClose = useStore((s) => s.requestClose);
  const title = shell ? (shellTitle ?? 'Terminal') : (session ? sessionTitle(session) : 'New session');
  const close = () => requestClose(terminal.id);

  return (
    <div
      draggable
      onContextMenu={
        onOpenMenu
          ? (e) => {
              e.preventDefault();
              const rect = e.currentTarget.getBoundingClientRect();
              onOpenMenu(e.clientX || rect.left, rect.bottom + 4);
            }
          : undefined
      }
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      className={`group relative flex h-8 max-w-[260px] shrink-0 items-center rounded-[8px] border text-[13px] transition-colors ${
        dragging ? 'opacity-45' : ''
      } ${
        selected
          ? 'border-hover bg-raised font-medium text-text'
          : inPanel
            ? 'border-transparent bg-working-soft/50 text-accent hover:bg-raised hover:text-text'
            : pinned
              ? 'border-transparent bg-raised/70 text-text hover:bg-raised'
              : 'border-transparent text-muted hover:bg-raised hover:text-text'
      }`}
    >
      {dropIndicator && (
        <span
          aria-hidden
          className={`pointer-events-none absolute top-1 bottom-1 z-10 w-[2px] rounded-full bg-accent ${
            dropIndicator === 'before' ? '-left-[3px]' : '-right-[3px]'
          }`}
        />
      )}
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        title={shell ? terminal.cwd : undefined}
        onClick={onSelect}
        onKeyDown={(e) => {
          if (!onOpenMenu) return;
          if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
          e.preventDefault();
          const rect = e.currentTarget.getBoundingClientRect();
          onOpenMenu(rect.left, rect.bottom + 4);
        }}
        onAuxClick={(event) => {
          // Middle click starts closing, like browser tabs.
          if (event.button === 1) close();
        }}
        className="flex h-full min-w-0 items-center gap-2 pl-3 pr-1.5"
      >
        {shell ? (
          <Icon name="terminal" size={13} className="shrink-0 text-muted" />
        ) : tabGroup ? (
          <span title={tabGroup.name} className="inline-flex shrink-0" aria-label={tabGroup.name} role="img">
            <TabGroupDot color={tabGroup.color} />
          </span>
        ) : (
          <StatusDot session={session} />
        )}
        <span className="truncate">{title}</span>
        {inPanel && <span title="Open in right panel" aria-label="Open in right panel" role="img">
          <Icon name="panel-right" size={13} className="text-accent" />
        </span>}
        {pinned && <span title="Pinned" aria-label="Pinned" role="img">
          <Icon name="pin" size={12} className="text-faint" />
        </span>}
        {!shell && tabGroup && <StatusDot session={session} />}
      </button>
      <button
        type="button"
        onClick={close}
        disabled={closing}
        aria-label={closing ? 'Closing' : confirming ? `${title}: are you sure? Close` : `Close terminal ${title}`}
        title={shell ? 'Close terminal' : 'Close the terminal and its session'}
        className={`mr-1 flex h-6 shrink-0 items-center justify-center rounded-md text-xs ${
          confirming || closing
            ? 'bg-error-soft px-2 font-semibold text-error'
            : `w-6 text-faint hover:bg-hover hover:text-text ${selected ? '' : 'opacity-0 focus-visible:opacity-100 group-hover:opacity-100'}`
        }`}
      >
        {closing ? 'Closing…' : confirming ? 'Close?' : <Icon name="close" size={13} />}
      </button>
    </div>
  );
}

function gridColumns(count: number): number {
  if (count <= 1) return 1;
  if (count <= 4) return 2;
  return 3;
}

function savedTerminalPanel(): { open: boolean; id: string | null } {
  try {
    const saved = JSON.parse(localStorage.getItem('agentvan.terminalPanel') ?? 'null');
    if (typeof saved?.open === 'boolean') return { open: saved.open, id: typeof saved.id === 'string' ? saved.id : null };
  } catch { /* Storage is optional. */ }
  return { open: false, id: null };
}

function Workspace() {
  const terminals = useStore((s) => s.terminals);
  const tabOrder = useStore((s) => s.tabOrder);
  const tabFilter = useStore((s) => s.tabFilter);
  const setTabFilter = useStore((s) => s.setTabFilter);
  const tabGroups = useStore((s) => s.tabGroups);
  const selectedTabGroupId = useStore((s) => s.selectedTabGroupId);
  const selectTabGroup = useStore((s) => s.selectTabGroup);
  const setTabGroup = useStore((s) => s.setTabGroup);
  const saveTabGroup = useStore((s) => s.saveTabGroup);
  const removeTabGroup = useStore((s) => s.removeTabGroup);
  const hiddenTabs = useStore((s) => s.hiddenTabs);
  const setTabHidden = useStore((s) => s.setTabHidden);
  const pinnedTabs = useStore((s) => s.pinnedTabs);
  const setTabPinned = useStore((s) => s.setTabPinned);
  const activeTabWindowMinutes = useStore((s) => s.settings?.activeTabWindowMinutes ?? DEFAULT_ACTIVE_TAB_WINDOW_MINUTES);
  const reorderTab = useStore((s) => s.reorderTab);
  const sessions = useStore((s) => s.sessions);
  const active = useStore((s) => s.active);
  const lastAgentTerminalId = useStore((s) => s.lastAgentTerminalId);
  const openNewShell = useStore((s) => s.openShellLauncher);
  const mode = useStore((s) => s.mode);
  const setMode = useStore((s) => s.setMode);
  const routesProject = useStore((s) => s.routesProject);
  const setRoutesProject = useStore((s) => s.setRoutesProject);
  const chats = useStore((s) => s.chats);
  const orchestrationRuns = useStore((s) => s.orchestrationRuns);
  const openOrchestrator = useStore((s) => s.openOrchestrator);
  const activate = useStore((s) => s.activate);
  const openLauncher = useStore((s) => s.openLauncher);

  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; position: 'before' | 'after' } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [groupEditor, setGroupEditor] = useState<{ groupId?: string; terminalId?: string } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const [panel, setPanel] = useState(savedTerminalPanel);
  useEffect(() => {
    try { localStorage.setItem('agentvan.terminalPanel', JSON.stringify(panel)); } catch { /* Storage is optional. */ }
  }, [panel]);
  // The right panel only holds plain shell terminals.
  const panelTerminal = panel.open && panel.id ? terminals[panel.id] : undefined;
  const pinned = panelTerminal && isShellTerminal(panelTerminal) ? panelTerminal : undefined;
  const stripRef = useRef<HTMLDivElement>(null);

  const agentTerminals = useMemo(() => orderedAgentTerminals(terminals, tabOrder), [terminals, tabOrder]);
  const shellTerminals = useMemo(() => orderedShellTerminals(terminals, tabOrder), [terminals, tabOrder]);
  const shellTitles = useMemo(() => shellTerminalTitles(shellTerminals), [shellTerminals]);

  // Periodically re-evaluate the recency window so finished tabs age out of "Active tabs" on time.
  useEffect(() => {
    if (agentTerminals.length === 0 || activeTabWindowMinutes <= 0) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [agentTerminals.length, activeTabWindowMinutes]);

  const hiddenSet = useMemo(() => new Set(hiddenTabs), [hiddenTabs]);
  const pinnedSet = useMemo(() => new Set(pinnedTabs), [pinnedTabs]);
  const shownTabs = useMemo(() => agentTerminals.filter((terminal) => !hiddenSet.has(terminal.id)), [agentTerminals, hiddenSet]);
  const hiddenOpenTabs = useMemo(() => agentTerminals.filter((terminal) => hiddenSet.has(terminal.id)), [agentTerminals, hiddenSet]);
  const activeTabs = useMemo(
    () => activeAgentTabs(agentTerminals, sessions, hiddenSet, activeTabWindowMinutes, now),
    [agentTerminals, sessions, hiddenSet, activeTabWindowMinutes, now],
  );
  // Pinned tabs include hidden ones; a hidden tab still stays out of groups.
  const pinnedOpenTabs = useMemo(() => agentTerminals.filter((terminal) => pinnedSet.has(terminal.id)), [agentTerminals, pinnedSet]);
  const tabsByFilter = {
    all: shownTabs,
    active: activeTabs,
    pinned: pinnedOpenTabs,
    hidden: hiddenOpenTabs,
    terminals: shellTerminals,
  };
  const groupsByTerminal = useMemo(() => {
    const groups = new Map<string, TabGroup>();
    for (const group of tabGroups) {
      for (const id of group.terminalIds) groups.set(id, group);
    }
    return groups;
  }, [tabGroups]);
  const groupCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const terminal of shownTabs) {
      const group = groupsByTerminal.get(terminal.id);
      if (group) counts.set(group.id, (counts.get(group.id) ?? 0) + 1);
    }
    return counts;
  }, [shownTabs, groupsByTerminal]);
  const selectedGroup = tabGroups.find((group) => group.id === selectedTabGroupId);
  const isTerminalsTab = !selectedGroup && tabFilter === 'terminals';
  // Hidden tabs only appear under "Hidden tabs", never inside a group.
  const visibleTabs = selectedGroup
    ? shownTabs.filter((terminal) => groupsByTerminal.get(terminal.id) === selectedGroup)
    : tabsByFilter[tabFilter];

  const activeTerminal = active?.kind === 'terminal' ? terminals[active.id] : undefined;
  const activeSession = active?.kind === 'session' ? sessions[active.id] : undefined;
  const activeFind = active?.kind === 'session' ? active.find : undefined;
  const activeMemory = active?.kind === 'memory' ? active : null;
  const activeCode = active?.kind === 'code' ? active : null;
  const activeOrchestration = active?.kind === 'orchestration' ? active : null;

  useEffect(() => {
    stripRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTerminal?.id, mode, selectedTabGroupId, tabFilter]);

  const pinTerminal = (id: string) => {
    if (activeTerminal?.id === id) {
      const previous = visibleTabs.find((t) => t.id === pinned?.id && t.id !== id);
      const next = previous ?? visibleTabs.find((t) => t.id !== id)
        ?? (isShellTerminal(activeTerminal) ? terminals[lastAgentTerminalId ?? ''] ?? shownTabs[0] : shellTerminals[0]);
      if (next) activate({ kind: 'terminal', id: next.id });
    }
    setPanel({ open: true, id });
  };
  const hidePanel = () => setPanel({ ...panel, open: false });
  const togglePanel = () => {
    if (panel.open) return hidePanel();
    const saved = panel.id ? terminals[panel.id] : undefined;
    const terminal = (saved && isShellTerminal(saved) ? saved : undefined)
      ?? (activeTerminal && isShellTerminal(activeTerminal) ? activeTerminal : undefined)
      ?? shellTerminals[0];
    if (terminal) pinTerminal(terminal.id);
    else setPanel({ open: true, id: null });
  };
  const openInMain = () => {
    if (!pinned) return;
    setPanel({ open: false, id: pinned.id });
    useStore.getState().setMode('tabs');
    activate({ kind: 'terminal', id: pinned.id });
  };

  const selectFilter = (filter: AgentTabFilter) => {
    setTabFilter(filter);
    const showingShell = Boolean(activeTerminal && isShellTerminal(activeTerminal));
    if (!showingShell && !selectedGroup && filter !== 'active' && tabFilter !== 'active') return;
    if (active && active.kind !== 'terminal' && !showingShell) return;
    const candidates = tabsByFilter[filter];
    if (!candidates.some((terminal) => terminal.id === active?.id)) {
      const preferred = lastAgentTerminalId ? candidates.find((t) => t.id === lastAgentTerminalId) : undefined;
      const next = preferred ?? candidates[0] ?? (filter === 'active' ? undefined : agentTerminals[0]);
      activate(next ? { kind: 'terminal', id: next.id } : null);
    }
  };

  const currentProjectKey = useMemo(() => {
    if ((mode === 'routes' || active?.kind === 'routes') && routesProject) return routesProject;
    if (activeTerminal) {
      const termSession = currentSession(activeTerminal, sessions);
      return normalizeProjectKey(termSession?.repoRoot ?? termSession?.projectCwd ?? activeTerminal.cwd);
    }
    if (active?.kind === 'routes' && active.project) return normalizeProjectKey(active.project);
    if (routesProject) return routesProject;
    return undefined;
  }, [mode, activeTerminal, sessions, active, routesProject]);

  const routesAttentionCount = useMemo(() => {
    let count = 0;
    for (const c of Object.values(chats)) {
      if (c.status === 'approval') count += 1;
    }
    for (const t of agentTerminals) {
      const s = currentSession(t, sessions);
      if (s && needsAttention(s)) count += 1;
    }
    for (const r of Object.values(orchestrationRuns)) {
      if (r.pendingDecision !== null) count += 1;
    }
    return count;
  }, [chats, agentTerminals, sessions, orchestrationRuns]);

  const selectWorkspaceMode = (next: 'tabs' | 'grid' | 'routes') => {
    setMode(next, currentProjectKey);
    if (next === 'grid' && active && active.kind !== 'terminal') {
      const first = visibleTabs[0];
      if (first) activate({ kind: 'terminal', id: first.id });
    }
    if (next === 'tabs' && active?.kind === 'routes') {
      const first = visibleTabs[0];
      activate(first ? { kind: 'terminal', id: first.id } : null);
    }
  };

  /** Hides or unhides a tab; if the selected tab drops out of the current filter, selects its neighbour. */
  const toggleHidden = (terminal: TerminalDTO) => {
    if (isShellTerminal(terminal)) return;
    const hide = !hiddenSet.has(terminal.id);
    const stillVisible =
      selectedGroup || tabFilter === 'all'
        ? !hide
        : tabFilter === 'hidden'
          ? hide
          : tabFilter === 'pinned'
            ? pinnedSet.has(terminal.id)
            : !hide || isActiveTab(currentSession(terminal, sessions), 0, now);
    if (!stillVisible) selectNeighbour(terminal.id);
    setTabHidden(terminal.id, hide);
  };

  /** Pins or unpins a tab; unpinning the selected tab in the Pinned view selects its neighbour. */
  const togglePinned = (terminal: TerminalDTO) => {
    const pin = !pinnedSet.has(terminal.id);
    if (!pin && !selectedGroup && tabFilter === 'pinned') selectNeighbour(terminal.id);
    setTabPinned(terminal.id, pin);
  };

  /** If the given tab is selected, selects the tab next to it in the strip. */
  const selectNeighbour = (id: string) => {
    if (active?.kind !== 'terminal' || active.id !== id) return;
    const at = visibleTabs.findIndex((t) => t.id === id);
    const next = visibleTabs[at + 1] ?? visibleTabs[at - 1];
    if (next) activate({ kind: 'terminal', id: next.id });
  };

  const menuTerminal = menu ? terminals[menu.id] : undefined;
  const editingGroup = tabGroups.find((group) => group.id === groupEditor?.groupId);

  const emptyMessage = selectedGroup
    ? 'No tabs in this group'
    : tabFilter === 'terminals'
      ? 'No open terminals'
      : tabFilter === 'hidden'
        ? 'No hidden tabs. Right-click a tab to hide it.'
        : tabFilter === 'pinned'
          ? 'No pinned tabs. Right-click a tab to pin it.'
        : tabFilter === 'all'
          ? 'All tabs are hidden'
          : activeTabWindowMinutes > 0
            ? `No active sessions in the last ${activeTabWindowMinutes}m`
            : 'No active sessions';

  const gridTerminals = pinned ? visibleTabs.filter((t) => t.id !== pinned.id) : visibleTabs;
  const showRoutes = mode === 'routes' && !isTerminalsTab && !activeSession && activeMemory === null && !activeOrchestration && !activeCode && active?.kind !== 'config';
  const showGrid = mode === 'grid' && visibleTabs.length > 0 && !activeSession && activeMemory === null && !activeOrchestration && !activeCode;

  const clearDrag = () => {
    setDraggedId(null);
    setDropTarget(null);
  };

  const handleTabDragStart = (id: string) => (e: DragEvent<HTMLDivElement>) => {
    setDraggedId(id);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-agentvan-tab', id);
    e.dataTransfer.setData('text/plain', id);
  };

  const handleTabDragOver = (targetId: string) => (e: DragEvent<HTMLDivElement>) => {
    if (!draggedId || draggedId === targetId) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    const rect = e.currentTarget.getBoundingClientRect();
    const position: 'before' | 'after' = e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
    setDropTarget((prev) => (prev?.id === targetId && prev.position === position ? prev : { id: targetId, position }));
  };

  const handleTabDrop = (targetId: string) => (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (!draggedId || draggedId === targetId) {
      clearDrag();
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const position: 'before' | 'after' = e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
    reorderTab(draggedId, targetId, position);
    clearDrag();
  };

  const handleStripDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!draggedId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const strip = stripRef.current;
    if (!strip) return;
    const rect = strip.getBoundingClientRect();
    // Auto-scroll when dragging near the left or right edges of an overflowing tab strip.
    if (strip.scrollWidth > strip.clientWidth) {
      if (e.clientX - rect.left < 36) strip.scrollLeft -= 8;
      else if (rect.right - e.clientX < 36) strip.scrollLeft += 8;
    }
    // Dragging into the empty space past the last tab targets the end of the strip.
    const lastTab = visibleTabs[visibleTabs.length - 1];
    if (lastTab && lastTab.id !== draggedId && e.target === strip) {
      setDropTarget((prev) =>
        prev?.id === lastTab.id && prev.position === 'after' ? prev : { id: lastTab.id, position: 'after' },
      );
    }
  };

  const handleStripDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (draggedId && dropTarget && draggedId !== dropTarget.id) {
      reorderTab(draggedId, dropTarget.id, dropTarget.position);
    }
    clearDrag();
  };

  const openRouteTerminal = useCallback(
    (terminalId: string) => {
      const state = useStore.getState();
      const target = state.terminals[terminalId];
      const session = target?.currentSessionId ? state.sessions[target.currentSessionId] : undefined;
      setMode('tabs', session?.repoRoot ?? session?.projectCwd ?? target?.cwd);
      activate({ kind: 'terminal', id: terminalId });
    },
    [setMode, activate],
  );
  const openRouteChat = useCallback(
    (chatId: string) => {
      activate({ kind: 'chat', id: chatId });
    },
    [activate],
  );
  const openRouteSession = useCallback(
    (sessionId: string) => {
      activate({ kind: 'session', id: sessionId });
    },
    [activate],
  );
  const openRouteOrchestration = useCallback(
    (runId: string) => {
      openOrchestrator({ id: runId });
    },
    [openOrchestrator],
  );

  const stash = useStore(s => s.stash);
  const inspector = activeOrchestration ? (
    <OrchestrationPanel
      key={`orch:${activeOrchestration.id || 'new'}:${activeOrchestration.cwd ?? ''}`}
      runId={activeOrchestration.id || undefined}
      initialCwd={activeOrchestration.cwd}
      initialGoal={activeOrchestration.goal}
    />
  ) : active?.kind === 'routes' ? (
    <LiveRoutesView
      preferredProject={routesProject ?? active.project ?? null}
      onSelectProject={setRoutesProject}
      onOpenTerminal={openRouteTerminal}
      onOpenChat={openRouteChat}
      onOpenSession={openRouteSession}
      onOpenOrchestration={openRouteOrchestration}
    />
  ) : activeCode ? (
    <CodePreviewView
      key={activeCode.id}
      projectPath={activeCode.projectPath}
      relPath={activeCode.relPath}
      line={activeCode.line}
      query={activeCode.query}
    />
  ) : activeMemory !== null ? (
    <MemoryView id={activeMemory.id} find={activeMemory.find} />
  ) : active?.kind === 'config' ? (
    <ProjectConfigView cwd={active.id} />
  ) : activeSession && active?.kind === 'session' && active.view === 'context' ? (
    <ContextInspector session={activeSession} />
  ) : activeSession ? (
    <TranscriptView key={JSON.stringify([activeSession.id, activeFind])} session={activeSession} find={activeFind} />
  ) : null;
  const chat = active?.kind === 'chat' ? active : inspector && stash?.kind === 'chat' ? stash : null;
  if (chat) return (
    <>
      <div className={inspector ? 'hidden' : 'flex min-w-0 flex-1'}>
        {chat.sourceId ? <SessionChat key={chat.sourceId} id={chat.sourceId} useSummary={chat.useSummary} />
          : <ChatView key={chat.draftKey ?? chat.id} draftKey={chat.draftKey} id={chat.id} initialCwd={chat.cwd} initialPrompt={chat.initialPrompt} find={chat.find} />}
      </div>
      {inspector && (
        <main className="flex min-w-0 flex-1 flex-col">
          {!activeCode && (
            <div className="flex h-12 shrink-0 items-center border-b border-border px-4">
              <button onClick={() => activate(chat)} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs font-medium text-accent hover:bg-hover">
                <Icon name="chevron" size={14} className="rotate-180" /> Back to chat
              </button>
            </div>
          )}
          {inspector}
        </main>
      )}
    </>
  );
  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
        {!isTerminalsTab && (
          <TabScopeMenu
            totalCount={shownTabs.length}
            activeCount={activeTabs.length}
            hiddenCount={hiddenOpenTabs.length}
            pinnedCount={pinnedOpenTabs.length}
            windowMinutes={activeTabWindowMinutes}
            selectedFilter={tabFilter === 'terminals' ? 'all' : tabFilter}
            groups={tabGroups}
            groupCounts={groupCounts}
            selectedGroupId={selectedTabGroupId}
            onSelectFilter={selectFilter}
            onSelectGroup={selectTabGroup}
            onCreateGroup={() => setGroupEditor({})}
            onEditGroup={(groupId) => setGroupEditor({ groupId })}
          />
        )}
        {showRoutes ? (
          <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
            <Icon name="routes" size={15} className="shrink-0 text-accent" />
            <span className="truncate text-[13px] font-semibold text-text">Live Routes</span>
          </div>
        ) : showGrid ? (
          <GridSummary
            terminals={visibleTabs}
            isShell={isTerminalsTab}
            onNewShell={isTerminalsTab ? openNewShell : undefined}
          />
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <div
              ref={stripRef}
              role="tablist"
              aria-label={isTerminalsTab ? 'Shell terminals' : 'Open sessions'}
              onDragOver={handleStripDragOver}
              onDrop={handleStripDrop}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(null);
              }}
              onWheel={(e) => {
                // Allow vertical mouse-wheel scrolling over the tab strip to scroll horizontally.
                if (e.deltaY !== 0 && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                  const el = e.currentTarget;
                  if (el.scrollWidth > el.clientWidth) el.scrollLeft += e.deltaY;
                }
              }}
              className="tab-strip flex min-w-0 items-center gap-1 overflow-x-auto"
            >
              {visibleTabs.length > 0 ? (
                visibleTabs.map((terminal) => (
                  <TerminalTab
                    key={terminal.id}
                    terminal={terminal}
                    shellTitle={shellTitles.get(terminal.id)}
                    tabGroup={isTerminalsTab ? undefined : groupsByTerminal.get(terminal.id)}
                    selected={activeTerminal?.id === terminal.id && terminal.id !== pinned?.id}
                    inPanel={pinned?.id === terminal.id}
                    pinned={pinnedSet.has(terminal.id)}
                    dragging={draggedId === terminal.id}
                    dropIndicator={dropTarget?.id === terminal.id ? dropTarget.position : null}
                    onSelect={() => pinned?.id === terminal.id ? openInMain() : activate({ kind: 'terminal', id: terminal.id })}
                    onOpenMenu={(x, y) => setMenu({ id: terminal.id, x, y })}
                    onDragStart={handleTabDragStart(terminal.id)}
                    onDragOver={handleTabDragOver(terminal.id)}
                    onDrop={handleTabDrop(terminal.id)}
                    onDragEnd={clearDrag}
                  />
                ))
              ) : (isTerminalsTab || agentTerminals.length > 0 || selectedGroup) && (
                <span className="flex items-center gap-2 px-2 text-xs text-muted">
                  <span>{emptyMessage}</span>
                  {!isTerminalsTab && (selectedGroup || tabFilter !== 'all') && shownTabs.length > 0 && (
                    <button
                      type="button"
                      onClick={() => selectFilter('all')}
                      className="font-medium text-accent hover:underline"
                    >
                      Show all ({shownTabs.length})
                    </button>
                  )}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => (isTerminalsTab ? openNewShell() : openLauncher())}
              aria-label={isTerminalsTab ? 'New terminal' : 'New session'}
              title={isTerminalsTab ? `New terminal (${IS_MAC ? '⌘T' : 'Ctrl T'})` : 'New session'}
              className="flex size-8 shrink-0 items-center justify-center rounded-[8px] text-muted transition-colors hover:bg-raised hover:text-text"
            >
              <Icon name="plus" size={15} />
            </button>
            {menu && menuTerminal && (
              <TabContextMenu
                key={`${menu.id}:${menu.x}`}
                x={menu.x}
                y={menu.y}
                shell={isShellTerminal(menuTerminal)}
                inPanel={pinned?.id === menu.id}
                onTogglePanel={() => pinned?.id === menu.id ? openInMain() : pinTerminal(menu.id)}
                pinned={pinnedSet.has(menu.id)}
                onTogglePin={() => togglePinned(menuTerminal)}
                hidden={hiddenSet.has(menu.id)}
                groups={tabGroups}
                groupId={groupsByTerminal.get(menu.id)?.id}
                onToggleHidden={() => toggleHidden(menuTerminal)}
                onAssignGroup={(id) => setTabGroup(menu.id, id)}
                onNewGroup={() => setGroupEditor({ terminalId: menu.id })}
                onClose={closeMenu}
              />
            )}
          </div>
        )}
        <div className="flex shrink-0 items-center gap-1">
          <SessionSwitcher
            agents={agentTerminals}
            visible={isTerminalsTab ? shownTabs : visibleTabs}
            activeId={activeTerminal?.id}
          />
          <div
            role="group"
            aria-label="Workspace view"
            className="flex items-center rounded-[9px] border border-border bg-bg p-0.5"
          >
            <button
              type="button"
              aria-label="Tab view"
              aria-pressed={mode === 'tabs'}
              title="Tab view"
              onClick={() => selectWorkspaceMode('tabs')}
              className={`flex size-7 items-center justify-center rounded-[7px] transition-colors ${
                mode === 'tabs'
                  ? 'bg-raised text-accent'
                  : 'text-muted hover:bg-raised/70 hover:text-text'
              }`}
            >
              <Icon name="tabs" size={14} />
            </button>
            <button
              type="button"
              aria-label="Grid view"
              aria-pressed={mode === 'grid'}
              title="Grid view"
              onClick={() => selectWorkspaceMode('grid')}
              className={`flex size-7 items-center justify-center rounded-[7px] transition-colors ${
                mode === 'grid'
                  ? 'bg-raised text-accent'
                  : 'text-muted hover:bg-raised/70 hover:text-text'
              }`}
            >
              <Icon name="grid" size={14} />
            </button>
            {!isTerminalsTab && (
              <button
                type="button"
                aria-label="Live Routes view"
                aria-pressed={mode === 'routes'}
                title={`Live Routes (${IS_MAC ? '⌘⇧O' : 'Ctrl ⇧ O'})`}
                onClick={() => selectWorkspaceMode('routes')}
                className={`relative flex h-7 items-center gap-1 rounded-[7px] px-2 text-xs font-medium transition-colors ${
                  mode === 'routes'
                    ? 'bg-raised text-text'
                    : 'text-muted hover:bg-raised/70 hover:text-text'
                }`}
              >
                <Icon name="routes" size={14} className={mode === 'routes' ? 'text-accent' : undefined} />
                <span className="hidden sm:inline">Routes</span>
                {routesAttentionCount > 0 && mode !== 'routes' && (
                  <span
                    aria-hidden
                    className="size-1.5 rounded-full bg-attention"
                  />
                )}
              </button>
            )}
          </div>
          <button
            type="button"
            aria-label={panel.open ? 'Hide right panel' : 'Show right panel'}
            aria-expanded={panel.open}
            title={panel.open ? 'Hide right panel' : 'Show right panel'}
            onClick={togglePanel}
            className={`flex size-8 items-center justify-center rounded-[8px] transition-colors ${
              panel.open
                ? 'bg-hover text-accent'
                : 'text-muted hover:bg-raised hover:text-text'
            }`}
          >
            <Icon name="panel-right" size={16} />
          </button>
        </div>
      </div>

      <div className="@container/workspace relative flex min-h-0 flex-1">
        {showRoutes && (
          <LiveRoutesView
            preferredProject={routesProject ?? currentProjectKey ?? null}
            onSelectProject={setRoutesProject}
            onOpenTerminal={openRouteTerminal}
            onOpenChat={openRouteChat}
            onOpenSession={openRouteSession}
            onOpenOrchestration={openRouteOrchestration}
          />
        )}
        <div className={showRoutes ? 'hidden' : 'flex min-w-0 flex-1 flex-col overflow-hidden'}>
          {inspector ?? (pinned && (showGrid ? gridTerminals.length === 0 : activeTerminal?.id === pinned.id) ? (
            <div className="m-auto p-4 text-center">
              <p className="text-sm text-muted">This terminal is open in the right panel.</p>
              <button type="button" onClick={openInMain} className="mt-2 rounded-md px-3 py-1.5 font-medium text-accent hover:bg-hover">
                Open in main area
              </button>
            </div>
          ) : showGrid ? (
            <div
              className="grid min-h-0 flex-1 gap-3.5 overflow-auto p-4"
              style={{
                gridTemplateColumns: `repeat(${gridColumns(gridTerminals.length)}, minmax(0, 1fr))`,
                gridAutoRows: gridTerminals.length > 6 ? 'minmax(320px, 1fr)' : 'minmax(0, 1fr)',
              }}
            >
              {gridTerminals.map((terminal) => (
                <TerminalPane
                  key={terminal.id}
                  terminal={terminal}
                  shellTitle={shellTitles.get(terminal.id)}
                  focused={!showRoutes && activeTerminal?.id === terminal.id}
                  tile
                />
              ))}
            </div>
          ) : (mode === 'grid' || !activeTerminal) && !isTerminalsTab && !selectedGroup && agentTerminals.length > 0 && !visibleTabs.length ? (
            <p className="m-auto p-4 text-sm text-muted">{emptyMessage}</p>
          ) : activeTerminal ? (
            <div className="flex min-h-0 flex-1 flex-col p-4">
              <TerminalPane
                key={activeTerminal.id}
                terminal={activeTerminal}
                shellTitle={shellTitles.get(activeTerminal.id)}
                focused={!showRoutes}
                tile={false}
              />
            </div>
          ) : isTerminalsTab ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <div className="max-w-sm text-center">
                <h1 className="text-xl font-semibold">Terminals</h1>
                <p className="mt-1.5 text-sm text-muted">
                  Open interactive shell terminals here. Sessions stay alive in tmux across restarts.
                </p>
                <button
                  type="button"
                  onClick={openNewShell}
                  className="mt-4 h-9 rounded-md bg-accent px-4 text-sm font-medium text-accent-text hover:bg-working disabled:opacity-50"
                >
                  New terminal
                </button>
              </div>
            </div>
          ) : selectedGroup ? (
            <div className="flex flex-1 items-center justify-center p-6">
              <div className="max-w-sm text-center">
                <h1 className="break-words text-xl font-semibold">{selectedGroup.name}</h1>
                <p className="mt-1.5 text-sm text-muted">Right-click a tab in All sessions or Hidden and choose Assign to group.</p>
              </div>
            </div>
          ) : (
            <div className="flex flex-1 items-center justify-center p-6">
              <div className="max-w-sm text-center">
                <h1 className="text-xl font-semibold">No open sessions</h1>
                <p className="mt-1.5 text-sm text-muted">
                  Start a new session, or pick one from the history on the left and resume it in the panel.
                </p>
                <button
                  type="button"
                  onClick={() => openLauncher()}
                  className="mt-4 h-9 rounded-md bg-accent px-4 text-sm font-medium text-accent-text hover:bg-working"
                >
                  New session
                </button>
              </div>
            </div>
          ))}
        </div>
        {panel.open && (
          <TerminalSidePanel terminal={pinned} onSelect={pinTerminal} onMove={openInMain} onHide={hidePanel}>
            {shellTerminals.map((t) => <option key={t.id} value={t.id}>{shellTitles.get(t.id)}</option>)}
          </TerminalSidePanel>
        )}
      </div>
      {groupEditor && (
        <TabGroupDialog
          group={editingGroup}
          groups={tabGroups}
          onSave={(details) => {
            saveTabGroup(details, groupEditor);
            setGroupEditor(null);
          }}
          onRemove={() => {
            if (groupEditor.groupId) removeTabGroup(groupEditor.groupId);
            setGroupEditor(null);
          }}
          onClose={() => setGroupEditor(null)}
        />
      )}
    </main>
  );
}

export function App() {
  useEffect(() => {
    window.addEventListener('beforeunload', guardDrafts);
    return () => window.removeEventListener('beforeunload', guardDrafts);
  }, []);
  const auth = useStore((s) => s.auth);
  const launcher = useStore((s) => s.launcher);
  const settingsTab = useStore((s) => s.settingsTab);
  const shortcutsOpen = useStore((s) => s.shortcutsOpen);
  const setShortcutsOpen = useStore((s) => s.setShortcutsOpen);
  const waiting = useStore((s) => {
    const termWaiting = Object.values(s.terminals).filter((t) => {
      const session = currentSession(t, s.sessions);
      return session ? needsAttention(session) : false;
    }).length;
    const chatWaiting = Object.values(s.chats).filter((c) => c.status === 'approval').length;
    const orchWaiting = Object.values(s.orchestrationRuns).filter((r) => r.pendingDecision !== null).length;
    return termWaiting + chatWaiting + orchWaiting;
  });

  useEffect(() => connect(), []);
  useEffect(() => useUpdateStore.getState().init(), []);

  // ⌘K / Ctrl+K opens global cross-project search from any view; ⌘⇧F / Ctrl+Shift+F opens it on Code.
  // ⌘T / Ctrl+T starts a new item in the current view.
  // ⌘W / Ctrl+W asks to close the active terminal, a second press closes it;
  // ⌘B (macOS) or Ctrl+Shift+B (non-Mac) toggles the sidebar (leaving Ctrl+B free for tmux);
  // ⌘/ or Ctrl+/ toggles the keyboard shortcuts dialog.
  // Listened for in the capture phase so a focused terminal doesn't swallow the keys.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      if (document.querySelector('dialog[data-session-switcher][open]') || document.querySelector('[data-reply-image-lightbox]')) return;
      const key = e.key.toLowerCase();
      if (key === 'k' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        const state = useStore.getState();
        if (state.globalSearch) state.closeGlobalSearch();
        else state.openGlobalSearch({ tab: 'all' });
        return;
      }
      if (key === 'f' && e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        useStore.getState().openGlobalSearch({ tab: 'code' });
        return;
      }
      if (key === 'o' && e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        const state = useStore.getState();
        if (state.launcher || state.settingsTab || state.shortcutsOpen || document.querySelector('dialog[open]')) return;
        if (state.active?.kind === 'routes') {
          if (state.stash?.kind === 'chat') state.activate(state.stash);
          else state.setMode('tabs');
        } else if (state.active?.kind === 'chat') {
          state.openRoutes();
        } else if (state.mode === 'routes') {
          state.setMode('tabs');
        } else {
          state.openRoutes();
        }
        return;
      }
      if (key === 'b' && ((e.metaKey && !e.ctrlKey && !e.shiftKey) || (!IS_MAC && e.ctrlKey && e.shiftKey && !e.metaKey))) {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        useStore.getState().toggleSidebar();
        return;
      }
      if (e.shiftKey) return;
      if (key === '/') {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        const state = useStore.getState();
        state.setShortcutsOpen(!state.shortcutsOpen);
        return;
      }
      if (key !== 't' && key !== 'w') return;
      e.preventDefault();
      e.stopPropagation();
      // Holding the key down must not confirm the close by itself.
      if (e.repeat) return;
      const state = useStore.getState();
      if (state.launcher || state.settingsTab || state.shortcutsOpen || document.querySelector('dialog[open]')) return;
      if (key === 't') {
        switch (currentView(state)) {
          case 'chat': state.activate(newChatPane()); break;
          case 'sessions': state.openLauncher(); break;
          case 'terminals': state.openShellLauncher(); break;
          default: state.newSession();
        }
      } else {
        const panel = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-side-terminal]') : null;
        const id = panel ? panel.dataset.sideTerminal : state.active?.kind === 'terminal' ? state.active.id : null;
        if (id) state.requestClose(id);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // The tab title shows how many sessions are waiting while you're on another tab.
  useEffect(() => {
    document.title = waiting > 0 ? `(${waiting}) AgentVan` : 'AgentVan';
  }, [waiting]);

  if (auth === 'unauthorized') return <Unauthorized />;

  return (
    <div className="flex h-full">
      <Sidebar />
      <div className="flex min-w-0 flex-1 flex-col">
        <EmergencyBar />
        <div className="flex min-h-0 flex-1"><Workspace /></div>
      </div>
      {waiting > 0 && <MobilePending />}
      {launcher && <Launcher key={launcher.kind ?? launcher.resumeSessionId ?? `new:${launcher.note ?? ''}`} preset={launcher} />}
      {settingsTab && <SettingsDialog tab={settingsTab} />}
      {shortcutsOpen && <ShortcutsDialog onClose={() => setShortcutsOpen(false)} />}
      <GlobalSearch />
      <UpdateNotification />
      <ReleaseNotesDialog />
      <InstallUpdateDialog />
    </div>
  );
}
