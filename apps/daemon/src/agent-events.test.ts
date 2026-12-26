import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { agentCapabilities, chatIdentity, sessionIdentity, type ChatSummary } from '@agentvan/shared';
import { AgentEvents } from './agent-events.ts';
import { ActivityService } from './activity.ts';
import { ChatService, type ChatEvent } from './chat/service.ts';
import { openDb } from './db.ts';
import { buildServer, type ServerDeps } from './server.ts';
import { Store } from './store.ts';

function fixture(t: TestContext) {
  const db = openDb(':memory:');
  const notifications: number[] = [];
  const journal = new AgentEvents(db, cursor => notifications.push(cursor.seq));
  t.after(() => db.close());
  return { db, journal, notifications };
}

const chat: ChatSummary = { id: randomUUID(), cwd: '/private/project', model: 'fast', agent: 'codex',
  title: 'SENSITIVE', turnId: randomUUID(), updatedAt: '', status: 'working' };

test('verified chat activity, child parentage, stop request and final status stay local', t => {
  const { db, journal } = fixture(t);
  let emit!: (event: ChatEvent) => void;
  const chats = new ChatService(db, { codex: (_chat, _resume, _text, send) => {
    emit = send;
    return { interrupt() {}, close() {} };
  } }, () => {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, journal);
  const created = chats.command({ action: 'create', agent: 'codex', turnId: randomUUID(),
    model: '', cwd: process.cwd(), text: 'SENSITIVE' });
  emit({ type: 'subagent', id: 'tool_1', status: 'running', description: 'SENSITIVE' });
  emit({ type: 'subagent', id: 'tool_1', status: 'running', activity: 'SENSITIVE' });
  emit({ type: 'subagent', id: 'tool_1', status: 'completed' });
  chats.command({ action: 'stop', id: created.id, turnId: created.turnId });
  emit({ type: 'end' });
  const { events, cursor } = journal.page();
  assert.deepEqual(events.map(e => e.kind), ['task_started', 'task_started', 'task_completed', 'stop_requested', 'task_stopped']);
  assert.equal(events[1]?.parentAgentId, chatIdentity(created.id).agentInstanceId);
  assert.equal(events[1]?.agentInstanceId, events[2]?.agentInstanceId);
  assert.doesNotMatch(JSON.stringify(events), /SENSITIVE/);
  assert.equal(db.prepare('SELECT count(*) FROM activity_events').pluck().get(), 0);
  chats.deleteChat(created.id);
  assert.equal(journal.page(cursor).reset, true);
  assert.deepEqual(journal.page().events, []);
  chats.close();
});

test('a provider restart keeps one agent and distinguishes the two attempts within one turn', t => {
  const { db, journal } = fixture(t);
  const calls: ((event: ChatEvent) => void)[] = [];
  const chats = new ChatService(db, { 'claude-code': (_chat, _resume, _text, send) => {
    calls.push(send);
    return { interrupt() {}, close() {} };
  } }, () => {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, journal);
  const first = chats.command({ action: 'create', model: '', cwd: process.cwd(), turnId: randomUUID(), text: 'first' });
  calls[0]!({ type: 'end' });
  const before = journal.cursor();
  const turnId = randomUUID();
  chats.command({ action: 'send', id: first.id, previous: first.turnId, turnId, text: 'second' });
  calls[1]!({ type: 'end', error: 'missing', sessionMissing: true });
  calls[2]!({ type: 'end' });
  const { events } = journal.page(before);
  assert.deepEqual(events.map(e => e.kind), ['task_started', 'task_failed', 'task_started', 'task_completed']);
  assert.equal(new Set(events.map(e => e.agentInstanceId)).size, 1);
  const retry = chats.get(first.id).retryAttemptId;
  assert.ok(retry && retry !== turnId);
  assert.deepEqual(events.map(e => e.attemptId), [turnId, turnId, retry, retry]);
  chats.close();
});

test('deleting the source also removes the handoff reference, preserving the target', t => {
  const { db, journal } = fixture(t);
  db.prepare('INSERT INTO chats VALUES (?,?)').run(chat.id, JSON.stringify(chat));
  const next = { ...chat, id: randomUUID(), turnId: randomUUID(), from: { id: chat.id, turnId: chat.turnId } };
  journal.chatHandoff(next);
  journal.chat({ type: 'task_started', chat: next, turnId: next.turnId });
  const { cursor } = journal.page();
  db.prepare('DELETE FROM chats WHERE id=?').run(chat.id);
  const after = journal.page(cursor);
  assert.ok(after.reset);
  assert.deepEqual(after.events.map(e => e.kind), ['task_started']);
});

test('replayed events, cursor gaps, multiple pages and retention', t => {
  const { journal, notifications } = fixture(t);
  const initial = journal.cursor();
  for (let n = 0; n < 120; ++n) {
    const event = { type: 'task_started', chat, turnId: 'turn-' + n } as const;
    journal.chat(event);
    journal.chat(event);
  }
  assert.equal(notifications.length, 120);
  const first = journal.page(initial);
  const last = journal.page(first.cursor);
  assert.ok(first.more && !last.more);
  assert.equal(journal.page().events.length, 100);
  const all = first.events.concat(last.events);
  assert.equal(new Set(all.map(e => e.eventId)).size, 120);
  assert.deepEqual(all.map(e => e.seq), notifications);
  assert.equal(new Set(all.map(e => e.agentInstanceId)).size, 1);
  assert.doesNotMatch(JSON.stringify(all), /SENSITIVE|private\/project/);
  journal.prune(Date.now() + 31 * 86400_000);
  assert.deepEqual(journal.page(last.cursor).events, []);
  assert.ok(journal.page(last.cursor).reset);
});

test('migration preserves old data and never invents events, cursor and identity survive reopen', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'db.sqlite');
  let db = openDb(file);
  const version = Number(db.pragma('user_version', { simple: true }));
  db.exec('DROP TRIGGER agent_events_chat_delete; DROP TRIGGER agent_events_history_remove; DROP TABLE agent_events;');
  db.pragma('user_version = ' + (version - 1));
  db.prepare('INSERT INTO chats VALUES (?, ?)').run(chat.id, JSON.stringify(chat));
  db.close();
  db = openDb(file);
  const journal = new AgentEvents(db);
  assert.equal(journal.page().events.length, 0);
  assert.equal(db.prepare('SELECT id FROM chats').pluck().get(), chat.id);
  journal.chat({ type: 'task_started', chat, turnId: chat.turnId });
  const original = journal.page();
  db.close();
  db = openDb(file);
  const reopened = new AgentEvents(db);
  reopened.chat({ type: 'task_started', chat, turnId: chat.turnId });
  assert.deepEqual(reopened.page(), original);
  reopened.chat({ type: 'task_started', chat: { ...chat, id: randomUUID() }, turnId: randomUUID() });
  assert.notEqual(reopened.page().events[1]?.agentInstanceId, original.events[0]?.agentInstanceId);
  db.close();
});

