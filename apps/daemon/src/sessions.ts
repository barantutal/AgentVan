import { type AgentEvent, type AgentKind, type EventEnvelope, isShellTerminal } from '@agentvan/shared';
import type { TranscriptSummary } from './adapters/types.ts';
import { applyInterrupt, applyUserAnswered, reduceStatus, type StatusState } from './status.ts';
import type { SessionRow, Store } from './store.ts';
import { clipJson, nowIso } from './util.ts';

/** An external session without hooks that stays silent longer than this counts as ended. */
const EXTERNAL_IDLE_MS = 10 * 60 * 1000;

export type TurnResult = 'done' | 'failed' | 'stopped';

const statusOf = (row: SessionRow): StatusState => ({ status: row.status, unread: row.unread, attention: row.attention });

function newRow(id: string, agentKind: AgentKind, at: string, over: Partial<SessionRow> = {}): SessionRow {
  return {
    id,
    agentKind,
    projectCwd: null,
    cwd: null,
    terminalId: null,
    origin: 'external',
    status: 'unknown',
    unread: false,
    attention: null,
    hookSeen: false,
    lastEventAt: null,
    lastActivityAt: at,
    endedAt: null,
    transcriptPath: null,
    transcriptOffset: 0,
    summary: null,
    createdAt: at,
    ...over,
  };
}

/**
 * The sole writer of sessions: merges live events, transcript summaries and the
 * terminal lifecycle into a single session row.
 * K5: events are the source of status; the transcript only corrects it.
 */
export class SessionService {
  /** Live turn boundaries, including corrections that bypass the hook notifier. */
  onTurnResult?: (session: string, terminal: string, result: TurnResult) => void;

  private reportTurn(prev: StatusState, row: SessionRow, result: TurnResult) {
    if (!this.onTurnResult || row.origin !== 'panel' || !row.terminalId ||
        (prev.status !== 'working' && prev.status !== 'needs_permission')) return;
    const t = this.store.getTerminal(row.terminalId);
    if (!t || t.closedAt || t.currentSessionId !== row.id || t.agentKind !== row.agentKind) return;
    this.onTurnResult(row.id, t.id, result);
  }

  /** Keep the preceding turn too, so late tool results cannot restart it after a fast follow-up. */
  private readonly codexTurns = new Map<string, { current: string; previous?: string }>();

  // The parent can show an idle prompt until Claude submits the subagent reports.
  private readonly delegated = new Set<string>();

  isDelegated(sessionId: string): boolean {
    return this.delegated.has(sessionId);
  }

  /** Called when a session ends (for follow-up work such as summarization) */
  onEnded: ((sessionId: string) => void) | null = null;
  /** Called after each live event has been applied, with the status before it (for notifications) */
  onEvent: ((prev: StatusState, row: SessionRow, event: AgentEvent) => void) | null = null;

  constructor(private readonly store: Store) {}

  /** Only a user launch starts the Active window. A restored tmux tab keeps its previous activity. */
  registerLaunch(o: { sessionId: string; terminalId: string; agentKind: AgentKind; cwd: string; resumed: boolean; restoreCreatedAt?: string }): void {
    const at = nowIso();
    this.codexTurns.delete(o.sessionId);
    this.delegated.delete(o.sessionId);
    const existing = this.store.getSession(o.sessionId);
    const row = existing ?? newRow(o.sessionId, o.agentKind, o.restoreCreatedAt ?? at);
    row.origin = 'panel';
    row.terminalId = o.terminalId;
    row.projectCwd ??= row.summary?.cwd || o.cwd;
    row.cwd = o.cwd;
    row.status = o.restoreCreatedAt ? 'unknown' : 'starting';
    if (!o.restoreCreatedAt) {
      row.lastActivityAt = at;
      row.unread = false;
    }
    row.attention = null;
    row.endedAt = null;
    row.lastEventAt = at;
    this.store.saveSession(row);
  }

  private rememberTurn(id: string, turnId?: string) {
    if (!turnId) {
      this.codexTurns.delete(id);
      return;
    }
    const previous = this.codexTurns.get(id)?.current;
    if (turnId !== previous) this.codexTurns.set(id, { current: turnId, previous });
  }

