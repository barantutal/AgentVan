import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentKind,
  Attention,
  CodexDisplayMode,
  LaunchProfile,
  LoadSelection,
  PermissionMode,
  ServerMessage,
  SessionDTO,
  SessionErrorDTO,
  SessionStatus,
  TerminalDTO,
} from '@agentvan/shared';
import { LAUNCH_PROFILES } from '@agentvan/shared';
import type { TranscriptSummary } from './adapters/types.ts';
import type { DB } from './db.ts';
import { resolveLinkedRepoRoot } from './git-project.ts';

export interface SessionRow {
  turnStartedAt?: string;
  id: string;
  agentKind: AgentKind;
  projectCwd: string | null;
  repoRoot?: string | null;
  cwd: string | null;
  terminalId: string | null;
  origin: 'panel' | 'external';
  status: SessionStatus;
  unread: boolean;
  attention: Attention | null;
  hookSeen: boolean;
  lastEventAt: string | null;
  /** Session activity excludes automatic restoration and idle reminders. */
  lastActivityAt: string;
  endedAt: string | null;
  transcriptPath: string | null;
  transcriptOffset: number;
  summary: TranscriptSummary | null;
  lastError?: SessionErrorDTO | null;
  createdAt: string;
}

interface RawSession {
  turn_started_at: string | null;
  id: string;
  agent_kind: string;
  project_cwd: string | null;
  repo_root: string | null;
  cwd: string | null;
  terminal_id: string | null;
  origin: string;
  status: string;
  unread: number;
  attention: string | null;
  hook_seen: number;
  last_event_at: string | null;
  last_activity_at: string | null;
  ended_at: string | null;
  transcript_path: string | null;
  transcript_offset: number;
  summary: string | null;
  last_error: string | null;
  created_at: string;
}

interface RawTerminal {
  id: string;
  agent_kind: string;
  cwd: string;
  current_session_id: string | null;
  created_at: string;
  closed_at: string | null;
  profile: string;
  load: string | null;
  launch: string | null;
}

/** Options a terminal was launched with; reused when it is started again after a reboot. */
export interface TerminalLaunch {
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  codexDisplayMode?: CodexDisplayMode;
}

const parseJson = <T>(text: string | null): T | null => {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
};

function toRow(r: RawSession): SessionRow {
  return {
    turnStartedAt: r.turn_started_at ?? undefined,
    id: r.id,
    agentKind: r.agent_kind,
    projectCwd: r.project_cwd,
    repoRoot: r.repo_root,
    cwd: r.cwd,
    terminalId: r.terminal_id,
    origin: r.origin === 'panel' ? 'panel' : 'external',
    status: r.status as SessionStatus,
    unread: r.unread === 1,
    attention: parseJson<Attention>(r.attention),
    hookSeen: r.hook_seen === 1,
    lastEventAt: r.last_event_at,
    lastActivityAt: r.last_activity_at ?? r.created_at,
    endedAt: r.ended_at,
    transcriptPath: r.transcript_path,
    transcriptOffset: r.transcript_offset,
    summary: parseJson<TranscriptSummary>(r.summary),
    lastError: parseJson<SessionErrorDTO>(r.last_error),
    createdAt: r.created_at,
  };
}

