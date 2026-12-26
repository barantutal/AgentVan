import {
  agentCapabilities,
  chatIdentity,
  runIdentity,
  sessionIdentity,
  type AgentIdentity,
  isLiveExternalSession,
  isShellTerminal,
  needsAttention,
  type ChatRequest,
  type ChatSummary,
  type ChatTurn,
  type LaunchAgent,
  type LoopWarning,
  type OrchestrationRunSummary,
  type SessionDTO,
  type TerminalDTO,
} from '@agentvan/shared';
import { projectLabels, sessionTitle } from './format.ts';

export type WorkspaceMode = 'tabs' | 'grid' | 'routes';
export type RouteSource = 'chat' | 'terminal' | 'external' | 'orchestration';
export type RouteStatus = 'approval' | 'working' | 'done' | 'error' | 'idle';
export type RouteRequestKind =
  | 'chat-approval'
  | 'chat-question'
  | 'terminal-attention'
  | 'external-attention'
  | 'orchestration-decision'
  | 'none';

export interface RouteHandoffLink {
  direction: 'from' | 'to';
  chatId: string;
  title: string;
}

export interface RouteItem {
  /** A terminal can exist before it has a verified agent session. */
  identity: AgentIdentity | null;
  capabilities: ReturnType<typeof agentCapabilities>;
  /** Stable identifier across refreshes (e.g. `chat:<id>`, `terminal:<id>`). */
  id: string;
  source: RouteSource;
  sourceId: string;
  agent: LaunchAgent | null;
  agentLabel: string;
  title: string;
  status: RouteStatus;
  statusLabel: string;
  /** Accessible single-character station glyph paired with text label. */
  stationMark: string;
  requestKind: RouteRequestKind;
  pending: boolean;
  /** Earliest known timestamp for the pending decision (used to select the oldest pending decision first). */
  pendingSince: string;
  updatedAt: string;
  projectKey: string;
  projectName: string;
  /** Full working directory (never truncated in detail metadata). */
  cwd: string;
  machine: string;
  summary: string;
  commandPreview?: string;
  sessionId?: string;
  chat?: ChatSummary;
  terminal?: TerminalDTO;
  session?: SessionDTO;
  orchestration?: OrchestrationRunSummary;
  handoffLink?: RouteHandoffLink;
  warning?: LoopWarning;
  /** Number of verified milestone dots to render on the track (0 means plain track with no fabricated dots). */
  eventCount: number;
}

export interface RouteProjectGroup {
  key: string;
  label: string;
  total: number;
  pendingCount: number;
  workingCount: number;
  warningCount: number;
  latestAt: string;
}

export interface RouteSnapshotInput {
  chats: Record<string, ChatSummary>;
  terminals: Record<string, TerminalDTO>;
  tabOrder: string[];
  sessions: Record<string, SessionDTO>;
  removedHistory: ReadonlySet<string>;
  orchestrationRuns: Record<string, OrchestrationRunSummary>;
  machineLabel?: string;
  dismissed?: ReadonlySet<string>;
}

export const ALL_PROJECTS_KEY = '__all__';
export const MAX_VISIBLE_ROUTES = 6;
const PROJECT_MODES_KEY = 'agentvan.projectModes';

const AGENT_LABELS: Record<LaunchAgent, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity',
};

const ACTIVE_ORCH_PHASES = new Set([
  'planning',
  'plan',
  'running',
  'verifying',
  'triaging',
  'repair',
  'review',
  'applying',
  'paused',
]);

export function normalizeProjectKey(cwd: string | null | undefined): string {
  const trimmed = (cwd ?? '').trim();
  if (!trimmed) return '';
  if (trimmed === '/') return '/';
  return trimmed.replace(/\/+$/, '');
}

export function defaultMachineLabel(): string {
  if (typeof location === 'undefined') return 'This computer';
  const host = location.hostname;
  if (!host || host === '127.0.0.1' || host === 'localhost' || host === '::1') return 'This computer';
  return host;
}

export function routeStationMark(status: RouteStatus): string {
  switch (status) {
    case 'approval':
      return 'Ⅱ';
    case 'working':
      return '›';
    case 'done':
      return '✓';
    case 'error':
      return '!';
    case 'idle':
      return '·';
  }
}

