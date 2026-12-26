import { randomUUID } from 'node:crypto';
import {
  defaultReviewer,
  type ChatReviewSelection,
  type ChatReviewOptions,
  type ManualReviewRequest,
  type ChatAgent,
  type ChatReviewFinding,
  type ChatReviewPreference,
  type ChatReviewPreferenceMode,
  type ChatReviewReasonCode,
  type ChatReviewRecord,
  type ChatReviewStatus,
  type ChatReviewsResponse,
  type ChatSummary,
} from '@agentvan/shared';
import { reviewOptionError } from './reviewOptions.ts';
import type { DB } from '../db.ts';
import type { ChatReviewHooks, ChatReviewTurnLaunch } from './service.ts';
import { captureProjectReview, type ProjectSource } from './projectReview.ts';
import { reviewBatches } from './reviewEvidence.ts';
import type { FrozenReviewEvidence, ReviewEvidenceResult } from './reviewEvidence.ts';
import {
  MAX_REVIEW_FINDINGS,
  type ValidatedReviewFinding,
  validateReviewOutput,
  type ChatReviewerRunner,
} from './reviewRunner.ts';

export const REVIEW_MAX_CONCURRENT = 1;
export const REVIEW_MAX_QUEUED = 3;
export const REVIEW_TIMEOUT_MS = 90_000;
export const REVIEW_EXCERPT_TTL_MS = 15 * 60_000;
export const REVIEW_EXCERPT_MAX_ENTRIES = 128;

export class ChatReviewError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message);
  }
}

interface ReviewRow {
  id: string;
  chat_id: string;
  turn_id: string;
  reviewer: string;
  model: string;
  effort: string | null;
  options: string;
  status: string;
  reason_code: string | null;
  reason: string | null;
  input_digest: string | null;
  file_count: number;
  patch_count: number;
  duration_ms: number | null;
  cost_usd: number | null;
  findings: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface PrefRow {
  chat_id: string;
  mode: string;
  reviewer: string;
  model: string;
  effort: string | null;
  options: string;
  updated_at: string;
}

interface PendingTurnSelection extends ChatReviewSelection {
  capture: AbortController;
  chatId: string;
  turnId: string;
  isOneTurn: boolean;
}

interface QueuedJob extends ChatReviewSelection {
  jobId: string;
  chatId: string;
  turnId: string;
  isOneTurn: boolean;
  evidence?: FrozenReviewEvidence;
  source?: ProjectSource;
}

interface ExcerptEntry {
  chatId: string;
  reviewId: string;
  excerpt: string;
  highlightLine: number;
  expiresAt: number;
}

function reviewOptions({ scope, allowWorkingTree, target, instructions }: ChatReviewOptions) {
  return { scope, allowWorkingTree, target, instructions };
}

const now = () => new Date().toISOString();

function classifyRunnerError(err: unknown, timedOut: boolean): { reasonCode: ChatReviewReasonCode; reason: string } {
  if (timedOut) {
    return { reasonCode: 'timeout', reason: 'Review timed out.' };
  }
  const msg = err instanceof Error ? err.message : '';
  if (/timed?\s*out/i.test(msg)) {
    return { reasonCode: 'timeout', reason: 'Review timed out.' };
  }
  if (/quota|usage limit|rate limit|credit|billing|429|overloaded/i.test(msg)) {
    return { reasonCode: 'quota_or_error', reason: 'Review could not complete because of a quota or rate limit.' };
  }
  if (/auth|sign\s*in|login|unauthorized|401|not found|ENOENT|unavailable/i.test(msg)) {
    return { reasonCode: 'reviewer_unavailable', reason: 'Reviewer is unavailable or not signed in.' };
  }
  return { reasonCode: 'quota_or_error', reason: 'Review could not complete.' };
}

export interface ChatReviewServiceOptions {
  timeoutMs?: number;
  maxQueued?: number;
  excerptTtlMs?: number;
  nowMs?: () => number;
}

export class ChatReviewService implements ChatReviewHooks {
  private readonly pendingTurns = new Map<string, PendingTurnSelection>();
  private readonly queue: QueuedJob[] = [];
  private readonly activeControllers = new Map<string, { controller: AbortController; chatId: string; timedOut: boolean }>();
  private readonly excerpts = new Map<string, ExcerptEntry>();
  private excerptTimer?: NodeJS.Timeout;
  private readonly timeoutMs: number;
  private readonly maxQueued: number;
  private readonly excerptTtlMs: number;
  private readonly nowMs: () => number;
  private closed = false;
  private readonly runners = new Map<ChatAgent, ChatReviewerRunner>();

