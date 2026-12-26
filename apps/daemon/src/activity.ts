import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  ActivityAwaySummary,
  ActivityEventDTO,
  ActivityEventType,
  ActivityFeedResponse,
  ActivityFilter,
  ActivityReadResponse,
  ActivitySource,
  AgentKind,
} from '@agentvan/shared';
import type { ChatActivityEvent, ChatService } from './chat/service.ts';
import type { DB } from './db.ts';
import type { ApprovalActivityEvent, Approvals } from './mobile/approvals.ts';
import type { Devices } from './mobile/devices.ts';
import type { SessionActivityEvent, SessionService } from './sessions.ts';
import type { Store } from './store.ts';
import { maskSecrets } from './summarizer.ts';
import { nowIso } from './util.ts';

export const ACTIVITY_RETENTION_DAYS = 30;
export const ACTIVITY_RETENTION_MS = ACTIVITY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const ACTIVITY_DEFAULT_LIMIT = 30;
export const ACTIVITY_MAX_LIMIT = 100;
const ACTIVITY_REV_KEY = 'activity_rev';

const REQUEST_TYPES = new Set<ActivityEventType>(['approval_requested', 'question_received']);
const VALID_FILTERS = new Set<ActivityFilter>(['all', 'attention', 'completed', 'failed', 'following']);

interface RawActivityRow {
  seq: number;
  id: string;
  dedupe_key: string;
  source: ActivitySource;
  event_type: ActivityEventType;
  agent: string;
  project_cwd: string;
  project_name: string;
  target_id: string;
  terminal_id: string | null;
  title: string;
  request_id: string | null;
  tool: string | null;
  duration_ms: number | null;
  resolved_at: string | null;
  updated_rev: number;
  created_at: string;
  created_ms: number;
}

interface ReadStateRow {
  device_id: string;
  initialized_at: string;
  last_seen_seq: number;
  last_seen_at: string;
  updated_at: string;
}

export interface RecordActivityInput {
  turnKey?: string;
  model?: string;
  dedupeKey: string;
  source: ActivitySource;
  type: ActivityEventType;
  agent: AgentKind;
  projectCwd: string;
  projectName?: string | null;
  targetId: string;
  terminalId?: string | null;
  title?: string | null;
  requestId?: string | null;
  tool?: string | null;
  durationMs?: number | null;
  at?: string;
}

export interface ActivityAccessScope {
  deviceId: string;
  /** Available chat folder grants: canonical cwd -> display project name */
  chatFolders: ReadonlyMap<string, string>;
  /** Available session folder grants (projects + chatProjects): canonical cwd -> display project name */
  sessionFolders: ReadonlyMap<string, string>;
  /** Currently open non-shell panel session IDs */
  openSessionIds: ReadonlySet<string>;
  /** Live pending chat request ID by chatId */
  liveChatPending: ReadonlyMap<string, string>;
  /** Live pending mobile session approval request IDs -> sessionId */
  liveSessionApprovals: ReadonlyMap<string, string>;
  /** Session IDs currently in needs_permission status */
  liveSessionNeedsAttention: ReadonlySet<string>;
  /** Followed chat IDs for this device */
  followedChatIds: ReadonlySet<string>;
  /** Followed session IDs for this device */
  followedSessionIds: ReadonlySet<string>;
}

/** Strips control/bidi chars, masks recognizable secrets, and caps display titles. */
export function sanitizeActivityTitle(raw: string | null | undefined, fallback: string): string {
  const base = typeof raw === 'string' ? raw : '';
  const cleaned = maskSecrets(base)
    .text
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback.slice(0, 120);
  return cleaned.length > 120 ? cleaned.slice(0, 119) + '…' : cleaned;
}

/** Keeps only a short tool category label, never arguments, commands or file contents. */
export function sanitizeActivityTool(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 40);
}

export function isActivityFilter(value: unknown): value is ActivityFilter {
  return typeof value === 'string' && VALID_FILTERS.has(value as ActivityFilter);
}

export class ActivityService {
  private rev: number;

