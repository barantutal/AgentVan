import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fold, matchRanges, type TranscriptItem } from '@agentvan/shared';
import { emptySummary } from './adapters/types.ts';
import { openDb } from './db.ts';
import { makeSnippet, SearchIndex } from './search.ts';
import { SessionService } from './sessions.ts';
import { Store } from './store.ts';

const user = (id: string, text: string, at: string): TranscriptItem => ({ kind: 'user', id, at, text });
const assistant = (id: string, text: string, at: string): TranscriptItem => ({ kind: 'assistant', id, at, text });

// The fixture text is deliberately Turkish: it exercises Turkish letter folding and suffix matching.
function fixture() {
  const index = new SearchIndex(openDb(':memory:'));
  index.add('s-old', [
    user('u1', 'Entegrasyon testlerinde gerçek veritabanı kullanalım', '2026-11-01T10:00:00.000Z'),
    assistant('a1', 'Test konteyneri kurdum.\nİstanbul saat dilimini ayarladım.', '2026-11-01T10:01:00.000Z'),
    { kind: 'tool', id: 't1', at: '2026-11-01T10:02:00.000Z', name: 'Bash', summary: 'npm run test:integration' },
    { kind: 'marker', id: 'm1', at: null, label: 'Context compacted' },
  ]);
  index.add('s-new', [user('u2', 'KISA bir test yaz', '2026-11-10T09:00:00.000Z')]);
  return index;
}

test('folding: case and Turkish letters, length preserved', () => {
  assert.equal(fold('KISA Işık İSTANBUL şğüöç'), 'kisa isik istanbul sguoc');
  for (const s of ['İstanbul', 'IŞIK', 'kâğıt', 'Straße']) assert.equal(fold(s).length, s.length, s);
});

test('match ranges give positions in the original text and merge overlaps', () => {
  assert.deepEqual(matchRanges('Kısa TEST, kısa', ['kisa']), [[0, 4], [11, 15]]);
  assert.deepEqual(matchRanges('testler', ['test', 'estl']), [[0, 5]]);
  assert.deepEqual(matchRanges('none', ['test']), []);
});

test('markers are not indexed, the same item is not added twice', () => {
  const index = fixture();
  assert.equal(index.count(), 4);
  assert.equal(index.add('s-new', [user('u2', 'KISA bir test yaz', '2026-11-10T09:00:00.000Z')]), 0);
  assert.equal(index.count(), 4);
});

test('a suffixed word is found by its stem; also found without typing Turkish letters', () => {
  const index = fixture();
  assert.deepEqual(index.search('veritaban').sessions.map((s) => s.sessionId), ['s-old']);
  assert.deepEqual(index.search('gercek').sessions.map((s) => s.sessionId), ['s-old']);
  assert.deepEqual(index.search('istanbul').sessions.map((s) => s.sessionId), ['s-old']);
  assert.deepEqual(index.search('kisa').sessions.map((s) => s.sessionId), ['s-new']);
});

test('results are grouped by session, newest match first', () => {
  const result = fixture().search('test');
  assert.deepEqual(result.sessions.map((s) => [s.sessionId, s.hits]), [['s-new', 1], ['s-old', 3]]);
  assert.equal(result.totalHits, 4);
  assert.deepEqual(result.sessions[1]?.snippets.map((s) => s.kind), ['tool', 'assistant', 'user']);
});

test('multiple terms are searched together; a short term is checked too', () => {
  const index = fixture();
  assert.equal(index.search('test konteyner').sessions[0]?.snippets[0]?.itemId, 'a1');
  assert.equal(index.search('test missing').totalHits, 0);
  // "db" is shorter than three characters: it can't be searched in the index but filters the results.
  assert.equal(index.search('test db').totalHits, 0);
  assert.deepEqual(index.search('test bir').sessions.map((s) => s.sessionId), ['s-new']);
});

test('with only short terms no search is run, and this is reported', () => {
  assert.deepEqual(fixture().search('ab'), { query: 'ab', tooShort: true, sessions: [], summaries: [], summariesTruncated: false, totalHits: 0, truncated: false });
  assert.equal(fixture().search('   ').tooShort, false);
});

test('special characters do not break the query', () => {
  const index = fixture();
  for (const q of ['"test', 'test*', 'NOT AND OR', 'a"b"c', '(((', 'test:integration']) {
    assert.doesNotThrow(() => index.search(q), q);
  }
  assert.equal(index.search('test:integration').totalHits, 1);
});

test('snippet cuts around the match, positions are relative to it, line breaks become spaces', () => {
  const text = `${'x'.repeat(200)} needle\nword ${'y'.repeat(200)}`;
  const snippet = makeSnippet(text, ['needle'], 20);
  assert.equal(snippet.leading, true);
  assert.equal(snippet.trailing, true);
  const [range] = snippet.ranges;
  assert.ok(range);
  assert.equal(snippet.text.slice(range[0], range[1]), 'needle');
  assert.ok(!snippet.text.includes('\n'));
  assert.equal(snippet.text.length, 20 + 'needle'.length + 20);
});

