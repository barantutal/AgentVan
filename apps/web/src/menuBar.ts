import { DEFAULT_LAUNCH_PROFILE, isLiveExternalSession, isShellTerminal, type ChatSummary, type DailyUsage, type LaunchAgent, type LaunchRequest,
  type OrchestrationRunSummary, type SessionDTO, type SettingsDTO, type TerminalDTO } from '@agentvan/shared';
import { projectLabels } from './format.ts';
import { agents } from './chatModels.ts';

type Target = { kind: 'terminal' | 'chat' | 'orchestration' | 'session'; id: string };
type MenuRow = Target & { waiting: boolean; label: string };
type LaunchTarget = { kind: 'launch'; agent: LaunchAgent; project?: string };
type Details = { today: string; projects: { id: string; label: string }[]; installed?: LaunchAgent[] };
export interface MenuBarBridge {
  update(rows: MenuRow[] | null, details?: Details): void;
  onOpen(listener: (target: Target | LaunchTarget) => void): () => void;
}

interface Activity {
  terminals: Record<string, TerminalDTO>;
  sessions: Record<string, SessionDTO>;
  chats: Record<string, ChatSummary>;
  orchestrationRuns: Record<string, OrchestrationRunSummary>;
}

const agentNames = new Map(Object.entries({ ...agents, gemini: 'Gemini' }));
const activePhases = new Set(['planning', 'running', 'verifying', 'triaging', 'applying']);

function elapsed(start: string | number | undefined, now: number) {
  if (start === undefined) return '';
  const minutes = Math.floor((now - new Date(start).getTime()) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 0) return '';
  if (minutes < 1) return '<1m';
  return minutes < 60 ? minutes + 'm' : Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm';
}

export function todayLabel(state: Activity, now = Date.now()) {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const today = (usage?: DailyUsage) => usage?.midnight === midnight ? usage : undefined;
  let tokens: number | undefined;
  let usd: number | undefined;
  let unpriced = false;
  function add(usage?: Partial<DailyUsage>) {
    if (usage?.partialCost) unpriced = true;
    if (usage?.tokens != null) tokens = (tokens ?? 0) + usage.tokens;
    if (usage?.costUsd != null) usd = (usd ?? 0) + usage.costUsd;
    else if (usage?.tokens) unpriced = true;
  }
  // A chat and its native transcript describe the same calls. Only use the
  // per-turn result to fill fields missing from the indexed transcript.
  const linked = new Set<string>();
  for (const chat of Object.values(state.chats)) {
    const id = chat.sessionId ?? chat.id;
    if (linked.has(id)) continue;
    linked.add(id);
    const transcript = today(state.sessions[id]?.dailyUsage);
    const result = today(chat.dailyUsage);
    add({ tokens: transcript?.tokens ?? result?.tokens, costUsd: transcript?.costUsd ?? result?.costUsd });
  }
  for (const session of Object.values(state.sessions)) {
    if (session.origin === 'panel' && !linked.has(session.id)) add(today(session.dailyUsage));
  }
  for (const run of Object.values(state.orchestrationRuns)) add(today(run.dailyUsage));
  if (tokens === undefined && usd === undefined) return 'Today · No usage reported';
  const count = tokens === undefined ? 'Tokens unavailable' : tokens.toLocaleString('en-US') + ' tokens';
  const price = usd === undefined ? 'Cost unavailable' : (usd > 0 && usd < 0.01 ? '<$0.01' : '$' + usd.toFixed(2))
    + (unpriced ? ' reported (partial)' : ' reported');
  return ['Today', count, price].join(' · ');
}

// Only the renderer knows the path behind a shortcut. Resolve the stable ID
// again at click time so stale menus cannot launch in a different folder.
export function launchProjects(state: Activity) {
  const recent = [
    ...Object.values(state.terminals).filter(t => !t.closedAt && !isShellTerminal(t))
      .map(t => ({ id: 'terminal:' + t.id, cwd: t.cwd, at: t.createdAt })),
    ...Object.values(state.chats).filter(c => !c.archived)
      .map(c => ({ id: 'chat:' + c.id, cwd: c.cwd, at: c.updatedAt })),
  ].sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
  const paths = new Set<string>();
  const projects = [];
  for (const project of recent) {
    if (!project.cwd || paths.has(project.cwd)) continue;
    paths.add(project.cwd);
    projects.push(project);
    if (projects.length === 5) break;
  }
  const labels = projectLabels(projects.map(p => p.cwd));
  return projects.map(({ id, cwd }) => ({ id, cwd, label: labels.get(cwd) ?? 'Project' }));
}