  constructor(private readonly db: DB, private readonly agentEvents?: import('./agent-events.ts').AgentEvents) {
    const saved = this.db.prepare<[string], string>('SELECT value FROM meta WHERE key = ?').pluck().get(ACTIVITY_REV_KEY);
    const parsed = saved ? Number(saved) : 0;
    const maxSeq = this.maxSeq();
    this.rev = Number.isSafeInteger(parsed) && parsed >= maxSeq ? parsed : maxSeq;
  }

  get revision(): number {
    return this.rev;
  }

  /** Bumps the monotonic revision so clients re-evaluate scope or live pending state. */
  touch(): number {
    return this.bumpRev();
  }

  bindSessions(sessions: SessionService): void {
    sessions.onActivity = (event: SessionActivityEvent) => {
      if (event.type === 'resolve_all_pending') {
        this.resolveAllSessionPending(event.at);
        return;
      }
      if (event.type === 'resolve_pending') {
        this.resolveTargetPending('session', event.sessionId, event.at);
        return;
      }
      const title = event.row.summary?.title || event.row.summary?.lastPrompt || null;
      this.record({
        dedupeKey: event.dedupeKey,
        turnKey: event.turnKey,
        model: event.row.summary?.model ?? undefined,
        source: 'session',
        type: event.type,
        agent: event.row.agentKind,
        projectCwd: event.projectCwd,
        targetId: event.row.id,
        terminalId: event.row.terminalId,
        title,
        tool: event.tool,
        durationMs: event.durationMs,
        at: event.at,
      });
    };
  }

  bindChats(chats: ChatService): () => void {
    return chats.onActivity((event: ChatActivityEvent) => {
      const { chat, turnId } = event;
      if (event.type === 'request_resolved') {
        if (event.requestId) this.resolveRequest('chat', chat.id, event.requestId);
        else this.resolveTargetPending('chat', chat.id);
        return;
      }
      if (event.type === 'task_started') {
        this.record({
          dedupeKey: `chat:${chat.id}:turn:${turnId}:started`,
          source: 'chat',
          type: 'task_started',
          agent: chat.agent,
          projectCwd: chat.cwd,
          targetId: chat.id,
          title: chat.title,
        });
        return;
      }
      if (event.type === 'task_completed' || event.type === 'task_failed' || event.type === 'task_stopped') {
        this.resolveTargetPending('chat', chat.id);
        this.record({
          dedupeKey: `chat:${chat.id}:turn:${turnId}:finished`,
          source: 'chat',
          type: event.type,
          agent: chat.agent,
          projectCwd: chat.cwd,
          targetId: chat.id,
          title: chat.title,
          durationMs: event.durationMs,
        });
        return;
      }
      if (event.type === 'approval_requested' || event.type === 'question_received') {
        this.record({
          dedupeKey: `chat:${chat.id}:req:${event.requestId}:requested`,
          source: 'chat',
          type: event.type,
          agent: chat.agent,
          projectCwd: chat.cwd,
          targetId: chat.id,
          title: chat.title,
          requestId: event.requestId,
          tool: event.tool,
        });
        return;
      }
      if (
        event.type === 'approval_approved' ||
        event.type === 'approval_denied' ||
        event.type === 'question_answered'
      ) {
        this.resolveRequest('chat', chat.id, event.requestId);
        this.record({
          dedupeKey: `chat:${chat.id}:req:${event.requestId}:resolved`,
          source: 'chat',
          type: event.type,
          agent: chat.agent,
          projectCwd: chat.cwd,
          targetId: chat.id,
          title: chat.title,
          requestId: event.requestId,
          tool: event.tool,
        });
      }
    });
  }