  handleEvent(env: EventEnvelope): void {
    const id = env.session.agentSessionId;
    if ((env.session.agentKind === 'codex' || env.session.agentKind === 'gemini' || env.session.agentKind === 'antigravity') && env.terminalId) {
      const terminal = this.store.getTerminal(env.terminalId);
      if (!terminal || terminal.closedAt || terminal.agentKind !== env.session.agentKind) return;
    }
    const row = this.store.getSession(id) ?? newRow(id, env.session.agentKind, env.at);

    const prev = statusOf(row);
    if (env.session.agentKind === 'codex') {
      const { current, previous } = this.codexTurns.get(id) ?? {};
      const { event, turnId } = env;
      const active = row.status === 'working' || row.status === 'needs_permission';
      if (event.kind === 'turn.started') {
        this.rememberTurn(id, turnId);
      } else if (event.kind === 'session.ended' || (event.kind === 'session.started' && event.source === 'resume')) {
        this.codexTurns.delete(id);
      } else if (turnId) {
        // A delayed Stop or tool result must not finish a newer turn or clear its approval.
        if (event.kind === 'turn.ended' || event.kind === 'tool.finished') {
          if (previous === turnId || (active && current && current !== turnId)) return;
        }
        // PostToolUse can be our first indication of a missed UserPromptSubmit.
        if (event.kind === 'tool.finished' && row.status === 'waiting' && current !== turnId) {
          row.status = 'working';
          row.unread = false;
        }
        if (event.kind === 'turn.ended' || event.kind === 'tool.finished' || event.kind === 'attention.needed') {
          this.rememberTurn(id, turnId);
        }
      }
    }

    row.hookSeen = true;
    // Keep the hook timestamp for ordering even if reconnecting the same CLI did no work.
    const reconnect = env.event.kind === 'session.started' && row.terminalId && row.terminalId === env.terminalId;
    const idle = env.event.kind === 'attention.needed' && env.event.reason === 'idle';
    if (!reconnect && !idle && env.at > row.lastActivityAt) row.lastActivityAt = env.at;
    row.lastEventAt = env.at;
    row.projectCwd ??= row.summary?.cwd || env.cwd || null;
    if (env.cwd) row.cwd = env.cwd;
    if (env.transcriptPath) row.transcriptPath = env.transcriptPath;

    if (env.terminalId) {
      const terminal = this.store.getTerminal(env.terminalId);
      if (!terminal || !isShellTerminal(terminal)) {
        // `/clear` produces a new session id in the same terminal (K1, K3).
        row.terminalId = env.terminalId;
        row.origin = 'panel';
        if (
          (env.event.kind === 'session.started' && env.event.source !== 'compact') ||
          // Late hooks from a previous Codex thread must not reclaim the tab.
          (env.session.agentKind === 'codex' &&
            (env.event.kind === 'turn.started' || (!terminal?.currentSessionId && env.event.kind !== 'session.ended'))) ||
          env.session.agentKind === 'gemini' ||
          env.session.agentKind === 'antigravity'
        ) {
          if (terminal && terminal.currentSessionId !== id) {
            this.store.saveTerminal({ ...terminal, currentSessionId: id });
          }
        }
      }
    }

    const next = reduceStatus(statusOf(row), env.event, env.at);
    if (env.event.kind === 'turn.started' || (next.status !== 'working' && next.status !== 'needs_permission')) {
      this.delegated.delete(id);
    } else if (env.event.kind === 'turn.delegated' && row.origin === 'panel') {
      this.delegated.add(id);
    }
    row.status = next.status;
    row.unread = next.unread;
    row.attention = next.attention;
    if (env.event.kind === 'session.ended') row.endedAt = env.at;
    if (env.event.kind === 'session.started' && next.status !== 'ended') row.endedAt = null;

    this.store.appendEvent({
      sessionId: id,
      terminalId: env.terminalId,
      kind: env.event.kind,
      payload: clipJson(env.event, 4000),
      raw: clipJson(env.raw, 8000),
      receivedAt: env.at,
    });
    this.store.saveSession(row);

    if (env.event.kind === 'session.ended') this.onEnded?.(id);
    this.onEvent?.(prev, row, env.event);
    if (env.event.kind === 'turn.ended') this.reportTurn(prev, row, 'done');
    if (env.event.kind === 'turn.failed') this.reportTurn(prev, row, 'failed');
    if (env.event.kind === 'session.ended' && env.event.reason === 'exit') this.reportTurn(prev, row, 'stopped');
  }

