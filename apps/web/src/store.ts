import {
  DEFAULT_ACTIVE_TAB_WINDOW_MINUTES,
  isShellTerminal,
  LAUNCH_AGENTS,
  type ChatAgent,
  type ChatSummary,
  type EpisodeInfoDTO,
  type EventsClientMessage,
  type IndexingState,
  type AgentVanMemoryResponse,
  type LaunchAgent,
  type LaunchRequest,
  type MemoryResponse,
  type OrchestrationRun,
  type OrchestrationRunSummary,
  type ServerMessage,
  type SessionDTO,
  type SettingsDTO,
  type SleepStateDTO,
  type StateSnapshot,
  type TerminalDTO,
} from '@agentvan/shared';
import { create } from 'zustand';
import { pruneQuestions } from './desktopDrafts.ts';
import { ApiError, api, wsUrl } from './api.ts';
import { agentEventReader } from './agentEvents.ts';
import { activeAgentTabs } from './sessionSwitching.ts';
import { newChatAgent } from './newSession.ts';
import { notificationState, showNotification } from './notifications.ts';
import { launchProjects, menuBarRows, quickLaunchRequest, todayLabel, type MenuBarBridge } from './menuBar.ts';
import {
  normalizeProjectKey,
  readProjectModes,
  resolveProjectMode,
  writeProjectMode,
  type WorkspaceMode,
} from './liveRoutes.ts';

/** Search match to highlight in a transcript, chat, or memory view */
export interface Find {
  query: string;
  turnId?: string;
  itemId?: string;
  summary?: boolean;
}

export type GlobalSearchTab = 'all' | 'projects' | 'conversations' | 'memory' | 'code';

export interface GlobalSearchPreset {
  tab?: GlobalSearchTab;
  project?: string;
  query?: string;
}

/**
 * What the main area shows: a live terminal, a session transcript, a chat,
 * a memory entry, project settings, orchestration, or a read-only code preview.
 * An empty memory id is the overview screen.
 */
export type Pane =
  | { kind: 'chat'; id: string; draftKey?: string; cwd?: string; initialPrompt?: string; sourceId?: string; useSummary?: boolean; find?: Find }
  | { kind: 'terminal'; id: string }
  | { kind: 'session'; id: string; find?: Find; view?: 'context' }
  /** Project settings; the id is the project directory */
  | { kind: 'config'; id: string }
  | { kind: 'memory'; id: string; reviewIds?: string[]; find?: Find }
  /** Multi-CLI orchestration board; empty id opens the new-run setup */
  | { kind: 'orchestration'; id: string; cwd?: string; goal?: string }
  /** Read-only file preview opened from cross-project code search */
  | { kind: 'code'; id: string; projectPath: string; relPath: string; line?: number; query?: string }
  /** Optional Live Routes ("Canlı Rotalar") overview opened from a chat while keeping the chat mounted */
  | { kind: 'routes'; id: string; project?: string };

export type AgentTabFilter = 'all' | 'active' | 'pinned' | 'hidden';
export type TabFilter = AgentTabFilter | 'terminals';
export type SettingsTab = 'general' | 'agents' | 'summaries' | 'integrations' | 'permissions' | 'mobile' | 'updates';
export type RailView = 'chat' | 'sessions' | 'terminals' | 'orchestration' | 'memory';

export function currentView({ active, tabFilter, selectedTabGroupId }: Pick<State, 'active' | 'tabFilter' | 'selectedTabGroupId'>): RailView {
  if (active?.kind === 'chat' || active?.kind === 'memory' || active?.kind === 'orchestration') return active.kind;
  return tabFilter === 'terminals' && !selectedTabGroupId ? 'terminals' : 'sessions';
}

/** A new key also resets the composer when replacing an unsent draft. */
export function newChatPane(cwd?: string, initialPrompt?: string): Pane {
  return { kind: 'chat', id: '', draftKey: crypto.randomUUID(), cwd, ...(initialPrompt ? { initialPrompt } : {}) };
}

export interface TabGroup {
  id: string;
  name: string;
  color: string;
  terminalIds: string[];
}

export interface LauncherPreset {
  agent?: LaunchAgent;
  kind?: 'shell';
  cwd?: string;
  resumeSessionId?: string;
  resumeTitle?: string;
  handoff?: { id: string; source: LaunchAgent; target: LaunchAgent };
  /** Prefilled first prompt for the new session (e.g. continuing from a session summary) */
  prompt?: string;
  /** Description shown under the title */
  note?: string;
}

interface State {
  launchLock?: StateSnapshot['launchLock'];
  agentEvents: import('@agentvan/shared').AgentLifecycleEvent[];
  auth: 'checking' | 'ok' | 'unauthorized';
  connected: boolean;
  receivedSnapshot: boolean;
  chats: Record<string, ChatSummary>;
  lastChatId: string | null;
  chatAgents?: ChatAgent[];
  sessions: Record<string, SessionDTO>;
  removedHistory: ReadonlySet<string>;
  terminals: Record<string, TerminalDTO>;
  indexing: IndexingState;
  /** Summary status by session id */
  episodes: Record<string, EpisodeInfoDTO>;
  mode: WorkspaceMode;
  projectModes: Record<string, WorkspaceMode>;
  routesProject: string | null;
  sidebarOpen: boolean;
  tabFilter: TabFilter;
  /** Most recently chosen agent-session filter, restored when returning from the Terminals view */
  lastAgentTabFilter: AgentTabFilter;
  tabGroups: TabGroup[];
  selectedTabGroupId: string | null;
  /** Terminals the user hid from the tab bar; they show under "Hidden tabs" and, while working, "Active tabs" */
  hiddenTabs: string[];
  /** Agent terminals the user pinned; shown with a tinted tab and listed under "Pinned" in the sidebar */
  pinnedTabs: string[];
  /** Custom terminal tab order (terminal ids); terminals not listed fall back to creation order */
  tabOrder: string[];
  active: Pane | null;
  /** Most recently focused agent terminal id; restored when returning from the Terminals tab */
  lastAgentTerminalId: string | null;
  /** Most recently focused shell terminal id; restored when opening the Terminals tab */
  lastShellTerminalId: string | null;
  /** View left behind when switching to the memory screen; reopened on return */
  stash: Pane | null;
  launcher: LauncherPreset | null;
  settingsTab: SettingsTab | null;
  shortcutsOpen: boolean;
  globalSearch: GlobalSearchPreset | null;
  /** Terminal whose close button is asking for confirmation; a second close request closes it */
  confirmClose: string | null;
  /** Terminals being closed (kill request in flight) */
  closing: Record<string, true>;
  /**
   * Sessions whose context warning was dismissed: id → time of the last model call at that point.
   * When the session calls the model again the time changes and the warning reappears if needed.
   */
  acknowledged: Record<string, string>;
  /** Context size when the compact suggestion was dismissed, by session id */
  compactDismissed: Record<string, number>;
  memory: MemoryResponse | null;
  memoryError: string | null;
  /** AgentVan's own memory store: review queue and approved entries */
  agentvan: AgentVanMemoryResponse | null;
  /** Orchestration run summaries for sidebar & live navigation */
  orchestrationRuns: Record<string, OrchestrationRunSummary>;
  /** Full live run payloads pushed over WebSocket */
  liveRuns: Record<string, OrchestrationRun>;
  /** Daemon-persisted panel settings */
  settings: SettingsDTO | null;
  /** macOS pmset disablesleep state */
  sleep: SleepStateDTO | null;
  sleepBusy: boolean;
  sleepError: string | null;