  constructor(
    private readonly db: DB,
    runners: ChatReviewerRunner | ChatReviewerRunner[],
    opts: ChatReviewServiceOptions = {},
    private readonly gate?: import('../launch-gate.ts').LaunchGate,
  ) {
    gate?.onLock(() => {
      const ids = new Set([...this.pendingTurns.values(), ...this.queue, ...this.activeControllers.values()].map(job => job.chatId));
      for (const id of ids) this.cancelOutstandingForChat(id, 'cancelled', 'Agent launches locked.');
    });
    for (const runner of Array.isArray(runners) ? runners : [runners]) this.runners.set(runner.reviewer, runner);
    this.timeoutMs = opts.timeoutMs ?? REVIEW_TIMEOUT_MS;
    this.maxQueued = opts.maxQueued ?? REVIEW_MAX_QUEUED;
    this.excerptTtlMs = opts.excerptTtlMs ?? REVIEW_EXCERPT_TTL_MS;
    this.nowMs = opts.nowMs ?? (() => Date.now());
  }

  private turnKey(chatId: string, turnId: string): string {
    return `${chatId}:${turnId}`;
  }

  private excerptKey(reviewId: string, findingId: string): string {
    return `${reviewId}:${findingId}`;
  }

  private sweepExpiredExcerpts(): void {
    const t = this.nowMs();
    for (const [key, entry] of this.excerpts) {
      if (entry.expiresAt <= t) this.excerpts.delete(key);
    }
  }

  private scheduleExcerptExpiry(): void {
    if (this.excerptTimer || this.closed) return;
    // The TTL is fixed, so the oldest insertion expires first, even in an idle daemon.
    const first = this.excerpts.values().next().value;
    if (!first) return;
    this.excerptTimer = setTimeout(() => {
      this.excerptTimer = undefined;
      this.sweepExpiredExcerpts();
      this.scheduleExcerptExpiry();
    }, Math.max(1, first.expiresAt - this.nowMs()));
    this.excerptTimer.unref();
  }

  private storeExcerpt(chatId: string, reviewId: string, findingId: string, excerpt: string, highlightLine: number): void {
    this.sweepExpiredExcerpts();
    const key = this.excerptKey(reviewId, findingId);
    this.excerpts.delete(key);
    this.excerpts.set(key, {
      chatId,
      reviewId,
      excerpt,
      highlightLine,
      expiresAt: this.nowMs() + this.excerptTtlMs,
    });
    while (this.excerpts.size > REVIEW_EXCERPT_MAX_ENTRIES) {
      const oldest = this.excerpts.keys().next().value;
      if (!oldest) break;
      this.excerpts.delete(oldest);
    }
    this.scheduleExcerptExpiry();
  }

  private chatExists(chatId: string): boolean {
    return Boolean(this.db.prepare<[string], string>('SELECT id FROM chats WHERE id = ?').pluck().get(chatId));
  }

  private chatSummary(chatId: string): ChatSummary | undefined {
    const raw = this.db.prepare<[string], string>('SELECT summary FROM chats WHERE id = ?').pluck().get(chatId);
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as ChatSummary;
      return { ...parsed, id: chatId, agent: parsed.agent ?? 'claude-code' };
    } catch {
      return undefined;
    }
  }

  private configFor(reviewer: ChatAgent) {
    const runner = this.runners.get(reviewer);
    return {
      reviewer,
      available: runner?.available ?? false,
      unavailableReason: runner?.unavailableReason,
      defaultModel: runner?.defaultModel ?? '',
    };
  }

  getConfig() {
    return {
      ...this.configFor('claude-code'),
      reviewers: [...this.runners.keys()].map(agent => this.configFor(agent)),
    };
  }

