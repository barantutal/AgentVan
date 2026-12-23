import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseSearchQuery, type ChatSummary, type ChatTurn } from '@agentvan/shared';
import { emptySummary } from './adapters/types.ts';
import { openDb } from './db.ts';
import { MemoryStore } from './memory-store.ts';
import { ProjectCatalog } from './projects.ts';
import { SearchIndex } from './search.ts';
import { SessionService } from './sessions.ts';
import { Store } from './store.ts';
import { UnifiedSearchService } from './unified-search.ts';

test('parseSearchQuery extracts inline domain and project operators safely', () => {
  assert.deepEqual(parseSearchQuery('in:code project:agentvan auth token'), {
    raw: 'in:code project:agentvan auth token',
    text: 'auth token',
    domain: 'code',
    projectFilter: 'agentvan',
  });
  assert.deepEqual(parseSearchQuery('in:mem p:api veritabanı'), {
    raw: 'in:mem p:api veritabanı',
    text: 'veritabanı',
    domain: 'memory',
    projectFilter: 'api',
  });
  // Unknown colon tokens stay in the text.
  assert.deepEqual(parseSearchQuery('http://localhost:4777 foo:bar'), {
    raw: 'http://localhost:4777 foo:bar',
    text: 'http://localhost:4777 foo:bar',
  });
});