export function routeStatusLabel(status: RouteStatus): string {
  switch (status) {
    case 'approval':
      return 'Awaiting approval';
    case 'working':
      return 'Working';
    case 'done':
      return 'Done';
    case 'error':
      return 'Error';
    case 'idle':
      return 'Stopped';
  }
}

function chatRouteStatus(chat: ChatSummary): { status: RouteStatus; label: string } {
  switch (chat.status) {
    case 'approval':
      return { status: 'approval', label: 'Awaiting approval' };
    case 'working':
      return { status: 'working', label: 'Working' };
    case 'stopping':
      return { status: 'working', label: 'Stopping' };
    case 'ready':
      return { status: 'done', label: 'Done' };
    case 'error':
      return { status: 'error', label: 'Error' };
    case 'stopped':
      return { status: 'idle', label: 'Stopped' };
  }
}

function sessionRouteStatus(session: SessionDTO | null): { status: RouteStatus; label: string; pending: boolean } {
  if (!session) return { status: 'idle', label: 'Open', pending: false };
  if (needsAttention(session)) {
    const label = session.attention?.reason === 'question' ? 'Asking a question' : 'Needs attention';
    return { status: 'approval', label, pending: true };
  }
  switch (session.status) {
    case 'starting':
      return { status: 'working', label: 'Starting', pending: false };
    case 'working':
      return { status: 'working', label: 'Working', pending: false };
    case 'waiting':
      return { status: 'done', label: session.unread ? 'Done' : 'Ready', pending: false };
    case 'error':
      return { status: 'error', label: 'Error', pending: false };
    case 'ended':
      return { status: 'idle', label: 'Ended', pending: false };
    case 'needs_permission':
      return { status: 'approval', label: 'Needs attention', pending: true };
    case 'unknown':
    default:
      return { status: 'idle', label: 'Open', pending: false };
  }
}

function orderedOpenAgentTerminals(terminals: Record<string, TerminalDTO>, tabOrder: string[]): TerminalDTO[] {
  const rank = new Map<string, number>();
  tabOrder.forEach((id, i) => rank.set(id, i));
  return Object.values(terminals)
    .filter((t) => !isShellTerminal(t) && !t.closedAt)
    .sort((a, b) => {
      const ra = rank.get(a.id);
      const rb = rank.get(b.id);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.createdAt.localeCompare(b.createdAt);
    });
}

function toLaunchAgent(kind: string): LaunchAgent | null {
  return kind === 'claude-code' || kind === 'codex' || kind === 'gemini' || kind === 'antigravity' ? kind : null;
}

/**
 * Derives the live routes list from the store snapshot without fabricating state.
 * Combines active chats, open agent terminals, live external sessions, and active orchestration runs.
 */
