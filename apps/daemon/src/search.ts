import {
  type ChatSearchSnippet,
  type ChatTurn,
  fold,
  matchRanges,
  PHONE_PAGE_SIZE,
  type PhoneMessage,
  type SearchResponse,
  type SearchSessionHit,
  type SearchSnippet,
  type SearchSummaryHit,
  searchTerms,
  type TranscriptItem,
} from '@agentvan/shared';
import type { DB } from './db.ts';

/** The trigram index can't search terms shorter than three characters. */
const MIN_TERM = 3;
const ROW_LIMIT = 500;
const SESSION_LIMIT = 40;
const SNIPPETS_PER_SESSION = 3;
const SNIPPET_RADIUS = 70;

export interface ConversationTurn {
  user: string;
  assistant?: string;
  sessionId?: string;
}

interface Row {
  session_id: string;
  item_id: string;
  kind: 'user' | 'assistant' | 'tool';
  at: string | null;
  text: string;
}

interface ChatMessageRow {
  chat_id: string;
  turn_id: string;
  item_id: string;
  kind: 'user' | 'assistant' | 'tool';
  at: string | null;
  text: string;
}

export interface ChatMessageSearchResult {
  byChat: Map<string, { hits: number; snippets: ChatSearchSnippet[] }>;
  totalHits: number;
  truncated: boolean;
  tooShort: boolean;
}

const itemText = (item: TranscriptItem): string | null => {
  switch (item.kind) {
    case 'user':
    case 'assistant':
      return item.text;
    case 'tool':
      return item.summary ? `${item.name}: ${item.summary}` : item.name;
    case 'marker':
      return null;
  }
};

/** Read the displayable tail without reopening a growing rollout on each context refresh. */
export function indexedTranscript(db: DB, sessionId: string, limit: number): TranscriptItem[] {
  const rows = db.prepare<[string, number], Row>(
    'SELECT * FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT ?',
  ).all(sessionId, limit);
  return rows.reverse().map(({ item_id: id, at, kind, text }) => {
    if (kind !== 'tool') return { id, at, kind, text };
    const split = text.indexOf(': ');
    return { id, at, kind, name: split < 0 ? text : text.slice(0, split), summary: split < 0 ? '' : text.slice(split + 2) };
  });
}

/** Cuts a short excerpt around the match. Positions are relative to the excerpt. */
export function makeSnippet(text: string, terms: string[], radius = SNIPPET_RADIUS): Omit<SearchSnippet, 'itemId' | 'kind' | 'at'> {
  const all = matchRanges(text, terms);
  const first = all[0];
  const center = first ? first[0] : 0;
  const start = Math.max(0, center - radius);
  const end = Math.min(text.length, (first ? first[1] : 0) + radius);
  const ranges = all
    .filter(([a, b]) => b > start && a < end)
    .map(([a, b]): [number, number] => [Math.max(a, start) - start, Math.min(b, end) - start]);
  return {
    // Line breaks become single spaces; the length doesn't change, so positions stay valid.
    text: text.slice(start, end).replace(/\s/g, ' '),
    ranges,
    leading: start > 0,
    trailing: end < text.length,
  };
}

/** Full-text index of transcripts and structured chats. Design: docs/03-injection.md, J9. */
export class SearchIndex {
  private readonly insertMessage;
  private readonly insertFts;
  private readonly insertChatMessage;
  private readonly insertChatFts;

  constructor(private readonly db: DB) {
    this.insertMessage = db.prepare(
      'INSERT OR IGNORE INTO messages (session_id, item_id, kind, at, text) VALUES (?, ?, ?, ?, ?)',
    );
    this.insertFts = db.prepare('INSERT INTO messages_fts (rowid, folded) VALUES (?, ?)');
    this.insertChatMessage = db.prepare(
      'INSERT OR IGNORE INTO chat_messages (chat_id, turn_id, item_id, kind, at, text) VALUES (?, ?, ?, ?, ?, ?)',
    );
    this.insertChatFts = db.prepare('INSERT INTO chat_messages_fts (rowid, folded) VALUES (?, ?)');
  }