  getPreference(chatId: string): ChatReviewPreference {
    const row = this.db.prepare<[string], PrefRow>('SELECT * FROM chat_review_preferences WHERE chat_id = ?').get(chatId);
    const reviewer = row ? row.reviewer as ChatAgent : defaultReviewer(this.chatSummary(chatId)?.agent ?? 'codex');
    return {
      chatId,
      ...(row ? JSON.parse(row.options) as ChatReviewOptions : {}),
      mode: row?.mode === 'auto' ? 'auto' : 'off',
      reviewer,
      model: row?.model || this.configFor(reviewer).defaultModel,
      ...(row?.effort ? { effort: row.effort } : {}),
      ...(row ? { updatedAt: row.updated_at } : {}),
    };
  }

  private selection(author: ChatAgent, opts: Partial<ChatReviewSelection>, existing?: ChatReviewPreference, manual = false): ChatReviewSelection {
    const reviewer = opts.reviewer ?? existing?.reviewer ?? defaultReviewer(author);
    const same = existing?.reviewer === reviewer;
    const model = (opts.model ?? (same ? existing.model : '')) || this.configFor(reviewer).defaultModel;
    const effort = opts.effort ?? (same && existing.model === model ? existing.effort : undefined);
    const options = reviewOptions(opts);
    if (same && !manual) {
      options.scope ??= existing.scope;
      options.allowWorkingTree ??= options.scope === 'auto' && existing.allowWorkingTree === true;
      options.instructions ??= existing.instructions;
    }
    if (!manual && options.scope === undefined) options.scope = 'auto';
    const error = reviewOptionError(author, { reviewer, model, effort, ...options }, manual);
    if (error || !this.runners.has(reviewer)) throw new ChatReviewError(error ?? 'Unsupported reviewer agent.', 400);
    return { ...options, reviewer, model, ...(effort ? { effort } : {}) };
  }

  setPreference(chatId: string, opts: { mode: ChatReviewPreferenceMode } & Partial<ChatReviewSelection>): ChatReviewPreference {
    const agent = this.chatSummary(chatId)?.agent;
    if (!agent) throw new ChatReviewError('Unknown chat.', 404);
    if (opts.mode !== 'off' && opts.mode !== 'auto') throw new ChatReviewError('Invalid review mode.', 400);
    const existing = this.getPreference(chatId);
    const choice = this.selection(agent, opts, existing);
    if (opts.mode === 'off') choice.allowWorkingTree = false;
    const updatedAt = now();
    this.db.prepare(`
      INSERT INTO chat_review_preferences (chat_id, mode, reviewer, model, effort, options, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET mode = excluded.mode, reviewer = excluded.reviewer,
        model = excluded.model, effort = excluded.effort, options = excluded.options, updated_at = excluded.updated_at
    `).run(chatId, opts.mode, choice.reviewer, choice.model, choice.effort ?? null, JSON.stringify(reviewOptions(choice)), updatedAt);

    if (opts.mode === 'off' || choice.reviewer !== existing.reviewer || (existing.allowWorkingTree && !choice.allowWorkingTree)) {
      this.cancelOutstandingForChat(chatId, 'revoked', opts.mode === 'off'
        ? 'Review was turned off for this chat.' : 'Review permission changed.');
    }
    return { chatId, mode: opts.mode, ...choice, updatedAt };
  }