  setMode(mode: WorkspaceMode, projectKey?: string): void;
  setRoutesProject(projectKey: string | null): void;
  openRoutes(projectKey?: string): void;
  setSidebarOpen(open: boolean): void;
  toggleSidebar(): void;
  setTabFilter(filter: TabFilter): void;
  selectTabGroup(id: string): void;
  saveTabGroup(details: Pick<TabGroup, 'name' | 'color'>, options: { groupId?: string; terminalId?: string }): void;
  removeTabGroup(id: string): void;
  setTabGroup(terminalId: string, groupId: string | null): void;
  /** Hides a terminal from the tab bar, or brings a hidden one back */
  setTabHidden(id: string, hidden: boolean): void;
  /** Pins an agent terminal, or unpins it */
  setTabPinned(id: string, pinned: boolean): void;
  reorderTab(sourceId: string, targetId: string, position: 'before' | 'after'): void;
  activate(pane: Pane | null): void;
  showSidebar(view: RailView): void;
  openOrchestrator(preset?: { id?: string; cwd?: string; goal?: string }): void;
  loadOrchestrationRuns(): Promise<void>;
  /** Opens a project's settings screen; the current view is kept for returning */
  openConfig(cwd: string): void;
  removeProjectHistory(cwd: string): Promise<void>;
  closeConfig(): void;
  loadMemory(): Promise<void>;
  loadAgentVan(): Promise<void>;
  loadSettings(): Promise<void>;
  setSettings(settings: SettingsDTO): void;
  loadSleep(): Promise<void>;
  setSleepDisabled(disabled: boolean): Promise<void>;
  newSession(): void;
  openLauncher(preset?: LauncherPreset): void;
  closeLauncher(): void;
  openAgentTerminal(request: LaunchRequest, groupId: string | null): Promise<TerminalDTO>;
  /** Opens a new plain shell terminal (backed by tmux) and focuses it unless opened in a drawer. */
  openShellTerminal(cwd: string, background?: boolean): Promise<TerminalDTO>;
  openShellLauncher(): void;
  setSettingsTab(tab: SettingsTab | null): void;
  setShortcutsOpen(open: boolean): void;
  openGlobalSearch(preset?: GlobalSearchPreset): void;
  closeGlobalSearch(): void;
  closeCodePreview(): void;
  /** First call asks for confirmation (expires after a few seconds); a second call closes the terminal. */
  requestClose(id: string): void;
  acknowledge(session: SessionDTO): void;
  dismissCompact(session: SessionDTO): void;
}

/** The moment a warning dismissal is tied to: changes when the session calls the model again. */
export const contextStamp = (session: SessionDTO) => session.lastModelCallAt ?? session.lastActivityAt ?? '';

const CHAT_KEY = 'agentvan.chat';
const LAST_CHAT_KEY = 'agentvan.lastChat';

function savedLastChatId(): string | null {
  try { return localStorage.getItem(LAST_CHAT_KEY); } catch { return null; }
}

function reopenChat(chats: Record<string, ChatSummary>, id: string | null): Pane {
  const chat = id && chats[id];
  return chat && chat.id === id && !chat.archived ? { kind: 'chat', id: chat.id } : newChatPane();
}

// Only restore the Chat view on reload if this tab was already displaying it.
function restoredChat(chats: Record<string, ChatSummary>): Pane | null {
  try {
    const id = sessionStorage.getItem(CHAT_KEY);
    if (id !== null) return reopenChat(chats, id);
  } catch { /* Storage is optional. */ }
  return null;
}

const MODE_KEY = 'agentvan.mode';
const SIDEBAR_OPEN_KEY = 'agentvan.sidebarOpen';
const TAB_FILTER_KEY = 'agentvan.tabFilter';
const TAB_ORDER_KEY = 'agentvan.tabOrder';
const HIDDEN_TABS_KEY = 'agentvan.hiddenTabs';
const TAB_GROUPS_KEY = 'agentvan.tabGroups';
const PINNED_TABS_KEY = 'agentvan.pinnedTabs';

const savedMode = (): WorkspaceMode => {
  try {
    const raw = localStorage.getItem(MODE_KEY);
    return raw === 'grid' ? 'grid' : 'tabs';
  } catch {
    return 'tabs';
  }
};

const savedSidebarOpen = (): boolean => {
  try {
    return localStorage.getItem(SIDEBAR_OPEN_KEY) !== 'false';
  } catch {
    return true;
  }
};

const savedTabFilter = (): TabFilter => {
  try {
    const value = localStorage.getItem(TAB_FILTER_KEY);
    return value === 'active' || value === 'pinned' || value === 'hidden' || value === 'terminals' ? value : 'all';
  } catch {
    return 'all';
  }
};

