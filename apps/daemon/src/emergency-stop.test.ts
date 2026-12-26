import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { ChatService } from './chat/service.ts';
import { openDb } from './db.ts';
import { LaunchGate, type StopTarget } from './launch-gate.ts';
import { buildServer, type ServerDeps } from './server.ts';
import { MultiCliRunner } from './summarizer.ts';

function fixture(t: TestContext, timeout = 10000) {
  const db = openDb(':memory:');
  const gate = new LaunchGate(db, undefined, true, timeout);
  t.after(() => db.close());
  return { gate, db };
}

async function settled(gate: LaunchGate) {
  for (let i = 0; i < 150; i++) {
    const report = gate.snapshot().report!;
    if (!report.stopping) return report;
    await sleep(20);
  }
  assert.fail('Stop report never finished');
}

test('authenticated local stop accepts no target, coalesces concurrent confirmations and rejects stale unlock', async t => {
  const { gate } = fixture(t);
  const origin = 'http://localhost:4777';
  const headers = { host: 'localhost:4777', origin, cookie: 'agentvan_token=test-token' };
  const app = await buildServer({ gate, config: { token: 'test-token', allowedOrigins: [origin],
    webDist: process.cwd() } } as unknown as ServerDeps);
  t.after(() => app.close());
  const request = { method: 'POST' as const, url: '/api/emergency-stop', headers, payload: { revision: gate.snapshot().revision } };
  assert.equal((await app.inject({ ...request, headers: { ...headers, cookie: '', authorization: 'Bearer phone' } })).statusCode, 401);
  assert.equal((await app.inject({ ...request, headers: { ...headers, origin: 'https://paired.invalid' } })).statusCode, 403);
  assert.equal((await app.inject({ ...request, payload: { ...request.payload, pid: 100, tmux: 'shell' } })).statusCode, 400);
  assert.ok(!gate.blocked);
  const [first, second] = await Promise.all([app.inject(request), app.inject(request)]);
  assert.equal(first.statusCode, 200);
  assert.equal(first.json().report.id, second.json().report.id);
  assert.throws(() => gate.change(false, first.json().revision), /progress/);
  await settled(gate);
  assert.throws(() => gate.change(false, first.json().revision), /changed/);
  assert.ok(!gate.change(false, gate.snapshot().revision).locked);
  assert.equal((await app.inject(request)).statusCode, 409);
});

test('stop isolates failures, rescans late targets, reports timeout and accepts late confirmation', async t => {
  const { gate } = fixture(t, 150);
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const list: StopTarget[] = [
    { kind: 'terminal', label: 'Fault', id: 'bad', stop: async () => { throw new Error('private failure'); } },
    { kind: 'shell', label: 'Shell', id: 'shell' },
    { kind: 'run', label: 'Slow', id: 'slow', stop: async () => { await slow; return 'stopped'; } },
    { kind: 'delivery', label: 'Git', id: 'git', stop: async () => { await slow; return 'completed'; } },
  ];
  gate.register(() => list);
  gate.emergencyStop(gate.snapshot().revision);
  list.push({ kind: 'chat', label: 'Late', id: 'late', stop: async () => 'stopped' });
  const report = await settled(gate);
  assert.deepEqual(report.items.map(i => i.outcome), ['failed', 'unsupported', 'unverified', 'inspect', 'stopped']);
  assert.doesNotMatch(JSON.stringify(report), /private failure/);
  release();
  await sleep(5);
  assert.deepEqual(gate.snapshot().report!.items.slice(2, 4).map(i => i.outcome), ['stopped', 'completed']);
  assert.ok(gate.blocked);
});

test('a lock survives interrupted shutdown even when rollout is disabled', t => {
  const { db, gate } = fixture(t);
  gate.register(() => [{ kind: 'chat', label: 'Interrupted', id: 'test', stop: () => new Promise(() => {}) }]);
  const begun = gate.emergencyStop(gate.snapshot().revision);
  const restarted = new LaunchGate(db);
  assert.ok(restarted.blocked);
  assert.equal(restarted.snapshot().report?.id, begun.report?.id);
  assert.equal(restarted.snapshot().report?.items[0]?.outcome, 'unverified');
  assert.throws(() => restarted.emergencyStop(restarted.snapshot().revision), /unavailable/);
  assert.equal(restarted.change(false, restarted.snapshot().revision).locked, false);
});

test('write failure keeps the gate closed and still requests cancellation', async t => {
  const { gate, db } = fixture(t);
  let cancelled = false;
  gate.register(() => [{ kind: 'review', label: 'Review', id: 'a', stop: async () => { cancelled = true; return 'stopped'; } }]);
  db.pragma('query_only = ON');
  const state = gate.emergencyStop(gate.snapshot().revision);
  assert.ok(state.locked && !state.persisted);
  await settled(gate);
  assert.ok(cancelled && gate.blocked && !gate.snapshot().persisted);
});

test('a chat is only stopped after child close, queued work remains unsent after unlock', async t => {
  const { gate, db } = fixture(t);
  let release!: () => void;
  const closed = new Promise<void>(resolve => { release = resolve; });
  let launches = 0;
  const service = new ChatService(db, { 'claude-code': (_chat, _resume, _text, emit) => {
    launches++;
    return { closed, interrupt() { emit({ type: 'end' }); }, close() {} };
  } }, () => {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, gate);
  t.after(() => service.close());
  const { id, turnId } = service.command({ action: 'create', model: '', cwd: process.cwd(), text: 'test', turnId: randomUUID() });
  service.command({ action: 'queue', id, turnId, messageId: randomUUID(), text: 'do not send' });
  gate.emergencyStop(gate.snapshot().revision);
  await sleep(5);
  assert.equal(service.get(id).status, 'stopped');
  assert.equal(gate.snapshot().report!.items[0]?.outcome, 'pending');
  release();
  assert.equal((await settled(gate)).items[0]?.outcome, 'stopped');
  gate.change(false, gate.snapshot().revision);
  assert.equal(launches, 1);
  assert.equal(service.turns(id)[0]?.queued?.[0]?.text, 'do not send');
});

test('on-demand summaries receive cancellation and the stop waits for the runner', async t => {
  const { gate } = fixture(t);
  const runner = new MultiCliRunner({ codex: { model: 'test', run: async ({ signal }) => {
    await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
    throw new Error('cancelled');
  } } }, { getProvider: () => 'auto', getModel: () => '', claudeDefaultModel: '', gate });
  const result = runner.run({ prompt: '', schema: {}, system: '' });
  gate.emergencyStop(gate.snapshot().revision);
  await assert.rejects(result, /cancelled/);
  assert.equal((await settled(gate)).items[0]?.outcome, 'stopped');
});
