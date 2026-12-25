import { needsAttention, type ChatSummary, type OrchestrationRunSummary, type SessionDTO, type TerminalDTO } from '@agentvan/shared';
import { create } from 'zustand';
import { countUnsavedDrafts } from './chatDrafts.ts';
import { useStore } from './store.ts';

export type UpdateState =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'postponed'
  | 'offline'
  | 'error'
  | 'unavailable';

export type UnavailableReason =
  | 'homebrew'
  | 'unsupported-platform'
  | 'unpackaged'
  | 'unsigned'
  | 'translocated'
  | 'read-only'
  | 'disabled';

export interface DesktopUpdateProgress {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
}

export interface DesktopUpdateError {
  code:
    | 'offline'
    | 'rate-limit'
    | 'github-unavailable'
    | 'invalid-metadata'
    | 'verification-failed'
    | 'download-interrupted'
    | 'unknown';
  message: string;
}

export interface DesktopUpdateStatus {
  state: UpdateState;
  currentVersion: string;
  latestVersion: string | null;
  releaseDate: string | null;
  releaseNotes: string | null;
  releaseUrl: string | null;
  channel: 'stable';
  lastCheckedAt: string | null;
  progress: DesktopUpdateProgress | null;
  error: DesktopUpdateError | null;
  unavailableReason: UnavailableReason | null;
  unavailableMessage: string | null;
  managedBy: 'homebrew' | null;
  postponedVersion: string | null;
  canCheck: boolean;
  canDownload: boolean;
  canInstall: boolean;
  canRetry: boolean;
  isExternalDaemon: boolean;
}

export interface DesktopUpdatePreferences {
  autoCheck: boolean;
  autoDownload: boolean;
  installOnQuit: boolean;
  channel: 'stable';
  postponedVersion: string | null;
}

export type DesktopUpdatePreferencesPatch = Partial<Pick<DesktopUpdatePreferences, 'autoCheck' | 'autoDownload' | 'installOnQuit'>>;

export interface DesktopUpdateBridge {
  getStatus(): Promise<DesktopUpdateStatus>;
  checkForUpdates(): Promise<DesktopUpdateStatus>;
  notifyOnline?(): Promise<DesktopUpdateStatus>;
  downloadUpdate(): Promise<DesktopUpdateStatus>;
  installUpdate(): Promise<{ ok: boolean; error?: string }>;
  postponeUpdate(): Promise<DesktopUpdateStatus>;
  getPreferences(): Promise<DesktopUpdatePreferences>;
  setPreferences(patch: DesktopUpdatePreferencesPatch): Promise<DesktopUpdatePreferences>;
  openReleasePage(): Promise<boolean>;
  onStatusChanged(listener: (status: DesktopUpdateStatus) => void): () => void;
  onOpenSettings?(listener: (tab: 'general' | 'updates') => void): () => void;
}

export interface InterruptingWorkItem {
  kind: 'chat-working' | 'chat-approval' | 'orchestration-running' | 'orchestration-waiting' | 'draft';
  id: string;
  title: string;
  detail: string;
}

export interface TmuxSessionWorkItem {
  id: string;
  title: string;
  agentKind: string;
  waitingForApproval: boolean;
  working: boolean;
}

export interface ActiveWorkReport {
  hasInterruptingWork: boolean;
  hasAnyActiveWork: boolean;
  interrupting: InterruptingWorkItem[];
  tmuxSessions: TmuxSessionWorkItem[];
  isExternalDaemon: boolean;
}

const ACTIVE_ORCHESTRATION_PHASES = new Set([
  'planning',
  'running',
  'verifying',
  'triaging',
  'applying',
]);

export function isDesktopUpdatesAvailable(win: { agentvanDesktop?: { updates?: DesktopUpdateBridge } } | undefined = typeof window !== 'undefined' ? window : undefined): boolean {
  return Boolean(win?.agentvanDesktop?.updates);
}

export function hasUpdateIndicator(status: DesktopUpdateStatus | null): boolean {
  if (!status) return false;
  return (
    status.state === 'available' ||
    status.state === 'downloading' ||
    status.state === 'downloaded' ||
    status.state === 'postponed'
  );
}

export function shouldShowUpdateToast(status: DesktopUpdateStatus | null): boolean {
  if (!status || status.state !== 'downloaded' || !status.latestVersion) return false;
  return status.postponedVersion !== status.latestVersion;
}

export function updateStatusLabel(status: DesktopUpdateStatus | null): string {
  if (!status) return 'Loading…';
  switch (status.state) {
    case 'checking': return 'Checking for updates';
    case 'up-to-date': return 'Up to date';
    case 'available': return 'Update available';
    case 'downloading': return 'Downloading';
    case 'downloaded': return 'Ready to install';
    case 'postponed': return 'Update postponed';
    case 'offline': return 'Offline';
    case 'error': return 'Update failed';
    case 'unavailable': return status.managedBy === 'homebrew' ? 'Managed by Homebrew' : 'Updates unavailable';
    case 'idle':
    default:
      return 'Up to date';
  }
}