const savedIdList = (key: string): string[] => {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

const persistIdList = (key: string, ids: string[]) => {
  try {
    localStorage.setItem(key, JSON.stringify(ids));
  } catch {
    // if storage is unavailable, the list lasts for this session only
  }
};

const savedTabOrder = () => savedIdList(TAB_ORDER_KEY);
const persistTabOrder = (order: string[]) => persistIdList(TAB_ORDER_KEY, order);
const persistHiddenTabs = (ids: string[]) => persistIdList(HIDDEN_TABS_KEY, ids);
const persistPinnedTabs = (ids: string[]) => persistIdList(PINNED_TABS_KEY, ids);

function savedTabGroups(): TabGroup[] {
  try {
    const groups: unknown = JSON.parse(localStorage.getItem(TAB_GROUPS_KEY) ?? '[]');
    if (!Array.isArray(groups)) return [];
    return groups.filter((group): group is TabGroup =>
      group &&
      typeof group.id === 'string' &&
      typeof group.name === 'string' &&
      typeof group.color === 'string' &&
      /^#[0-9a-f]{6}$/i.test(group.color) &&
      Array.isArray(group.terminalIds) &&
      group.terminalIds.every((id: unknown) => typeof id === 'string'),
    );
  } catch {
    return [];
  }
}

function persistTabGroups(groups: TabGroup[]) {
  try {
    localStorage.setItem(TAB_GROUPS_KEY, JSON.stringify(groups));
  } catch {
    // If storage is unavailable, the groups last for this session only.
  }
}

function pruneTabGroups(terminals: Record<string, TerminalDTO>, groups: TabGroup[]): TabGroup[] {
  const next = groups.map((group) => {
    const terminalIds = group.terminalIds.filter((id) => {
      const t = terminals[id];
      return Boolean(t && !isShellTerminal(t));
    });
    return terminalIds.length === group.terminalIds.length ? group : { ...group, terminalIds };
  });
  if (next.every((group, i) => group === groups[i])) return groups;
  persistTabGroups(next);
  return next;
}

function persistTabFilter(filter: TabFilter) {
  try {
    localStorage.setItem(TAB_FILTER_KEY, filter);
  } catch {
    // If storage is unavailable, the filter lasts for this session only.
  }
}

/** Drops entries for terminals that are no longer open (or are plain shell terminals). */
function pruneAgentTabList(terminals: Record<string, TerminalDTO>, ids: string[], persist: (ids: string[]) => void): string[] {
  const kept = ids.filter((id) => {
    const t = terminals[id];
    return Boolean(t && !isShellTerminal(t));
  });
  if (kept.length === ids.length) return ids;
  persist(kept);
  return kept;
}

const pruneHiddenTabs = (terminals: Record<string, TerminalDTO>, ids: string[]) =>
  pruneAgentTabList(terminals, ids, persistHiddenTabs);
const prunePinnedTabs = (terminals: Record<string, TerminalDTO>, ids: string[]) =>
  pruneAgentTabList(terminals, ids, persistPinnedTabs);

/** How long a close confirmation stays armed */
const CONFIRM_MS = 4000;
let confirmTimer: ReturnType<typeof setTimeout> | undefined;
let confirmSession: string | null | undefined;

const initialTabFilter = savedTabFilter();

export const useStore = create<State>((set, get) => ({
  agentEvents: [],
  auth: 'checking',
  connected: false,
  receivedSnapshot: false,
  sessions: {},
  chats: {},
  lastChatId: savedLastChatId(),
  removedHistory: new Set(),
  terminals: {},
  indexing: { done: 0, total: 0, running: false },
  episodes: {},
  mode: savedMode(),
  projectModes: readProjectModes(),
  routesProject: null,
  sidebarOpen: savedSidebarOpen(),
  tabFilter: initialTabFilter,
  lastAgentTabFilter: initialTabFilter === 'terminals' ? 'all' : initialTabFilter,
  tabGroups: savedTabGroups(),
  selectedTabGroupId: null,
  tabOrder: savedTabOrder(),
  hiddenTabs: savedIdList(HIDDEN_TABS_KEY),
  pinnedTabs: savedIdList(PINNED_TABS_KEY),
  active: null,
  lastAgentTerminalId: null,
  lastShellTerminalId: null,
  stash: null,
  launcher: null,
  settingsTab: null,
  shortcutsOpen: false,
  globalSearch: null,
  confirmClose: null,
  closing: {},
  acknowledged: {},
  compactDismissed: {},
  memory: null,
  memoryError: null,
  agentvan: null,
  orchestrationRuns: {},
  liveRuns: {},
  settings: null,
  sleep: null,
  sleepBusy: false,
  sleepError: null,

  setMode(mode, projectKey) {
    try {
      // Keep the default startup view on tabs/grid; Routes stays opt-in per project.
      if (mode !== 'routes') localStorage.setItem(MODE_KEY, mode);
    } catch {
      // if the preference can't be stored, it only lasts for this session
    }
    set((state) => {
      const key = normalizeProjectKey(projectKey ?? state.routesProject);
      const projectModes = key ? writeProjectMode(state.projectModes, key, mode) : state.projectModes;
      return {
        mode,
        projectModes,
        ...(mode === 'routes' && key ? { routesProject: key } : {}),
      };
    });
  },
  setRoutesProject(routesProject) {
    set((state) => ({
      routesProject,
      active:
        state.active?.kind === 'routes'
          ? { ...state.active, id: routesProject ?? '', project: routesProject ?? undefined }
          : state.active,
    }));
  },
  openRoutes(projectKey) {
    const state = get();
    const activeChat = state.active?.kind === 'chat' ? state.chats[state.active.id] : undefined;
    const activeTerm = state.active?.kind === 'terminal' ? state.terminals[state.active.id] : undefined;
    const activeTermSession = activeTerm?.currentSessionId ? state.sessions[activeTerm.currentSessionId] : undefined;
    const activeSession = state.active?.kind === 'session' ? state.sessions[state.active.id] : undefined;
    const resolved = normalizeProjectKey(
      projectKey
      ?? activeChat?.repoRoot ?? activeChat?.checkoutRoot ?? activeChat?.cwd
      ?? activeTermSession?.repoRoot ?? activeTermSession?.projectCwd ?? activeTerm?.cwd
      ?? activeSession?.repoRoot ?? activeSession?.projectCwd ?? activeSession?.cwd
      ?? state.routesProject,
    ) || null;
    const projectModes = resolved ? writeProjectMode(state.projectModes, resolved, 'routes') : state.projectModes;
    if (state.active?.kind === 'chat') {
      set({
        active: { kind: 'routes', id: resolved ?? '', project: resolved ?? undefined },
        stash: state.active,
        routesProject: resolved,
        projectModes,
      });
      return;
    }
    if (state.active?.kind === 'routes') {
      set({
        active: { kind: 'routes', id: resolved ?? '', project: resolved ?? undefined },
        routesProject: resolved,
        projectModes,
      });
      return;
    }
    set({
      mode: 'routes',
      routesProject: resolved,
      projectModes,
    });
  },
  setSidebarOpen(sidebarOpen) {
    try {
      localStorage.setItem(SIDEBAR_OPEN_KEY, String(sidebarOpen));
    } catch {
      // if the preference can't be stored, it only lasts for this session
    }
    set({ sidebarOpen });
  },
  toggleSidebar() {
    get().setSidebarOpen(!get().sidebarOpen);
  },
  setTabFilter(tabFilter) {
    persistTabFilter(tabFilter);
    set((state) => ({
      tabFilter,
      lastAgentTabFilter: tabFilter === 'terminals' ? state.lastAgentTabFilter : tabFilter,
      selectedTabGroupId: null,
    }));
  },
  selectTabGroup(id) {
    const state = get();
    const group = state.tabGroups.find((item) => item.id === id);
    if (!group) return;
    const open = orderedAgentTerminals(state.terminals, state.tabOrder);
    const current = state.active;
    const currentTerm = current?.kind === 'terminal' ? state.terminals[current.id] : undefined;
    const active = currentTerm && !isShellTerminal(currentTerm) && group.terminalIds.includes(currentTerm.id)
      && !state.hiddenTabs.includes(currentTerm.id)
      ? current
      : firstTerminalPane(open, group, state.hiddenTabs);
    const nextFilter = state.tabFilter === 'terminals' ? 'all' : state.tabFilter;
    if (nextFilter !== state.tabFilter) persistTabFilter(nextFilter);
    set({
      selectedTabGroupId: id,
      tabFilter: nextFilter,
      active,
      lastAgentTerminalId: active?.kind === 'terminal' ? active.id : state.lastAgentTerminalId,
    });
  },
  saveTabGroup(details, { groupId, terminalId }) {
    const state = get();
    const { tabGroups, terminals } = state;
    const name = details.name.trim();
    if (!name || !/^#[0-9a-f]{6}$/i.test(details.color)) return;
    if (groupId && !tabGroups.some((group) => group.id === groupId)) return;
    const id = groupId ?? crypto.getRandomValues(new Uint32Array(4)).join('-');
    const next = groupId
      ? tabGroups.map((group) => group.id === id ? { ...group, name, color: details.color } : group)
      : [...tabGroups, { id, name, color: details.color, terminalIds: [] }];
    const assignable = terminalId && terminals[terminalId] && !isShellTerminal(terminals[terminalId]);
    const groups = assignable ? moveTabToGroup(next, terminalId, id) : next;
    persistTabGroups(groups);
    set({ tabGroups: groups, active: assignable ? groupPaneAfterMove(state, groups, terminalId, id) : state.active });
  },
  removeTabGroup(id) {
    const state = get();
    const tabGroups = state.tabGroups.filter((group) => group.id !== id);
    if (tabGroups.length === state.tabGroups.length) return;
    persistTabGroups(tabGroups);
    if (state.selectedTabGroupId !== id) {
      set({ tabGroups });
      return;
    }
    const active = state.active ?? firstTerminalPane(orderedAgentTerminals(state.terminals, state.tabOrder));
    set({ tabGroups, selectedTabGroupId: null, active });
  },
  setTabGroup(terminalId, groupId) {
    const state = get();
    const terminal = state.terminals[terminalId];
    if (!terminal || isShellTerminal(terminal) || (groupId && !state.tabGroups.some((group) => group.id === groupId))) return;
    const tabGroups = moveTabToGroup(state.tabGroups, terminalId, groupId);
    if (tabGroups.every((group, i) => group === state.tabGroups[i])) return;
    persistTabGroups(tabGroups);
    set({ tabGroups, active: groupPaneAfterMove(state, tabGroups, terminalId, groupId) });
  },
  setTabHidden(id, hidden) {
    const { hiddenTabs, terminals } = get();
    if (terminals[id] && isShellTerminal(terminals[id])) return;
    if (hiddenTabs.includes(id) === hidden) return;
    const next = hidden ? [...hiddenTabs, id] : hiddenTabs.filter((x) => x !== id);
    persistHiddenTabs(next);
    set({ hiddenTabs: next });
  },
  setTabPinned(id, pinned) {
    const { pinnedTabs, terminals } = get();
    const terminal = terminals[id];
    if (!terminal || isShellTerminal(terminal)) return;
    if (pinnedTabs.includes(id) === pinned) return;
    const next = pinned ? [...pinnedTabs, id] : pinnedTabs.filter((x) => x !== id);
    persistPinnedTabs(next);
    set({ pinnedTabs: next });
  },
  reorderTab(sourceId, targetId, position) {
    if (sourceId === targetId) return;
    const { terminals, tabOrder } = get();
    const ids = reconcileTabOrder(terminals, tabOrder);
    const from = ids.indexOf(sourceId);
    if (from === -1 || !ids.includes(targetId)) return;
    ids.splice(from, 1);
    const to = ids.indexOf(targetId);
    if (to === -1) return;
    ids.splice(position === 'before' ? to : to + 1, 0, sourceId);
    persistTabOrder(ids);
    set({ tabOrder: ids });
  },
  activate(active) {
    const state = get();
    if (active?.kind === 'chat' && !active.id && !active.sourceId && !active.draftKey) {
      active = newChatPane(active.cwd, active.initialPrompt);
    }
    if (state.active?.kind === 'chat' && (active?.kind === 'memory' || active?.kind === 'session' || active?.kind === 'code' || active?.kind === 'routes')) {
      set({ active, stash: state.active });
      return;
    }
    if (active?.kind === 'code' && state.active && state.active.kind !== 'code') {
      set({ active, stash: state.active });
      return;
    }
    if (state.stash?.kind === 'chat' && (active?.kind === 'chat' || active?.kind === 'terminal')) set({ stash: null });
    if (active?.kind === 'chat' && active.id) {
      set({ active, lastChatId: active.id });
      return;
    }
    if (active?.kind === 'terminal') {
      const terminal = state.terminals[active.id];
      if (terminal && isShellTerminal(terminal)) {
        persistTabFilter('terminals');
        set({
          active,
          tabFilter: 'terminals',
          selectedTabGroupId: null,
          lastShellTerminalId: terminal.id,
        });
        return;
      }
      if (terminal && !isShellTerminal(terminal)) {
        const nextMode = state.mode === 'routes' ? 'tabs' : state.mode;
        const group = selectedTabGroup(state);
        const outsideGroup = group && (!group.terminalIds.includes(active.id) || state.hiddenTabs.includes(active.id));
        const outsideFilter = !group && (
          (state.tabFilter === 'pinned' && !state.pinnedTabs.includes(active.id))
          || (state.tabFilter === 'hidden' && !state.hiddenTabs.includes(active.id))
        );
        if (state.tabFilter === 'terminals' || outsideGroup || outsideFilter) {
          const tabFilter: AgentTabFilter = state.hiddenTabs.includes(active.id) ? 'hidden' : 'all';
          persistTabFilter(tabFilter);
          set({
            active,
            mode: nextMode,
            tabFilter,
            lastAgentTabFilter: tabFilter,
            selectedTabGroupId: null,
            lastAgentTerminalId: terminal.id,
          });
          return;
        }
        set({ active, mode: nextMode, lastAgentTerminalId: terminal.id });
        return;
      }
    }
    if ((active?.kind === 'session' || active?.kind === 'config') && state.tabFilter === 'terminals') {
      persistTabFilter(state.lastAgentTabFilter);
      set({ active, tabFilter: state.lastAgentTabFilter });
      return;
    }
    set({ active });
  },
  setSettingsTab(settingsTab) {
    set({ settingsTab });
  },
  setShortcutsOpen(shortcutsOpen) {
    set({ shortcutsOpen });
  },
  openGlobalSearch(preset = {}) {
    set({ globalSearch: preset });
  },
  closeGlobalSearch() {
    set({ globalSearch: null });
  },
  closeCodePreview() {
    const state = get();
    const first = firstVisibleTerminalPane(state);
    const back = state.stash?.kind === 'chat' ? state.stash : isCompatibleStash(state.stash, state) ? state.stash : null;
    set({ active: back ?? first, stash: null });
  },
  requestClose(id) {
    const { confirmClose, closing } = get();
    if (closing[id]) return;
    clearTimeout(confirmTimer);
    const currentSession = get().terminals[id]?.currentSessionId;
    if (currentSession === undefined) return;
    if (confirmClose !== id || confirmSession !== currentSession) {
      confirmSession = currentSession;
      set({ confirmClose: id });
      confirmTimer = setTimeout(() => {
        if (get().confirmClose === id) set({ confirmClose: null });
      }, CONFIRM_MS);
      return;
    }
    set((state) => ({ confirmClose: null, closing: { ...state.closing, [id]: true } }));
    void api.killTerminal(id, currentSession).catch(() =>
      set((state) => {
        const { [id]: _, ...rest } = state.closing;
        return { closing: rest };
      }),
    );
  },
  showSidebar(view) {
    const state = get();
    const { active, stash, sidebarOpen, setSidebarOpen, orchestrationRuns } = state;
    const previousView = currentView(state);
    if (view === previousView) {
      setSidebarOpen(!sidebarOpen);
      return;
    }
    if (view === 'chat') {
      setSidebarOpen(true);
      const draft = stash?.kind === 'chat' && !stash.id && (!stash.sourceId || state.sessions[stash.sourceId]) ? stash : null;
      set({ active: draft ?? reopenChat(state.chats, state.lastChatId), stash: active?.kind === 'terminal' ? active : null });
      return;
    }
    if (view === 'terminals') {
      setSidebarOpen(true);
      const shells = orderedShellTerminals(state.terminals, state.tabOrder);
      const preferred = state.lastShellTerminalId ? shells.find((t) => t.id === state.lastShellTerminalId) : undefined;
      const next = preferred ?? shells[0];
      persistTabFilter('terminals');
      set({
        tabFilter: 'terminals',
        selectedTabGroupId: null,
        active: next ? { kind: 'terminal', id: next.id } : null,
        stash: null,
      });
      return;
    }
    if (view === 'memory') {
      setSidebarOpen(true);
      set({
        stash: active?.kind !== 'memory' && active?.kind !== 'orchestration' ? active : stash,
        active: { kind: 'memory', id: '' },
      });
      return;
    }
    if (view === 'orchestration') {
      setSidebarOpen(true);
      const latest = Object.values(orchestrationRuns).sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))[0];
      const waitingRun = Object.values(orchestrationRuns).find((r) => r.pendingDecision !== null);
      const targetId = waitingRun?.id ?? (latest && ['running', 'planning', 'verifying', 'triaging', 'plan', 'repair', 'review'].includes(latest.phase) ? latest.id : '');
      set({
        stash: active?.kind !== 'memory' && active?.kind !== 'orchestration' ? active : stash,
        active: { kind: 'orchestration', id: targetId },
      });
      return;
    }
    // Returning to Sessions (agent view)
    setSidebarOpen(true);
    const nextFilter: AgentTabFilter = state.tabFilter === 'terminals' ? state.lastAgentTabFilter : state.tabFilter;
    if (nextFilter !== state.tabFilter) persistTabFilter(nextFilter);
    const nextState = { ...state, tabFilter: nextFilter };
    const agents = orderedAgentTerminals(state.terminals, state.tabOrder);
    const preferred = state.lastAgentTerminalId ? agents.find((t) => t.id === state.lastAgentTerminalId) : undefined;
    const first = preferred ? ({ kind: 'terminal', id: preferred.id } as const) : firstVisibleTerminalPane(nextState);
    // The terminal left behind may have closed or belong to another view.
    const back = previousView !== 'terminals' && stash?.kind !== 'chat' && isCompatibleStash(stash, nextState) ? stash : null;
    const nextActive = back ?? first;
    const nextTerm = nextActive?.kind === 'terminal' ? state.terminals[nextActive.id] : undefined;
    const nextTermSession = nextTerm?.currentSessionId ? state.sessions[nextTerm.currentSessionId] : undefined;
    const nextProject = nextTerm ? (nextTermSession?.repoRoot ?? nextTermSession?.projectCwd ?? nextTerm.cwd) : undefined;
    const nextMode = nextProject ? resolveProjectMode(state.projectModes, nextProject, state.mode) : state.mode;
    set({ tabFilter: nextFilter, active: nextActive, stash: null, mode: nextMode, ...(nextProject && nextMode === 'routes' ? { routesProject: normalizeProjectKey(nextProject) } : {}) });
  },
  openOrchestrator(preset = {}) {
    const { active, stash } = get();
    set({
      launcher: null,
      stash: active?.kind !== 'orchestration' && active?.kind !== 'memory' ? active : stash,
      active: { kind: 'orchestration', id: preset.id ?? '', cwd: preset.cwd, goal: preset.goal },
    });
  },
  async loadOrchestrationRuns() {
    try {
      const list = await api.runList();
      set({ orchestrationRuns: Object.fromEntries(list.map((r) => [r.id, r])) });
    } catch {
      // Retried on reconnect.
    }
  },
  openConfig(cwd) {
    const { active, stash } = get();
    // When moving from one settings screen to another, the originally left view is kept.
    set({ stash: active?.kind === 'config' ? stash : active, active: { kind: 'config', id: cwd } });
  },
  async removeProjectHistory(cwd) {
    const { sessionIds } = await api.removeProjectHistory(cwd);
    applyHistoryRemoval(sessionIds);
  },
  closeConfig() {
    const state = get();
    const first = firstVisibleTerminalPane(state);
    const back = isCompatibleStash(state.stash, state) ? state.stash : null;
    set({ active: back ?? first, stash: null });
  },
  async loadAgentVan() {
    try {
      set({ agentvan: await api.agentvanMemory() });
    } catch {
      // Retried on the next change notification.
    }
  },
  async loadMemory() {
    try {
      set({ memory: await api.memory(), memoryError: null });
    } catch (err) {
      set({ memoryError: err instanceof Error ? err.message : 'Could not read memory.' });
    }
  },
  async loadSettings() {
    try {
      set({ settings: await api.settings() });
    } catch {
      // Retried on reconnect or when Settings is opened.
    }
  },
  setSettings(settings) {
    set({ settings });
  },
  async loadSleep() {
    try {
      set({ sleep: await api.sleepState(), sleepError: null });
    } catch {
      // Retried on reconnect or window focus.
    }
  },
  async setSleepDisabled(disabled) {
    if (get().sleepBusy) return;
    set({ sleepBusy: true, sleepError: null });
    try {
      const sleep = await api.setSleepDisabled(disabled);
      set({ sleep, sleepBusy: false, sleepError: null });
    } catch (err) {
      set({
        sleepBusy: false,
        sleepError: err instanceof Error ? err.message : 'Could not update sleep setting.',
      });
      void api.sleepState().then((sleep) => set({ sleep }), () => {});
    }
  },
  newSession() {
    const state = get();
    if (newChatAgent(state.settings, state.chatAgents)) {
      state.activate(newChatPane());
    } else {
      state.openLauncher();
    }
  },
  openLauncher(preset = {}) {
    set({ launcher: preset });
  },
  closeLauncher() {
    set({ launcher: null });
  },
  async openAgentTerminal(request, groupId) {
    const { terminal } = await api.launch(request);
    if (terminal.closedAt) return terminal;
    set((state) => {
      // The launch response can arrive before the WebSocket event for this terminal.
      const terminals = state.terminals[terminal.id] ? state.terminals : { ...state.terminals, [terminal.id]: terminal };
      const tabOrder = reconcileTabOrder(terminals, state.tabOrder);
      const group = state.tabGroups.find((item) => item.id === groupId);
      const tabGroups = group ? moveTabToGroup(state.tabGroups, terminal.id, group.id) : state.tabGroups;
      const tabFilter = state.tabFilter === 'terminals' || (!group && state.selectedTabGroupId) ? 'all' : state.tabFilter;
      persistTabOrder(tabOrder);
      if (group) persistTabGroups(tabGroups);
      if (tabFilter !== state.tabFilter) persistTabFilter(tabFilter);
      return {
        terminals,
        tabOrder,
        tabGroups,
        tabFilter,
        lastAgentTabFilter: tabFilter,
        selectedTabGroupId: group?.id ?? null,
        active: { kind: 'terminal', id: terminal.id },
        lastAgentTerminalId: terminal.id,
      };
    });
    return terminal;
  },
  openShellLauncher() {
    const state = get();
    const activeTerminal = state.active?.kind === 'terminal' ? state.terminals[state.active.id] : undefined;
    const cwd = activeTerminal?.cwd
      ?? (state.lastShellTerminalId ? state.terminals[state.lastShellTerminalId]?.cwd : undefined)
      ?? (state.lastAgentTerminalId ? state.terminals[state.lastAgentTerminalId]?.cwd : undefined);
    state.openLauncher({ kind: 'shell', cwd });
  },
  async openShellTerminal(cwd, background) {
    const { terminal } = await api.launch({ agentKind: 'shell', cwd });
    if (!background) persistTabFilter('terminals');
    set((state) => {
      const terminals = { ...state.terminals, [terminal.id]: terminal };
      const tabOrder = reconcileTabOrder(terminals, state.tabOrder);
      persistTabOrder(tabOrder);
      if (background) return { terminals, tabOrder };
      return {
        terminals,
        tabOrder,
        tabFilter: 'terminals',
        selectedTabGroupId: null,
        active: { kind: 'terminal', id: terminal.id },
        lastShellTerminalId: terminal.id,
      };
    });
    return terminal;
  },
  acknowledge(session) {
    set((state) => ({ acknowledged: { ...state.acknowledged, [session.id]: contextStamp(session) } }));
  },
  dismissCompact(session) {
    set((state) => ({ compactDismissed: { ...state.compactDismissed, [session.id]: session.contextTokens ?? 0 } }));
  },
}));