export function collectLiveRoutes(input: RouteSnapshotInput): {
  routes: RouteItem[];
  projects: RouteProjectGroup[];
} {
  const machine = input.machineLabel ?? defaultMachineLabel();
  const chats = Object.values(input.chats).filter(
    (c) => !c.archived || c.status === 'approval' || c.status === 'working' || c.status === 'stopping',
  );
  const openTerminals = orderedOpenAgentTerminals(input.terminals, input.tabOrder);

  const chatSessionIds = new Set<string>();
  for (const chat of Object.values(input.chats)) {
    chatSessionIds.add(chat.id);
    if (chat.sessionId) chatSessionIds.add(chat.sessionId);
  }
  const liveTerminalSessionIds = new Set<string>();
  for (const terminal of openTerminals) {
    if (terminal.currentSessionId) liveTerminalSessionIds.add(terminal.currentSessionId);
  }

  const externalSessions = Object.values(input.sessions).filter(
    (s) =>
      isLiveExternalSession(s) &&
      !liveTerminalSessionIds.has(s.id) &&
      !chatSessionIds.has(s.id) &&
      !input.removedHistory.has(s.id),
  );

  const activeRuns = Object.values(input.orchestrationRuns).filter(
    (run) => run.pendingDecision !== null || ACTIVE_ORCH_PHASES.has(run.phase),
  );

  // Collect all project keys for disambiguated short labels.
  const allProjectPaths: string[] = [];
  for (const c of chats) allProjectPaths.push(normalizeProjectKey(c.repoRoot ?? c.checkoutRoot ?? c.cwd));
  for (const t of openTerminals) {
    const s = t.currentSessionId ? input.sessions[t.currentSessionId] : undefined;
    allProjectPaths.push(normalizeProjectKey(s?.repoRoot ?? s?.projectCwd ?? t.cwd));
  }
  for (const s of externalSessions) allProjectPaths.push(normalizeProjectKey(s.repoRoot ?? s.projectCwd ?? s.cwd));
  for (const r of activeRuns) allProjectPaths.push(normalizeProjectKey(r.cwd));

  const labels = projectLabels(allProjectPaths.filter(Boolean));
  const labelFor = (key: string) => (key ? (labels.get(key) ?? key) : 'Workspace');

  // Map handoff children so both origin and target can point to one another in detail view.
  const handoffChildByParent = new Map<string, ChatSummary>();
  for (const c of Object.values(input.chats)) {
    if (c.from?.id && !handoffChildByParent.has(c.from.id)) {
      handoffChildByParent.set(c.from.id, c);
    }
  }

  const routes: RouteItem[] = [];
  const visibleWarning = (value?: LoopWarning) => value && !input.dismissed?.has(value.id) ? value : undefined;

  for (const chat of chats) {
    const projectKey = normalizeProjectKey(chat.repoRoot ?? chat.checkoutRoot ?? chat.cwd);
    const session = chat.sessionId ? input.sessions[chat.sessionId] : undefined;
    const { status, label } = chatRouteStatus(chat);
    const pending = status === 'approval';
    const parent = chat.from?.id ? input.chats[chat.from.id] : undefined;
    const child = handoffChildByParent.get(chat.id);
    const handoffLink: RouteHandoffLink | undefined = parent
      ? { direction: 'from', chatId: parent.id, title: parent.title }
      : child
        ? { direction: 'to', chatId: child.id, title: child.title }
        : undefined;

    const eventCount = session ? Math.min(3, Math.max(0, Math.floor(session.messageCount / 2))) : 0;

    routes.push({
      id: `chat:${chat.id}`,
      identity: chatIdentity(chat.id),
      warning: visibleWarning(chat.loopWarning),
      capabilities: agentCapabilities({ source: 'chat', chat }),
      source: 'chat',
      sourceId: chat.id,
      agent: chat.agent,
      agentLabel: AGENT_LABELS[chat.agent] ?? chat.agent,
      title: chat.title || 'Untitled chat',
      status,
      statusLabel: label,
      stationMark: routeStationMark(status),
      requestKind: pending ? 'chat-approval' : 'none',
      pending,
      pendingSince: chat.updatedAt,
      updatedAt: chat.updatedAt,
      projectKey,
      projectName: labelFor(projectKey),
      cwd: chat.cwd,
      machine,
      summary: pending
        ? 'Review the pending request before continuing.'
        : status === 'working'
          ? 'Agent is actively running in this chat.'
          : status === 'error'
            ? 'The last turn ended with an error. Open the chat to inspect details.'
            : status === 'done'
              ? 'Latest turn finished. Ready for your next step.'
              : 'Chat stopped.',
      sessionId: chat.sessionId,
      chat,
      session,
      handoffLink,
      eventCount,
    });
  }

  for (const terminal of openTerminals) {
    if (terminal.currentSessionId && chatSessionIds.has(terminal.currentSessionId)) continue;
    const session = terminal.currentSessionId ? (input.sessions[terminal.currentSessionId] ?? null) : null;
    const projectKey = normalizeProjectKey(session?.repoRoot ?? session?.projectCwd ?? terminal.cwd);
    const { status, label, pending } = sessionRouteStatus(session);
    const agent = toLaunchAgent(terminal.agentKind);
    const updatedAt = session?.lastActivityAt ?? terminal.createdAt;
    const attentionMessage = session?.attention?.message?.trim();
    const attentionTool = session?.attention?.tool?.trim();

    routes.push({
      id: `terminal:${terminal.id}`,
      identity: session ? sessionIdentity(session) : null,
      capabilities: agentCapabilities({ source: 'terminal', session, terminal }),
      source: 'terminal',
      sourceId: terminal.id,
      agent,
      agentLabel: agent ? AGENT_LABELS[agent] : terminal.agentKind,
      title: session ? sessionTitle(session) : 'New terminal session',
      status,
      statusLabel: label,
      stationMark: routeStationMark(status),
      requestKind: pending ? 'terminal-attention' : 'none',
      pending,
      pendingSince: session?.attention?.since ?? session?.lastActivityAt ?? terminal.createdAt,
      updatedAt,
      projectKey,
      projectName: labelFor(projectKey),
      cwd: session?.cwd ?? terminal.cwd,
      machine,
      summary: pending
        ? attentionMessage ||
          (attentionTool
            ? `This terminal session is waiting for input on ${attentionTool}. Jump to the terminal to respond directly.`
            : 'This terminal session is waiting for your input. Jump to the terminal to respond directly.')
        : session?.lastPrompt
          ? session.lastPrompt
          : status === 'working'
            ? 'Session is running in an open terminal.'
            : 'Terminal session is open and ready.',
      commandPreview: attentionTool ? `${attentionTool}${attentionMessage ? ` · ${attentionMessage}` : ''}` : undefined,
      sessionId: session?.id,
      terminal,
      session: session ?? undefined,
      eventCount: session ? Math.min(3, Math.max(0, Math.floor(session.messageCount / 2))) : 0,
    });
  }

  for (const session of externalSessions) {
    const projectKey = normalizeProjectKey(session.repoRoot ?? session.projectCwd ?? session.cwd);
    const { status, label, pending } = sessionRouteStatus(session);
    const agent = toLaunchAgent(session.agentKind);
    const updatedAt = session.lastActivityAt ?? session.startedAt ?? '';
    const attentionMessage = session.attention?.message?.trim();
    const attentionTool = session.attention?.tool?.trim();

    routes.push({
      id: `external:${session.id}`,
      identity: sessionIdentity(session),
      capabilities: agentCapabilities({ source: 'external' }),
      source: 'external',
      sourceId: session.id,
      agent,
      agentLabel: agent ? AGENT_LABELS[agent] : session.agentKind,
      title: sessionTitle(session),
      status,
      statusLabel: label,
      stationMark: routeStationMark(status),
      requestKind: pending ? 'external-attention' : 'none',
      pending,
      pendingSince: session.attention?.since ?? updatedAt,
      updatedAt,
      projectKey,
      projectName: labelFor(projectKey),
      cwd: session.cwd ?? session.projectCwd ?? '',
      machine: session.externalHost || 'External host',
      summary: pending
        ? attentionMessage ||
          (attentionTool
            ? `External session is waiting on ${attentionTool}.`
            : 'External session is waiting for input in its host terminal.')
        : session.lastPrompt || 'Live external session monitored by AgentVan.',
      commandPreview: attentionTool,
      sessionId: session.id,
      session,
      eventCount: Math.min(3, Math.max(0, Math.floor(session.messageCount / 2))),
    });
  }

  for (const run of activeRuns) {
    const projectKey = normalizeProjectKey(run.cwd);
    const pending = run.pendingDecision !== null;
    const status: RouteStatus = pending ? 'approval' : run.phase === 'paused' ? 'idle' : 'working';
    const updatedAt = run.updatedAt || run.createdAt;

    routes.push({
      id: `orchestration:${run.id}`,
      identity: runIdentity(run.id),
      warning: visibleWarning(run.loopWarning),
      capabilities: agentCapabilities({ source: 'orchestration', phase: run.phase }),
      source: 'orchestration',
      sourceId: run.id,
      agent: null,
      agentLabel: AGENT_LABELS[run.leader as LaunchAgent] ?? run.leader ?? 'Leader',
      title: run.goal,
      status,
      statusLabel: pending ? run.pendingDecision?.title ?? 'Decision needed' : `Phase: ${run.phase}`,
      stationMark: routeStationMark(status),
      requestKind: pending ? 'orchestration-decision' : 'none',
      pending,
      pendingSince: updatedAt,
      updatedAt,
      projectKey,
      projectName: labelFor(projectKey),
      cwd: run.cwd,
      machine,
      summary: pending
        ? run.pendingDecision?.detail || 'Open the orchestrator run to review and approve the next step.'
        : `Orchestration run is currently in ${run.phase}.`,
      orchestration: run,
      eventCount: 0,
    });
  }

  // Sort deterministically: pending (oldest first so the earliest blocker surfaces cleanly),
  // then working (newest first), then error, then done/idle (newest first), tie-break by id.
  routes.sort(compareRoutes);

  const projectMap = new Map<string, RouteProjectGroup>();
  for (const route of routes) {
    const existing = projectMap.get(route.projectKey);
    if (!existing) {
      projectMap.set(route.projectKey, {
        key: route.projectKey,
        label: route.projectName,
        total: 1,
        pendingCount: route.pending ? 1 : 0,
        workingCount: route.status === 'working' ? 1 : 0,
        warningCount: route.warning ? 1 : 0,
        latestAt: route.updatedAt,
      });
    } else {
      existing.total += 1;
      if (route.warning) existing.warningCount++;
      if (route.pending) existing.pendingCount += 1;
      if (route.status === 'working') existing.workingCount += 1;
      if (route.updatedAt > existing.latestAt) existing.latestAt = route.updatedAt;
    }
  }

  const projects = [...projectMap.values()].sort((a, b) => {
    if (b.pendingCount !== a.pendingCount) return b.pendingCount - a.pendingCount;
    if (b.workingCount !== a.workingCount) return b.workingCount - a.workingCount;
    return b.latestAt.localeCompare(a.latestAt) || a.label.localeCompare(b.label);
  });

  return { routes, projects };
}

