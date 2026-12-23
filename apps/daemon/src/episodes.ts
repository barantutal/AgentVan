import type {
  EpisodeContent,
  EpisodeDTO,
  EpisodeInfoDTO,
  EpisodeResponse,
  EpisodeState,
  TranscriptItem,
} from '@agentvan/shared';
import type { AgentAdapter } from './adapters/types.ts';
import type { SummaryConfig } from './config.ts';
import type { DB } from './db.ts';
import { type MemoryStore, slugify } from './memory-store.ts';
import type { SearchIndex } from './search.ts';
import { type Store, toSessionDTO } from './store.ts';
import type { Extractor } from './extractor.ts';
import { extractConversationTurns } from './review-evidence.ts';
import {
  buildChunks,
  buildPrompt,
  type LlmRunner,
  normalizeContent,
  SUMMARY_SCHEMA,
  SYSTEM_PROMPT,
} from './summarizer.ts';
import { nowIso } from './util.ts';

const MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = 10 * 60 * 1000;
/** How long to wait after a session ends for the transcript to be written to disk and indexed */
const SETTLE_MS = 8_000;

interface Row {
  session_id: string;
  project: string | null;
  name: string | null;
  path: string | null;
  status: 'ready' | 'failed';
  error: string | null;
  attempts: number;
  content: string | null;
  summarized_through: string | null;
  summarized_messages: number;
  chunks: number;
  truncated: number;
  masked_secrets: number;
  model: string | null;
  cost_usd: number | null;
  created_at: string;
  updated_at: string;
}

const parseContent = (text: string | null): EpisodeContent | null => {
  if (!text) return null;
  try {
    return JSON.parse(text) as EpisodeContent;
  } catch {
    return null;
  }
};

interface ModelChoice {
  model: string;
  effort?: string;
}

const isConversational = (item: TranscriptItem) => item.kind === 'user' || item.kind === 'assistant';

/**
 * Session summaries (episodes). Decisions: docs/02-memory-format.md M5 and
 * docs/04-session-summary.md.
 *
 * - Summaries are written automatically without review; they are not injected into sessions.
 * - History is not scanned automatically: only sessions with activity after the feature
 *   was enabled are summarized. Older ones must be requested by hand.
 * - Calls run one at a time; only one summarization runs at once.
 */
export class EpisodeService {
  private readonly queue: string[] = [];
  private readonly queued = new Set<string>();
  /** Model and effort for queued manual requests; if absent, the configured model is used */
  private readonly models = new Map<string, ModelChoice>();
  /** Model of the running summary */
  private runningModel: string | null = null;
  private readonly timers = new Set<NodeJS.Timeout>();
  private running: string | null = null;
  private abort: AbortController | null = null;
  private stopped = false;
  private readonly since: string;

  private readonly getConfig: () => SummaryConfig;

  constructor(
    private readonly db: DB,
    private readonly store: Store,
    private readonly search: SearchIndex,
    private readonly adapters: Map<string, AgentAdapter>,
    private readonly memory: MemoryStore,
    private readonly summarizer: LlmRunner | null,
    config: SummaryConfig | (() => SummaryConfig),
    /** If given, memory proposals are extracted after every successful summary */
    private readonly extractor: Extractor | null = null,
    /** Dynamic gate for automatic proposal extraction after each summary */
    private readonly extractEnabled: () => boolean = () => true,
  ) {
    this.getConfig = typeof config === 'function' ? config : () => config;
    const existing = db.prepare("SELECT value FROM meta WHERE key = 'summaries_since'").get() as
      | { value: string }
      | undefined;
    if (existing) {
      this.since = existing.value;
    } else {
      this.since = nowIso();
      db.prepare("INSERT INTO meta (key, value) VALUES ('summaries_since', ?)").run(this.since);
    }
  }

  get enabled(): boolean {
    return this.summarizer !== null && this.summarizer.available !== false;
  }

  // --- reading ---

  private row(sessionId: string): Row | null {
    return (this.db.prepare('SELECT * FROM episodes WHERE session_id = ?').get(sessionId) as Row | undefined) ?? null;
  }

  private stateOf(sessionId: string, row: Row | null): EpisodeState | null {
    if (this.running === sessionId) return 'running';
    if (this.queued.has(sessionId)) return 'queued';
    return row ? row.status : null;
  }