/** Default tab order: terminals are listed in the order they were opened. */
export const byCreation = (a: TerminalDTO, b: TerminalDTO) => a.createdAt.localeCompare(b.createdAt);

/** Returns open terminals ordered by the user's custom tab order, falling back to creation time. */
export function orderedTerminals(terminals: Record<string, TerminalDTO>, tabOrder: string[]): TerminalDTO[] {
  const rank = new Map<string, number>();
  tabOrder.forEach((id, i) => rank.set(id, i));
  return Object.values(terminals).sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return byCreation(a, b);
  });
}

/** Open agent terminals (excluding plain shell terminals), in tab order. */
export function orderedAgentTerminals(terminals: Record<string, TerminalDTO>, tabOrder: string[]): TerminalDTO[] {
  return orderedTerminals(terminals, tabOrder).filter((t) => !isShellTerminal(t));
}

/** Open plain shell terminals, in tab order. */
export function orderedShellTerminals(terminals: Record<string, TerminalDTO>, tabOrder: string[]): TerminalDTO[] {
  return orderedTerminals(terminals, tabOrder).filter((t) => isShellTerminal(t));
}

function reconcileTabOrder(terminals: Record<string, TerminalDTO>, prevOrder: string[]): string[] {
  return orderedTerminals(terminals, prevOrder).map((t) => t.id);
}