const STATUS_RANK: Record<RouteStatus, number> = {
  approval: 0,
  working: 1,
  error: 2,
  done: 3,
  idle: 4,
};

export function compareRoutes(a: RouteItem, b: RouteItem): number {
  const rankDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
  if (rankDiff !== 0) return rankDiff;
  if (a.pending && b.pending) {
    // Oldest pending decision first.
    const oldest = a.pendingSince.localeCompare(b.pendingSince);
    if (oldest !== 0) return oldest;
  } else {
    const newest = b.updatedAt.localeCompare(a.updatedAt);
    if (newest !== 0) return newest;
  }
  return a.id.localeCompare(b.id);
}

export function filterProjectRoutes(routes: readonly RouteItem[], projectKey: string): RouteItem[] {
  if (!projectKey || projectKey === ALL_PROJECTS_KEY) return [...routes];
  return routes.filter((r) => r.projectKey === projectKey);
}

/**
 * Resolves which project key should be displayed in Live Routes:
 * honors explicit ALL_PROJECTS_KEY, matches normalized project keys, or falls back to the top project.
 */
export function resolveActiveRoutesProject(
  preferredProject: string | null | undefined,
  projects: readonly RouteProjectGroup[],
): string {
  if (preferredProject === ALL_PROJECTS_KEY) return ALL_PROJECTS_KEY;
  const normalized = normalizeProjectKey(preferredProject);
  if (normalized && projects.some((p) => p.key === normalized)) return normalized;
  return projects[0]?.key ?? ALL_PROJECTS_KEY;
}

