// Classifies active AgentVan work before restarting or quitting for an update.
// Distinguishes work that daemon shutdown WILL interrupt (live chats, pending approvals,
// active orchestration runs, unsaved drafts) from tmux-backed terminals that normally
// outlive the daemon (while honestly noting brief detachment and pending approvals).

const ACTIVE_ORCHESTRATION_PHASES = new Set([
  'planning',
  'running',
  'verifying',
  'triaging',
  'applying',
]);

/**
 * @typedef {{
 *   kind: 'chat-working' | 'chat-approval' | 'orchestration-running' | 'orchestration-waiting' | 'draft',
 *   id: string,
 *   title: string,
 *   detail: string
 * }} InterruptingItem
 *
 * @typedef {{
 *   id: string,
 *   title: string,
 *   agentKind: string,
 *   waitingForApproval: boolean,
 *   working: boolean
 * }} TmuxSessionItem
 *
 * @typedef {{
 *   hasInterruptingWork: boolean,
 *   hasAnyActiveWork: boolean,
 *   interrupting: InterruptingItem[],
 *   tmuxSessions: TmuxSessionItem[],
 *   isExternalDaemon: boolean,
 *   summaryLines: string[]
 * }} ActiveWorkReport
 */

/**
 * @param {any} snapshot  StateSnapshot returned by daemon `/api/state` (or equivalent store shape)
 * @param {{ isExternalDaemon?: boolean, unsavedDraftCount?: number }} [options]
 * @returns {ActiveWorkReport}
 */
export function summarizeActiveWork(snapshot, options = {}) {
  const isExternalDaemon = options.isExternalDaemon === true;
  const unsavedDraftCount = Math.max(0, Number(options.unsavedDraftCount) || 0);

  /** @type {InterruptingItem[]} */
  const interrupting = [];
  /** @type {TmuxSessionItem[]} */
  const tmuxSessions = [];

  const chats = Array.isArray(snapshot?.chats)
    ? snapshot.chats
    : snapshot?.chats && typeof snapshot.chats === 'object'
      ? Object.values(snapshot.chats)
      : [];

  for (const chat of chats) {
    if (!chat || typeof chat !== 'object') continue;
    const label = chat.title || 'Untitled chat';
    const agent = chat.agent === 'codex' ? 'Codex' : chat.agent === 'antigravity' ? 'Antigravity' : 'Claude Code';
    if (chat.status === 'working' || chat.status === 'stopping') {
      interrupting.push({
        kind: 'chat-working',
        id: String(chat.id ?? ''),
        title: label,
        detail: isExternalDaemon
          ? `${agent} chat is running (external daemon stays up, but window reloads)`
          : `${agent} chat turn will be interrupted`,
      });
    } else if (chat.status === 'approval') {
      interrupting.push({
        kind: 'chat-approval',
        id: String(chat.id ?? ''),
        title: label,
        detail: isExternalDaemon
          ? `${agent} chat has a pending approval`
          : `${agent} pending approval will be invalidated`,
      });
    }
  }

  const runs = Array.isArray(snapshot?.orchestrationRuns)
    ? snapshot.orchestrationRuns
    : snapshot?.orchestrationRuns && typeof snapshot.orchestrationRuns === 'object'
      ? Object.values(snapshot.orchestrationRuns)
      : [];

  for (const run of runs) {
    if (!run || typeof run !== 'object') continue;
    const title = run.goal || 'Orchestration run';
    if (ACTIVE_ORCHESTRATION_PHASES.has(run.phase)) {
      interrupting.push({
        kind: 'orchestration-running',
        id: String(run.id ?? ''),
        title,
        detail: `Orchestration (${run.phase}) will pause and abort active task processes`,
      });
    } else if (run.pendingDecision) {
      interrupting.push({
        kind: 'orchestration-waiting',
        id: String(run.id ?? ''),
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

  const sessionsById = new Map();
  const sessionsList = Array.isArray(snapshot?.sessions)
    ? snapshot.sessions
    : snapshot?.sessions && typeof snapshot.sessions === 'object'
      ? Object.values(snapshot.sessions)
      : [];
  for (const s of sessionsList) {
    if (s && typeof s === 'object' && typeof s.id === 'string') sessionsById.set(s.id, s);
  }

  const terminals = Array.isArray(snapshot?.terminals)
    ? snapshot.terminals
    : snapshot?.terminals && typeof snapshot.terminals === 'object'
      ? Object.values(snapshot.terminals)
      : [];

  for (const terminal of terminals) {
    if (!terminal || typeof terminal !== 'object' || terminal.closedAt) continue;
    const session = terminal.currentSessionId ? sessionsById.get(terminal.currentSessionId) : null;
    const agentKind = terminal.agentKind || 'shell';
    const waitingForApproval = Boolean(
      session?.attention ||
        session?.status === 'needs_permission' ||
        (session?.status === 'waiting' && session?.unread),
    );
    const working = session?.status === 'working';
    const title =
      agentKind === 'shell'
        ? `Shell (${terminal.cwd || 'terminal'})`
        : session?.title || session?.firstPrompt || `${agentKind} terminal`;
    tmuxSessions.push({
      id: String(terminal.id ?? ''),
      title: String(title).slice(0, 80),
      agentKind,
      waitingForApproval,
      working,
    });
  }

  const summaryLines = [];
  if (interrupting.length > 0) {
    summaryLines.push(
      `${interrupting.length} item${interrupting.length === 1 ? '' : 's'} will be interrupted or cleared by restarting.`,
    );
  }
  if (tmuxSessions.length > 0) {
    summaryLines.push(
      `${tmuxSessions.length} tmux terminal session${tmuxSessions.length === 1 ? '' : 's'} should continue in tmux, briefly detached while AgentVan restarts.`,
    );
  }

  return {
    hasInterruptingWork: interrupting.length > 0,
    hasAnyActiveWork: interrupting.length > 0 || tmuxSessions.length > 0,
    interrupting,
    tmuxSessions,
    isExternalDaemon,
    summaryLines,
  };
}

/**
 * Fetches `/api/state` from the local daemon using its auth cookie, with a short timeout
 * so quit/restart paths never hang if the daemon is unresponsive.
 * @param {{ baseUrl: string, token: string | null, fetchImpl?: typeof fetch, timeoutMs?: number }} opts
 */
export async function fetchDaemonState({ baseUrl, token, fetchImpl = fetch, timeoutMs = 1500 }) {
  if (!baseUrl || !token) return null;
  try {
    const res = await fetchImpl(`${baseUrl}/api/state`, {
      headers: { cookie: `agentvan_token=${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}
