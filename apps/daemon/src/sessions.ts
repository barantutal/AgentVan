import path from 'node:path';
import { classifyLimitError, type AgentEvent, type AgentKind, type EventEnvelope, isShellTerminal } from '@agentvan/shared';
import type { TranscriptSummary } from './adapters/types.ts';
import { applyInterrupt, applyUserAnswered, reduceStatus, type StatusState } from './status.ts';
import type { SessionRow, Store } from './store.ts';
import { clipJson, nowIso } from './util.ts';

/** An external session without hooks or a confirmed live process that stays silent longer than this counts as ended. */
const EXTERNAL_IDLE_MS = 10 * 60 * 1000;

export interface SessionServiceOptions {
  /** Whether live monitoring of external sessions is enabled (defaults to true). */
  externalMonitoringEnabled?: () => boolean;
  /** Returns true when an external session currently matches a running OS process. */
  isExternalProcessAlive?: (sessionId: string) => boolean;
  /** AgentVan's own data directory; transcripts launched from inside it (e.g. summarizer) are internal. */
  internalDataDir?: string;
}

export type TurnResult = 'done' | 'failed' | 'stopped';

export type SessionActivityEvent =
  | {
      type: 'task_started' | 'task_completed' | 'task_failed' | 'task_stopped' | 'approval_requested' | 'question_received';
      dedupeKey: string;
      turnKey?: string;
      row: SessionRow;
      projectCwd: string;
      tool?: string;
      durationMs?: number;
      at: string;
    }
  | { type: 'resolve_pending'; sessionId: string; at: string }
  | { type: 'resolve_all_pending'; at: string };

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
  /** Verified lifecycle transitions for the Activity Timeline. */
  onActivity?: (event: SessionActivityEvent) => void;

  private readonly turnStarts = new Map<string, { key: string; startedAtMs: number }>();

  // A tool completion identifies neither the HTTP hook nor the user's decision.
  // Keep attention while another hook is live, but never across a turn boundary.
  private readonly reviews = new Map<string, Set<NonNullable<SessionRow['attention']>>>();

  holdReview(session: string, attention: NonNullable<SessionRow['attention']>) {
    const active = this.reviews.get(session) ?? new Set<typeof attention>();
    this.reviews.set(session, active);
    active.add(attention);
    return () => {
      active.delete(attention);
      if (!active.size) this.reviews.delete(session);
      return [...active].at(-1);
    };
  }

  private sessionProjectCwd(row: SessionRow): string | null {
    const terminalCwd = row.terminalId ? this.store.getTerminal(row.terminalId)?.cwd : null;
    return terminalCwd || row.projectCwd || row.summary?.cwd || row.cwd || null;
  }

  private emitSessionActivity(
    type: Extract<SessionActivityEvent, { dedupeKey: string }>['type'],
    dedupeKey: string,
    row: SessionRow,
    at: string,
    extra: { tool?: string; durationMs?: number; turnKey?: string } = {},
  ) {
    if (!this.onActivity || row.origin !== 'panel' || isShellTerminal({ agentKind: row.agentKind })) return;
    const projectCwd = this.sessionProjectCwd(row);
    if (!projectCwd) return;
    this.onActivity({ type, dedupeKey, row, projectCwd, at, turnKey: this.turnStarts.get(row.id)?.key, ...extra });
  }

  private startSessionTurn(row: SessionRow, key: string, at: string) {
    const startedAtMs = Date.parse(at);
    this.turnStarts.set(row.id, { key, startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : Date.now() });
    this.emitSessionActivity('task_started', `session:${row.id}:turn:${key}:started`, row, at);
  }

  private finishSessionTurn(row: SessionRow, result: TurnResult, at: string, explicitTurnId?: string) {
    const started = this.turnStarts.get(row.id);
    this.turnStarts.delete(row.id);
    const atMs = Date.parse(at);
    const durationMs =
      started && Number.isFinite(atMs) ? Math.max(0, atMs - started.startedAtMs) : undefined;
    const key = explicitTurnId || started?.key || at;
    const type = result === 'done' ? 'task_completed' : result === 'failed' ? 'task_failed' : 'task_stopped';
    this.onActivity?.({ type: 'resolve_pending', sessionId: row.id, at });
    this.emitSessionActivity(type, `session:${row.id}:turn:${key}:finished`, row, at, { durationMs, turnKey: key });
  }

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

  /** Called after each live event has been applied, with the status before it (for notifications) */
  onEvent: ((prev: StatusState, row: SessionRow, event: AgentEvent) => void) | null = null;

  private readonly externalMonitoringEnabled: () => boolean;
  private isExternalProcessAliveFn: (sessionId: string) => boolean;
  private readonly internalDataPrefix: string | null;

  constructor(private readonly store: Store, opts: SessionServiceOptions = {}) {
    this.externalMonitoringEnabled = opts.externalMonitoringEnabled ?? (() => true);
    this.isExternalProcessAliveFn = opts.isExternalProcessAlive ?? (() => false);
    this.internalDataPrefix = opts.internalDataDir ? path.resolve(opts.internalDataDir) : null;
  }

  /** Connects the OS process monitor after construction when needed. */
  setExternalProcessChecker(fn: (sessionId: string) => boolean): void {
    this.isExternalProcessAliveFn = fn;
  }

  private isInternalTranscript(row: SessionRow): boolean {
    if (this.store.ownsChat(row.id) || row.summary?.codexSubagent) return true;
    if (!this.internalDataPrefix) return false;
    const cwd = row.cwd ?? row.summary?.cwd ?? row.projectCwd;
    if (!cwd) return false;
    const resolved = path.resolve(cwd);
    return resolved === this.internalDataPrefix || resolved.startsWith(this.internalDataPrefix + path.sep);
  }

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
    row.turnStartedAt = undefined;
    if (!o.restoreCreatedAt) {
      row.lastActivityAt = at;
      row.unread = false;
    }
    row.attention = null;
    row.lastError = null;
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
    if (!env.terminalId) {
      if (!this.externalMonitoringEnabled() || this.store.ownsChat(id)) return;
    }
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
          terminal &&
          !terminal.closedAt &&
          terminal.agentKind === env.session.agentKind &&
          terminal.currentSessionId !== id
        ) {
          const current = terminal.currentSessionId ? this.store.getSession(terminal.currentSessionId) : null;
          let bind = false;
          if (env.session.agentKind === 'claude-code') {
            // Explicit switches (`clear`, `resume`, `fork`) take over immediately.
            // A stray `startup` (`new`) hook must not hijack a tab with a live session;
            // wait until it actually starts a turn.
            const newStartAllowed =
              !current || current.status === 'ended' || (!current.hookSeen && current.status === 'starting');
            const isSessionSwitch =
              env.event.kind === 'session.started' &&
              env.event.source !== 'compact' &&
              (env.event.source !== 'new' || newStartAllowed);
            // A real turn from a non-ended session reclaims the tab if it drifted onto a ghost session.
            const isReclaim =
              row.status !== 'ended' &&
              (env.event.kind === 'turn.started' ||
                (!terminal.currentSessionId && env.event.kind !== 'session.ended'));
            bind = isSessionSwitch || isReclaim;
          } else {
            bind =
              (env.event.kind === 'session.started' && env.event.source !== 'compact') ||
              // Late hooks from a previous Codex thread must not reclaim the tab.
              (env.session.agentKind === 'codex' &&
                (env.event.kind === 'turn.started' || (!terminal.currentSessionId && env.event.kind !== 'session.ended'))) ||
              env.session.agentKind === 'gemini' ||
              env.session.agentKind === 'antigravity';
          }
          if (bind) {
            this.store.saveTerminal({ ...terminal, currentSessionId: id });
          }
        }
      }
    }

    const next = env.event.kind === 'tool.finished' && row.status === 'needs_permission' && this.reviews.has(id)
      ? statusOf(row) : reduceStatus(statusOf(row), env.event, env.at);
    if (env.event.kind === 'turn.started' || (next.status !== 'working' && next.status !== 'needs_permission')) {
      this.delegated.delete(id);
    } else if (env.event.kind === 'turn.delegated' && row.origin === 'panel') {
      this.delegated.add(id);
    }
    row.status = next.status;
    row.unread = next.unread;
    row.attention = next.attention;
    if (env.event.kind === 'turn.started' && (!env.turnId || this.turnStarts.get(id)?.key !== env.turnId)) {
      row.turnStartedAt = env.at;
    } else if (next.status !== 'working' && next.status !== 'needs_permission') {
      row.turnStartedAt = undefined;
    } else if (next.status === 'working') row.turnStartedAt ??= env.at;
    if (env.event.kind === 'session.ended') row.endedAt = env.at;
    if (env.event.kind === 'session.started' && next.status !== 'ended') row.endedAt = null;
    if (env.event.kind === 'turn.failed') {
      const rawMessage = typeof env.event.error === 'string' && env.event.error.trim()
        ? env.event.error.trim().slice(0, 500)
        : 'The turn failed.';
      row.lastError = {
        kind: classifyLimitError(rawMessage) ?? 'other',
        message: rawMessage,
        at: env.at,
      };
    } else if (
      env.event.kind === 'turn.started' ||
      env.event.kind === 'turn.ended' ||
      env.event.kind === 'session.ended'
    ) {
      row.lastError = null;
    }

    this.store.appendEvent({
      sessionId: id,
      terminalId: env.terminalId,
      kind: env.event.kind,
      payload: clipJson(env.event, 4000),
      raw: clipJson(env.raw, 8000),
      receivedAt: env.at,
    });
    this.store.saveSession(row);

    this.onEvent?.(prev, row, env.event);
    if (env.event.kind === 'turn.started') {
      const turnKey = env.turnId || env.at;
      if (prev.status !== 'working' || this.turnStarts.get(id)?.key !== turnKey) {
        this.startSessionTurn(row, turnKey, env.at);
      }
    } else if (
      env.event.kind === 'attention.needed' &&
      (env.event.reason === 'permission' || env.event.reason === 'question') &&
      row.status === 'needs_permission' &&
      (prev.status !== 'needs_permission' || prev.attention?.since !== row.attention?.since)
    ) {
      const kind = env.event.reason === 'question' ? 'question_received' : 'approval_requested';
      this.emitSessionActivity(kind, `session:${id}:attn:${env.at}:${env.event.reason}`, row, env.at, {
        tool: env.event.tool,
      });
    } else if (env.event.kind === 'tool.finished' && prev.status === 'needs_permission' && row.status === 'working') {
      this.onActivity?.({ type: 'resolve_pending', sessionId: id, at: env.at });
    } else if (env.event.kind === 'turn.ended') {
      this.reportTurn(prev, row, 'done');
      if (prev.status === 'working' || prev.status === 'needs_permission') {
        this.finishSessionTurn(row, 'done', env.at, env.turnId);
      }
    } else if (env.event.kind === 'turn.failed') {
      this.reportTurn(prev, row, 'failed');
      if (prev.status !== 'error') {
        this.finishSessionTurn(row, 'failed', env.at, env.turnId);
      }
    } else if (env.event.kind === 'session.ended') {
      if (env.event.reason === 'exit') {
        this.reportTurn(prev, row, 'stopped');
        if (prev.status === 'working' || prev.status === 'needs_permission') {
          this.finishSessionTurn(row, 'stopped', env.at, env.turnId);
        } else {
          this.turnStarts.delete(id);
          this.onActivity?.({ type: 'resolve_pending', sessionId: id, at: env.at });
        }
      } else {
        this.turnStarts.delete(id);
        this.onActivity?.({ type: 'resolve_pending', sessionId: id, at: env.at });
      }
    }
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
    if (o.summary.cwd && o.summary.cwd !== row.projectCwd) {
      row.projectCwd = o.summary.cwd;
      row.repoRoot = null;
    }
    row.cwd ??= o.summary.cwd;

    if (!row.hookSeen && row.origin === 'external') {
      const internal = this.isInternalTranscript(row);
      const last = Date.parse(o.summary.lastActivityAt ?? o.fileModifiedAt);
      const recent = Number.isFinite(last) && Date.now() - last < EXTERNAL_IDLE_MS;
      const alive = !internal && this.isExternalProcessAliveFn(row.id);

      if (internal || !this.externalMonitoringEnabled()) {
        row.status = !internal && recent ? 'unknown' : 'ended';
        row.attention = null;
        row.turnStartedAt = undefined;
        if (row.status === 'ended') row.endedAt ??= o.summary.lastActivityAt ?? o.fileModifiedAt;
        else row.endedAt = null;
      } else if (!recent && !alive) {
        row.status = 'ended';
        row.attention = null;
        row.turnStartedAt = undefined;
        row.endedAt ??= o.summary.lastActivityAt ?? o.fileModifiedAt;
      } else {
        this.applyExternalTranscriptStatus(row, prev, previous, o.summary, o.silent === true);
      }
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
    if (!o.silent && row.origin === 'external' && !row.hookSeen && !this.isInternalTranscript(row) && prev.status !== row.status) {
      if (row.status === 'needs_permission' && row.attention) {
        this.onEvent?.(prev, row, {
          kind: 'attention.needed',
          reason: row.attention.reason,
          tool: row.attention.tool,
          message: row.attention.message,
        });
      } else if (row.status === 'waiting' && row.unread) {
        this.onEvent?.(prev, row, {
          kind: 'turn.ended',
          lastMessage: row.summary?.lastAssistantText ?? undefined,
        });
      } else if (row.status === 'error') {
        this.onEvent?.(prev, row, { kind: 'turn.failed' });
      }
    }
    if (!o.silent && prev.status !== row.status) {
      const at = o.summary.turn?.at ?? o.summary.lastInterruptAt ?? nowIso();
      if (row.status === 'working' && row.agentKind === 'codex' && o.summary.turn?.state === 'started') {
        this.startSessionTurn(row, o.summary.turn.id || o.summary.turn.at, o.summary.turn.at);
      }
      if (row.status === 'error') {
        this.reportTurn(prev, row, 'failed');
        if (prev.status === 'working' || prev.status === 'needs_permission') {
          this.finishSessionTurn(row, 'failed', at, o.summary.turn?.id);
        }
      }
      if (row.status === 'waiting') {
        const result: TurnResult = row.unread ? 'done' : 'stopped';
        this.reportTurn(prev, row, result);
        if (prev.status === 'working' || prev.status === 'needs_permission') {
          this.finishSessionTurn(row, result, at, o.summary.turn?.id);
        }
      }
    }
  }

  private applyExternalTranscriptStatus(
    row: SessionRow,
    prev: StatusState,
    previousSummary: TranscriptSummary | null,
    summary: TranscriptSummary,
    silent: boolean,
  ): void {
    const turn = summary.turn;
    row.endedAt = null;
    if (!turn) {
      row.status = 'unknown';
      row.attention = null;
      row.turnStartedAt = undefined;
      return;
    }
    switch (turn.state) {
      case 'started':
        row.status = 'working';
        row.unread = false;
        row.attention = null;
        row.turnStartedAt = turn.at;
        row.lastError = null;
        break;
      case 'needs_input':
        row.status = 'needs_permission';
        row.attention = {
          reason: 'question',
          tool: turn.tool,
          message: turn.message,
          since: turn.at,
        };
        row.turnStartedAt ??= turn.at;
        break;
      case 'completed': {
        const progressed =
          !silent &&
          (prev.status === 'working' ||
            prev.status === 'needs_permission' ||
            (previousSummary?.turn?.at !== undefined && previousSummary.turn.at !== turn.at));
        row.status = 'waiting';
        if (progressed) row.unread = true;
        row.attention = null;
        row.turnStartedAt = undefined;
        row.lastError = null;
        break;
      }
      case 'aborted':
        row.status = 'waiting';
        row.unread = false;
        row.attention = null;
        row.turnStartedAt = undefined;
        break;
      case 'failed':
        row.status = 'error';
        if (!silent && prev.status !== 'error') row.unread = true;
        row.attention = null;
        row.turnStartedAt = undefined;
        break;
    }
  }

  /** Recover missing hooks from explicit rollout boundaries, never from intermediate agent messages. */
  private reconcileCodexTurn(row: SessionRow, turn: NonNullable<TranscriptSummary['turn']>) {
    if (!row.hookSeen || row.status === 'ended' ||
        (row.lastEventAt && Date.parse(turn.at) <= Date.parse(row.lastEventAt))) return;
    if (row.origin === 'panel') {
      if (!row.terminalId) return;
      const terminal = this.store.getTerminal(row.terminalId);
      if (!terminal || terminal.closedAt || terminal.currentSessionId !== row.id) return;
    }

    const current = this.codexTurns.get(row.id)?.current;
    if (turn.state === 'started') {
      if (row.status === 'needs_permission') return;
      this.rememberTurn(row.id, turn.id);
      row.status = 'working';
      row.turnStartedAt = turn.at;
      row.unread = false;
    } else if (turn.state !== 'needs_input') {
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
    this.onActivity?.({ type: 'resolve_pending', sessionId: row.id, at: nowIso() });
  }

  /** The watchdog saw the live pane still busy after a daemon restart left status `unknown`. */
  recoverWorking(sessionId: string): boolean {
    const row = this.store.getSession(sessionId);
    if (!row || row.status !== 'unknown' || row.origin !== 'panel' || !row.terminalId) return false;
    const terminal = this.store.getTerminal(row.terminalId);
    if (!terminal || terminal.closedAt || terminal.currentSessionId !== sessionId) return false;
    row.status = 'working';
    row.unread = false;
    row.attention = null;
    row.turnStartedAt ??= row.lastEventAt ?? nowIso();
    this.store.saveSession(row);
    return true;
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
    this.finishSessionTurn(row, 'stopped', nowIso());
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
      if (row?.terminalId === terminalId) {
        const prev = statusOf(row);
        this.reportTurn(prev, row, 'stopped');
        if (prev.status === 'working' || prev.status === 'needs_permission') {
          this.finishSessionTurn(row, 'stopped', at);
        }
      }
    }
    if (terminal && !terminal.closedAt) this.store.saveTerminal({ ...terminal, closedAt: at });
    for (const row of this.store.sessionsOfTerminal(terminalId)) {
      this.codexTurns.delete(row.id);
      this.delegated.delete(row.id);
      this.turnStarts.delete(row.id);
      this.onActivity?.({ type: 'resolve_pending', sessionId: row.id, at });
      if (row.status === 'ended') continue;
      row.status = 'ended';
      row.attention = null;
      row.endedAt = at;
      this.store.saveSession(row);
    }
  }

  /**
   * The daemon restarted: events may have been missed while it was down. In-flight
   * statuses can't be verified; `unknown` until the next event.
   */
  markStaleAfterRestart(liveTerminalIds: Set<string>): void {
    this.onActivity?.({ type: 'resolve_all_pending', at: nowIso() });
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

  /** Confirms an external session has a live OS process and updates its host app label. */
  markExternalAlive(sessionId: string, host: string | null): void {
    if (!this.externalMonitoringEnabled()) return;
    const row = this.store.getSession(sessionId);
    if (!row || row.origin !== 'external' || row.terminalId || this.isInternalTranscript(row)) return;
    if (row.status === 'ended') {
      const turn = row.summary?.turn;
      row.status = turn?.state === 'completed' || turn?.state === 'aborted' ? 'waiting' : 'unknown';
      row.unread = false;
      row.attention = null;
      row.turnStartedAt = undefined;
      row.endedAt = null;
      this.store.saveSession(row);
    }
    this.store.setExternalHost(sessionId, host);
  }

  /** Marks an external session ended once its OS process is no longer running. */
  markExternalEnded(sessionId: string): void {
    const row = this.store.getSession(sessionId);
    if (!row || row.origin !== 'external' || row.terminalId || row.status === 'ended') return;
    this.codexTurns.delete(sessionId);
    this.delegated.delete(sessionId);
    this.turnStarts.delete(sessionId);
    row.status = 'ended';
    row.attention = null;
    row.turnStartedAt = undefined;
    row.endedAt = nowIso();
    this.store.saveSession(row);
  }

  /** Applies toggling external monitoring on/off immediately to live external rows. */
  setExternalMonitoringEnabled(enabled: boolean): void {
    if (enabled) return;
    const at = nowIso();
    for (const row of this.store.listSessions()) {
      if (row.origin !== 'external' || row.terminalId || row.status === 'ended') continue;
      row.status = 'ended';
      row.attention = null;
      row.turnStartedAt = undefined;
      row.endedAt ??= at;
      this.store.saveSession(row);
    }
  }

  /** Marks external sessions without hooks or a confirmed live process that have been silent for long as ended. */
  sweepExternal(): void {
    const cutoff = Date.now() - EXTERNAL_IDLE_MS;
    for (const row of this.store.listSessions()) {
      if (row.origin !== 'external' || row.terminalId || row.status === 'ended') continue;
      if (this.isExternalProcessAliveFn(row.id)) continue;
      // Hooked sessions wait for SessionEnd or ExternalProcessMonitor; only sweep unhooked sessions on idle timeout.
      if (row.hookSeen) continue;
      const last = Date.parse(row.summary?.lastActivityAt ?? row.lastEventAt ?? row.createdAt);
      if (last < cutoff) {
        row.status = 'ended';
        row.attention = null;
        row.turnStartedAt = undefined;
        row.endedAt ??= row.summary?.lastActivityAt ?? nowIso();
        this.store.saveSession(row);
      }
    }
  }
}