test('terminal turns are scoped to session, approvals are captured and forgotten history stays removed', t => {
  const { db, journal } = fixture(t);
  const activity = new ActivityService(db, journal);
  const input = { agent: 'codex', source: 'session', projectCwd: chat.cwd, targetId: 'one',
    turnKey: 'turn-1', terminalId: 'shared', title: 'SENSITIVE', tool: 'SENSITIVE' } as const;
  for (const type of ['task_started', 'approval_approved', 'task_completed'] as const) {
    activity.record({ ...input, type, dedupeKey: type });
  }
  activity.record({ ...input, targetId: 'two', type: 'task_started', dedupeKey: 'new' });
  const { events, cursor } = journal.page();
  assert.equal(events.length, 4);
  assert.equal(events[0]?.attemptId, events[2]?.attemptId);
  assert.notEqual(events[0]?.agentInstanceId, events[3]?.agentInstanceId);
  assert.doesNotMatch(JSON.stringify(events), /SENSITIVE/);
  db.prepare('INSERT INTO removed_history VALUES (?)').run('one');
  activity.record({ ...input, type: 'task_completed', dedupeKey: 'late' });
  assert.ok(journal.page(cursor).reset);
  assert.deepEqual(journal.page().events, events.slice(3));
});

test('only verified current targets advertise control capabilities', () => {
  const session = { origin: 'panel', id: 'a', terminalId: 't', agentKind: 'codex', status: 'working' } as const;
  const terminal = { id: 't', agentKind: 'codex', closedAt: null, currentSessionId: 'a' };
  assert.ok(agentCapabilities({ source: 'terminal', session, terminal }).canTerminate);
  terminal.currentSessionId = 'b';
  assert.ok(!agentCapabilities({ source: 'terminal', session, terminal }).canTerminate);
  assert.notEqual(sessionIdentity(session).agentInstanceId, sessionIdentity({ ...session, id: 'b' }).agentInstanceId);
  assert.equal(agentCapabilities({ source: 'external' }).reason, 'observe_only');
  assert.ok(!agentCapabilities({ source: 'orchestration', phase: 'applying' }).canPauseRun);
  assert.ok(agentCapabilities({ source: 'chat', chat }).canInterrupt);
});

test('local endpoint requires panel authentication and stale terminal actions fail closed', async t => {
  const { db, journal } = fixture(t);
  const store = new Store(db);
  const origin = 'http://localhost:4777';
  const headers = { host: 'localhost:4777', origin, cookie: 'agentvan_token=test-token' };
  let kills = 0;
  const app = await buildServer({ store, agentEvents: journal, terminals: { kill: async () => { kills++; } },
    config: { allowedOrigins: [origin], token: 'test-token', webDist: process.cwd() } } as unknown as ServerDeps);
  t.after(() => app.close());
  const url = '/api/agent-events';
  assert.equal((await app.inject({ url, headers: { host: headers.host } })).statusCode, 401);
  assert.equal((await app.inject({ url, headers: { ...headers, origin: 'http://other' } })).statusCode, 403);
  assert.equal((await app.inject({ url: url + '?after=-1', headers })).statusCode, 400);
  assert.deepEqual((await app.inject({ url, headers })).json(), journal.page());
  const id = 't12345678';
  store.saveTerminal({ id, agentKind: 'codex', cwd: chat.cwd, createdAt: '', closedAt: null,
    currentSessionId: 'new', load: null, profile: 'full' });
  const close = (query: string) => app.inject({ method: 'DELETE', url: '/api/terminals/' + id + query, headers });
  assert.equal((await close('?session=old')).statusCode, 409);
  assert.equal((await close('')).statusCode, 409);
  assert.equal(kills, 0);
  assert.equal((await close('?session=new')).statusCode, 200);
  assert.equal(kills, 1);
});