function selectedTabGroup(state: Pick<State, 'tabGroups' | 'selectedTabGroupId'>): TabGroup | undefined {
  return state.tabGroups.find((group) => group.id === state.selectedTabGroupId);
}

/** First terminal of the list, or of the group when given; hidden tabs never count as group members. */
function firstTerminalPane(terminals: TerminalDTO[], group?: TabGroup, hiddenTabs: string[] = []): Pane | null {
  const first = group
    ? terminals.find((terminal) => group.terminalIds.includes(terminal.id) && !hiddenTabs.includes(terminal.id))
    : terminals[0];
  return first ? { kind: 'terminal', id: first.id } : null;
}

function firstVisibleTerminalPane(
  state: Pick<State, 'terminals' | 'tabOrder' | 'tabFilter' | 'tabGroups' | 'selectedTabGroupId' | 'hiddenTabs' | 'sessions' | 'settings'>,
): Pane | null {
  const group = selectedTabGroup(state);
  if (!group && state.tabFilter === 'terminals') return firstTerminalPane(orderedShellTerminals(state.terminals, state.tabOrder));
  const agents = orderedAgentTerminals(state.terminals, state.tabOrder);
  if (group) return firstTerminalPane(agents, group, state.hiddenTabs);
  if (state.tabFilter === 'active') {
    const minutes = state.settings?.activeTabWindowMinutes ?? DEFAULT_ACTIVE_TAB_WINDOW_MINUTES;
    return firstTerminalPane(activeAgentTabs(agents, state.sessions, new Set(state.hiddenTabs), minutes, Date.now()));
  }
  return firstTerminalPane(agents);
}