export function toSessionDTO(row: SessionRow, externalHost?: string | null): SessionDTO {
  const s = row.summary;
  const liveExternal = row.origin === 'external' && !row.terminalId && row.status !== 'ended';
  const projectCwd = row.summary?.cwd || row.projectCwd || row.cwd || null;
  const repoRoot = row.repoRoot ?? resolveLinkedRepoRoot(projectCwd) ?? null;
  return {
    turnStartedAt: row.turnStartedAt,
    dailyUsage: s?.dailyUsage,
    id: row.id,
    agentKind: row.agentKind,
    projectCwd,
    ...(repoRoot ? { repoRoot } : {}),
    cwd: row.cwd ?? s?.cwd ?? null,
    terminalId: row.terminalId,
    origin: row.origin,
    status: row.status,
    unread: row.unread,
    attention: row.attention,
    title: s?.title ?? null,
    firstPrompt: s?.firstPrompt ?? null,
    lastPrompt: s?.lastPrompt ?? null,
    lastAssistantText: s?.lastAssistantText ?? null,
    model: s?.model ?? null,
    effort: s?.effort ?? null,
    gitBranch: s?.gitBranch ?? null,
    permissionMode: s?.permissionMode ?? null,
    messageCount: s?.messageCount ?? 0,
    costUsd: s?.costUsd ?? null,
    contextTokens: s?.contextTokens ?? null,
    contextEstimated: s?.contextEstimated === true && s.contextTokens != null,
    startedAt: s?.startedAt ?? row.createdAt,
    lastActivityAt: row.lastActivityAt,
    lastModelCallAt: s?.lastModelCallAt ?? null,
    endedAt: row.endedAt,
    hasTranscript: Boolean(row.transcriptPath && s),
    ...(row.lastError ? { lastError: row.lastError } : {}),
    ...(liveExternal ? { liveSource: row.hookSeen ? ('hook' as const) : ('transcript' as const) } : {}),
    ...(liveExternal && externalHost ? { externalHost } : {}),
  };
}

function toTerminalDTO(r: RawTerminal): TerminalDTO {
  return {
    id: r.id,
    agentKind: r.agent_kind,
    cwd: r.cwd,
    profile: (LAUNCH_PROFILES as readonly string[]).includes(r.profile) ? (r.profile as LaunchProfile) : 'full',
    load: parseJson<LoadSelection>(r.load),
    currentSessionId: r.current_session_id,
    createdAt: r.created_at,
    closedAt: r.closed_at,
  };
}

/**
 * Persistent state and change broadcast. Every write produces a ServerMessage
 * for the connected panels.
 */
export class Store extends EventEmitter<{ change: [ServerMessage] }> {
  /** Transient runtime host hints (e.g. `iTerm2`, `Cursor`) for live external sessions. */
  private readonly externalHosts = new Map<string, string>();

  constructor(private readonly db: DB) {
    super();
    this.setMaxListeners(100);
  }

  toDTO(row: SessionRow): SessionDTO {
    return toSessionDTO(row, this.externalHosts.get(row.id) ?? null);
  }

  getExternalHost(sessionId: string): string | null {
    return this.externalHosts.get(sessionId) ?? null;
  }

  setExternalHost(sessionId: string, host: string | null): boolean {
    const normalized = host?.trim() || null;
    const prev = this.externalHosts.get(sessionId) ?? null;
    if (prev === normalized) return false;
    if (normalized) this.externalHosts.set(sessionId, normalized);
    else this.externalHosts.delete(sessionId);
    const row = this.getSession(sessionId);
    if (row && row.origin === 'external' && !row.terminalId && row.status !== 'ended') {
      this.emit('change', { type: 'session', session: this.toDTO(row) });
    }
    return true;
  }

  // --- sessions ---

  getSession(id: string): SessionRow | null {
    const raw = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as RawSession | undefined;
    return raw ? toRow(raw) : null;
  }

  listSessions(): SessionRow[] {
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY last_activity_at DESC').all() as RawSession[];
    return rows.map(toRow);
  }

  /** Use the activity index to bound the search, including recently closed panel tabs. */
  latestCodexUsage(now: number) {
    const raw = this.db.prepare<[string, number], string>(
      `SELECT json_extract(summary, '$.usage') FROM sessions
       WHERE last_activity_at >= ? AND agent_kind = 'codex' AND origin = 'panel'
         AND json_extract(summary, '$.usage.reportedAt') <= ?
       ORDER BY json_extract(summary, '$.usage.reportedAt') DESC LIMIT 1`,
    ).pluck().get(new Date(now - 7 * 86400_000).toISOString(), now);
    return parseJson<TranscriptSummary['usage']>(raw ?? null);
  }

  registerReviewSession(id: string): void {
    this.db.prepare('INSERT OR IGNORE INTO chat_review_sessions (session_id) VALUES (?)').run(id);
  }

  isReviewSession(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM chat_review_sessions WHERE session_id = ?').get(id);
  }