export function formatLastChecked(iso: string | null, nowMs = Date.now()): string {
  if (!iso) return 'Never';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return 'Never';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin === 1) return '1 minute ago';
  if (diffMin < 60) return `${diffMin} minutes ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours === 1) return '1 hour ago';
  if (diffHours < 24) return `${diffHours} hours ago`;
  const diffDays = Math.floor(diffHours / 24);
  return diffDays === 1 ? '1 day ago' : `${diffDays} days ago`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 10 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

export function collectActiveWork(
  snapshot: {
    chats: Record<string, ChatSummary>;
    terminals: Record<string, TerminalDTO>;
    sessions: Record<string, SessionDTO>;
    orchestrationRuns: Record<string, OrchestrationRunSummary>;
  },
  options: { isExternalDaemon?: boolean; unsavedDraftCount?: number } = {},
): ActiveWorkReport {
  const isExternalDaemon = options.isExternalDaemon === true;
  const unsavedDraftCount = Math.max(0, options.unsavedDraftCount ?? 0);

  const interrupting: InterruptingWorkItem[] = [];
  const tmuxSessions: TmuxSessionWorkItem[] = [];

  for (const chat of Object.values(snapshot.chats)) {
    const label = chat.title || 'Untitled chat';
    const agent = chat.agent === 'codex' ? 'Codex' : chat.agent === 'antigravity' ? 'Antigravity' : chat.agent === 'gemini' ? 'Gemini' : 'Claude Code';
    if (chat.status === 'working' || chat.status === 'stopping') {
      interrupting.push({
        kind: 'chat-working',
        id: chat.id,
        title: label,
        detail: isExternalDaemon
          ? `${agent} chat is running (external daemon stays up, but window reloads)`
          : `${agent} chat turn will be interrupted`,
      });
    } else if (chat.status === 'approval') {
      interrupting.push({
        kind: 'chat-approval',
        id: chat.id,
        title: label,
        detail: isExternalDaemon
          ? `${agent} chat has a pending approval`
          : `${agent} pending approval will be invalidated`,
      });
    }
  }

  for (const run of Object.values(snapshot.orchestrationRuns)) {
    const title = run.goal || 'Orchestration run';
    if (ACTIVE_ORCHESTRATION_PHASES.has(run.phase)) {
      interrupting.push({
        kind: 'orchestration-running',
        id: run.id,
        title,
        detail: `Orchestration (${run.phase}) will pause and stop in-flight agent tasks`,
      });
    } else if (run.pendingDecision) {
      interrupting.push({
        kind: 'orchestration-waiting',
        id: run.id,
        title,
        detail: run.pendingDecision.title || 'Orchestration awaiting your decision',
      });
    }
  }

  if (unsavedDraftCount > 0) {
    interrupting.push({
      kind: 'draft',
      id: 'unsaved-drafts',
      title: unsavedDraftCount === 1 ? '1 unsaved chat draft' : `${unsavedDraftCount} unsaved chat drafts`,
      detail: 'Unsent composer input or attachments in memory will be cleared on restart',
    });
  }

  for (const terminal of Object.values(snapshot.terminals)) {
    if (terminal.closedAt) continue;
    const session = terminal.currentSessionId ? snapshot.sessions[terminal.currentSessionId] : undefined;
    const waitingForApproval = session ? Boolean(needsAttention(session)) : false;
    const working = session?.status === 'working';
    const title =
      terminal.agentKind === 'shell'
        ? `Shell (${terminal.cwd || 'terminal'})`
        : session?.title || session?.firstPrompt || `${terminal.agentKind} terminal`;
    tmuxSessions.push({
      id: terminal.id,
      title: title.slice(0, 80),
      agentKind: terminal.agentKind,
      waitingForApproval,
      working,
    });
  }

  return {
    hasInterruptingWork: interrupting.length > 0,
    hasAnyActiveWork: interrupting.length > 0 || tmuxSessions.length > 0,
    interrupting,
    tmuxSessions,
    isExternalDaemon,
  };
}

interface UpdateStoreState {
  available: boolean;
  status: DesktopUpdateStatus | null;
  preferences: DesktopUpdatePreferences | null;
  savingPreferences: boolean;
  installing: boolean;
  actionError: string | null;
  releaseNotesOpen: boolean;
  installConfirmReport: ActiveWorkReport | null;

  init(): () => void;
  refresh(): Promise<void>;
  checkForUpdates(): Promise<void>;
  downloadUpdate(): Promise<void>;
  postponeUpdate(): Promise<void>;
  setPreferences(patch: DesktopUpdatePreferencesPatch): Promise<void>;
  openReleasePage(): Promise<void>;
  openReleaseNotes(): void;
  closeReleaseNotes(): void;
  requestInstall(): Promise<void>;
  confirmInstall(): Promise<void>;
  cancelInstallConfirm(): void;
}

export const useUpdateStore = create<UpdateStoreState>((set, get) => ({
  available: isDesktopUpdatesAvailable(),
  status: null,
  preferences: null,
  savingPreferences: false,
  installing: false,
  actionError: null,
  releaseNotesOpen: false,
  installConfirmReport: null,

  init() {
    const bridge = typeof window !== 'undefined' ? window.agentvanDesktop?.updates : undefined;
    if (!bridge) {
      set({ available: false });
      return () => {};
    }
    set({ available: true });
    void get().refresh();
    const offStatus = bridge.onStatusChanged((status) => {
      set({ status, actionError: null });
    });
    const offOpen = bridge.onOpenSettings?.((tab) => {
      useStore.getState().setSettingsTab(tab);
    });
    const onOnline = () => {
      void bridge.notifyOnline?.().catch(() => {});
    };
    window.addEventListener('online', onOnline);
    return () => {
      offStatus();
      offOpen?.();
      window.removeEventListener('online', onOnline);
    };
  },

  async refresh() {
    const bridge = typeof window !== 'undefined' ? window.agentvanDesktop?.updates : undefined;
    if (!bridge) return;
    try {
      const [status, preferences] = await Promise.all([bridge.getStatus(), bridge.getPreferences()]);
      set({ status, preferences, actionError: null });
    } catch (err) {
      set({ actionError: err instanceof Error ? err.message : 'Could not load update status.' });
    }
  },

  async checkForUpdates() {
    const bridge = typeof window !== 'undefined' ? window.agentvanDesktop?.updates : undefined;
    if (!bridge) return;
    set({ actionError: null });
    try {
      const status = await bridge.checkForUpdates();
      set({ status });
    } catch (err) {
      set({ actionError: err instanceof Error ? err.message : 'Could not check for updates.' });
    }
  },

  async downloadUpdate() {
    const bridge = typeof window !== 'undefined' ? window.agentvanDesktop?.updates : undefined;
    if (!bridge) return;
    set({ actionError: null });
    try {
      const status = await bridge.downloadUpdate();
      set({ status });
    } catch (err) {
      set({ actionError: err instanceof Error ? err.message : 'Could not download update.' });
    }
  },

  async postponeUpdate() {
    const bridge = typeof window !== 'undefined' ? window.agentvanDesktop?.updates : undefined;
    if (!bridge) return;
    set({ actionError: null, installConfirmReport: null });
    try {
      const status = await bridge.postponeUpdate();
      const preferences = await bridge.getPreferences();
      set({ status, preferences });
    } catch (err) {
      set({ actionError: err instanceof Error ? err.message : 'Could not postpone update.' });
    }
  },

  async setPreferences(patch) {
    const bridge = typeof window !== 'undefined' ? window.agentvanDesktop?.updates : undefined;
    if (!bridge) return;
    const previous = get().preferences;
    if (previous) set({ preferences: { ...previous, ...patch } });
    set({ savingPreferences: true, actionError: null });
    try {
      const preferences = await bridge.setPreferences(patch);
      set({ preferences, savingPreferences: false });
    } catch (err) {
      set({
        preferences: previous,
        savingPreferences: false,
        actionError: err instanceof Error ? err.message : 'Could not save update preference.',
      });
    }
  },

  async openReleasePage() {
    const bridge = typeof window !== 'undefined' ? window.agentvanDesktop?.updates : undefined;
    if (!bridge) return;
    await bridge.openReleasePage();
  },

  openReleaseNotes() {
    set({ releaseNotesOpen: true });
  },

  closeReleaseNotes() {
    set({ releaseNotesOpen: false });
  },

  async requestInstall() {
    const { status, installing } = get();
    if (!status?.canInstall || installing) return;
    const appState = useStore.getState();
    const report = collectActiveWork(
      {
        chats: appState.chats,
        terminals: appState.terminals,
        sessions: appState.sessions,
        orchestrationRuns: appState.orchestrationRuns,
      },
      {
        isExternalDaemon: status.isExternalDaemon,
        unsavedDraftCount: countUnsavedDrafts(),
      },
    );
    if (report.hasAnyActiveWork || report.isExternalDaemon) {
      set({ installConfirmReport: report });
      return;
    }
    await get().confirmInstall();
  },

  async confirmInstall() {
    const bridge = typeof window !== 'undefined' ? window.agentvanDesktop?.updates : undefined;
    if (!bridge || get().installing) return;
    set({ installing: true, actionError: null, installConfirmReport: null });
    try {
      const result = await bridge.installUpdate();
      if (!result.ok) {
        set({ installing: false, actionError: result.error ?? 'Could not install update.' });
      }
    } catch (err) {
      set({ installing: false, actionError: err instanceof Error ? err.message : 'Could not install update.' });
    }
  },

  cancelInstallConfirm() {
    set({ installConfirmReport: null });
  },
}));