  /** Replaces the indexed items of a single structured chat turn. */
  upsertChatTurn(chatId: string, turn: Pick<ChatTurn, 'id' | 'items'>): number {
    let added = 0;
    this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM chat_messages_fts WHERE rowid IN (SELECT id FROM chat_messages WHERE chat_id = ? AND turn_id = ?)')
        .run(chatId, turn.id);
      this.db.prepare('DELETE FROM chat_messages WHERE chat_id = ? AND turn_id = ?').run(chatId, turn.id);
      for (const item of turn.items ?? []) {
        const text = itemText(item);
        if (!text || !text.trim()) continue;
        const result = this.insertChatMessage.run(chatId, turn.id, item.id, item.kind, item.at, text);
        if (result.changes === 1) {
          this.insertChatFts.run(result.lastInsertRowid, fold(text));
          added += 1;
        }
      }
    })();
    return added;
  }

  /** Removes all indexed messages for a chat. */
  removeChat(chatId: string): void {
    this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM chat_messages_fts WHERE rowid IN (SELECT id FROM chat_messages WHERE chat_id = ?)')
        .run(chatId);
      this.db.prepare('DELETE FROM chat_messages WHERE chat_id = ?').run(chatId);
    })();
  }

  /**
   * Backfills `chat_messages` / `chat_messages_fts` from existing `chat_turns` rows.
   * Safe to call on every startup; skips work once completed unless `force` is set.
   */
  backfillChats(force = false): number {
    const version = '1';
    if (!force) {
      const existing = this.db.prepare("SELECT value FROM meta WHERE key = 'chat_fts_version'").get() as
        | { value: string }
        | undefined;
      if (existing?.value === version) return 0;
    }
    const rows = this.db
      .prepare<[], { chat_id: string; id: string; data: string }>('SELECT chat_id, id, data FROM chat_turns ORDER BY rowid')
      .all();
    let indexed = 0;
    this.db.transaction(() => {
      for (const row of rows) {
        try {
          const turn = JSON.parse(row.data) as ChatTurn;
          indexed += this.upsertChatTurn(row.chat_id, { id: turn.id ?? row.id, items: turn.items ?? [] });
        } catch {
          // Ignore malformed turn JSON.
        }
      }
      this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('chat_fts_version', ?)").run(version);
    })();
    return indexed;
  }

  chatMessageCount(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM chat_messages').get() as { n: number }).n;
  }

  /** Adds a session's new items. The same item is never added twice. */
  add(sessionId: string, items: TranscriptItem[]): number {
    if (items.length === 0) return 0;
    let added = 0;
    this.db.transaction(() => {
      for (const item of items) {
        const text = itemText(item);
        if (!text) continue;
        const result = this.insertMessage.run(sessionId, item.id, item.kind, item.at, text);
        if (result.changes === 1) {
          this.insertFts.run(result.lastInsertRowid, fold(text));
          added += 1;
        }
      }
    })();
    return added;
  }

  /** Deletes a session's old entries when its transcript is to be re-read from the start. */
  removeSession(sessionId: string): void {
    this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE session_id = ?)')
        .run(sessionId);
      this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
    })();
  }

  /** Keyset pagination stays stable when the indexer appends messages between reads. */
  conversationPage(sessionId: string, before = Number.MAX_SAFE_INTEGER): PhoneMessage[] {
    return this.db.prepare<[string, number], Omit<PhoneMessage, 'truncated'>>(
      `SELECT id, kind, substr(text, 1, 4001) AS text FROM messages
       WHERE session_id = ? AND id < ? AND kind IN ('user', 'assistant')
       ORDER BY id DESC LIMIT ${PHONE_PAGE_SIZE}`,
    ).all(sessionId, before).reverse().map(({ id, kind, text }) => ({
      id, kind, text: text.slice(0, 4000), truncated: text.length > 4000,
    }));
  }

  /** Keep the opening request and latest user turn even outside the recent window. */
  handoffMessages(sessionId: string, limit = 40): { kind: 'user' | 'assistant'; text: string }[] {
    return this.handoffWindow(sessionId, { limit }).messages;
  }

  /**
   * Bounded retrieval for session handoff with stable chronological ordering,
   * first/latest user anchors, and explicit source coverage metadata.
   */
  handoffWindow(
    sessionId: string,
    options: { limit?: number; expectedTotal?: number | null } = {},
  ): {
    messages: { kind: 'user' | 'assistant'; text: string }[];
    totalIndexed: number;
    omittedIndexed: number;
    sourceCoverage: 'complete' | 'partial' | 'unknown';
    partialReason?: string;
  } {
    const boundedLimit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 40)));
    const messages = this.db.prepare<[string, number], { kind: 'user' | 'assistant'; text: string }>(
      `WITH conversation AS (
         SELECT id, kind FROM messages
         WHERE session_id = ? AND kind IN ('user', 'assistant')
       )
       SELECT kind, text FROM messages
       WHERE id IN (SELECT id FROM conversation ORDER BY id DESC LIMIT ?)
          OR id = (SELECT MIN(id) FROM conversation WHERE kind = 'user')
          OR id = (SELECT MAX(id) FROM conversation WHERE kind = 'user')
       ORDER BY id`,
    ).all(sessionId, boundedLimit);
    const totalIndexed = this.counts(sessionId).conversational;
    const omittedIndexed = Math.max(0, totalIndexed - messages.length);
    const expectedTotal = options.expectedTotal ?? null;
    if (expectedTotal !== null && expectedTotal > totalIndexed) {
      return {
        messages,
        totalIndexed,
        omittedIndexed,
        sourceCoverage: 'unknown',
        partialReason: 'Session transcript is only partially indexed; older messages may be missing.',
      };
    }
    if (omittedIndexed > 0) {
      return {
        messages,
        totalIndexed,
        omittedIndexed,
        sourceCoverage: 'partial',
        partialReason: `Loaded the opening request and ${messages.length} bounded messages from ${totalIndexed} indexed messages.`,
      };
    }
    return { messages, totalIndexed, omittedIndexed: 0, sourceCoverage: 'complete' };
  }

  /** Indexed message counts of a session */
  counts(sessionId: string): { user: number; conversational: number } {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(kind = 'user'), 0) AS user,
                COALESCE(SUM(kind IN ('user', 'assistant')), 0) AS conversational
           FROM messages WHERE session_id = ?`,
      )
      .get(sessionId) as { user: number; conversational: number };
    return row;
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n;
  }

  private summaries(match: string, terms: string[], short: string[], allowSessionIds?: ReadonlySet<string>, limit = SESSION_LIMIT) {
    const filters = short.map(() => 'AND instr(fold_text(episode_text(e.content)), ?) > 0').join(' ');
    const rows = this.db.prepare<unknown[], { sessionId: string; at: string; text: string }>(
      `SELECT e.session_id AS sessionId, e.updated_at AS at, episode_text(e.content) AS text
         FROM episodes_fts JOIN episodes e ON e.rowid = episodes_fts.rowid
        WHERE episodes_fts MATCH ?
          AND NOT EXISTS (SELECT 1 FROM removed_history WHERE session_id = e.session_id)
          ${filters}
        ORDER BY e.updated_at DESC, e.session_id
        LIMIT ?`,
    ).all(match, ...short, allowSessionIds ? Math.max(limit * 4, ROW_LIMIT) : limit + 1);
    const filtered = allowSessionIds ? rows.filter((r) => allowSessionIds.has(r.sessionId)) : rows;
    return {
      summaries: filtered.slice(0, limit).map(({ sessionId, at, text }): SearchSummaryHit => ({
        sessionId, at, ...makeSnippet(text, terms),
      })),
      summariesTruncated: filtered.length > limit,
    };
  }

  /** Searches indexed structured chat turns via FTS5 trigram index. */
  searchChatMessages(
    query: string,
    opts: { allowChatIds?: ReadonlySet<string>; chatLimit?: number; snippetsPerChat?: number } = {},
  ): ChatMessageSearchResult {
    const terms = searchTerms(query);
    const indexed = terms.filter((t) => [...t].length >= MIN_TERM);
    const short = terms.filter((t) => [...t].length < MIN_TERM);
    const empty: ChatMessageSearchResult = { byChat: new Map(), totalHits: 0, truncated: false, tooShort: terms.length > 0 };
    if (indexed.length === 0) return empty;
    if (opts.allowChatIds && opts.allowChatIds.size === 0) {
      return { byChat: new Map(), totalHits: 0, truncated: false, tooShort: false };
    }

    const match = indexed.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
    let rows: ChatMessageRow[];
    try {
      rows = this.db
        .prepare(
          `SELECT m.chat_id, m.turn_id, m.item_id, m.kind, m.at, m.text
             FROM chat_messages_fts
             JOIN chat_messages m ON m.id = chat_messages_fts.rowid
            WHERE chat_messages_fts MATCH ?
            ORDER BY m.at DESC, m.id DESC
            LIMIT ?`,
        )
        .all(match, ROW_LIMIT + 1) as ChatMessageRow[];
    } catch {
      return { byChat: new Map(), totalHits: 0, truncated: false, tooShort: false };
    }

    const truncated = rows.length > ROW_LIMIT;
    if (truncated) rows.length = ROW_LIMIT;
    if (opts.allowChatIds) rows = rows.filter((r) => opts.allowChatIds!.has(r.chat_id));
    if (short.length) rows = rows.filter((row) => short.every((t) => fold(row.text).includes(t)));

    const chatLimit = opts.chatLimit ?? SESSION_LIMIT;
    const snippetsPerChat = opts.snippetsPerChat ?? SNIPPETS_PER_SESSION;
    const byChat = new Map<string, { hits: number; snippets: ChatSearchSnippet[] }>();
    for (const row of rows) {
      let hit = byChat.get(row.chat_id);
      if (!hit) {
        if (byChat.size >= chatLimit) continue;
        hit = { hits: 0, snippets: [] };
        byChat.set(row.chat_id, hit);
      }
      hit.hits += 1;
      if (hit.snippets.length < snippetsPerChat) {
        hit.snippets.push({
          turnId: row.turn_id,
          itemId: row.item_id,
          kind: row.kind,
          at: row.at,
          ...makeSnippet(row.text, terms),
        });
      }
    }
    return { byChat, totalHits: rows.length, truncated, tooShort: false };
  }

  /**
   * Finds messages containing all terms, grouped by session. Ordered from newest
   * match to oldest: for "which session did we discuss this in", recency is more
   * predictable than a statistical relevance score.
   */
  search(
    query: string,
    opts: { allowSessionIds?: ReadonlySet<string>; excludeSessionIds?: ReadonlySet<string>; sessionLimit?: number } = {},
  ): SearchResponse {
    const terms = searchTerms(query);
    const indexed = terms.filter((t) => [...t].length >= MIN_TERM);
    const short = terms.filter((t) => [...t].length < MIN_TERM);
    if (indexed.length === 0) {
      return { query, tooShort: terms.length > 0, sessions: [], summaries: [], summariesTruncated: false, totalHits: 0, truncated: false };
    }

    // Each term is a quoted phrase; the space between them means AND.
    const match = indexed.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
    const sessionLimit = opts.sessionLimit ?? SESSION_LIMIT;
    let rows: Row[];
    let summaries: Pick<SearchResponse, 'summaries' | 'summariesTruncated'>;
    try {
      summaries = this.summaries(match, terms, short, opts.allowSessionIds, sessionLimit);
      rows = this.db
        .prepare(
          `SELECT m.session_id, m.item_id, m.kind, m.at, m.text
             FROM messages_fts
             JOIN messages m ON m.id = messages_fts.rowid
            WHERE messages_fts MATCH ?
              AND NOT EXISTS (SELECT 1 FROM removed_history WHERE session_id = m.session_id)
            ORDER BY m.at DESC, m.id DESC
            LIMIT ?`,
        )
        .all(match, ROW_LIMIT + 1) as Row[];
    } catch {
      return { query, tooShort: false, sessions: [], summaries: [], summariesTruncated: false, totalHits: 0, truncated: false };
    }
    const truncated = rows.length > ROW_LIMIT;
    if (truncated) rows.length = ROW_LIMIT;

    if (opts.allowSessionIds) rows = rows.filter((r) => opts.allowSessionIds!.has(r.session_id));
    if (opts.excludeSessionIds) rows = rows.filter((r) => !opts.excludeSessionIds!.has(r.session_id));
    // Short terms can't be searched in the index; they are checked separately on the rows found.
    if (short.length) rows = rows.filter((row) => short.every((t) => fold(row.text).includes(t)));

    const bySession = new Map<string, SearchSessionHit>();
    for (const row of rows) {
      let hit = bySession.get(row.session_id);
      if (!hit) {
        if (bySession.size >= sessionLimit) continue;
        hit = { sessionId: row.session_id, hits: 0, snippets: [] };
        bySession.set(row.session_id, hit);
      }
      hit.hits += 1;
      if (hit.snippets.length < SNIPPETS_PER_SESSION) {
        hit.snippets.push({ itemId: row.item_id, kind: row.kind, at: row.at, ...makeSnippet(row.text, terms) });
      }
    }

    return { query, tooShort: false, ...summaries, sessions: [...bySession.values()], totalHits: rows.length, truncated };
  }

  /**
   * Searches indexed user/assistant messages for candidate Q&A turns matching any of `terms`.
   * Returns turns where the user actually spoke (pairing a preceding assistant prompt when present,
   * or pairing a matched assistant question with the user's immediate reply).
   */
  findEvidenceTurns(
    terms: string[],
    options: { sessionIds?: string[]; limit?: number } = {},
  ): ConversationTurn[] {
    if (options.sessionIds && options.sessionIds.length === 0) return [];
    const limit = Math.min(40, Math.max(1, options.limit ?? 24));
    const queries = [...new Set(
      terms
        .map((t) => fold(t).trim())
        .filter((t) => [...t].length >= MIN_TERM)
        .map((t) => (t.length >= 6 ? t.slice(0, 5) : t)),
    )].slice(0, 8);
    if (queries.length === 0) return [];

    const match = queries.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
    const scoped = options.sessionIds ? [...new Set(options.sessionIds)].slice(0, 200) : null;
    const scopeClause = scoped ? `AND m.session_id IN (${scoped.map(() => '?').join(',')})` : '';

    let rows: Array<{ id: number; session_id: string; kind: 'user' | 'assistant'; text: string }>;
    try {
      rows = this.db
        .prepare(
          `SELECT m.id, m.session_id, m.kind, m.text
             FROM messages_fts
             JOIN messages m ON m.id = messages_fts.rowid
            WHERE messages_fts MATCH ?
              AND m.kind IN ('user', 'assistant')
              AND NOT EXISTS (SELECT 1 FROM removed_history WHERE session_id = m.session_id)
              ${scopeClause}
            ORDER BY m.at DESC, m.id DESC
            LIMIT 80`,
        )
        .all(match, ...(scoped ?? [])) as Array<{ id: number; session_id: string; kind: 'user' | 'assistant'; text: string }>;
    } catch {
      return [];
    }

    const prevAssistant = this.db.prepare<[string, number], { text: string }>(
      `SELECT text FROM messages
        WHERE session_id = ? AND id < ? AND kind = 'assistant'
        ORDER BY id DESC LIMIT 1`,
    );
    const nextUser = this.db.prepare<[string, number], { id: number; text: string }>(
      `SELECT id, text FROM messages
        WHERE session_id = ? AND id > ? AND kind = 'user'
        ORDER BY id ASC LIMIT 1`,
    );

    const seenUserIds = new Set<number>();
    const turns: ConversationTurn[] = [];
    for (const row of rows) {
      if (turns.length >= limit) break;
      if (row.kind === 'user') {
        if (seenUserIds.has(row.id) || !row.text.trim()) continue;
        seenUserIds.add(row.id);
        const prev = prevAssistant.get(row.session_id, row.id);
        turns.push({
          user: row.text,
          ...(prev?.text.trim() ? { assistant: prev.text } : {}),
          sessionId: row.session_id,
        });
      } else {
        const reply = nextUser.get(row.session_id, row.id);
        if (!reply || seenUserIds.has(reply.id) || !reply.text.trim()) continue;
        seenUserIds.add(reply.id);
        turns.push({
          user: reply.text,
          assistant: row.text,
          sessionId: row.session_id,
        });
      }
    }
    return turns;
  }
}
