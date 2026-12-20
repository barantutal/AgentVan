import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentKind, EventEnvelope, ServerMessage } from '@agentvan/shared';
import { emptySummary } from './adapters/types.ts';
import { openDb } from './db.ts';
import { SessionService } from './sessions.ts';
import { Store, toSessionDTO } from './store.ts';

const AT = '2026-11-01T10:00:00.000Z';
const PROJECT = '/projects/acme-app';
const CHILD = `${PROJECT}/infra/task-101`;

function event(id: string, cwd: string | null, agentKind: AgentKind = 'claude-code'): EventEnvelope {
  return {
    session: { agentKind, agentSessionId: id }, terminalId: null, cwd,
    transcriptPath: null, at: AT, event: { kind: 'turn.started' }, raw: null,
  };
}

function transcript(sessions: SessionService, id: string, cwd: string | null, agentKind: AgentKind = 'claude-code') {
  sessions.applyTranscript({
    sessionId: id, agentKind, transcriptPath: `/${id}.jsonl`,
    summary: { ...emptySummary(), cwd, messageCount: 1 }, offset: 1, fileModifiedAt: AT,
  });
}

test('History keeps the starting workspace when live events change cwd for every adapter', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);
  const updates: ServerMessage[] = [];
  store.on('change', (message) => updates.push(message));

  for (const kind of ['claude-code', 'codex', 'gemini', 'antigravity']) {
    transcript(sessions, kind, PROJECT, kind);
    sessions.handleEvent(event(kind, CHILD, kind));
    const dto = toSessionDTO(store.getSession(kind)!);
    assert.equal(dto.projectCwd, PROJECT);
    assert.equal(dto.cwd, CHILD);
    const update = updates.at(-1);
    assert.equal(update?.type, 'session');
    if (update?.type === 'session') assert.equal(update.session.projectCwd, PROJECT);
  }
});

test('the first live directory survives later events and resume without a transcript', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);
  sessions.handleEvent(event('live', null));
  sessions.handleEvent(event('live', PROJECT));
  sessions.handleEvent(event('live', CHILD));
  sessions.registerLaunch({ sessionId: 'live', terminalId: 't1', agentKind: 'claude-code', cwd: CHILD, resumed: true });
  const row = store.getSession('live')!;
  assert.equal(row.projectCwd, PROJECT);
  assert.equal(row.cwd, CHILD);
});

test('transcript metadata corrects a session first discovered in a subdirectory', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);
  sessions.handleEvent(event('late', CHILD));
  transcript(sessions, 'late', PROJECT);
  assert.equal(store.getSession('late')?.projectCwd, PROJECT);
  assert.equal(toSessionDTO(store.getSession('late')!).cwd, CHILD);

  // Reindexing without workspace metadata must not discard the known project.
  transcript(sessions, 'late', null);
  assert.equal(toSessionDTO(store.getSession('late')!).projectCwd, PROJECT);
});

test('project history removal follows the stable workspace and protects open sessions', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);
  for (const id of ['past', 'open']) {
    transcript(sessions, id, PROJECT);
    sessions.handleEvent(event(id, CHILD));
  }
  transcript(sessions, 'other-project', CHILD);
  store.saveTerminal({
    id: 't1', agentKind: 'claude-code', cwd: PROJECT, currentSessionId: 'open',
    createdAt: AT, closedAt: null, profile: 'full', load: null,
  });
  assert.deepEqual(store.removeProjectHistory(PROJECT), ['past']);
  assert.deepEqual(store.listRemovedHistory(), ['past']);
  assert.deepEqual(store.removeProjectHistory(CHILD), ['other-project']);
});

test('migration repairs existing history from transcript or terminal metadata and persists it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentvan-project-history-'));
  const file = join(dir, 'test.db');
  let db = openDb(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = new Store(db);
  const sessions = new SessionService(store);
  transcript(sessions, 'task-101', PROJECT);
  sessions.handleEvent(event('task-101', CHILD));
  sessions.registerLaunch({ sessionId: 'terminal-only', terminalId: 't1', agentKind: 'codex', cwd: PROJECT, resumed: false });
  store.saveTerminal({
    id: 't1', agentKind: 'codex', cwd: PROJECT, currentSessionId: 'terminal-only',
    createdAt: AT, closedAt: AT, profile: 'full', load: null,
  });
  sessions.handleEvent(event('terminal-only', CHILD, 'codex'));
  sessions.handleEvent(event('cwd-only', CHILD));
  transcript(sessions, 'unknown', null);

  // Recreate schema v11, before project_cwd and the summary index.
  db.exec(`
    DROP TRIGGER episodes_insert;
    DROP TRIGGER episodes_update;
    DROP TRIGGER episodes_delete;
    DROP TABLE episodes_fts;
    ALTER TABLE sessions DROP COLUMN project_cwd;
    INSERT INTO episodes (session_id, status, content, created_at, updated_at)
      VALUES ('task-101', 'ready', '{"title":"Önceki sonuç"}', '2026-01-01', '2026-01-01');
  `);
  db.pragma('user_version = 11');
  db.close();
  db = openDb(file);
  assert.ok(db.prepare("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'onceki'").get());
  const migrated = new Store(db);
  assert.equal(migrated.getSession('task-101')?.projectCwd, PROJECT);
  assert.equal(migrated.getSession('terminal-only')?.projectCwd, PROJECT);
  assert.equal(migrated.getSession('cwd-only')?.projectCwd, CHILD);
  assert.equal(migrated.getSession('unknown')?.projectCwd, null);
  assert.equal(toSessionDTO(migrated.getSession('task-101')!).cwd, CHILD);

  db.close();
  db = openDb(file);
  assert.equal(toSessionDTO(new Store(db).getSession('task-101')!).projectCwd, PROJECT);
});