function isCompatibleStash(
  stash: Pane | null,
  state: Pick<State, 'terminals' | 'tabFilter' | 'tabGroups' | 'selectedTabGroupId' | 'hiddenTabs'>,
): boolean {
  if (stash?.kind !== 'terminal') return true;
  const terminal = state.terminals[stash.id];
  if (!terminal) return false;
  const group = selectedTabGroup(state);
  if (group) return !isShellTerminal(terminal) && group.terminalIds.includes(terminal.id) && !state.hiddenTabs.includes(terminal.id);
  return state.tabFilter === 'terminals' ? isShellTerminal(terminal) : !isShellTerminal(terminal);
}

function moveTabToGroup(groups: TabGroup[], terminalId: string, groupId: string | null): TabGroup[] {
  return groups.map((group) => {
    const belongs = group.terminalIds.includes(terminalId);
    if (belongs === (group.id === groupId)) return group;
    const terminalIds = belongs ? group.terminalIds.filter((id) => id !== terminalId) : [...group.terminalIds, terminalId];
    return { ...group, terminalIds };
  });
}

function groupPaneAfterMove(state: State, tabGroups: TabGroup[], terminalId: string, groupId: string | null): Pane | null {
  const { active, selectedTabGroupId, terminals, tabOrder, hiddenTabs } = state;
  if (!selectedTabGroupId || groupId === selectedTabGroupId || active?.kind !== 'terminal' || active.id !== terminalId) return active;
  return firstTerminalPane(orderedAgentTerminals(terminals, tabOrder), selectedTabGroup({ tabGroups, selectedTabGroupId }), hiddenTabs);
}

const index = <T extends { id: string }>(items: T[]) => Object.fromEntries(items.map((i) => [i.id, i]));

function mergeRemovedHistory(previous: ReadonlySet<string>, ids: string[]): ReadonlySet<string> {
  const next = new Set([...previous, ...ids]);
  return next.size === previous.size ? previous : next;
}

function visiblePane(pane: Pane | null, removedHistory: ReadonlySet<string>): Pane | null {
  return pane?.kind === 'session' && removedHistory.has(pane.id) ? null : pane;
}

function applyHistoryRemoval(sessionIds: string[]) {
  useStore.setState((state) => {
    const removedHistory = mergeRemovedHistory(state.removedHistory, sessionIds);
    if (removedHistory === state.removedHistory) return state;
    const active = visiblePane(state.active, removedHistory);
    const first = state.active && !active ? firstVisibleTerminalPane(state) : null;
    return {
      removedHistory,
      active: first ?? active,
      stash: visiblePane(state.stash, removedHistory),
    };
  });
}