/**
 * Keeps the map readable at 4-6 rows: after 6, collapses non-pending rows while keeping
 * every pending decision visible (and also keeping the currently selected row visible).
 */
export function partitionVisibleRoutes(
  routes: readonly RouteItem[],
  expanded: boolean,
  selectedId?: string | null,
  limit = MAX_VISIBLE_ROUTES,
): { visible: RouteItem[]; collapsed: RouteItem[] } {
  if (expanded || routes.length <= limit) {
    return { visible: [...routes], collapsed: [] };
  }
  const mustShow = new Set<string>();
  for (const r of routes) {
    if (r.pending || r.warning || r.id === selectedId) mustShow.add(r.id);
  }
  const visible: RouteItem[] = [];
  const collapsed: RouteItem[] = [];
  for (const r of routes) {
    if (mustShow.has(r.id)) {
      visible.push(r);
    }
  }
  for (const r of routes) {
    if (mustShow.has(r.id)) continue;
    if (visible.length < limit) visible.push(r);
    else collapsed.push(r);
  }
  // Preserve canonical row order inside `visible`.
  const visibleSet = new Set(visible.map((r) => r.id));
  return {
    visible: routes.filter((r) => visibleSet.has(r.id)),
    collapsed,
  };
}

/**
 * Initial selection rule: choose the oldest pending decision first; otherwise the first active/recent route.
 */
export function pickInitialRouteId(routes: readonly RouteItem[]): string | null {
  if (routes.length === 0) return null;
  const pending = routes.filter((r) => r.pending);
  if (pending.length > 0) {
    pending.sort((a, b) => a.pendingSince.localeCompare(b.pendingSince) || a.id.localeCompare(b.id));
    return pending[0]!.id;
  }
  return routes[0]!.id;
}