  private info(sessionId: string, row: Row | null): EpisodeInfoDTO | null {
    const state = this.stateOf(sessionId, row);
    if (!state) return null;
    const content = parseContent(row?.content ?? null);
    return {
      sessionId,
      state,
      title: content?.title ?? null,
      updatedAt: row?.updated_at ?? null,
      error: state === 'failed' ? (row?.error ?? null) : null,
      stale: Boolean(row && content && this.search.counts(sessionId).conversational > row.summarized_messages),
    };
  }

  list(): EpisodeInfoDTO[] {
    const rows = this.db.prepare('SELECT * FROM episodes').all() as Row[];
    const out: EpisodeInfoDTO[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      seen.add(row.session_id);
      const info = this.info(row.session_id, row);
      if (info) out.push(info);
    }
    // Sessions with no row yet that are queued or running
    for (const id of [...this.queued, ...(this.running ? [this.running] : [])]) {
      if (seen.has(id)) continue;
      const info = this.info(id, null);
      if (info) out.push(info);
    }
    return out;
  }

  get(sessionId: string): EpisodeResponse {
    const row = this.row(sessionId);
    const info = this.info(sessionId, row);
    const eligibility = this.eligibility(sessionId, 1);
    const episode: EpisodeDTO | null = info
      ? {
          ...info,
          content: parseContent(row?.content ?? null),
          path: row?.path ?? null,
          project: row?.project ?? null,
          model: row?.model ?? null,
          costUsd: row?.cost_usd ?? null,
          chunks: row?.chunks ?? 0,
          truncated: row?.truncated === 1,
          maskedSecrets: row?.masked_secrets ?? 0,
        }
      : null;
    return { episode, enabled: this.enabled, eligible: eligibility === null, reason: eligibility };
  }

  /** Returns why the session cannot be summarized, or null if it can. */
  private eligibility(sessionId: string, minUserMessages: number): string | null {
    if (!this.enabled) {
      return 'Summaries are off: no supported coding agent CLI (claude, codex, gemini, or agy) is installed for the selected summarizer.';
    }
    const session = this.store.getSession(sessionId);
    if (!session) return 'Session not found.';
    if (!session.transcriptPath) return 'This session has no transcript.';
    if (!this.adapters.has(session.agentKind)) return 'No adapter for this agent.';
    if (this.search.counts(sessionId).user < minUserMessages) {
      return minUserMessages <= 1 ? 'The session has no messages to summarize.' : 'The session is too short to summarize.';
    }
    return null;
  }

  // --- triggers ---

  /**
   * The user requested it from the panel. If `model` is given ("Summarize and start a new
   * session"), the summary is written with that model (and effort, if given); an existing
   * summary from another model is rewritten from scratch.
   */
  request(sessionId: string, model?: string, effort?: string): { ok: boolean; reason: string | null } {
    const reason = this.eligibility(sessionId, 1);
    if (reason) return { ok: false, reason };
    const runningSame = this.running === sessionId && this.runningModel === model;
    if (model && !runningSame) this.models.set(sessionId, { model, effort });
    // If the same session is being summarized with another model, this request runs separately afterwards.
    const rerun = Boolean(model && this.running === sessionId && !runningSame);
    this.enqueue(sessionId, rerun);
    return { ok: true, reason: null };
  }