function applySnapshot(snapshot: StateSnapshot) {
  useStore.setState((state) => {
    const terminals = index(snapshot.terminals);
    const sessions = index(snapshot.sessions);
    const chats = index(snapshot.chats ?? []);
    const settings = snapshot.settings ?? state.settings;
    const tabOrder = reconcileTabOrder(terminals, state.tabOrder);
    const removedHistory = mergeRemovedHistory(state.removedHistory, snapshot.removedHistory ?? []);
    const tabGroups = pruneTabGroups(terminals, state.tabGroups);
    persistTabOrder(tabOrder);
    // If the active terminal is gone or nothing is selected, switch to the first open terminal for the current view.
    let active = visiblePane(state.active, removedHistory);
    if (!active && !state.receivedSnapshot) active = restoredChat(chats);
    if (active?.kind === 'chat' && active.id && !chats[active.id]) active = newChatPane();
    const sourceId = active?.kind === 'chat' && active.sourceId;
    if (sourceId && (removedHistory.has(sourceId) || !snapshot.sessions.some(s => s.id === sourceId))) {
      active = newChatPane();
    }
    if (active?.kind === 'terminal' && !terminals[active.id]) active = null;
    if (!active) {
      active = firstVisibleTerminalPane({
        sessions,
        settings,
        terminals,
        tabOrder,
        tabFilter: state.tabFilter,
        tabGroups,
        selectedTabGroupId: state.selectedTabGroupId,
        hiddenTabs: state.hiddenTabs,
      });
    }
    // Only default to Chats on the first empty workspace. Reconnects preserve the current view.
    if (!active && !state.receivedSnapshot && !snapshot.terminals.length && state.tabFilter === 'all'
      && !state.selectedTabGroupId && newChatAgent(snapshot.settings, snapshot.chatAgents)) {
      active = reopenChat(chats, state.lastChatId);
    }
    const lastAgent = state.lastAgentTerminalId ? terminals[state.lastAgentTerminalId] : undefined;
    const lastShell = state.lastShellTerminalId ? terminals[state.lastShellTerminalId] : undefined;
    const lastAgentTerminalId = lastAgent && !isShellTerminal(lastAgent) ? lastAgent.id : null;
    const lastShellTerminalId = lastShell && isShellTerminal(lastShell) ? lastShell.id : null;
    return {
      receivedSnapshot: true,
      launchLock: snapshot.launchLock,
      settings,
      chats,
      lastChatId: active?.kind === 'chat' && active.id ? active.id : state.lastChatId,
      chatAgents: snapshot.chatAgents,
      sessions,
      removedHistory,
      terminals,
      tabOrder,
      tabGroups,
      hiddenTabs: pruneHiddenTabs(terminals, state.hiddenTabs),
      pinnedTabs: prunePinnedTabs(terminals, state.pinnedTabs),
      indexing: snapshot.indexing,
      episodes: Object.fromEntries(snapshot.episodes.map((e) => [e.sessionId, e])),
      orchestrationRuns: snapshot.orchestrationRuns ? index(snapshot.orchestrationRuns) : state.orchestrationRuns,
      active,
      lastAgentTerminalId,
      lastShellTerminalId,
      stash: visiblePane(state.stash, removedHistory),
      auth: 'ok',
    };
  });
}

const lifecycle = agentEventReader(api.agentEvents, agentEvents => useStore.setState({ agentEvents }));

function applyMessage(message: ServerMessage) {
  switch (message.type) {
    case 'launch-lock':
      useStore.setState({ launchLock: message.state });
      return;
    case 'agent-events':
      lifecycle.update(message.cursor);
      return;
    case 'chat':
      pruneQuestions(message.chat.id, message.chat.turnId, message.chat.status === 'approval');
      useStore.setState(state => ({ chats: { ...state.chats, [message.chat.id]: message.chat } }));
      return;
    case 'snapshot':
      applySnapshot(message);
      if (message.agentCursor) lifecycle.update(message.agentCursor);
      if (!message.settings) void useStore.getState().loadSettings();
      return;
    case 'session':
      useStore.setState((state) => ({ sessions: { ...state.sessions, [message.session.id]: message.session } }));
      return;
    case 'history-removed':
      applyHistoryRemoval(message.sessionIds);
      return;
    case 'terminal': {
      const terminal = message.terminal;
      useStore.setState((state) => {
        const terminals = { ...state.terminals };
        if (terminal.closedAt) delete terminals[terminal.id];
        else terminals[terminal.id] = terminal;

        let active = state.active;
        if (terminal.closedAt && active?.kind === 'terminal' && active.id === terminal.id) {
          // Switch to the terminal that takes the closed tab's place in tab order (or the one before it),
          // keeping plain shell terminals strictly isolated from agent terminals.
          const group = selectedTabGroup(state);
          const withClosed = { ...terminals, [terminal.id]: terminal };
          const order = isShellTerminal(terminal)
            ? orderedShellTerminals(withClosed, state.tabOrder)
            : orderedAgentTerminals(withClosed, state.tabOrder).filter((item) => !group || group.terminalIds.includes(item.id));
          const at = order.findIndex((t) => t.id === terminal.id);
          const next = order[at + 1] ?? order[at - 1];
          active = next
            ? { kind: 'terminal', id: next.id }
            : !isShellTerminal(terminal) && !group && terminal.currentSessionId && !state.removedHistory.has(terminal.currentSessionId)
              ? { kind: 'session', id: terminal.currentSessionId }
              : null;
        }
        const tabOrder = reconcileTabOrder(terminals, state.tabOrder);
        persistTabOrder(tabOrder);
        const closing = terminal.closedAt && state.closing[terminal.id]
          ? Object.fromEntries(Object.entries(state.closing).filter(([k]) => k !== terminal.id)) as Record<string, true>
          : state.closing;
        return {
          terminals,
          tabOrder,
          tabGroups: terminal.closedAt ? pruneTabGroups(terminals, state.tabGroups) : state.tabGroups,
          hiddenTabs: pruneHiddenTabs(terminals, state.hiddenTabs),
          pinnedTabs: prunePinnedTabs(terminals, state.pinnedTabs),
          closing,
          lastAgentTerminalId: terminal.closedAt && state.lastAgentTerminalId === terminal.id ? null : state.lastAgentTerminalId,
          lastShellTerminalId: terminal.closedAt && state.lastShellTerminalId === terminal.id ? null : state.lastShellTerminalId,
          active,
        };
      });
      return;
    }
    case 'indexing': {
      const wasRunning = useStore.getState().indexing.running;
      useStore.setState({ indexing: message.indexing });
      // Session updates aren't broadcast one by one during the initial scan; fetch everything when it finishes.
      if (wasRunning && !message.indexing.running) void api.state().then(applySnapshot).catch(() => {});
      return;
    }
    case 'memory':
      void useStore.getState().loadAgentVan();
      return;
    case 'settings':
      useStore.setState({ settings: message.settings });
      return;
    case 'sleep':
      useStore.setState({ sleep: message.sleep, sleepError: null });
      return;
    case 'episode':
      useStore.setState((state) => ({ episodes: { ...state.episodes, [message.episode.sessionId]: message.episode } }));
      return;
    case 'notify':
      showNotification(message.notification);
      return;
    case 'orchestration':
      useStore.setState((state) => ({
        orchestrationRuns: { ...state.orchestrationRuns, [message.summary.id]: message.summary },
        liveRuns: message.run ? { ...state.liveRuns, [message.run.id]: message.run } : state.liveRuns,
      }));
      return;
  }
}

let started = false;
let events: WebSocket | null = null;

/** Tells the daemon whether this panel can show notifications; if no panel can, the daemon shows them natively. */
export function announceNotificationSupport(): void {
  if (events?.readyState !== WebSocket.OPEN) return;
  const message: EventsClientMessage = { type: 'hello', canNotify: notificationState() === 'granted' };
  events.send(JSON.stringify(message));
}