/**
 * Single-focus rule: once a route is selected, arriving approvals highlight their lane without
 * stealing the current selection. Only fall back to `pickInitialRouteId` when nothing is selected
 * or the selected route is no longer present.
 */
export function reconcileRouteSelection(currentId: string | null, routes: readonly RouteItem[]): string | null {
  if (currentId && routes.some((r) => r.id === currentId)) return currentId;
  return pickInitialRouteId(routes);
}

export interface PendingQueueInfo {
  total: number;
  /** 1-based position if the selected route is pending, else 0. */
  currentPosition: number;
  /** Next pending route id to jump to, or null when 0 pending or only the currently selected route is pending. */
  nextPendingId: string | null;
}

export function pendingQueueInfo(routes: readonly RouteItem[], selectedId: string | null): PendingQueueInfo {
  const pending = routes
    .filter((r) => r.pending)
    .sort((a, b) => a.pendingSince.localeCompare(b.pendingSince) || a.id.localeCompare(b.id));
  if (pending.length === 0) return { total: 0, currentPosition: 0, nextPendingId: null };
  const idx = selectedId ? pending.findIndex((r) => r.id === selectedId) : -1;
  if (idx === -1) {
    return { total: pending.length, currentPosition: 0, nextPendingId: pending[0]!.id };
  }
  const next = pending.length > 1 ? pending[(idx + 1) % pending.length]!.id : null;
  return { total: pending.length, currentPosition: idx + 1, nextPendingId: next };
}

export interface RouteTrackGeometry {
  path: string;
  targetY: number;
  dotXs: number[];
}

/**
 * Computes smooth cubic bezier SVG paths fanning from the left-center AgentVan emblem
 * to each lane on the right. ViewBox width is 400; viewBox height is `rowCount * rowHeight`.
 */
export function computeRouteTracks(
  rowCount: number,
  rowHeight = 72,
  eventCounts: readonly number[] = [],
  narrow = false,
): { height: number; tracks: RouteTrackGeometry[] } {
  const height = Math.max(rowHeight, rowCount * rowHeight);
  const centerY = height / 2;
  const tracks: RouteTrackGeometry[] = [];

  for (let i = 0; i < rowCount; i++) {
    const targetY = i * rowHeight + rowHeight / 2;
    const offset = rowCount > 1 ? (i - (rowCount - 1) / 2) * 4 : 0;
    const startY = centerY + offset;
    // Stagger fan-out shoulders gently like the Canlı Rotalar blueprint so curves stay crisp and separated.
    const distFromMid = Math.abs(i - (rowCount - 1) / 2);
    const stemX = Math.round(56 + Math.max(0, 2 - distFromMid) * 34 + (i % 2) * 14);
    const bendEndX = Math.min(248, stemX + 104);
    const cp1X = Math.round(stemX + (bendEndX - stemX) * 0.48);
    const cp2X = Math.round(stemX + (bendEndX - stemX) * 0.56);
    const path = `M0 ${startY.toFixed(1)} H${stemX} C${cp1X} ${startY.toFixed(1)} ${cp2X} ${targetY.toFixed(1)} ${bendEndX} ${targetY.toFixed(1)} H401`;

    const rawCount = Math.min(3, Math.max(0, eventCounts[i] ?? 0));
    const count = narrow ? Math.min(1, rawCount) : rawCount;
    const dotXs: number[] = [];
    if (count > 0) {
      const spanStart = Math.max(bendEndX + 20, 218);
      const spanEnd = 370;
      if (count === 1) {
        dotXs.push(Math.round((spanStart + spanEnd) / 2));
      } else {
        for (let k = 0; k < count; k++) {
          dotXs.push(Math.round(spanStart + ((spanEnd - spanStart) * k) / (count - 1)));
        }
      }
    }

    tracks.push({ path, targetY, dotXs });
  }

  return { height, tracks };
}

/**
 * Extracts verified recent event count and latest human-readable detail from live chat turns.
 */
