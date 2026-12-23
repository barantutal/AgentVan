import {
  fold,
  matchRanges,
  PHONE_PAGE_SIZE,
  type PhoneMessage,
  type SearchResponse,
  type SearchSessionHit,
  type SearchSnippet,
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

/** Full-text index of transcripts. Design: docs/03-injection.md, J9. */
export class SearchIndex {
  private readonly insertMessage;
  private readonly insertFts;

  constructor(private readonly db: DB) {
    this.insertMessage = db.prepare(
      'INSERT OR IGNORE INTO messages (session_id, item_id, kind, at, text) VALUES (?, ?, ?, ?, ?)',
    );
    this.insertFts = db.prepare('INSERT INTO messages_fts (rowid, folded) VALUES (?, ?)');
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
  handoffMessages(sessionId: string): { kind: 'user' | 'assistant'; text: string }[] {
    return this.db.prepare<[string], { kind: 'user' | 'assistant'; text: string }>(
      `WITH conversation AS (
         SELECT id, kind FROM messages
         WHERE session_id = ? AND kind IN ('user', 'assistant')
       )
       SELECT kind, text FROM messages
       WHERE id IN (SELECT id FROM conversation ORDER BY id DESC LIMIT 10)
          OR id = (SELECT MIN(id) FROM conversation WHERE kind = 'user')
          OR id = (SELECT MAX(id) FROM conversation WHERE kind = 'user')
       ORDER BY id`,
    ).all(sessionId);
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

  private summaries(match: string, terms: string[], short: string[]) {
    const filters = short.map(() => 'AND instr(fold_text(episode_text(e.content)), ?) > 0').join(' ');
    const rows = this.db.prepare<unknown[], { sessionId: string; at: string; text: string }>(
      `SELECT e.session_id AS sessionId, e.updated_at AS at, episode_text(e.content) AS text
         FROM episodes_fts JOIN episodes e ON e.rowid = episodes_fts.rowid
        WHERE episodes_fts MATCH ?
          AND NOT EXISTS (SELECT 1 FROM removed_history WHERE session_id = e.session_id)
          ${filters}
        ORDER BY e.updated_at DESC, e.session_id
        LIMIT ?`,
    ).all(match, ...short, SESSION_LIMIT + 1);
    return {
      summaries: rows.slice(0, SESSION_LIMIT).map(({ sessionId, at, text }) => ({
        sessionId, at, ...makeSnippet(text, terms),
      })),
      summariesTruncated: rows.length > SESSION_LIMIT,
    };
  }

  /**
   * Finds messages containing all terms, grouped by session. Ordered from newest
   * match to oldest: for "which session did we discuss this in", recency is more
   * predictable than a statistical relevance score.
   */
  search(query: string): SearchResponse {
    const terms = searchTerms(query);
    const indexed = terms.filter((t) => [...t].length >= MIN_TERM);
    const short = terms.filter((t) => [...t].length < MIN_TERM);
    if (indexed.length === 0) {
      return { query, tooShort: terms.length > 0, sessions: [], summaries: [], summariesTruncated: false, totalHits: 0, truncated: false };
    }

    // Each term is a quoted phrase; the space between them means AND.
    const match = indexed.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
    let rows: Row[];
    let summaries: Pick<SearchResponse, 'summaries' | 'summariesTruncated'>;
    try {
      summaries = this.summaries(match, terms, short);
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

    // Short terms can't be searched in the index; they are checked separately on the rows found.
    if (short.length) rows = rows.filter((row) => short.every((t) => fold(row.text).includes(t)));

    const bySession = new Map<string, SearchSessionHit>();
    for (const row of rows) {
      let hit = bySession.get(row.session_id);
      if (!hit) {
        if (bySession.size >= SESSION_LIMIT) continue;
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