  bindApprovals(approvals: Approvals, store: Store): void {
    approvals.onActivity = (event: ApprovalActivityEvent) => {
      if (event.type === 'released') {
        this.touch();
        return;
      }
      const { request, terminalId, agent, at } = event;
      const row = store.getSession(request.sessionId);
      const terminal = store.getTerminal(terminalId);
      const projectCwd = terminal?.cwd || row?.projectCwd || row?.summary?.cwd || request.cwd;
      const title = row?.summary?.title || row?.summary?.lastPrompt || null;
      if (event.type === 'enqueued') {
        const linked = this.attachRequestId('session', request.sessionId, request.id, at);
        if (!linked) {
          this.record({
            dedupeKey: `session:${request.sessionId}:req:${request.id}:requested`,
            source: 'session',
            type: event.question ? 'question_received' : 'approval_requested',
            agent,
            projectCwd,
            targetId: request.sessionId,
            terminalId,
            title,
            requestId: request.id,
            tool: request.tool,
            at,
          });
        }
        return;
      }
      this.resolveRequest('session', request.sessionId, request.id, at);
      this.record({
        dedupeKey: `session:${request.sessionId}:req:${request.id}:resolved`,
        source: 'session',
        type: event.type,
        agent,
        projectCwd,
        targetId: request.sessionId,
        terminalId,
        title,
        requestId: request.id,
        tool: request.tool,
        at,
      });
    };
  }

  bindDevices(devices: Devices): void {
    devices.onPaired = (deviceId) => {
      this.initDevice(deviceId);
    };
    devices.onRevoked = (deviceId) => {
      this.removeDevice(deviceId);
    };
    devices.onAccessChanged = () => {
      this.touch();
    };
  }

  private bumpRev(): number {
    this.rev += 1;
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(ACTIVITY_REV_KEY, String(this.rev));
    return this.rev;
  }

  private maxSeq(): number {
    const seq = this.db.prepare<[], number | null>('SELECT MAX(seq) FROM activity_events').pluck().get();
    return typeof seq === 'number' && Number.isFinite(seq) ? seq : 0;
  }

