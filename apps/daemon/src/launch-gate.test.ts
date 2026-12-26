import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { openDb } from './db.ts';
import { LaunchGate } from './launch-gate.ts';
import { ChatService, type ChatEvent } from './chat/service.ts';
import { buildServer, type ServerDeps } from './server.ts';
import { MultiCliRunner } from './summarizer.ts';

function fixture(t: TestContext) {
  const db = openDb(':memory:');
  const gate = new LaunchGate(db);
  t.after(() => db.close());
  return { db, gate };
}

test('lock survives reopening the database, duplicate lock requests coalesce and stale unlock fails', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentvan-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'db');
  let db = openDb(file);
  const gate = new LaunchGate(db);
  const initial = gate.snapshot();
  let invalidations = 0;
  gate.onLock(() => invalidations++);
  const locked = gate.change(true, initial.revision);
  assert.deepEqual(gate.change(true, initial.revision), locked);
  assert.equal(invalidations, 1);
  db.close();
  db = openDb(file);
  const reopened = new LaunchGate(db);
  assert.deepEqual(reopened.snapshot(), locked);
  assert.throws(() => reopened.change(false, initial.revision), /changed/);
  assert.ok(reopened.blocked);
  assert.ok(!reopened.change(false, locked.revision).locked);
  db.close();
});

test('failed storage still closes admission and never reports a durable lock', t => {
  const { db, gate } = fixture(t);
  db.pragma('query_only = ON');
  const state = gate.change(true, gate.snapshot().revision);
  assert.ok(state.locked && !state.persisted);
  assert.throws(() => gate.change(false, state.revision));
  assert.ok(gate.blocked);
});

test('old async work cannot resume after unlock but a fresh request can', async t => {
  const { gate } = fixture(t);
  const pending = gate.scope(async () => {
    await new Promise(resolve => setImmediate(resolve));
    gate.check();
  });
  const locked = gate.change(true, gate.snapshot().revision);
  gate.change(false, locked.revision);
  await assert.rejects(pending, /locked/);
  assert.doesNotThrow(() => gate.check());
});

test('chat approvals expire and queued messages stay unsent after an unlock', async t => {
  const { gate, db } = fixture(t);
  const calls: ((event: ChatEvent) => void)[] = [];
  const service = new ChatService(db, { 'claude-code': (_chat, _resume, _text, emit) => {
    calls.push(emit);
    return { interrupt() {}, close() {} };
  } }, () => {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, gate);
  const create = { action: 'create', model: '', cwd: process.cwd(), claudeProfile: 'core', text: 'test', turnId: randomUUID() } as const;
  const { id, turnId } = service.command(create);
  service.command({ action: 'queue', id, turnId, messageId: randomUUID(), text: 'do not send' });
  const request = { id: 'ask', tool: 'ClaudeTool', name: 'Bash', cwd: process.cwd(), input: { command: 'pwd' } } as const;
  const answers: boolean[] = [];
  calls[0]!({ type: 'request', request, answer: allow => answers.push(allow) });
  assert.equal(service.pending(id)?.id, 'ask');
  const state = gate.change(true, gate.snapshot().revision);
  assert.deepEqual(answers, [false]);
  assert.throws(() => service.command({ ...create, turnId: randomUUID() }), /locked/);
  gate.change(false, state.revision);
  assert.throws(() => service.phoneCommand({ action: 'decide', id, turnId, requestId: 'ask', allow: true }, 'phone'));
  calls[0]!({ type: 'end' });
  assert.equal(calls.length, 1);
  assert.equal(service.turns(id)[0]?.queued?.[0]?.text, 'do not send');
  const inFlight = service.submit({ ...create, turnId: randomUUID() });
  const lock = gate.change(true, gate.snapshot().revision);
  gate.change(false, lock.revision);
  await assert.rejects(inFlight);
  assert.equal(calls.length, 1);
  service.close();
});

test('locked summary runner cannot invoke a provider', async t => {
  const { gate } = fixture(t);
  const runner = new MultiCliRunner({ codex: { model: 'test', run: async () => assert.fail('unexpected dispatch') } },
    { getProvider: () => 'auto', getModel: () => '', claudeDefaultModel: '', gate });
  gate.change(true, gate.snapshot().revision);
  await assert.rejects(runner.run({ prompt: '', schema: {}, system: '' }), /locked/);
});

test('only the authenticated local panel can change the launch lock', async t => {
  const { gate } = fixture(t);
  const origin = 'http://localhost:4777';
  const headers = { host: 'localhost:4777', origin, cookie: 'agentvan_token=test-token' };
  const app = await buildServer({ gate, config: { token: 'test-token', allowedOrigins: [origin],
    webDist: process.cwd() } } as unknown as ServerDeps);
  t.after(() => app.close());
  const request = { method: 'POST' as const, url: '/api/launch-lock', headers,
    payload: { locked: true, revision: gate.snapshot().revision } };
  assert.equal((await app.inject({ ...request, headers: { ...headers, cookie: '' } })).statusCode, 401);
  assert.equal((await app.inject({ ...request, headers: { ...headers, origin: 'https://invalid.test' } })).statusCode, 403);
  assert.equal((await app.inject({ ...request, payload: { locked: true } })).statusCode, 400);
  assert.equal((await app.inject(request)).statusCode, 200);
  assert.ok(gate.blocked);
  assert.equal((await app.inject({ ...request, payload: { ...request.payload, locked: false } })).statusCode, 409);
});