  /** The indexer processed new lines of a transcript. */
  applyTranscript(o: {
    sessionId: string;
    agentKind: AgentKind;
    transcriptPath: string;
    summary: TranscriptSummary;
    offset: number;
    /** File's last modified time; used when the transcript has no timestamps */
    fileModifiedAt: string;
    silent?: boolean;
  }): void {
    const row =
      this.store.getSession(o.sessionId) ??
      newRow(o.sessionId, o.agentKind, o.summary.startedAt ?? o.fileModifiedAt);

    const prev = statusOf(row);
    row.transcriptPath = o.transcriptPath;
    row.transcriptOffset = o.offset;
    // Resuming an idle CLI can append transcript metadata without a new conversation turn.
    const previous = row.summary;
    const next = o.summary;
    const activity = row.origin !== 'panel' || next.messageCount > (previous?.messageCount ?? 0) ||
      next.turn?.at !== previous?.turn?.at || next.lastInterruptAt !== (previous?.lastInterruptAt ?? null) ||
      next.lastModelCallAt != null && next.lastModelCallAt !== previous?.lastModelCallAt;
    if (activity && next.lastActivityAt && next.lastActivityAt > row.lastActivityAt) row.lastActivityAt = next.lastActivityAt;
    row.summary = next;
    // Transcript metadata is authoritative, including for sessions discovered mid-turn.
    if (o.summary.cwd) row.projectCwd = o.summary.cwd;
    row.cwd ??= o.summary.cwd;

    if (!row.hookSeen && row.origin === 'external') {
      // No live event source: status is guessed from the last activity alone.
      const last = Date.parse(o.summary.lastActivityAt ?? o.fileModifiedAt);
      row.status = Date.now() - last < EXTERNAL_IDLE_MS ? 'unknown' : 'ended';
      if (row.status === 'ended') row.endedAt ??= o.summary.lastActivityAt ?? o.fileModifiedAt;
      else row.endedAt = null;
    } else if (row.agentKind === 'codex' && o.summary.turn) {
      this.reconcileCodexTurn(row, o.summary.turn);
    } else if (
      o.summary.lastIsInterrupt &&
      o.summary.lastInterruptAt &&
      // Only an interrupt written after the last live event counts; an old
      // interrupt must not be applied to a newly started turn.
      (!row.lastEventAt || o.summary.lastInterruptAt > row.lastEventAt)
    ) {
      const next = applyInterrupt(statusOf(row));
      this.delegated.delete(row.id);
      row.status = next.status;
      row.unread = next.unread;
      row.attention = next.attention;
    }

    this.store.saveSession(row, { silent: o.silent });
    if (!o.silent && prev.status !== row.status) {
      if (row.status === 'error') this.reportTurn(prev, row, 'failed');
      if (row.status === 'waiting') this.reportTurn(prev, row, row.unread ? 'done' : 'stopped');
    }
  }

  /** Recover missing hooks from explicit rollout boundaries, never from intermediate agent messages. */
  private reconcileCodexTurn(row: SessionRow, turn: NonNullable<TranscriptSummary['turn']>) {
    if (row.origin !== 'panel' || !row.hookSeen || !row.terminalId || row.status === 'ended' ||
        (row.lastEventAt && Date.parse(turn.at) <= Date.parse(row.lastEventAt))) return;
    const terminal = this.store.getTerminal(row.terminalId);
    if (!terminal || terminal.closedAt || terminal.currentSessionId !== row.id) return;

    const current = this.codexTurns.get(row.id)?.current;
    if (turn.state === 'started') {
      if (row.status === 'needs_permission') return;
      this.rememberTurn(row.id, turn.id);
      row.status = 'working';
      row.unread = false;
    } else {
      if (turn.id && current && turn.id !== current) return;
      // Stop usually arrives first. Do not mark an already seen answer unread a second time.
      if (row.status === 'waiting' || row.status === 'error') return;
      if (turn.id) this.rememberTurn(row.id, turn.id);
      row.status = turn.state === 'failed' ? 'error' : 'waiting';
      row.unread = turn.state !== 'aborted';
    }
    row.attention = null;
    row.lastEventAt = turn.at;
  }