  ownsChat(id: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM chat_review_sessions WHERE session_id = ?
      UNION ALL SELECT 1 FROM chat_previous_sessions WHERE session_id = ?
      UNION ALL SELECT 1 FROM chats WHERE id = ? OR json_extract(summary, '$.sessionId') = ? LIMIT 1`).get(id, id, id, id));
  }

  listRemovedHistory(): string[] {
    return this.db.prepare<[], string>('SELECT session_id FROM removed_history').pluck().all();
  }

  /** Removes this project's past sessions (including linked worktrees) from History without touching their source transcripts. */
  removeProjectHistory(cwd: string): string[] {
    const candidates = this.db
      .prepare<[], { id: string; base: string; repo_root: string | null }>(
        `SELECT id,
                COALESCE(NULLIF(json_extract(summary, '$.cwd'), ''), project_cwd, cwd, '') AS base,
                repo_root
         FROM sessions
         WHERE json_extract(summary, '$.messageCount') > 0
           AND id NOT IN (SELECT session_id FROM removed_history)
           AND NOT EXISTS (
             SELECT 1 FROM terminals WHERE closed_at IS NULL AND current_session_id = sessions.id
           )`,
      )
      .all();

    const canonicalizePath = (p: string): string => {
      if (!p || !path.isAbsolute(p)) return p;
      const normalized = path.resolve(p);
      try {
        return fs.realpathSync(normalized);
      } catch {
        return normalized;
      }
    };
    const canonicalTarget = canonicalizePath(cwd);
    const matchedIds: string[] = [];
    for (const c of candidates) {
      const grouping = c.repo_root || (c.base ? resolveLinkedRepoRoot(c.base) : null) || c.base;
      if (
        grouping === cwd ||
        c.base === cwd ||
        (canonicalTarget && path.isAbsolute(canonicalTarget) &&
          (canonicalizePath(grouping) === canonicalTarget || canonicalizePath(c.base) === canonicalTarget))
      ) {
        matchedIds.push(c.id);
      }
    }
    if (!matchedIds.length) return [];

    const insert = this.db.prepare('INSERT OR IGNORE INTO removed_history (session_id) VALUES (?)');
    const sessionIds: string[] = [];
    this.db.transaction(() => {
      for (const id of matchedIds) {
        if (insert.run(id).changes > 0) sessionIds.push(id);
      }
    })();
    if (sessionIds.length) this.emit('change', { type: 'history-removed', sessionIds });
    return sessionIds;
  }

  sessionsOfTerminal(terminalId: string): SessionRow[] {
    const rows = this.db.prepare('SELECT * FROM sessions WHERE terminal_id = ?').all(terminalId) as RawSession[];
    return rows.map(toRow);
  }

  /** Writes the row and broadcasts the change. `silent` suppresses the broadcast during bulk indexing. */
  saveSession(row: SessionRow, opts: { silent?: boolean } = {}): void {
    const baseCwd = row.summary?.cwd || row.projectCwd || row.cwd || null;
    const repoRoot = row.repoRoot ?? resolveLinkedRepoRoot(baseCwd) ?? null;
    const savedRow = repoRoot !== (row.repoRoot ?? null) ? { ...row, repoRoot } : row;
    this.db
      .prepare(
        `INSERT INTO sessions (id, agent_kind, project_cwd, repo_root, cwd, terminal_id, origin, status, unread, attention, hook_seen,
                               last_event_at, ended_at, transcript_path, transcript_offset, summary, last_error,
                               last_activity_at, created_at, turn_started_at)
         VALUES (@id, @agent_kind, @project_cwd, @repo_root, @cwd, @terminal_id, @origin, @status, @unread, @attention, @hook_seen,
                 @last_event_at, @ended_at, @transcript_path, @transcript_offset, @summary, @last_error,
                 @last_activity_at, @created_at, @turn_started_at)
         ON CONFLICT(id) DO UPDATE SET
           turn_started_at = excluded.turn_started_at,
           project_cwd = excluded.project_cwd,
           repo_root = excluded.repo_root,
           cwd = excluded.cwd, terminal_id = excluded.terminal_id, origin = excluded.origin,
           status = excluded.status, unread = excluded.unread, attention = excluded.attention,
           hook_seen = excluded.hook_seen, last_event_at = excluded.last_event_at, ended_at = excluded.ended_at,
           transcript_path = excluded.transcript_path, transcript_offset = excluded.transcript_offset,
           summary = excluded.summary, last_error = excluded.last_error, last_activity_at = excluded.last_activity_at`,
      )
      .run({
        id: savedRow.id,
        turn_started_at: savedRow.turnStartedAt ?? null,
        agent_kind: savedRow.agentKind,
        project_cwd: savedRow.projectCwd,
        repo_root: repoRoot,
        cwd: savedRow.cwd,
        terminal_id: savedRow.terminalId,
        origin: savedRow.origin,
        status: savedRow.status,
        unread: savedRow.unread ? 1 : 0,
        attention: savedRow.attention ? JSON.stringify(savedRow.attention) : null,
        hook_seen: savedRow.hookSeen ? 1 : 0,
        last_event_at: savedRow.lastEventAt,
        ended_at: savedRow.endedAt,
        transcript_path: savedRow.transcriptPath,
        transcript_offset: savedRow.transcriptOffset,
        summary: savedRow.summary ? JSON.stringify(savedRow.summary) : null,
        last_error: savedRow.lastError ? JSON.stringify(savedRow.lastError) : null,
        last_activity_at: savedRow.lastActivityAt,
        created_at: savedRow.createdAt,
      });
    if (savedRow.status === 'ended' || savedRow.origin !== 'external' || savedRow.terminalId) {
      this.externalHosts.delete(savedRow.id);
    }
    if (!opts.silent) this.emit('change', { type: 'session', session: this.toDTO(savedRow) });
  }

  // --- terminals ---

  getTerminal(id: string): TerminalDTO | null {
    const raw = this.db.prepare('SELECT * FROM terminals WHERE id = ?').get(id) as RawTerminal | undefined;
    return raw ? toTerminalDTO(raw) : null;
  }

  listTerminals(opts: { openOnly?: boolean } = {}): TerminalDTO[] {
    const sql = opts.openOnly
      ? 'SELECT * FROM terminals WHERE closed_at IS NULL ORDER BY created_at'
      : 'SELECT * FROM terminals ORDER BY created_at';
    return (this.db.prepare(sql).all() as RawTerminal[]).map(toTerminalDTO);
  }

  /** `launch` is only written when the terminal is first inserted. */
  saveTerminal(t: TerminalDTO, launch?: TerminalLaunch): void {
    this.db
      .prepare(
        `INSERT INTO terminals (id, agent_kind, cwd, current_session_id, created_at, closed_at, profile, load, launch)
         VALUES (@id, @agentKind, @cwd, @currentSessionId, @createdAt, @closedAt, @profile, @load, @launch)
         ON CONFLICT(id) DO UPDATE SET
           cwd = excluded.cwd, current_session_id = excluded.current_session_id, closed_at = excluded.closed_at`,
      )
      .run({ ...t, load: t.load ? JSON.stringify(t.load) : null, launch: launch ? JSON.stringify(launch) : null });
    this.emit('change', { type: 'terminal', terminal: t });
  }

  terminalLaunch(id: string): TerminalLaunch {
    const raw = this.db.prepare<[string], string | null>('SELECT launch FROM terminals WHERE id = ?').pluck().get(id);
    return parseJson<TerminalLaunch>(raw ?? null) ?? {};
  }

  // --- events ---

  appendEvent(e: {
    sessionId: string;
    terminalId: string | null;
    kind: string;
    payload: string;
    raw: string | null;
    receivedAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO events (session_id, terminal_id, kind, payload, raw, received_at)
         VALUES (@sessionId, @terminalId, @kind, @payload, @raw, @receivedAt)`,
      )
      .run(e);
  }

  countEvents(sessionId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE session_id = ?').get(sessionId) as { n: number };
    return row.n;
  }
}