  /** Idempotently records a verified lifecycle event. Duplicate dedupe keys are ignored. */
  record(input: RecordActivityInput): { id: string; seq: number } | null {
    if (!input.dedupeKey || !input.projectCwd || !input.targetId) return null;
    const at = input.at && Number.isFinite(Date.parse(input.at)) ? input.at : nowIso();
    const createdMs = Date.parse(at);
    const projectName = (input.projectName?.trim() || path.basename(input.projectCwd) || input.projectCwd).slice(0, 80);
    const title = sanitizeActivityTitle(input.title, projectName);
    const tool = sanitizeActivityTool(input.tool);
    const durationMs =
      typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs >= 0
        ? Math.round(input.durationMs)
        : null;
    const id = randomUUID();
    const nextRev = this.rev + 1;
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO activity_events (
          id, dedupe_key, source, event_type, agent, project_cwd, project_name,
          target_id, terminal_id, title, request_id, tool, duration_ms,
          resolved_at, updated_rev, created_at, created_ms
        ) VALUES (
          @id, @dedupeKey, @source, @type, @agent, @projectCwd, @projectName,
          @targetId, @terminalId, @title, @requestId, @tool, @durationMs,
          NULL, @updatedRev, @createdAt, @createdMs
        )`,
      )
      .run({
        id,
        dedupeKey: input.dedupeKey,
        source: input.source,
        type: input.type,
        agent: input.agent,
        projectCwd: input.projectCwd,
        projectName,
        targetId: input.targetId,
        terminalId: input.terminalId ?? null,
        title,
        requestId: input.requestId ?? null,
        tool,
        durationMs,
        updatedRev: nextRev,
        createdAt: at,
        createdMs,
      });
    if (result.changes === 0) return null;
    if (input.source === 'session') this.agentEvents?.session(input);
    this.rev = nextRev;
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(ACTIVITY_REV_KEY, String(this.rev));
    return { id, seq: Number(result.lastInsertRowid) };
  }

  /** Links a mobile approval UUID onto an already-recorded pending session attention event. */
  attachRequestId(source: ActivitySource, targetId: string, requestId: string, at?: string): boolean {
    if (!requestId) return false;
    const row = at
      ? (this.db
          .prepare<[string, string, string], { seq: number }>(
            `SELECT seq FROM activity_events
             WHERE source = ? AND target_id = ? AND created_at = ?
               AND event_type IN ('approval_requested', 'question_received')
               AND resolved_at IS NULL AND request_id IS NULL
             ORDER BY seq DESC LIMIT 1`,
          )
          .get(source, targetId, at) ??
        this.db
          .prepare<[string, string], { seq: number }>(
            `SELECT seq FROM activity_events
             WHERE source = ? AND target_id = ?
               AND event_type IN ('approval_requested', 'question_received')
               AND resolved_at IS NULL AND request_id IS NULL
             ORDER BY seq DESC LIMIT 1`,
          )
          .get(source, targetId))
      : this.db
          .prepare<[string, string], { seq: number }>(
            `SELECT seq FROM activity_events
             WHERE source = ? AND target_id = ?
               AND event_type IN ('approval_requested', 'question_received')
               AND resolved_at IS NULL AND request_id IS NULL
             ORDER BY seq DESC LIMIT 1`,
          )
          .get(source, targetId);
    if (!row) return false;
    const rev = this.bumpRev();
    this.db
      .prepare('UPDATE activity_events SET request_id = ?, updated_rev = ? WHERE seq = ?')
      .run(requestId, rev, row.seq);
    return true;
  }

  /** Marks a specific approval/question request event as resolved so it no longer counts as needing attention. */
  resolveRequest(source: ActivitySource, targetId: string, requestId: string, at = nowIso()): number {
    if (!requestId) return 0;
    const nextRev = this.rev + 1;
    const res = this.db
      .prepare(
        `UPDATE activity_events
         SET resolved_at = ?, updated_rev = ?
         WHERE source = ? AND target_id = ? AND request_id = ?
           AND event_type IN ('approval_requested', 'question_received')
           AND resolved_at IS NULL`,
      )
      .run(at, nextRev, source, targetId, requestId);
    if (res.changes > 0) {
      this.rev = nextRev;
      this.db
        .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(ACTIVITY_REV_KEY, String(this.rev));
    }
    return res.changes;
  }

  /** Marks all pending approval/question events for a chat or session as resolved (e.g. turn ended/stopped). */
  resolveTargetPending(source: ActivitySource, targetId: string, at = nowIso()): number {
    const nextRev = this.rev + 1;
    const res = this.db
      .prepare(
        `UPDATE activity_events
         SET resolved_at = ?, updated_rev = ?
         WHERE source = ? AND target_id = ?
           AND event_type IN ('approval_requested', 'question_received')
           AND resolved_at IS NULL`,
      )
      .run(at, nextRev, source, targetId);
    if (res.changes > 0) {
      this.rev = nextRev;
      this.db
        .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(ACTIVITY_REV_KEY, String(this.rev));
    }
    return res.changes;
  }

  /** Resolves lingering session approvals after a daemon restart (live HTTP permission hooks cannot survive restarts). */
  resolveAllSessionPending(at = nowIso()): number {
    const nextRev = this.rev + 1;
    const res = this.db
      .prepare(
        `UPDATE activity_events
         SET resolved_at = ?, updated_rev = ?
         WHERE source = 'session'
           AND event_type IN ('approval_requested', 'question_received')
           AND resolved_at IS NULL`,
      )
      .run(at, nextRev);
    if (res.changes > 0) {
      this.rev = nextRev;
      this.db
        .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(ACTIVITY_REV_KEY, String(this.rev));
    }
    return res.changes;
  }

  /** Initializes per-device read state so past history prior to first use is not marked unread. */
  initDevice(deviceId: string, nowMs = Date.now()): ReadStateRow {
    const existing = this.getReadState(deviceId);
    if (existing) return existing;
    const at = new Date(nowMs).toISOString();
    const seq = this.maxSeq();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO activity_read_state (device_id, initialized_at, last_seen_seq, last_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(deviceId, at, seq, at, at);
    return this.getReadState(deviceId)!;
  }

  /** Removes read state when a device is revoked. */
  removeDevice(deviceId: string): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM activity_event_reads WHERE device_id = ?').run(deviceId);
      this.db.prepare('DELETE FROM activity_read_state WHERE device_id = ?').run(deviceId);
    })();
  }

  /** Enforces the 30-day retention policy and removes orphaned read markers. */
  prune(nowMs = Date.now()): number {
    const cutoff = nowMs - ACTIVITY_RETENTION_MS;
    const deleted = this.db.transaction(() => {
      const res = this.db.prepare('DELETE FROM activity_events WHERE created_ms < ?').run(cutoff);
      this.db
        .prepare(
          `DELETE FROM activity_event_reads
           WHERE event_seq NOT IN (SELECT seq FROM activity_events)`,
        )
        .run();
      return res.changes;
    })();
    if (deleted > 0) this.bumpRev();
    return deleted;
  }

  private getReadState(deviceId: string): ReadStateRow | undefined {
    return this.db
      .prepare<[string], ReadStateRow>('SELECT * FROM activity_read_state WHERE device_id = ?')
      .get(deviceId);
  }

  private readSeqs(deviceId: string, afterSeq: number): Set<number> {
    const rows = this.db
      .prepare<[string, number], number>(
        'SELECT event_seq FROM activity_event_reads WHERE device_id = ? AND event_seq > ?',
      )
      .pluck()
      .all(deviceId, afterSeq);
    return new Set(rows);
  }

  private isAuthorized(row: RawActivityRow, scope: ActivityAccessScope): boolean {
    if (row.source === 'chat') {
      return scope.chatFolders.has(row.project_cwd);
    }
    return scope.openSessionIds.has(row.target_id) || scope.sessionFolders.has(row.project_cwd);
  }

  private isPendingLive(row: RawActivityRow, scope: ActivityAccessScope): boolean {
    if (!REQUEST_TYPES.has(row.event_type) || row.resolved_at !== null) return false;
    if (row.source === 'chat') {
      const activeReq = scope.liveChatPending.get(row.target_id);
      if (!activeReq) return false;
      return !row.request_id || row.request_id === activeReq;
    }
    if (row.request_id && scope.liveSessionApprovals.has(row.request_id)) return true;
    return scope.liveSessionNeedsAttention.has(row.target_id);
  }

  private isFollowing(row: RawActivityRow, scope: ActivityAccessScope): boolean {
    return row.source === 'chat'
      ? scope.followedChatIds.has(row.target_id)
      : scope.followedSessionIds.has(row.target_id);
  }

  private toDTO(row: RawActivityRow, scope: ActivityAccessScope, lastSeenSeq: number, readSet: Set<number>): ActivityEventDTO {
    const isRequest = REQUEST_TYPES.has(row.event_type);
    const pending = isRequest ? this.isPendingLive(row, scope) : false;
    const resolved = isRequest ? !pending : undefined;
    const project =
      row.source === 'chat'
        ? scope.chatFolders.get(row.project_cwd) ?? row.project_name
        : scope.sessionFolders.get(row.project_cwd) ?? row.project_name;
    const following = this.isFollowing(row, scope);
    return {
      id: row.id,
      seq: row.seq,
      source: row.source,
      type: row.event_type,
      agent: row.agent,
      project,
      targetId: row.target_id,
      ...(row.terminal_id ? { terminalId: row.terminal_id } : {}),
      title: row.title,
      ...(row.request_id ? { requestId: row.request_id } : {}),
      ...(row.tool ? { tool: row.tool } : {}),
      ...(row.duration_ms != null ? { durationMs: row.duration_ms } : {}),
      ...(resolved !== undefined ? { resolved } : {}),
      ...(pending ? { pending: true } : {}),
      ...(following ? { following: true } : {}),
      unread: row.seq > lastSeenSeq && !readSet.has(row.seq),
      createdAt: row.created_at,
    };
  }

  private matchesFilter(row: RawActivityRow, filter: ActivityFilter, scope: ActivityAccessScope): boolean {
    switch (filter) {
      case 'all':
        return true;
      case 'attention':
        return this.isPendingLive(row, scope);
      case 'completed':
        return row.event_type === 'task_completed';
      case 'failed':
        return row.event_type === 'task_failed';
      case 'following':
        return this.isFollowing(row, scope);
    }
  }

  private computeAway(
    scope: ActivityAccessScope,
    readState: ReadStateRow | undefined,
    nowMs: number,
  ): { away: ActivityAwaySummary; latestSeq: number } {
    const cutoff = nowMs - ACTIVITY_RETENTION_MS;
    const latestSeq = this.maxSeq();
    if (!readState) {
      return {
        latestSeq,
        away: {
          since: new Date(nowMs).toISOString(),
          unreadCount: 0,
          completed: 0,
          failed: 0,
          stopped: 0,
          needsAttention: 0,
        },
      };
    }
    const readSet = this.readSeqs(scope.deviceId, readState.last_seen_seq);
    const rows = this.db
      .prepare<[number, number], RawActivityRow>(
        'SELECT * FROM activity_events WHERE seq > ? AND created_ms >= ? ORDER BY seq DESC',
      )
      .all(readState.last_seen_seq, cutoff);

    let unreadCount = 0;
    let completed = 0;
    let failed = 0;
    let stopped = 0;
    let needsAttention = 0;
    const seenPendingTargets = new Set<string>();

    for (const row of rows) {
      if (!this.isAuthorized(row, scope)) continue;
      const unread = !readSet.has(row.seq);
      if (unread) {
        unreadCount += 1;
        if (row.event_type === 'task_completed') completed += 1;
        else if (row.event_type === 'task_failed') failed += 1;
        else if (row.event_type === 'task_stopped') stopped += 1;
      }
      if (this.isPendingLive(row, scope)) {
        const key = row.source + ':' + row.target_id + ':' + (row.request_id ?? row.seq);
        if (!seenPendingTargets.has(key)) {
          seenPendingTargets.add(key);
          needsAttention += 1;
        }
      }
    }

    return {
      latestSeq,
      away: {
        since: readState.last_seen_at,
        unreadCount,
        completed,
        failed,
        stopped,
        needsAttention,
      },
    };
  }

  /** Lightweight badge counts for /api/state without mutating read state or transferring events. */
  badge(scope: ActivityAccessScope, nowMs = Date.now()): { unread: number; attention: number; rev: number } {
    const readState = this.getReadState(scope.deviceId);
    const { away } = this.computeAway(scope, readState, nowMs);
    return {
      unread: away.unreadCount,
      attention: away.needsAttention,
      rev: this.rev,
    };
  }

  /** Fetches either a paginated page (initial / `before`) or an incremental delta (`since`). */
  feed(
    scope: ActivityAccessScope,
    opts: {
      filter?: ActivityFilter;
      limit?: number;
      before?: number;
      since?: number;
      sinceRev?: number;
      nowMs?: number;
    } = {},
  ): ActivityFeedResponse {
    const nowMs = opts.nowMs ?? Date.now();
    const cutoff = nowMs - ACTIVITY_RETENTION_MS;
    const filter: ActivityFilter = opts.filter ?? 'all';
    const limit = Math.min(ACTIVITY_MAX_LIMIT, Math.max(1, opts.limit ?? ACTIVITY_DEFAULT_LIMIT));

    // Initialize read state on first Activity access so historical events aren't all marked unread.
    const readState = this.initDevice(scope.deviceId, nowMs);
    const readSet = this.readSeqs(scope.deviceId, readState.last_seen_seq);
    const { away, latestSeq } = this.computeAway(scope, readState, nowMs);

    if (opts.since !== undefined) {
      const rows = this.db
        .prepare<[number, number, number], RawActivityRow>(
          'SELECT * FROM activity_events WHERE seq > ? AND created_ms >= ? ORDER BY seq DESC LIMIT ?',
        )
        .all(opts.since, cutoff, 200);
      const events: ActivityEventDTO[] = [];
      for (const row of rows) {
        if (!this.isAuthorized(row, scope)) continue;
        if (!this.matchesFilter(row, filter, scope)) continue;
        events.push(this.toDTO(row, scope, readState.last_seen_seq, readSet));
      }
      let resolvedIds: string[] | undefined;
      if (opts.sinceRev !== undefined) {
        const resolvedRows = this.db
          .prepare<[number, number, number], RawActivityRow>(
            `SELECT * FROM activity_events
             WHERE seq <= ? AND created_ms >= ?
               AND event_type IN ('approval_requested', 'question_received')
               AND (updated_rev > ? OR resolved_at IS NULL)`,
          )
          .all(opts.since, cutoff, opts.sinceRev);
        const ids: string[] = [];
        for (const row of resolvedRows) {
          if (!this.isAuthorized(row, scope)) continue;
          if (!this.isPendingLive(row, scope)) ids.push(row.id);
        }
        if (ids.length) resolvedIds = ids;
      }
      return {
        events,
        ...(resolvedIds ? { resolvedIds } : {}),
        away,
        latestSeq,
        rev: this.rev,
        hasMore: false,
        now: nowMs,
      };
    }

    // Cursor-based pagination over authorized, filtered events within the 30-day retention window.
    let cursor = opts.before ?? Number.MAX_SAFE_INTEGER;
    const collected: ActivityEventDTO[] = [];
    const batchSize = Math.max(limit * 3, 100);
    let hasMore = false;

    while (collected.length <= limit) {
      const batch = this.db
        .prepare<[number, number, number], RawActivityRow>(
          'SELECT * FROM activity_events WHERE seq < ? AND created_ms >= ? ORDER BY seq DESC LIMIT ?',
        )
        .all(cursor, cutoff, batchSize);
      if (!batch.length) break;
      for (const row of batch) {
        cursor = row.seq;
        if (!this.isAuthorized(row, scope)) continue;
        if (!this.matchesFilter(row, filter, scope)) continue;
        if (collected.length < limit) {
          collected.push(this.toDTO(row, scope, readState.last_seen_seq, readSet));
        } else {
          hasMore = true;
          break;
        }
      }
      if (hasMore || batch.length < batchSize) break;
    }

    const nextCursor = hasMore ? collected.at(-1)?.seq : undefined;
    return {
      events: collected,
      away,
      latestSeq,
      rev: this.rev,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      hasMore,
      now: nowMs,
    };
  }

  /**
   * Marks specific viewed events and/or advances the device's read watermark up to `upToSeq`.
   * Using an explicit `upToSeq` ensures newly arriving events with `seq > upToSeq` are never lost.
   */
  markRead(
    scope: ActivityAccessScope,
    opts: { eventIds?: string[]; upToSeq?: number; nowMs?: number },
  ): ActivityReadResponse {
    const nowMs = opts.nowMs ?? Date.now();
    const at = new Date(nowMs).toISOString();
    const readState = this.initDevice(scope.deviceId, nowMs);
    let changed = false;

    if (opts.upToSeq !== undefined && Number.isSafeInteger(opts.upToSeq) && opts.upToSeq >= 0) {
      const clamped = Math.min(opts.upToSeq, this.maxSeq());
      const nextSeq = Math.max(readState.last_seen_seq, clamped);
      this.db.transaction(() => {
        this.db
          .prepare(
            `UPDATE activity_read_state
             SET last_seen_seq = ?, last_seen_at = ?, updated_at = ?
             WHERE device_id = ?`,
          )
          .run(nextSeq, at, at, scope.deviceId);
        this.db
          .prepare('DELETE FROM activity_event_reads WHERE device_id = ? AND event_seq <= ?')
          .run(scope.deviceId, nextSeq);
      })();
      changed = true;
    }

    if (opts.eventIds?.length) {
      const uniqueIds = [...new Set(opts.eventIds)].slice(0, 100);
      const placeholders = uniqueIds.map(() => '?').join(', ');
      const rows = this.db
        .prepare<string[], RawActivityRow>(`SELECT * FROM activity_events WHERE id IN (${placeholders})`)
        .all(...uniqueIds);
      const currentState = this.getReadState(scope.deviceId)!;
      const insert = this.db.prepare(
        'INSERT OR IGNORE INTO activity_event_reads (device_id, event_seq, read_at) VALUES (?, ?, ?)',
      );
      this.db.transaction(() => {
        for (const row of rows) {
          if (!this.isAuthorized(row, scope)) continue;
          if (row.seq <= currentState.last_seen_seq) continue;
          const res = insert.run(scope.deviceId, row.seq, at);
          if (res.changes > 0) changed = true;
        }
      })();
    }

    if (changed) this.bumpRev();
    const updatedState = this.getReadState(scope.deviceId);
    const { away, latestSeq } = this.computeAway(scope, updatedState, nowMs);
    return { ok: true, away, latestSeq, rev: this.rev, now: nowMs };
  }
}