  private hydrateRow(row: ReviewRow): ChatReviewRecord {
    this.sweepExpiredExcerpts();
    let storedFindings: Omit<ChatReviewFinding, 'excerpt' | 'highlightLine' | 'excerptExpired'>[] = [];
    try {
      const parsed = JSON.parse(row.findings);
      if (Array.isArray(parsed)) storedFindings = parsed;
    } catch {
      storedFindings = [];
    }
    const findings: ChatReviewFinding[] = storedFindings.map(f => {
      const cached = this.excerpts.get(this.excerptKey(row.id, f.id));
      if (cached) {
        return { ...f, excerpt: cached.excerpt, highlightLine: cached.highlightLine, excerptExpiresAt: cached.expiresAt };
      }
      return { ...f, excerptExpired: true };
    });
    return {
      ...JSON.parse(row.options) as ChatReviewOptions,
      id: row.id,
      chatId: row.chat_id,
      turnId: row.turn_id,
      reviewer: row.reviewer as ChatAgent,
      model: row.model,
      ...(row.effort ? { effort: row.effort } : {}),
      status: row.status as ChatReviewStatus,
      ...(row.reason_code ? { reasonCode: row.reason_code as ChatReviewReasonCode } : {}),
      ...(row.reason ? { reason: row.reason } : {}),
      ...(row.input_digest ? { inputDigest: row.input_digest } : {}),
      fileCount: row.file_count,
      patchCount: row.patch_count,
      ...(row.duration_ms !== null ? { durationMs: row.duration_ms } : {}),
      ...(row.cost_usd !== null ? { costUsd: row.cost_usd } : {}),
      findings,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.completed_at ? { completedAt: row.completed_at } : {}),
    };
  }

  listForChat(chatId: string): ChatReviewsResponse {
    if (!this.chatExists(chatId)) throw new ChatReviewError('Unknown chat.', 404);
    const rows = this.db
      .prepare<[string], ReviewRow>(
        'SELECT * FROM chat_reviews WHERE chat_id = ? ORDER BY created_at ASC, rowid ASC',
      )
      .all(chatId);
    const preference = this.getPreference(chatId);
    return {
      preference,
      reviews: rows.map(r => this.hydrateRow(r)),
      ...this.configFor(preference.reviewer),
      reviewers: this.getConfig().reviewers,
    };
  }

  /** Called by ChatService when launching a turn. */
  prepareTurn(launch: ChatReviewTurnLaunch): { enabled: boolean; signal: AbortSignal } | null {
    if (this.closed) return null;
    if (!launch.isLocalDirectSend) return null;
    // A new chat never inherits consent. An explicit one-turn choice never changes auto-review.
    const pref = launch.action === 'create' ? undefined : this.getPreference(launch.chat.id);
    if (!launch.intent && pref?.mode !== 'auto') return null;
    const choice = launch.intent
      ? this.selection(launch.chat.agent, launch.intent)
      : this.selection(launch.chat.agent, {}, pref);
    if (launch.intent?.mode === 'auto' && pref) {
      this.setPreference(launch.chat.id, {
        mode: 'auto',
        ...choice,
        effort: choice.effort ?? '',
        instructions: choice.instructions ?? '',
      });
    }
    const capture = new AbortController();
    this.pendingTurns.set(this.turnKey(launch.chat.id, launch.turnId), {
      capture,
      chatId: launch.chat.id,
      turnId: launch.turnId,
      ...choice,
      isOneTurn: launch.intent?.mode === 'next-turn',
    });
    return { enabled: true, signal: capture.signal };
  }

  onTurnStarted(chat: ChatSummary, turnId: string): void {
    const selection = this.pendingTurns.get(this.turnKey(chat.id, turnId));
    if (selection) this.persistAutoPrefIfNeeded(selection);
  }

  private persistAutoPrefIfNeeded(selection: PendingTurnSelection): void {
    if (selection.isOneTurn) return;
    if (!this.chatExists(selection.chatId)) return;
    this.db.prepare(`
      INSERT OR IGNORE INTO chat_review_preferences (chat_id, mode, reviewer, model, effort, options, updated_at)
      VALUES (?, 'auto', ?, ?, ?, ?, ?)
    `).run(selection.chatId, selection.reviewer, selection.model, selection.effort ?? null, JSON.stringify(reviewOptions(selection)), now());
  }

  /**
   * Reserves the review record BEFORE ChatService publishes the final turn so
   * the first client refresh sees it immediately. Returns jobId only when
   * dispatch should proceed after publication.
   */
  beforePublishSuccess(chat: ChatSummary, turnId: string, result: ReviewEvidenceResult): string | undefined {
    const key = this.turnKey(chat.id, turnId);
    const selection = this.pendingTurns.get(key);
    this.pendingTurns.delete(key);
    if (!selection || this.closed) return undefined;

    this.persistAutoPrefIfNeeded(selection);

    // Check revocation again before reserving/dispatching (for automatic mode).
    if (!selection.isOneTurn) {
      const latestPref = this.getPreference(chat.id);
      if (latestPref.mode === 'off' || latestPref.reviewer !== selection.reviewer) {
        return undefined;
      }
    }

    // Empty turn with no applied patches: skip silently without creating noise.
    if (!result.ok && result.reasonCode === 'no_patches') {
      return undefined;
    }

    const fallback = !result.ok && (result.reasonCode === 'limit_files' || result.reasonCode === 'limit_bytes')
      && selection.scope === 'auto' && selection.allowWorkingTree === true;
    return this.reserve(chat, turnId, selection, selection.isOneTurn, fallback ? undefined : result);
  }

  startManual(chatId: string, request: ManualReviewRequest): ChatReviewRecord {
    if (this.gate?.blocked) throw new ChatReviewError('Agent launches are locked.');
    if (this.closed) throw new ChatReviewError('Review service closed.');
    const chat = this.chatSummary(chatId);
    if (!chat) throw new ChatReviewError('Unknown chat.', 404);
    if (!request || typeof request.requestId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(request.requestId) ||
        typeof request.turnId !== 'string' || typeof request.reviewer !== 'string' || typeof request.model !== 'string') {
      throw new ChatReviewError('Invalid review request.', 400);
    }
    const error = reviewOptionError(chat.agent, request, true);
    if (error) throw new ChatReviewError(error, 400);
    if (chat.turnId !== request.turnId || ['working', 'approval', 'stopping'].includes(chat.status) ||
        !this.db.prepare('SELECT 1 FROM chat_turns WHERE chat_id = ? AND id = ?').get(chatId, request.turnId)) {
      throw new ChatReviewError('Wait for the current turn to finish and refresh the chat.');
    }
    const choice = this.selection(chat.agent, request, undefined, true);
    const id = this.reserve(chat, chat.turnId, choice, true, undefined, request.requestId);
    if (id) this.pump();
    const row = this.db.prepare<[string, string, string], ReviewRow>(
      'SELECT * FROM chat_reviews WHERE manual = 1 AND id = ? AND chat_id = ? AND turn_id = ?',
    ).get(request.requestId, chatId, chat.turnId);
    if (!row) throw new ChatReviewError('Unable to start this review.');
    return this.hydrateRow(row);
  }

  private reserve(chat: ChatSummary, turnId: string, selection: ChatReviewSelection, isOneTurn: boolean,
    result?: ReviewEvidenceResult, requestId?: string): string | undefined {
    const timestamp = now();
    const id = requestId ?? randomUUID();
    const runner = this.runners.get(selection.reviewer);
    const evidence = result?.ok ? result.evidence : undefined;
    const scope = result ? 'turn' : selection.scope === 'auto' ? 'working-tree' : selection.scope;
    const source: ProjectSource | undefined = scope && scope !== 'turn'
      ? { scope, cwd: chat.cwd, target: selection.target } : undefined;
    const options = { scope, target: selection.target, fallback: !!source && !requestId };
    const full = this.activeControllers.size >= REVIEW_MAX_CONCURRENT && this.queue.length >= this.maxQueued;
    const terminal = result && !result.ok
      ? { status: 'skipped', code: result.reasonCode, reason: result.reason }
      : !runner?.available
        ? { status: 'failed', code: 'reviewer_unavailable', reason: runner?.unavailableReason ?? 'Reviewer is unavailable.' }
        : full ? { status: 'skipped', code: 'queue_full', reason: 'Skipped review because the review queue is full.' } : undefined;
    const inserted = this.db.prepare(`
      INSERT OR IGNORE INTO chat_reviews (
        id, chat_id, turn_id, reviewer, model, effort, status, reason_code, reason, input_digest,
        file_count, patch_count, findings, created_at, updated_at, completed_at, manual, options
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?)
    `).run(
      id, chat.id, turnId, selection.reviewer, selection.model, selection.effort ?? null,
      terminal?.status ?? 'queued', terminal?.code ?? null, terminal?.reason ?? null,
      evidence?.digest ?? null, evidence?.fileCount ?? 0, evidence?.patchCount ?? 0,
      timestamp, timestamp, terminal ? timestamp : null, requestId ? 1 : 0, JSON.stringify(options),
    );
    if (terminal || (!evidence && !source)) return undefined;
    if (inserted.changes === 0) {
      // A repeated automatic trigger or manual request ID cannot start another call.
      return undefined;
    }

    this.queue.push({
      jobId: id,
      chatId: chat.id,
      turnId,
      reviewer: selection.reviewer,
      model: selection.model,
      effort: selection.effort,
      isOneTurn,
      instructions: selection.instructions,
      source, evidence,
    });
    return id;
  }

  /** Dispatches the reserved job AFTER turn publication, without awaiting inference. */
  afterPublishSuccess(jobId: string): void {
    if (this.closed) return;
    const queued = this.queue.find(j => j.jobId === jobId);
    if (!queued) return;
    this.pump();
  }

  onTurnAborted(chat: ChatSummary, turnId: string): void {
    const key = this.turnKey(chat.id, turnId);
    const selection = this.pendingTurns.get(key);
    this.pendingTurns.delete(key);
    if (selection) {
      // If user selected Auto on a brand-new chat whose first turn failed/stopped, still save preference if chat exists.
      this.persistAutoPrefIfNeeded(selection);
    }
  }

  private pump(): void {
    if (this.closed) return;
    while (this.activeControllers.size < REVIEW_MAX_CONCURRENT && this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.startJob(job);
    }
  }

  private startJob(job: QueuedJob): void {
    // Re-check revocation before dispatch for automatic mode.
    if (!job.isOneTurn) {
      const pref = this.getPreference(job.chatId);
      if (pref.mode === 'off' || pref.reviewer !== job.reviewer || (job.source && !pref.allowWorkingTree)) {
        this.markTerminal(job.jobId, 'cancelled', {
          reasonCode: 'revoked',
          reason: 'Review was turned off before starting.',
        });
        return;
      }
    }

    // Atomic transition queued -> running ensures duplicate dispatch can never start a second call.
    const startedAt = now();
    const claimed = this.db.prepare(`
      UPDATE chat_reviews
      SET status = 'running', updated_at = ?
      WHERE id = ? AND status = 'queued'
    `).run(startedAt, job.jobId);
    if (claimed.changes === 0) {
      return;
    }

    const controller = new AbortController();
    const active = { controller, chatId: job.chatId, timedOut: false };
    this.activeControllers.set(job.jobId, active);

    const timer = setTimeout(() => {
      active.timedOut = true;
      controller.abort();
    }, job.source && this.timeoutMs === REVIEW_TIMEOUT_MS ? 300_000 : this.timeoutMs);
    timer.unref?.();

    const done = this.executeJob(job, active, timer);
    this.gate?.track('review', 'Chat review · ' + job.chatId.slice(0, 8), controller, done);
  }

  private async executeJob(
    job: QueuedJob,
    active: { controller: AbortController; chatId: string; timedOut: boolean },
    timer: NodeJS.Timeout,
  ): Promise<void> {
    const startedMs = this.nowMs();
    try {
      const signal = active.controller.signal;
      let evidence = job.evidence;
      if (job.source) {
        const current = () => {
          const chat = this.chatSummary(job.chatId);
          return chat?.turnId === job.turnId && chat.cwd === job.source?.cwd;
        };
        const snapshot = current() ? await captureProjectReview(job.chatId, job.turnId, job.source, signal) : undefined;
        signal.throwIfAborted();
        if (this.closed) return;
        if (!snapshot || !current()) {
          this.markTerminal(job.jobId, 'skipped', { reasonCode: 'revoked', reason: 'The chat changed before capture finished. Retry the review.' });
          return;
        }
        if (!snapshot.ok) {
          this.markTerminal(job.jobId, 'skipped', snapshot);
          return;
        }
        evidence = snapshot.evidence;
        const readContext = evidence.readContext;
        if (readContext && job.source.scope === 'working-tree') {
          evidence = { ...evidence, readContext: async files => {
            if (!current()) return '[]';
            const text = await readContext(files);
            return current() ? text : '[]';
          } };
        }
        this.db.prepare("UPDATE chat_reviews SET input_digest = ?, file_count = ?, patch_count = ? WHERE id = ? AND status = 'running'")
          .run(evidence.digest, evidence.fileCount, evidence.patchCount, job.jobId);
      }
      if (!evidence) throw new Error('Missing review input.');
      let batches;
      try { batches = reviewBatches(evidence); }
      catch {
        this.markTerminal(job.jobId, 'skipped', { reasonCode: 'limit_bytes', reason: 'A single line exceeds the review batch size.' });
        return;
      }
      const findings: ValidatedReviewFinding[] = [];
      let costUsd: number | null = 0;
      let model = job.model;
      let durationMs = 0;
      for (const batch of batches) {
        signal.throwIfAborted();
        this.gate?.check();
        const result = await this.runners.get(job.reviewer)!.run({
          evidence: batch, model: job.model, effort: job.effort, signal,
          scope: job.source?.scope ?? 'turn', target: job.source?.target, instructions: job.instructions,
        });
        signal.throwIfAborted();
        if (this.closed) return;
        costUsd = costUsd === null || result.costUsd === null ? null : costUsd + result.costUsd;
        durationMs += result.durationMs;
        model = result.model || model;
        const validated = validateReviewOutput(result.rawOutput, batch);
        if (!validated.ok) {
          this.markTerminal(job.jobId, 'failed', { ...validated, durationMs, costUsd, model });
          return;
        }
        findings.push(...validated.findings);
      }
      const rank = { high: 0, medium: 1, low: 2 };
      findings.sort((a, b) => rank[a.finding.severity] - rank[b.finding.severity]);
      const retained = findings.filter(({ finding: f }, index) => findings.findIndex(({ finding: other }) =>
        f.path === other.path && f.title.toLowerCase() === other.title.toLowerCase()) === index).slice(0, MAX_REVIEW_FINDINGS);
      const storedFindings = retained.map(v => v.finding);
      const completedAt = now();
      const updated = this.db.prepare(`
        UPDATE chat_reviews
        SET status = 'completed',
            model = ?,
            duration_ms = ?,
            cost_usd = ?,
            findings = ?,
            updated_at = ?,
            completed_at = ?
        WHERE id = ? AND status = 'running'
      `).run(
        model,
        durationMs || Math.max(0, this.nowMs() - startedMs),
        costUsd,
        JSON.stringify(storedFindings),
        completedAt,
        completedAt,
        job.jobId,
      );

      if (updated.changes > 0) {
        for (const item of retained) {
          this.storeExcerpt(job.chatId, job.jobId, item.finding.id, item.excerpt, item.highlightLine);
        }
      }
    } catch (err) {
      clearTimeout(timer);
      const elapsedMs = Math.max(0, this.nowMs() - startedMs);
      if (this.closed) return;
      if (active.controller.signal.aborted && !active.timedOut) {
        // Already cancelled via cancelReview/cancelOutstandingForChat.
        return;
      }
      const classified = classifyRunnerError(err, active.timedOut);
      this.markTerminal(job.jobId, 'failed', {
        reasonCode: classified.reasonCode,
        reason: classified.reason,
        durationMs: elapsedMs,
      });
    } finally {
      clearTimeout(timer);
      this.activeControllers.delete(job.jobId);
      // Release the full frozen evidence reference immediately on terminal state.
      this.pump();
    }
  }

  private markTerminal(
    jobId: string,
    status: 'failed' | 'cancelled' | 'skipped',
    details: {
      reasonCode?: ChatReviewReasonCode;
      reason?: string;
      durationMs?: number;
      costUsd?: number | null;
      model?: string;
    },
  ): boolean {
    const timestamp = now();
    const res = this.db.prepare(`
      UPDATE chat_reviews
      SET status = ?,
          reason_code = COALESCE(?, reason_code),
          reason = COALESCE(?, reason),
          duration_ms = COALESCE(?, duration_ms),
          cost_usd = COALESCE(?, cost_usd),
          model = COALESCE(?, model),
          updated_at = ?,
          completed_at = ?
      WHERE id = ? AND status IN ('queued', 'running')
    `).run(
      status,
      details.reasonCode ?? null,
      details.reason ?? null,
      details.durationMs ?? null,
      details.costUsd ?? null,
      details.model ?? null,
      timestamp,
      timestamp,
      jobId,
    );
    return res.changes > 0;
  }

  cancelReview(chatId: string, turnId: string, reviewId: string): ChatReviewRecord {
    const row = this.db
      .prepare<[string, string, string], ReviewRow>(
        'SELECT * FROM chat_reviews WHERE id = ? AND chat_id = ? AND turn_id = ?',
      )
      .get(reviewId, chatId, turnId);
    if (!row) throw new ChatReviewError('Review not found for this chat and turn.', 404);

    if (row.status === 'queued' || row.status === 'running') {
      const idx = this.queue.findIndex(j => j.jobId === reviewId);
      if (idx >= 0) this.queue.splice(idx, 1);
      this.markTerminal(reviewId, 'cancelled', {
        reasonCode: 'cancelled',
        reason: 'Review cancelled.',
      });
      const active = this.activeControllers.get(reviewId);
      if (active) active.controller.abort();
      this.pump();
    }

    const updated = this.db
      .prepare<[string], ReviewRow>('SELECT * FROM chat_reviews WHERE id = ?')
      .get(reviewId)!;
    return this.hydrateRow(updated);
  }

  cancelOutstandingForChat(chatId: string, reasonCode: ChatReviewReasonCode = 'cancelled', reason = 'Review cancelled.'): number {
    let count = 0;
    for (const [key, sel] of this.pendingTurns) {
      if (sel.chatId !== chatId) continue;
      this.pendingTurns.delete(key);
      sel.capture.abort();
    }
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      const job = this.queue[i]!;
      if (job.chatId === chatId) {
        this.queue.splice(i, 1);
        if (this.markTerminal(job.jobId, 'cancelled', { reasonCode, reason })) count += 1;
      }
    }
    for (const [jobId, active] of this.activeControllers) {
      if (active.chatId === chatId) {
        if (this.markTerminal(jobId, 'cancelled', { reasonCode, reason })) count += 1;
        active.controller.abort();
      }
    }
    // Also mark any leftover DB queued/running rows for this chat.
    const ts = now();
    const extra = this.db.prepare(`
      UPDATE chat_reviews
      SET status = 'cancelled', reason_code = ?, reason = ?, updated_at = ?, completed_at = ?
      WHERE chat_id = ? AND status IN ('queued', 'running')
    `).run(reasonCode, reason, ts, ts, chatId);
    count += extra.changes;
    return count;
  }

  dismissFinding(chatId: string, turnId: string, reviewId: string, findingId: string, dismissed = true): ChatReviewRecord {
    const row = this.db
      .prepare<[string, string, string], ReviewRow>(
        'SELECT * FROM chat_reviews WHERE id = ? AND chat_id = ? AND turn_id = ?',
      )
      .get(reviewId, chatId, turnId);
    if (!row) throw new ChatReviewError('Review not found for this chat and turn.', 404);
    let list: Omit<ChatReviewFinding, 'excerpt' | 'highlightLine' | 'excerptExpired'>[];
    try {
      list = JSON.parse(row.findings);
    } catch {
      throw new ChatReviewError('Review findings are unreadable.', 500);
    }
    const target = list.find(f => f.id === findingId);
    if (!target) throw new ChatReviewError('Finding not found.', 404);
    target.dismissed = Boolean(dismissed);
    const ts = now();
    this.db.prepare('UPDATE chat_reviews SET findings = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(list), ts, reviewId);
    const updated = this.db.prepare<[string], ReviewRow>('SELECT * FROM chat_reviews WHERE id = ?').get(reviewId)!;
    return this.hydrateRow(updated);
  }

  deleteForChat(chatId: string): void {
    this.cancelOutstandingForChat(chatId, 'cancelled', 'Chat deleted.');
    for (const [key, entry] of this.excerpts) {
      if (entry.chatId === chatId) this.excerpts.delete(key);
    }
    this.db.prepare('DELETE FROM chat_reviews WHERE chat_id = ?').run(chatId);
    this.db.prepare('DELETE FROM chat_review_preferences WHERE chat_id = ?').run(chatId);
  }

  /** On daemon restart, mark unfinished jobs interrupted without replaying them. */
  recover(): number {
    const ts = now();
    const res = this.db.prepare(`
      UPDATE chat_reviews
      SET status = 'failed',
          reason_code = 'interrupted_restart',
          reason = 'Review was interrupted when AgentVan restarted.',
          updated_at = ?,
          completed_at = ?
      WHERE status IN ('queued', 'running')
    `).run(ts, ts);
    return res.changes;
  }

  /** Wait until all currently queued and running reviews finish (useful in tests). */
  async drain(): Promise<void> {
    while (this.activeControllers.size > 0 || this.queue.length > 0) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }

  close(): void {
    this.closed = true;
    this.queue.length = 0;
    for (const selection of this.pendingTurns.values()) selection.capture.abort();
    this.pendingTurns.clear();
    for (const active of this.activeControllers.values()) {
      active.controller.abort();
    }
    this.activeControllers.clear();
    clearTimeout(this.excerptTimer);
    this.excerpts.clear();
  }
}