export function quickLaunchRequest(agentKind: LaunchAgent, cwd: string, settings: SettingsDTO | null): LaunchRequest {
  const claude = agentKind === 'claude-code';
  return {
    agentKind, cwd,
    permissionMode: settings?.launchPermissionMode || undefined,
    profile: claude ? settings?.launchProfile ?? DEFAULT_LAUNCH_PROFILE : 'full',
    model: claude ? settings?.launchModel || undefined : undefined,
    effort: claude ? settings?.launchEffort || undefined : undefined,
    codexDisplayMode: agentKind === 'codex' ? settings?.launchCodexDisplayMode : undefined,
  };
}

// Chat titles and orchestration goals can contain the user's prompt. Keep those,
// command arguments and absolute paths out of the native menu.
export function menuBarRows(state: Activity, now = Date.now()): MenuRow[] {
  const items: Array<Target & { waiting: boolean; agent: string; cwd: string; detail: string; start?: string | number }> = [];
  const linkedChatIds = new Set<string>();
  for (const chat of Object.values(state.chats)) {
    linkedChatIds.add(chat.id);
    if (chat.sessionId) linkedChatIds.add(chat.sessionId);
  }
  const openTerminalSessions = new Set<string>();
  for (const terminal of Object.values(state.terminals)) {
    if (terminal.closedAt || isShellTerminal(terminal) || !terminal.currentSessionId) continue;
    openTerminalSessions.add(terminal.currentSessionId);
    const session = state.sessions[terminal.currentSessionId];
    if (!session) continue;
    const waiting = session.status === 'needs_permission';
    if (!waiting && session.status !== 'starting' && session.status !== 'working') continue;
    const detail = waiting
      ? session.attention?.reason === 'question' ? 'Question' : session.attention?.tool || 'Permission'
      : session.status === 'starting' ? 'Starting' : 'Terminal';
    items.push({ kind: 'terminal', id: terminal.id, waiting, agent: terminal.agentKind, cwd: terminal.cwd, detail,
      start: waiting ? session.attention?.since : session.turnStartedAt ?? terminal.createdAt });
  }
  for (const session of Object.values(state.sessions)) {
    if (!isLiveExternalSession(session) || linkedChatIds.has(session.id) || openTerminalSessions.has(session.id)) continue;
    const waiting = session.status === 'needs_permission';
    if (!waiting && session.status !== 'working') continue;
    const host = session.externalHost || 'External';
    const detail = waiting
      ? `${session.attention?.reason === 'question' ? 'Question' : session.attention?.tool || 'Permission'} · ${host}`
      : host;
    items.push({
      kind: 'session',
      id: session.id,
      waiting,
      agent: session.agentKind,
      cwd: session.projectCwd ?? session.cwd ?? '',
      detail,
      start: waiting ? session.attention?.since : session.turnStartedAt ?? session.lastActivityAt ?? undefined,
    });
  }
  for (const chat of Object.values(state.chats)) {
    const waiting = chat.status === 'approval';
    if (chat.archived || (!waiting && chat.status !== 'working' && chat.status !== 'stopping')) continue;
    items.push({ kind: 'chat', id: chat.id, waiting, agent: chat.agent, cwd: chat.cwd,
      start: waiting ? chat.updatedAt : chat.turnStartedAt ?? chat.updatedAt,
      detail: waiting ? 'Chat request' : chat.status === 'stopping' ? 'Stopping chat' : 'Chat' });
  }
  for (const run of Object.values(state.orchestrationRuns)) {
    const waiting = !!run.pendingDecision;
    if (!waiting && !activePhases.has(run.phase)) continue;
    items.push({ kind: 'orchestration', id: run.id, waiting, agent: 'Orchestrator', cwd: run.cwd,
      start: waiting ? run.waitingSince ?? run.updatedAt : run.createdAt,
      detail: run.pendingDecision?.kind.replaceAll('_', ' ') ?? run.phase });
  }

  const projects = projectLabels(items.map(item => item.cwd));
  const seen = new Map<string, number>();
  return items.map(({ kind, id, waiting, agent, cwd, detail, start }) => {
    const label = [agentNames.get(agent) ?? agent, projects.get(cwd), detail].filter(Boolean).join(' · ');
    const number = (seen.get(label) ?? 0) + 1;
    seen.set(label, number);
    const duration = elapsed(start, now);
    const name = number === 1 ? label : `${label} (${number})`;
    return { kind, id, waiting, label: duration ? name + ' · ' + duration : name };
  });
}