  /** Session ended: wait for the transcript to settle, then consider summarizing. */
  onSessionEnded(sessionId: string): void {
    if (!this.getConfig().auto || !this.enabled || this.stopped) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.consider(sessionId);
    }, SETTLE_MS + 1_000);
    timer.unref();
    this.timers.add(timer);
  }

  /** Periodic sweep: sessions that ended or have been idle for a while. */
  sweep(): void {
    if (!this.getConfig().auto || !this.enabled || this.stopped) return;
    for (const row of this.store.listSessions()) this.consider(row.id);
  }

  private consider(sessionId: string): void {
    if (this.queued.has(sessionId) || this.running === sessionId) return;
    const cfg = this.getConfig();
    if (!cfg.auto) return;
    const session = this.store.getSession(sessionId);
    if (!session) return;
    const dto = toSessionDTO(session);

    // History is not scanned automatically.
    const last = dto.lastActivityAt ?? '';
    if (last < this.since) return;

    const idleMs = Date.now() - Date.parse(last);
    const ended = dto.status === 'ended';
    if (ended ? idleMs < SETTLE_MS : idleMs < cfg.idleMinutes * 60_000) return;
    if (dto.status === 'working' || dto.status === 'starting') return;

    if (this.eligibility(sessionId, cfg.minUserMessages)) return;

    const episode = this.row(sessionId);
    if (episode) {
      const fresh = this.search.counts(sessionId).conversational <= episode.summarized_messages;
      if (episode.status === 'ready' && fresh) return;
      if (episode.status === 'failed') {
        if (episode.attempts >= MAX_ATTEMPTS) return;
        if (Date.now() - Date.parse(episode.updated_at) < RETRY_BACKOFF_MS * episode.attempts) return;
      }
    }
    this.enqueue(sessionId);
  }

  // --- queue ---

  private publish(sessionId: string): void {
    const info = this.info(sessionId, this.row(sessionId));
    if (info) this.store.emit('change', { type: 'episode', episode: info });
  }

  private enqueue(sessionId: string, afterRunning = false): void {
    if (this.stopped || this.queued.has(sessionId) || (this.running === sessionId && !afterRunning)) return;
    this.queued.add(sessionId);
    this.queue.push(sessionId);
    this.publish(sessionId);
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    for (;;) {
      const sessionId = this.queue.shift();
      if (!sessionId || this.stopped) break;
      this.queued.delete(sessionId);
      const model = this.models.get(sessionId) ?? null;
      this.models.delete(sessionId);
      this.running = sessionId;
      this.runningModel = model?.model ?? this.summarizer?.model ?? null;
      this.publish(sessionId);
      try {
        await this.summarize(sessionId, model);
      } catch (err) {
        this.recordFailure(sessionId, err instanceof Error ? err.message : String(err));
      } finally {
        this.running = null;
        this.runningModel = null;
        this.abort = null;
        this.publish(sessionId);
      }
    }
  }

  /** Waits until pending work is done (for tests). */
  async idle(): Promise<void> {
    while (this.running || this.queue.length) await new Promise((r) => setTimeout(r, 20));
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.abort?.abort();
  }

  // --- summarization ---

  private recordFailure(sessionId: string, error: string): void {
    const at = nowIso();
    // A previous successful summary keeps its content; only status and error are updated.
    this.db
      .prepare(
        `INSERT INTO episodes (session_id, status, error, attempts, created_at, updated_at)
         VALUES (?, 'failed', ?, 1, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           status = 'failed', error = excluded.error, attempts = attempts + 1, updated_at = excluded.updated_at`,
      )
      .run(sessionId, error.slice(0, 500), at, at);
    console.error(`[episodes] ${sessionId.slice(0, 8)} summarization failed: ${error}`);
  }

  /** `requested`: manually chosen model and effort; null means the configured model. */
  private async summarize(sessionId: string, requested: ModelChoice | null): Promise<void> {
    const summarizer = this.summarizer;
    const session = this.store.getSession(sessionId);
    const adapter = session ? this.adapters.get(session.agentKind) : undefined;
    if (!summarizer || !session?.transcriptPath || !adapter) throw new Error('Session cannot be summarized.');
    const dto = toSessionDTO(session);
    const model = requested?.model ?? summarizer.model;

    const indexedAtStart = this.search.counts(sessionId).conversational;
    const { items } = await adapter.readItems(session.transcriptPath, { limit: 1_000_000 });

    // If there is a previous summary, only what follows it is read and the summary is updated.
    const existing = this.row(sessionId);
    // A summary written by another model is not extended; the chosen model reads the whole session.
    const sameModel = !requested || existing?.model === requested.model;
    let previous = sameModel ? parseContent(existing?.content ?? null) : null;
    let fresh = items;
    if (previous && existing?.summarized_through) {
      const at = items.findIndex((item) => item.id === existing.summarized_through);
      if (at === -1) previous = null; // transcript was rewritten; summarize from scratch
      else fresh = items.slice(at + 1);
    } else {
      previous = null;
    }

    if (!fresh.some(isConversational)) {
      if (existing && previous) {
        // No new messages; only sync the counter so the summary does not look stale.
        this.db
          .prepare("UPDATE episodes SET summarized_messages = ?, status = 'ready', error = NULL WHERE session_id = ?")
          .run(Math.max(indexedAtStart, existing.summarized_messages), sessionId);
        return;
      }
      throw new Error('The session has no messages to summarize.');
    }

    const built = buildChunks(fresh);
    this.abort = new AbortController();
    let content = previous;
    let cost = 0;
    let maskedOut = 0;
    let actualModel = model;
    for (const [index, chunk] of built.chunks.entries()) {
      const prompt = buildPrompt(chunk.text, content, { index, total: built.chunks.length });
      const result = await summarizer.run({
        system: SYSTEM_PROMPT,
        schema: SUMMARY_SCHEMA,
        prompt,
        model,
        effort: requested?.effort,
        signal: this.abort.signal,
      });
      const normalized = normalizeContent(result.content);
      if (!normalized) throw new Error('The model did not return a valid summary.');
      content = normalized.content;
      maskedOut += normalized.maskedSecrets;
      cost += result.costUsd ?? 0;
      if (result.model) actualModel = result.model;
    }
    const last = built.chunks.at(-1);
    if (!content || !last) throw new Error('No summary was produced.');

    // If the chunk limit was hit, the rest continues from there in the next run.
    const through = items.findIndex((item) => item.id === last.lastItemId);
    const summarizedInFile = items.slice(0, through + 1).filter(isConversational).length;
    const summarizedMessages = built.truncated ? summarizedInFile : Math.max(indexedAtStart, summarizedInFile);

    const project = dto.cwd ? await this.memory.resolveProject(dto.cwd) : 'other';
    const date = (dto.startedAt ?? nowIso()).slice(0, 10);
    const name = existing?.name ?? `${date}-${sessionId.slice(0, 8)}-${slugify(content.title)}`;
    const at = nowIso();
    const path = await this.memory.writeEpisode(
      existing?.project ?? project,
      {
        name,
        agent: session.agentKind,
        sessionId,
        startedAt: dto.startedAt,
        endedAt: dto.endedAt ?? dto.lastActivityAt,
        turns: items.filter((item) => item.kind === 'user').length,
        costUsd: dto.costUsd,
        models: dto.model ? [dto.model] : [],
        summarizedThrough: last.lastItemId,
        summarizer: actualModel,
        updated: at,
        truncated: built.truncated,
      },
      content,
    );

    this.db
      .prepare(
        `INSERT INTO episodes (session_id, project, name, path, status, error, attempts, content, summarized_through,
                               summarized_messages, chunks, truncated, masked_secrets, model, cost_usd, created_at, updated_at)
         VALUES (@session_id, @project, @name, @path, 'ready', NULL, 0, @content, @through,
                 @messages, @chunks, @truncated, @masked, @model, @cost, @at, @at)
         ON CONFLICT(session_id) DO UPDATE SET
           project = excluded.project, name = excluded.name, path = excluded.path, status = 'ready', error = NULL,
           attempts = 0, content = excluded.content, summarized_through = excluded.summarized_through,
           summarized_messages = excluded.summarized_messages, chunks = episodes.chunks + excluded.chunks,
           truncated = excluded.truncated, masked_secrets = episodes.masked_secrets + excluded.masked_secrets,
           model = excluded.model, cost_usd = COALESCE(episodes.cost_usd, 0) + excluded.cost_usd,
           updated_at = excluded.updated_at`,
      )
      .run({
        session_id: sessionId,
        project: existing?.project ?? project,
        name,
        path,
        content: JSON.stringify(content),
        through: last.lastItemId,
        messages: summarizedMessages,
        chunks: built.chunks.length,
        truncated: built.truncated ? 1 : 0,
        masked: built.maskedSecrets + maskedOut,
        model: actualModel,
        cost,
        at,
      });

    // Once the summary is complete, extract memory proposals from the part read in this run.
    // An extraction failure does not fail the summary.
    if (this.extractor && this.extractEnabled() && !built.truncated) {
      try {
        await this.extractor.extract({
          sessionId,
          agentKind: session.agentKind,
          project: dto.cwd ? (existing?.project ?? project) : null,
          episode: content,
          userMessages: fresh.flatMap((item) => (item.kind === 'user' ? [item.text] : [])),
          conversationTurns: extractConversationTurns(fresh, sessionId),
          signal: this.abort.signal,
        });
      } catch (err) {
        console.error(`[extractor] ${sessionId.slice(0, 8)}:`, err instanceof Error ? err.message : err);
      }
    }

    // If it stopped short at the chunk limit, continue right away.
    if (built.truncated && !this.stopped) {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        // The continuation uses the same model and effort.
        if (requested && !this.models.has(sessionId)) this.models.set(sessionId, requested);
        this.enqueue(sessionId);
      }, 0);
      this.timers.add(timer);
    }
  }
}