test('chat FTS5 indexing, backfill, Turkish folding, deduplication, and project filtering', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentvan-unified-'));
  const projA = join(root, 'alpha-app');
  const projB = join(root, 'beta-service');
  const memDir = join(root, 'memory');
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const db = openDb(':memory:');
  t.after(() => db.close());

  const store = new Store(db);
  const sessions = new SessionService(store);
  const search = new SearchIndex(db);
  const memory = new MemoryStore(memDir);

  const scopeA = await memory.resolveProject(projA);
  await memory.create(scopeA, {
    name: 'sqlite-wal-mode',
    type: 'project',
    description: 'Always keep SQLite in WAL mode for alpha-app',
    body: 'SQLite uses WAL mode.\n\n**Why:** Better concurrency for Istanbul deployment.',
  });
  await memory.create('global', {
    name: 'turkish-search-rule',
    type: 'feedback',
    description: 'Support Turkish suffix and letter folding in search',
    body: 'Always fold Turkish letters.\n\n**Why:** Users search without accents.',
  });

  // Insert two structured chats directly into DB to verify backfillChats().
  const chatA: ChatSummary = {
    id: 'chat-a',
    agent: 'claude-code',
    sessionId: 'chat-a',
    cwd: projA,
    model: 'opus',
    title: 'Alpha veritabanı göçü',
    updatedAt: '2026-12-20T10:00:00.000Z',
    turnId: 'turn-1',
    status: 'ready',
  };
  const chatB: ChatSummary = {
    id: 'chat-b',
    agent: 'codex',
    sessionId: 'codex-thread-b',
    cwd: projB,
    model: 'gpt-5',
    title: 'Beta ödeme akışı',
    updatedAt: '2026-12-21T10:00:00.000Z',
    turnId: 'turn-2',
    status: 'ready',
    archived: true,
  };
  const turnA: ChatTurn = {
    id: 'turn-1',
    items: [
      { kind: 'user', id: 'u1', at: '2026-12-20T09:59:00.000Z', text: 'İstanbul sunucusu için SQLite indeksini güncelle' },
      { kind: 'assistant', id: 'a1', at: '2026-12-20T10:00:00.000Z', text: 'SQLite FTS5 trigram tablosunu ekledim.' },
    ],
  };
  const turnB: ChatTurn = {
    id: 'turn-2',
    items: [
      { kind: 'user', id: 'u2', at: '2026-12-21T09:59:00.000Z', text: 'SQLite yerine Postgres bağlantısını kontrol et' },
    ],
  };

  db.prepare('INSERT INTO chats VALUES (?, ?)').run(chatA.id, JSON.stringify(chatA));
  db.prepare('INSERT INTO chat_turns VALUES (?, ?, ?)').run(turnA.id, chatA.id, JSON.stringify(turnA));
  db.prepare('INSERT INTO chats VALUES (?, ?)').run(chatB.id, JSON.stringify(chatB));
  db.prepare('INSERT INTO chat_turns VALUES (?, ?, ?)').run(turnB.id, chatB.id, JSON.stringify(turnB));

  const backfilled = search.backfillChats();
  assert.equal(backfilled, 3);
  assert.equal(search.backfillChats(), 0); // idempotent

  // Add a session owned by chatA (should be deduplicated from sessions hits) AND an independent CLI session.
  const indexSession = (id: string, cwd: string, text: string) => {
    sessions.applyTranscript({
      sessionId: id,
      agentKind: 'claude-code',
      transcriptPath: `/${id}.jsonl`,
      summary: { ...emptySummary(), cwd, title: `Session ${id}`, messageCount: 2 },
      offset: 1,
      fileModifiedAt: '2026-12-22T10:00:00.000Z',
    });
    search.add(id, [{ kind: 'user', id: `${id}-u1`, at: '2026-12-22T10:00:00.000Z', text }]);
  };
  indexSession('chat-a', projA, 'SQLite duplicate transcript line');
  indexSession('standalone-sess', projB, 'SQLite standalone session note');

  // Add an episode summary for standalone-sess.
  db.prepare(
    `INSERT INTO episodes (session_id, status, content, created_at, updated_at)
     VALUES (?, 'ready', ?, '2026-12-22T10:00:00.000Z', '2026-12-22T10:00:00.000Z')`,
  ).run(
    'standalone-sess',
    JSON.stringify({ title: 'SQLite cleanup', goal: 'Audit SQLite tables', done: [], decisions: [], open: [], files: [] }),
  );

  const chatsList = [chatA, chatB];
  const catalog = new ProjectCatalog({ store, chats: { list: () => chatsList }, memory });
  const unified = new UnifiedSearchService({
    catalog,
    store,
    search,
    episodes: { list: () => [{ sessionId: 'standalone-sess', state: 'ready', title: 'SQLite cleanup', updatedAt: '2026-12-22T10:00:00.000Z', error: null, stale: false }] },
    memory,
    chats: { list: () => chatsList },
  });

  // Cross-project search for "sqlite"
  const res = await unified.search({ query: 'sqlite' });
  assert.deepEqual(res.chats.map((c) => c.chatId), ['chat-a']); // chatB is archived
  assert.equal(res.chats[0]?.snippets[0]?.turnId, 'turn-1');
  // chat-a is deduplicated out of sessions; only standalone-sess remains
  assert.deepEqual(res.sessions.map((s) => s.sessionId), ['standalone-sess']);
  assert.deepEqual(res.summaries.map((s) => s.sessionId), ['standalone-sess']);
  assert.equal(res.memories.some((m) => m.name === 'sqlite-wal-mode'), true);

  // Include archived brings back chatB
  const withArchived = await unified.search({ query: 'sqlite', includeArchived: true });
  assert.deepEqual(new Set(withArchived.chats.map((c) => c.chatId)), new Set(['chat-a', 'chat-b']));

  // Turkish accent-insensitive search across chats & memories
  const trRes = await unified.search({ query: 'istanbul' });
  assert.deepEqual(trRes.chats.map((c) => c.chatId), ['chat-a']);
  assert.equal(trRes.memories.some((m) => m.name === 'sqlite-wal-mode'), true);

  // Inline project filter scopes results to alpha-app (and keeps global memory)
  const scoped = await unified.search({ query: 'project:alpha sqlite' });
  assert.equal(scoped.projectFilter, catalog.resolveKnownProject(projA)?.path);
  assert.deepEqual(scoped.chats.map((c) => c.chatId), ['chat-a']);
  assert.deepEqual(scoped.sessions, []);
  assert.equal(scoped.memories.some((m) => m.name === 'sqlite-wal-mode'), true);

  // Project search matches even short 2-char queries
  const projHit = await unified.search({ query: 'al' });
  assert.equal(projHit.projects.some((p) => p.name === 'alpha-app'), true);
  assert.equal(projHit.tooShort, false);
});