test('removing a session also removes its entries from search', () => {
  const index = fixture();
  index.removeSession('s-old');
  assert.equal(index.count(), 1);
  assert.deepEqual(index.search('test').sessions.map((s) => s.sessionId), ['s-new']);
  assert.equal(index.search('veritaban').totalHits, 0);
});

test('project history removal survives reindexing and reopening, and protects open sessions', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentvan-history-'));
  const file = join(dir, 'test.db');
  let db = openDb(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const store = new Store(db);
  const sessions = new SessionService(store);
  const index = new SearchIndex(db);
  const cwd = '/projects/app';
  const at = '2026-11-01T10:00:00.000Z';
  const indexSession = (id: string, dir: string | null) => {
    sessions.applyTranscript({
      sessionId: id,
      agentKind: 'claude-code',
      transcriptPath: `/${id}.jsonl`,
      summary: { ...emptySummary(), cwd: dir, messageCount: 1 },
      offset: 1,
      fileModifiedAt: at,
    });
    index.add(id, [user('u1', 'history test message', at)]);
  };
  indexSession('past', cwd);
  indexSession('open', cwd);
  indexSession('other', '/projects/app-other');
  indexSession('unknown', null);
  store.saveTerminal({
    id: 't1', agentKind: 'claude-code', cwd, currentSessionId: 'open',
    createdAt: at, closedAt: null, profile: 'full', load: null,
  });

  const changes: string[][] = [];
  store.on('change', (message) => {
    if (message.type === 'history-removed') changes.push(message.sessionIds);
  });
  assert.deepEqual(store.removeProjectHistory(cwd), ['past']);
  assert.deepEqual(store.removeProjectHistory(cwd), []);
  assert.deepEqual(store.removeProjectHistory(''), ['unknown']);
  assert.deepEqual(changes, [['past'], ['unknown']]);
  assert.equal(index.search('history').totalHits, 2);
  assert.equal(store.getSession('past')?.transcriptPath, '/past.jsonl');

  index.removeSession('past');
  indexSession('past', cwd);
  indexSession('new', cwd);
  db.close();
  db = openDb(file);
  assert.deepEqual(new Set(new Store(db).listRemovedHistory()), new Set(['past', 'unknown']));
  const result = new SearchIndex(db).search('history');
  assert.deepEqual(new Set(result.sessions.map((session) => session.sessionId)), new Set(['open', 'other', 'new']));
});

test('summary search tracks all visible fields independently of transcripts and removed history', () => {
  const db = openDb(':memory:');
  const index = new SearchIndex(db);
  const save = db.prepare(`INSERT INTO episodes(session_id, status, content, created_at, updated_at)
    VALUES (?, 'ready', ?, '2026-01-01', ?) ON CONFLICT(session_id) DO UPDATE SET content = excluded.content`);
  const content = JSON.stringify({
    title: 'İstanbul', goal: 'Köprü', done: ['Merged'], decisions: ['SQLite'],
    open: ['Check DB'], files: ['src/schema.ts'], hidden: 'invisible',
  });
  save.run('a', content, '2026-01-01');
  save.run('b', content, '2026-01-02');
  save.run('bad', '{invalid', '2026-01-03');
  index.add('a', [user('u1', 'SQLite', '2026-01-01')]);
  const result = index.search('sqlite');
  assert.equal(result.totalHits, 1);
  assert.deepEqual(result.summaries.map((s) => s.sessionId), ['b', 'a']);
  assert.deepEqual(index.counts('a'), { user: 1, conversational: 1 });
  index.removeSession('a');
  assert.equal(index.search('istanbul kopru merged db schema.ts').summaries.length, 2);
  assert.equal(index.search('istanbul xx').summaries.length, 0);
  assert.equal(index.search('invisible').summaries.length, 0);
  assert.deepEqual(index.search('istanbul').summaries[0]?.ranges, [[0, 8]]);
  db.prepare("INSERT INTO removed_history VALUES ('b')").run();
  assert.deepEqual(index.search('check').summaries.map((s) => s.sessionId), ['a']);
  save.run('a', JSON.stringify({ title: 'Fresh' }), '2026-01-04');
  assert.equal(index.search('check').summaries.length, 0);
  db.exec("UPDATE episodes SET status = 'failed' WHERE session_id = 'a'");
  assert.equal(index.search('fresh').summaries.length, 1);
  db.exec("DELETE FROM episodes WHERE session_id = 'a'");
  assert.equal(index.search('fresh').summaries.length, 0);
  db.close();
});
