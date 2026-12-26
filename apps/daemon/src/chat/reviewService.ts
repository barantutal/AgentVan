import { randomUUID } from 'node:crypto';
import {
  MODEL_CHOICES,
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
import type { DB } from '../db.ts';
import type { ChatReviewHooks, ChatReviewTurnLaunch } from './service.ts';
import type { FrozenReviewEvidence, ReviewEvidenceResult } from './reviewEvidence.ts';
import {
  DEFAULT_REVIEW_MODEL,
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
  updated_at: string;
}

interface PendingTurnSelection {
  capture: AbortController;
  chatId: string;
  turnId: string;
  reviewer: ChatAgent;
  model: string;
  isOneTurn: boolean;
}

interface QueuedJob {
  jobId: string;
  chatId: string;
  turnId: string;
  reviewer: ChatAgent;
  model: string;
  isOneTurn: boolean;
  evidence: FrozenReviewEvidence;
}

interface ExcerptEntry {
  chatId: string;
  reviewId: string;
  excerpt: string;
  highlightLine: number;
  expiresAt: number;
}

const now = () => new Date().toISOString();

function isValidClaudeModel(model: string): boolean {
  if (model === '') return true;
  return MODEL_CHOICES.some(m => m.value === model) || /^claude-[a-zA-Z0-9._\-\[\]]{1,92}$/.test(model);
}

function classifyRunnerError(err: unknown, timedOut: boolean): { reasonCode: ChatReviewReasonCode; reason: string } {
  if (timedOut) {
    return { reasonCode: 'timeout', reason: 'Claude review timed out after 90 seconds.' };
  }
  const msg = err instanceof Error ? err.message : '';
  if (/timed?\s*out/i.test(msg)) {
    return { reasonCode: 'timeout', reason: 'Claude review timed out.' };
  }
  if (/quota|usage limit|rate limit|credit|billing|429|overloaded/i.test(msg)) {
    return { reasonCode: 'quota_or_error', reason: 'Claude review could not complete because of a quota or rate limit. Codex remains available.' };
  }
  if (/auth|sign\s*in|login|unauthorized|401|not found|ENOENT|unavailable/i.test(msg)) {
    return { reasonCode: 'reviewer_unavailable', reason: 'Claude Code is unavailable or not signed in. Codex remains available.' };
  }
  return { reasonCode: 'quota_or_error', reason: 'Claude review could not complete. Codex remains available.' };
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

  constructor(
    private readonly db: DB,
    private readonly runner: ChatReviewerRunner,
    opts: ChatReviewServiceOptions = {},
  ) {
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

  private chatAgent(chatId: string): ChatAgent | undefined {
    const raw = this.db.prepare<[string], string>('SELECT summary FROM chats WHERE id = ?').pluck().get(chatId);
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as Partial<ChatSummary>;
      return parsed.agent ?? 'claude-code';
    } catch {
      return undefined;
    }
  }

  getConfig() {
    return {
      reviewer: this.runner.reviewer,
      available: this.runner.available,
      ...(this.runner.unavailableReason ? { unavailableReason: this.runner.unavailableReason } : {}),
      defaultModel: this.runner.defaultModel,
    };
  }

  getPreference(chatId: string): ChatReviewPreference {
    const row = this.db
      .prepare<[string], PrefRow>('SELECT chat_id, mode, reviewer, model, updated_at FROM chat_review_preferences WHERE chat_id = ?')
      .get(chatId);
    if (!row) {
      return {
        chatId,
        mode: 'off',
        reviewer: this.runner.reviewer,
        model: this.runner.defaultModel,
      };
    }
    return {
      chatId: row.chat_id,
      mode: row.mode === 'auto' ? 'auto' : 'off',
      reviewer: row.reviewer as ChatAgent,
      model: row.model || this.runner.defaultModel,
      updatedAt: row.updated_at,
    };
  }

  setPreference(chatId: string, opts: { mode: ChatReviewPreferenceMode; model?: string; reviewer?: ChatAgent }): ChatReviewPreference {
    const agent = this.chatAgent(chatId);
    if (!agent) throw new ChatReviewError('Unknown chat.', 404);
    if (agent !== 'codex') {
      throw new ChatReviewError('Second opinion review is currently supported only in Codex Chat.', 400);
    }
    if (opts.mode !== 'off' && opts.mode !== 'auto') {
      throw new ChatReviewError('Invalid review mode.', 400);
    }
    if (opts.reviewer !== undefined && opts.reviewer !== this.runner.reviewer) {
      throw new ChatReviewError('Unsupported reviewer agent.', 400);
    }
    const existing = this.getPreference(chatId);
    const model = opts.model !== undefined ? opts.model.trim() : existing.model;
    if (model && !isValidClaudeModel(model)) {
      throw new ChatReviewError('Invalid Claude review model.', 400);
    }
    const resolvedModel = model || this.runner.defaultModel;
    const updatedAt = now();
    this.db.prepare(`
      INSERT INTO chat_review_preferences (chat_id, mode, reviewer, model, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        mode = excluded.mode,
        reviewer = excluded.reviewer,
        model = excluded.model,
        updated_at = excluded.updated_at
    `).run(chatId, opts.mode, this.runner.reviewer, resolvedModel, updatedAt);

    if (opts.mode === 'off') {
      this.cancelOutstandingForChat(chatId, 'revoked', 'Review was turned off for this chat.');
    }

    return {
      chatId,
      mode: opts.mode,
      reviewer: this.runner.reviewer,
      model: resolvedModel,
      updatedAt,
    };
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
      id: row.id,
      chatId: row.chat_id,
      turnId: row.turn_id,
      reviewer: row.reviewer as ChatAgent,
      model: row.model,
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
    return {
      preference: this.getPreference(chatId),
      reviews: rows.map(r => this.hydrateRow(r)),
      available: this.runner.available,
      ...(this.runner.unavailableReason ? { unavailableReason: this.runner.unavailableReason } : {}),
      defaultModel: this.runner.defaultModel,
    };
  }

  /** Called by ChatService when launching a turn. */
  prepareTurn(launch: ChatReviewTurnLaunch): { enabled: boolean; signal: AbortSignal } | null {
    if (this.closed) return null;
    if (!launch.isLocalDirectSend) return null;
    if (launch.chat.agent !== 'codex') return null;

    // Never inherit consent on fork or handoff unless the user explicitly passed a local review choice.
    const pref = launch.action === 'create'
      ? { mode: 'off' as const, reviewer: this.runner.reviewer, model: this.runner.defaultModel }
      : this.getPreference(launch.chat.id);

    let enabled = false;
    let isOneTurn = false;
    let model = pref.model || this.runner.defaultModel;

    if (launch.intent) {
      enabled = true;
      isOneTurn = launch.intent.mode === 'next-turn';
      if (launch.intent.model?.trim()) model = launch.intent.model.trim();
      if (launch.intent.mode === 'auto') {
        const updatedAt = now();
        // On create, the chat row isn't inserted until publish('working'), so defer pref persistence until after chat exists
        // or store for existing chat now. We handle create persistence cleanly in beforePublishSuccess / via pendingTurns.
        if (launch.action === 'send' && this.chatExists(launch.chat.id)) {
          this.db.prepare(`
            INSERT INTO chat_review_preferences (chat_id, mode, reviewer, model, updated_at)
            VALUES (?, 'auto', ?, ?, ?)
            ON CONFLICT(chat_id) DO UPDATE SET mode = 'auto', reviewer = excluded.reviewer, model = excluded.model, updated_at = excluded.updated_at
          `).run(launch.chat.id, this.runner.reviewer, model, updatedAt);
        }
      }
    } else if (pref.mode === 'auto') {
      enabled = true;
      isOneTurn = false;
    }

    if (!enabled) return null;

    const capture = new AbortController();
    this.pendingTurns.set(this.turnKey(launch.chat.id, launch.turnId), {
      capture,
      chatId: launch.chat.id,
      turnId: launch.turnId,
      reviewer: this.runner.reviewer,
      model,
      isOneTurn,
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
    const existing = this.db
      .prepare<[string], PrefRow>('SELECT * FROM chat_review_preferences WHERE chat_id = ?')
      .get(selection.chatId);
    if (!existing) {
      this.db.prepare(`
        INSERT OR IGNORE INTO chat_review_preferences (chat_id, mode, reviewer, model, updated_at)
        VALUES (?, 'auto', ?, ?, ?)
      `).run(selection.chatId, selection.reviewer, selection.model, now());
    }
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
      if (latestPref.mode === 'off') {
        return undefined;
      }
      selection.model = latestPref.model || selection.model;
    }

    // Empty turn with no applied patches: skip silently without creating noise.
    if (!result.ok && result.reasonCode === 'no_patches') {
      return undefined;
    }

    const timestamp = now();
    const id = randomUUID();

    if (!result.ok) {
      this.db.prepare(`
        INSERT OR IGNORE INTO chat_reviews (
          id, chat_id, turn_id, reviewer, model, status, reason_code, reason,
          file_count, patch_count, findings, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, 'skipped', ?, ?, 0, 0, '[]', ?, ?, ?)
      `).run(id, chat.id, turnId, selection.reviewer, selection.model, result.reasonCode, result.reason, timestamp, timestamp, timestamp);
      return undefined;
    }

    const { evidence } = result;
    if (!this.runner.available) {
      this.db.prepare(`
        INSERT OR IGNORE INTO chat_reviews (
          id, chat_id, turn_id, reviewer, model, status, reason_code, reason,
          input_digest, file_count, patch_count, findings, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, 'failed', 'reviewer_unavailable', ?, ?, ?, ?, '[]', ?, ?, ?)
      `).run(
        id,
        chat.id,
        turnId,
        selection.reviewer,
        selection.model,
        this.runner.unavailableReason ?? 'Claude Code is unavailable.',
        evidence.digest,
        evidence.fileCount,
        evidence.patchCount,
        timestamp,
        timestamp,
        timestamp,
      );
      return undefined;
    }

    // Bound total pending queue to REVIEW_MAX_QUEUED.
    if (this.activeControllers.size >= REVIEW_MAX_CONCURRENT && this.queue.length >= this.maxQueued) {
      this.db.prepare(`
        INSERT OR IGNORE INTO chat_reviews (
          id, chat_id, turn_id, reviewer, model, status, reason_code, reason,
          input_digest, file_count, patch_count, findings, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, 'skipped', 'queue_full', ?, ?, ?, ?, '[]', ?, ?, ?)
      `).run(
        id,
        chat.id,
        turnId,
        selection.reviewer,
        selection.model,
        'Skipped review because the review queue is full.',
        evidence.digest,
        evidence.fileCount,
        evidence.patchCount,
        timestamp,
        timestamp,
        timestamp,
      );
      return undefined;
    }

    const inserted = this.db.prepare(`
      INSERT OR IGNORE INTO chat_reviews (
        id, chat_id, turn_id, reviewer, model, status, input_digest,
        file_count, patch_count, findings, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, '[]', ?, ?)
    `).run(
      id,
      chat.id,
      turnId,
      selection.reviewer,
      selection.model,
      evidence.digest,
      evidence.fileCount,
      evidence.patchCount,
      timestamp,
      timestamp,
    );

    if (inserted.changes === 0) {
      // Unique (chat_id, turn_id, reviewer) already exists: never start a second call.
      return undefined;
    }

    this.queue.push({
      jobId: id,
      chatId: chat.id,
      turnId,
      reviewer: selection.reviewer,
      model: selection.model,
      isOneTurn: selection.isOneTurn,
      evidence,
    });
    return id;
  }

  /** Dispatches the reserved job AFTER turn publication, without awaiting inference. */
  afterPublishSuccess(jobId: string, _evidence: FrozenReviewEvidence): void {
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
      if (pref.mode === 'off') {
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
    }, this.timeoutMs);
    timer.unref?.();

    void this.executeJob(job, active, timer);
  }

  private async executeJob(
    job: QueuedJob,
    active: { controller: AbortController; chatId: string; timedOut: boolean },
    timer: NodeJS.Timeout,
  ): Promise<void> {
    const startedMs = this.nowMs();
    try {
      const result = await this.runner.run({
        evidence: job.evidence,
        model: job.model,
        signal: active.controller.signal,
      });
      clearTimeout(timer);
      const elapsedMs = Math.max(0, result.durationMs || (this.nowMs() - startedMs));

      // Ignore late results if cancelled or no longer running.
      if (this.closed || active.controller.signal.aborted) {
        if (active.timedOut) {
          this.markTerminal(job.jobId, 'failed', {
            reasonCode: 'timeout',
            reason: 'Claude review timed out after 90 seconds.',
            durationMs: elapsedMs,
          });
        }
        return;
      }

      const validated = validateReviewOutput(result.rawOutput, job.evidence);
      if (!validated.ok) {
        this.markTerminal(job.jobId, 'failed', {
          reasonCode: validated.reasonCode,
          reason: validated.reason,
          durationMs: elapsedMs,
          costUsd: result.costUsd,
          model: result.model,
        });
        return;
      }

      const storedFindings = validated.findings.map(v => v.finding);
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
        result.model || job.model,
        elapsedMs,
        result.costUsd,
        JSON.stringify(storedFindings),
        completedAt,
        completedAt,
        job.jobId,
      );

      if (updated.changes > 0) {
        for (const item of validated.findings) {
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