export function summarizeChatTurns(turns: readonly ChatTurn[]): {
  verifiedEventCount: number;
  latestMessage?: string;
  latestCommand?: string;
} {
  let toolOrReplyCount = 0;
  let latestMessage: string | undefined;
  let latestCommand: string | undefined;

  for (const turn of turns) {
    for (const item of turn.items) {
      if (item.kind === 'tool') {
        toolOrReplyCount += 1;
        if (item.summary) latestCommand = `${item.name}: ${item.summary}`;
      } else if (item.kind === 'assistant' && item.text.trim()) {
        toolOrReplyCount += 1;
        latestMessage = item.text.trim();
      }
    }
    if (turn.error) latestMessage = turn.error;
  }

  return {
    verifiedEventCount: Math.min(3, toolOrReplyCount),
    latestMessage,
    latestCommand,
  };
}

export interface ChatRequestPresentation {
  heading: string;
  approveLabel: string;
  isQuestion: boolean;
  command?: string;
  reason?: string;
  warning?: string;
  cwd?: string;
  environment?: string;
  projectRule?: string;
}

/**
 * Produces the structured display metadata for a live ChatRequest without truncating commands
 * or fabricating provider capabilities.
 */
export function describeChatRequest(request: ChatRequest, agentLabel: string): ChatRequestPresentation {
  if (request.tool === 'AskUserQuestion') {
    return {
      heading: `${agentLabel} has a question`,
      approveLabel: 'Send answer',
      isQuestion: true,
    };
  }
  if (request.tool === 'Command') {
    return {
      heading: `Allow ${agentLabel} to run this command?`,
      approveLabel: 'Allow once',
      isQuestion: false,
      command: request.command,
      reason: request.reason,
      warning: request.warning,
      cwd: request.cwd,
      environment: request.environment,
      projectRule: request.projectRule,
    };
  }
  if (request.tool === 'ClaudeTool' || request.tool === 'CodexTool' || request.tool === 'AntigravityTool') {
    const bashCmd =
      request.tool === 'ClaudeTool' && request.name === 'Bash' && typeof request.input.command === 'string'
        ? request.input.command
        : undefined;
    return {
      heading: bashCmd ? `Allow ${agentLabel} to run this command?` : `Allow ${agentLabel} to use ${request.name}?`,
      approveLabel: 'Allow once',
      isQuestion: false,
      command: bashCmd,
      reason: request.reason,
      warning: request.warning,
      cwd: request.cwd,
      environment: request.environment,
      projectRule: request.projectRule,
    };
  }
  if (request.tool === 'Permissions') {
    return {
      heading: `Allow ${agentLabel} extra access for this turn?`,
      approveLabel: 'Allow for this turn',
      isQuestion: false,
      reason: request.reason,
      warning: request.warning,
      cwd: request.cwd,
      environment: request.environment,
      projectRule: request.projectRule,
    };
  }
  if (request.tool === 'Patch') {
    return {
      heading: `Allow ${agentLabel} to apply this patch? (${request.changes.length} ${request.changes.length === 1 ? 'file' : 'files'})`,
      approveLabel: 'Allow once',
      isQuestion: false,
      projectRule: request.projectRule,
    };
  }
  return {
    heading:
      request.tool === 'Edit'
        ? `Allow ${agentLabel} to edit ${request.path}?`
        : `Allow ${agentLabel} to write ${request.path}?`,
    approveLabel: 'Allow once',
    isQuestion: false,
    projectRule: request.projectRule,
  };
}

export function readProjectModes(): Record<string, WorkspaceMode> {
  try {
    const raw = localStorage.getItem(PROJECT_MODES_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const result: Record<string, WorkspaceMode> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === 'tabs' || v === 'grid' || v === 'routes') result[k] = v;
    }
    return result;
  } catch {
    return {};
  }
}

export function writeProjectMode(
  current: Record<string, WorkspaceMode>,
  projectKey: string,
  mode: WorkspaceMode,
): Record<string, WorkspaceMode> {
  const key = normalizeProjectKey(projectKey);
  if (!key || key === ALL_PROJECTS_KEY || current[key] === mode) return current;
  const next = { ...current, [key]: mode };
  try {
    localStorage.setItem(PROJECT_MODES_KEY, JSON.stringify(next));
  } catch {
    // Storage is optional.
  }
  return next;
}

export function resolveProjectMode(
  projectModes: Record<string, WorkspaceMode>,
  projectKey: string | null | undefined,
  fallback: WorkspaceMode,
): WorkspaceMode {
  const key = normalizeProjectKey(projectKey);
  if (key && projectModes[key]) return projectModes[key]!;
  return fallback;
}