  markSeen(sessionId: string): void {
    const row = this.store.getSession(sessionId);
    if (!row || !row.unread) return;
    row.unread = false;
    this.store.saveSession(row);
  }

  /** The user pressed Enter in the panel terminal. */
  userAnswered(terminalId: string): void {
    const terminal = this.store.getTerminal(terminalId);
    if (!terminal?.currentSessionId) return;
    const row = this.store.getSession(terminal.currentSessionId);
    if (!row || row.status !== 'needs_permission') return;
    const next = applyUserAnswered(statusOf(row));
    row.status = next.status;
    row.unread = next.unread;
    row.attention = next.attention;
    this.store.saveSession(row);
  }

  /** The watchdog saw the turn end without a hook (Esc interrupt). */
  turnInterrupted(sessionId: string): void {
    this.delegated.delete(sessionId);
    const row = this.store.getSession(sessionId);
    if (!row) return;
    const prev = statusOf(row);
    const next = applyInterrupt(prev);
    if (next.status === row.status) return;
    row.status = next.status;
    row.unread = next.unread;
    row.attention = next.attention;
    this.store.saveSession(row);
    this.reportTurn(prev, row, 'stopped');
  }

  /** A non-zero CLI exit leaves the wrapper shell open for inspection. */
  agentFailed(terminalId: string): void {
    const t = this.store.getTerminal(terminalId);
    if (!t?.currentSessionId || t.closedAt) return;
    const row = this.store.getSession(t.currentSessionId);
    if (!row || row.terminalId !== terminalId || row.status === 'ended' || row.status === 'error') return;
    this.handleEvent({
      session: { agentSessionId: row.id, agentKind: row.agentKind }, terminalId,
      event: { kind: 'turn.failed' }, at: nowIso(), raw: null, transcriptPath: null, cwd: null,
    });
  }

  /** The tmux session is gone: the terminal closes and its sessions end. */
  terminalClosed(terminalId: string, unexpected = false): void {
    const at = nowIso();
    const terminal = this.store.getTerminal(terminalId);
    if (unexpected && terminal?.currentSessionId) {
      const row = this.store.getSession(terminal.currentSessionId);
      if (row?.terminalId === terminalId) this.reportTurn(statusOf(row), row, 'stopped');
    }
    if (terminal && !terminal.closedAt) this.store.saveTerminal({ ...terminal, closedAt: at });
    for (const row of this.store.sessionsOfTerminal(terminalId)) {
      this.codexTurns.delete(row.id);
      this.delegated.delete(row.id);
      if (row.status === 'ended') continue;
      row.status = 'ended';
      row.attention = null;
      row.endedAt = at;
      this.store.saveSession(row);
      this.onEnded?.(row.id);
    }
  }

  /**
   * The daemon restarted: events may have been missed while it was down. In-flight
   * statuses can't be verified; `unknown` until the next event.
   */
  markStaleAfterRestart(liveTerminalIds: Set<string>): void {
    for (const row of this.store.listSessions()) {
      if (row.status === 'ended') continue;
      if (row.terminalId && liveTerminalIds.has(row.terminalId)) {
        if (row.status === 'working' || row.status === 'needs_permission' || row.status === 'starting') {
          row.status = 'unknown';
          row.attention = null;
          this.store.saveSession(row, { silent: true });
        }
      }
    }
  }

  /** Marks external sessions without hooks that have been silent for long as ended. */
  sweepExternal(): void {
    const cutoff = Date.now() - EXTERNAL_IDLE_MS;
    for (const row of this.store.listSessions()) {
      if (row.status !== 'unknown' || row.terminalId) continue;
      const last = Date.parse(row.summary?.lastActivityAt ?? row.lastEventAt ?? row.createdAt);
      if (last < cutoff) {
        row.status = 'ended';
        row.endedAt ??= row.summary?.lastActivityAt ?? nowIso();
        this.store.saveSession(row);
      }
    }
  }
}