// Subscribe only after this connection's first snapshot. A reconnect must never
// republish stale approvals while the daemon is still sending initial state.
function syncMenuBar(bridge: MenuBarBridge) {
  let last = '';
  let stopped = false;
  let launching = false;
  let installed: LaunchAgent[] | undefined;
  let clock: ReturnType<typeof setTimeout>;
  let projectCache: ReturnType<typeof launchProjects> = [];
  let previousChats: State['chats'] | undefined;
  let previousTerminals: State['terminals'] | undefined;
  function publish(state: State) {
    const now = Date.now();
    const rows = menuBarRows(state, now);
    if (previousChats !== state.chats || previousTerminals !== state.terminals) {
      projectCache = launchProjects(state);
      previousChats = state.chats;
      previousTerminals = state.terminals;
    }
    const projects = projectCache.map(({ id, label }) => ({ id, label }));
    const details = { today: todayLabel(state, now), projects, installed };
    // Idle workspaces need only one wake-up at local midnight.
    const midnight = new Date(now).setHours(24, 0, 0, 0);
    clearTimeout(clock);
    clock = setTimeout(() => publish(useStore.getState()), Math.min(midnight - now, rows.length ? 30_000 : Infinity));
    const key = JSON.stringify([rows, details]);
    if (last === key) return;
    last = key;
    bridge.update(rows, details);
  }
  async function launch(agent: LaunchAgent, project?: string) {
    if (launching || !LAUNCH_AGENTS.includes(agent) || (installed && !installed.includes(agent))) return;
    const state = useStore.getState();
    if (state.launcher) return;
    launching = true;
    let cwd: string | undefined;
    try {
      if (project) {
        cwd = launchProjects(state).find(p => p.id === project)?.cwd;
        if (!cwd) return state.openLauncher({ agent, note: 'Select a project to start this agent.' });
      } else {
        cwd = await window.agentvanDesktop?.pickDirectory?.() ?? undefined;
        if (!cwd || stopped) return;
      }
      const terminal = await state.openAgentTerminal(quickLaunchRequest(agent, cwd, useStore.getState().settings), null);
      if (terminal.closedAt) throw new Error('The terminal closed during startup.');
      const current = useStore.getState();
      if (current.mode === 'grid') current.setMode('tabs');
      if (current.tabFilter === 'hidden' || current.tabFilter === 'pinned') current.setTabFilter('all');
    } catch (error) {
      if (!stopped) state.openLauncher({ agent, cwd, note: error instanceof Error ? error.message : 'Could not start agent.' });
    } finally {
      launching = false;
    }
  }
  const offOpen = bridge.onOpen(target => {
    if (target.kind === 'launch') return void launch(target.agent, target.project);
    const { kind, id } = target;
    const state = useStore.getState();
    if (!menuBarRows(state).some(row => row.kind === kind && row.id === id)) return;
    if (kind === 'orchestration') return state.openOrchestrator({ id });
    if (kind === 'terminal') {
      const terminal = state.terminals[id];
      if (!terminal) return;
      if (state.mode === 'grid') state.setMode('tabs');
      // activate() handles groups, pins and shell tabs. Preserve an active
      // filter when it already contains the target, including hidden workers.
      if (!selectedTabGroup(state)) {
        const hidden = new Set(state.hiddenTabs);
        const minutes = state.settings?.activeTabWindowMinutes ?? DEFAULT_ACTIVE_TAB_WINDOW_MINUTES;
        if (state.tabFilter === 'active' && !activeAgentTabs([terminal], state.sessions, hidden, minutes, Date.now()).length) {
          state.setTabFilter(hidden.has(id) ? 'hidden' : 'all');
        } else if (state.tabFilter === 'all' && hidden.has(id)) state.setTabFilter('hidden');
      }
    }
    state.activate({ kind, id });
  });
  const unsubscribe = useStore.subscribe((state, prev) => {
    if (state.sessions !== prev.sessions || state.terminals !== prev.terminals ||
        state.chats !== prev.chats || state.orchestrationRuns !== prev.orchestrationRuns) publish(state);
  });
  publish(useStore.getState());
  void api.agents().then(list => {
    if (stopped) return;
    installed = list.filter(a => a.installed).map(a => a.kind);
    publish(useStore.getState());
  }).catch(() => {}); // The regular launcher can still report detection failures.
  return () => {
    stopped = true;
    clearTimeout(clock);
    unsubscribe();
    offOpen();
  };
}

/** Connects to the event stream; retries with increasing delays if the connection drops. */
export function connect(): void {
  if (started) return;
  started = true;
  useStore.subscribe(({ active, lastChatId }, previous) => {
    if (lastChatId && lastChatId !== previous.lastChatId) {
      try { localStorage.setItem(LAST_CHAT_KEY, lastChatId); } catch { /* Storage is optional. */ }
    }
    if (previous.active === active) return;
    try {
      if (active?.kind === 'chat') sessionStorage.setItem(CHAT_KEY, active.id);
      else sessionStorage.removeItem(CHAT_KEY);
    } catch { /* Storage is optional. */ }
  });
  let delay = 500;
  // Permission can also be changed later from the browser's site settings.
  void navigator.permissions
    ?.query({ name: 'notifications' })
    .then((status) => {
      status.onchange = announceNotificationSupport;
    })
    .catch(() => {});

  const open = () => {
    const socket = new WebSocket(wsUrl('/ws/events'));
    const menuBar = globalThis.window?.agentvanDesktop?.menuBar;
    let stopMenuBar: (() => void) | undefined;
    events = socket;
    socket.onopen = () => {
      delay = 500;
      useStore.setState({ connected: true });
      announceNotificationSupport();
      // The pending-review count shows in the sidebar, so load it even before the memory tab is opened.
      void useStore.getState().loadAgentVan();
      void useStore.getState().loadSleep();
      void useStore.getState().loadOrchestrationRuns();
    };
    socket.onmessage = (event) => {
      try {
        const message = JSON.parse(String(event.data)) as ServerMessage;
        applyMessage(message);
        if (menuBar && !stopMenuBar && message.type === 'snapshot') stopMenuBar = syncMenuBar(menuBar);
      } catch {
        // unrecognized message
      }
    };
    socket.onclose = () => {
      lifecycle.disconnect();
      stopMenuBar?.();
      menuBar?.update(null);
      useStore.setState({ connected: false });
      // Was the connection refused because we're unauthorized, or because the daemon is down?
      void api
        .state()
        .then(
          () => false,
          (err: unknown) => err instanceof ApiError && err.status === 401,
        )
        .then((unauthorized) => {
          if (unauthorized) {
            // Retrying without a token is pointless; the user has to open the login link.
            useStore.setState({ auth: 'unauthorized' });
            return;
          }
          setTimeout(open, delay);
          delay = Math.min(delay * 2, 5000);
        });
    };
  };
  open();
}

export function currentSession(terminal: TerminalDTO, sessions: Record<string, SessionDTO>): SessionDTO | null {
  return terminal.currentSessionId ? (sessions[terminal.currentSessionId] ?? null) : null;
}
