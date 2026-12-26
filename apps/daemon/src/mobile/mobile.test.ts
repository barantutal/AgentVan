import { randomUUID } from 'node:crypto';
import { ChatError, ChatService, type ChatEvent, type ChatProvider } from '../chat/service.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ChatAgent, EventEnvelope, OrchestrationRun, PhoneMessage, PhoneState } from '@agentvan/shared';
import { claudeUsage } from '../adapters/claude-code/usage.ts';
import { parseHook } from '../adapters/claude-code/hooks.ts';
import { emptySummary } from '../adapters/types.ts';
import { buildServer, type ServerDeps } from '../server.ts';
import { createCodexAdapter, foldLine } from '../adapters/codex/index.ts';
import { TerminalManager } from '../terminals.ts';
import { Tmux } from '../tmux.ts';
import { loadConfig } from '../config.ts';
import { openDb } from '../db.ts';
import { SearchIndex } from '../search.ts';
import { SessionService } from '../sessions.ts';
import { Store } from '../store.ts';
import { Approvals, WAIT_SECONDS } from './approvals.ts';
import { Devices, subscription, validOrigin } from './devices.ts';
import { git } from '../orchestration/workspace.ts';
import { preview } from './review.ts';
import { phoneServer } from './server.ts';
import { IOSPush } from './iosPush.ts';

const host = 'mac.alpha.ts.net:8443';
const origin = 'https://' + host;
const headers = { host, origin };
const id = '01812345-9da3-7801-a345-111111112222';
const terminalId = 't12345678';

function fixture(t: TestContext, agentKind = 'codex') {
  const home = mkdtempSync(join(tmpdir(), 'agentvan-mobile-'));
  const config = loadConfig({ AGENTVAN_HOME: home, AGENTVAN_WEB_DIST: home });
  mkdirSync(join(home, 'phone'));
  writeFileSync(join(home, 'phone/index.html'), 'mobile');
  const db = openDb(':memory:');
  t.after(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  const store = new Store(db);
  const search = new SearchIndex(db);
  const sessions = new SessionService(store);
  const devices = new Devices(home);
  devices.enable(origin);
  const pushed: string[] = [];
  const approvals = new Approvals(store, sessions, (request) => pushed.push(request));
  const env: EventEnvelope = {
    terminalId,
    session: { agentKind, agentSessionId: id },
    cwd: '/repo',
    event: { kind: 'attention.needed', reason: 'permission', tool: 'Bash' },
    transcriptPath: null,
    raw: null,
    at: new Date().toISOString(),
  };
  store.saveTerminal({
    id: terminalId,
    currentSessionId: id,
    agentKind,
    cwd: '/repo',
    createdAt: env.at,
    closedAt: null,
  });
  sessions.handleEvent(env);
  const response = new EventEmitter() as ServerResponse;
  const input = { tool_input: { command: 'npm test' } };
  return { db, config, store, sessions, search, devices, approvals, pushed, env, response, input };
}

test('iOS push binds private targets to one paired phone and revokes delivery', async (t) => {
  const f = fixture(t);
  const calls: { url: string; body: { ref: string } }[] = [];
  let status = 204;
  const devices = new Devices(f.config.home, undefined, new IOSPush(async (url, options) => {
    assert.equal(options?.redirect, 'error');
    calls.push({ url: String(url), body: JSON.parse(String(options?.body)) });
    return new Response(null, { status });
  }));
  const app = await phoneServer(f, devices, f.approvals);
  t.after(() => app.close());
  const pair = () => ({ ...headers, cookie: '__Host-agentvan_phone=' + devices.pair(devices.invite().code, 'iOS') });
  const first = pair(), second = pair();
  const channel = 'a'.repeat(64);
  const url = '/api/push/ios';
  const register = (auth: typeof headers, value = channel) =>
    app.inject({ url, method: 'POST', headers: auth, payload: { channel: value } });
  assert.equal((await register(headers)).statusCode, 401);
  assert.equal((await register({ ...first, origin: 'https://bad.org' })).statusCode, 403);
  assert.equal((await register(first, 'invalid')).statusCode, 400);
  assert.equal((await register(first)).statusCode, 200);
  assert.equal((await register(second)).statusCode, 409);
  const state = await app.inject({ url: '/api/state', headers: first });
  assert.equal(state.json().iosAlerts, true);
  assert.ok(!state.body.includes(channel));
  const watch = (enabled: boolean) => app.inject({
    url: '/api/sessions/' + id + '/watch', method: 'POST', headers: first, payload: { enabled },
  });
  assert.equal((await watch(true)).statusCode, 200);
  devices.notifyTurn(id, terminalId, 'done');
  const ref = calls[0]!.body.ref;
  assert.match(ref, /^[0-9a-f]{32}$/);
  assert.deepEqual(calls[0], { url: 'https://push.barantutal.com.tr/v1/send', body: { channel, ref, event: 'done' } });
  const link = (auth: typeof headers) => app.inject({ url: url + '/' + ref, headers: auth });
  assert.equal((await link(second)).statusCode, 404);
  assert.equal((await link(first)).json().watch, devices.active[0]!.watches![0]!.key);
  await watch(false);
  assert.equal((await link(first)).statusCode, 404);
  await app.inject({ url: '/api/push', headers: first, method: 'DELETE' });
  assert.deepEqual(calls.at(-1), { url: 'https://push.barantutal.com.tr/v1/revoke', body: { channel } });
  await register(second);
  status = 410;
  await app.inject({ method: 'POST', url: '/api/push/test', headers: second });
  assert.equal((await app.inject({ url: '/api/state', headers: second })).json().iosAlerts, false);
});

test('private origin, bounded single-use invite, device storage and revocation', (t) => {
  const { devices, config } = fixture(t);
  for (const bad of ['http://' + host, 'https://mac.alpha.ts.net.evil.com', origin + '/test', 'https://localhost']) {
    assert.equal(validOrigin(bad), false);
  }
  const first = devices.invite();
  for (let i = 0; i < 5; i++) assert.equal(devices.pair('wrong', ''), null);
  assert.equal(devices.pair(first.code, 'Phone'), null);
  const { code } = devices.invite();
  const token = devices.pair(code, 'Tablet')!;
  assert.equal(devices.pair(code, ''), null);
  const file = join(config.home, 'mobile.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(file, 'utf8').includes(token));
  const restored = new Devices(config.home);
  assert.equal(restored.machineId, devices.machineId);
  const paired = restored.identify(token)!;
  assert.equal(paired.name, 'Tablet');
  restored.revoke(paired.id);
  assert.equal(new Devices(config.home).identify(token), undefined);
});

test('phone listener isolates APIs, validates pairing and sends each decision only once', async (t) => {
  const f = fixture(t);
  const { devices, approvals, input, response, env, search, pushed } = f;
  const app = await phoneServer(f, devices, approvals);
  t.after(() => app.close());
  assert.equal((await app.inject({ url: '/', headers: { host } })).body, 'mobile');
  assert.equal((await app.inject({ url: '/api/state', headers })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/state', headers: { host: 'evil.org' } })).statusCode, 403);
  const payload = { code: devices.invite().code, name: 'test' };
  assert.equal((await app.inject({ method: 'POST', url: '/pair', headers: { host }, payload })).statusCode, 403);
  const pair = await app.inject({ method: 'POST', url: '/pair', headers, payload });
  assert.equal(pair.statusCode, 200);
  const cookie = pair.cookies[0]!;
  assert.ok(cookie.secure && cookie.httpOnly);
  const auth = { ...headers, cookie: cookie.name + '=' + cookie.value };
  for (const url of ['/api/mobile', '/api/settings', '/ws/events', '/auth', '/hooks/codex', '/mcp', '/token']) {
    assert.equal((await app.inject({ url, headers: auth })).statusCode, 404);
  }
  search.add(id, [{ id: '1', kind: 'user', text: 'Run tests', at: null }]);
  assert.equal((await app.inject({ url: '/api/messages/private', headers: auth })).statusCode, 404);
  assert.equal((await app.inject({ url: '/api/messages/' + id, headers: auth })).json()[0].text, 'Run tests');
  for (const decision of ['allow', 'deny']) {
    f.sessions.handleEvent(env);
    const wait = approvals.wait(env, input, response);
    const result = await app.inject({ url: '/api/state', headers: auth });
    assert.equal(result.headers['cache-control'], 'no-store');
    const request = result.json().approvals[0];
    assert.equal(request.id, pushed.at(-1));
    assert.deepEqual(JSON.parse(request.input), input.tool_input);
    const url = '/api/approvals/' + request.id;
    const body = { decision };
    assert.equal(
      (await app.inject({ method: 'POST', url, headers: { ...auth, origin: 'https://bad.org' }, payload: body }))
        .statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ method: 'POST', url, headers: auth, payload: { decision: 'always' } })).statusCode,
      400,
    );
    assert.equal((await app.inject({ method: 'POST', url, headers: auth, payload: body })).statusCode, 200);
    assert.equal(await wait, decision);
    assert.equal((await app.inject({ method: 'POST', url, headers: auth, payload: body })).statusCode, 409);
  }
  devices.revoke(devices.active[0]!.id);
  assert.equal((await app.inject({ url: '/api/state', headers: auth })).statusCode, 401);
});

test('phone reports only valid unexpired panel quotas, without provider identity or raw CLI fields', async t => {
  const f = fixture(t);
  const { devices, store, approvals } = f;
  const now = Date.now();
  const reset = Math.floor(now / 1000) + 3600;
  const summary = emptySummary();
  const sample = (at: number, pool: string, used: unknown) => foldLine(summary, JSON.stringify({
    type: 'event_msg', timestamp: new Date(at).toISOString(),
    payload: { type: 'token_count', rate_limits: {
      limit_id: pool, plan_type: 'private', credits: { balance: 122 },
      primary: { window_minutes: 300, used_percent: used, resets_at: reset },
      secondary: { window_minutes: 10080, used_percent: 34, resets_at: reset - 7200 },
    } },
  }));
  sample(now - 100, 'codex', 19.5);
  sample(now - 500, 'codex', 17);
  sample(now - 10, 'other', 100);
  store.saveSession({ ...store.getSession(id)!, summary });
  store.saveSession({ ...store.getSession(id)!, id: 'external', origin: 'external',
    summary: { ...summary, usage: { ...summary.usage!, reportedAt: now } } });
  const claude = claudeUsage({
    five_hour: { used_percentage: '12', resets_at: reset },
    seven_day: { used_percentage: 0, resets_at: reset },
    identity: 'private',
  }, now);
  const app = await phoneServer(f, devices, approvals, () => claude);
  t.after(() => app.close());
  const token = devices.pair(devices.invite().code, 'Phone')!;
  const auth = { ...headers, cookie: '__Host-agentvan_phone=' + token };
  const { usage } = (await app.inject({ url: '/api/state', headers: auth })).json<PhoneState>();
  assert.deepEqual(usage, [
    { agent: 'codex', reportedAt: now - 100, windows: [{ minutes: 300, used: 19.5, resetsAt: reset * 1000 }] },
    { agent: 'claude-code', reportedAt: now, windows: [{ minutes: 10080, used: 0, resetsAt: reset * 1000 }] },
  ]);
  assert.equal((await app.inject({ method: 'POST', url: '/hooks/claude-usage', headers: auth })).statusCode, 404);
});

test('Claude usage hook accepts desktop traffic only and never triggers session events', async t => {
  const f = fixture(t);
  f.devices.pair(f.devices.invite().code, 'Phone');
  f.store.saveTerminal({ ...f.store.getTerminal(terminalId)!, agentKind: 'claude-code' });
  const app = await buildServer({ ...f, adapters: new Map() } as unknown as ServerDeps);
  t.after(() => app.close());
  const request = {
    method: 'POST' as const, url: '/hooks/claude-usage',
    headers: { host: '127.0.0.1:' + f.config.port, 'x-agentvan-terminal': terminalId },
    payload: { five_hour: { used_percentage: 4, resets_at: 1800000000 } },
  };
  let changes = 0;
  f.store.on('change', () => changes++);
  assert.equal((await app.inject({ ...request, headers: { ...request.headers, origin } })).statusCode, 403);
  assert.equal((await app.inject({ ...request, headers })).statusCode, 403);
  assert.equal((await app.inject(request)).statusCode, 204);
  assert.equal(changes, 0);
});

test('a finished tool leaves a parallel mobile approval live until its own decision', async t => {
  const { approvals, sessions, store, env, input, response } = fixture(t, 'claude-code');
  t.after(() => approvals.release());
  const first = approvals.wait(env, input, response);
  const edit: EventEnvelope = { ...env, event: { kind: 'attention.needed', reason: 'permission', tool: 'Edit' } };
  sessions.handleEvent(edit);
  const second = approvals.wait(edit, { tool_input: { file_path: 'a' } }, new EventEmitter() as ServerResponse);
  const [a, b] = approvals.list();
  assert.ok(a && b);
  assert.ok(approvals.decide(a.id, 'allow'));
  assert.equal(await first, 'allow');
  sessions.handleEvent({ ...env, event: { kind: 'tool.finished', tool: 'Bash', ok: true } });
  assert.deepEqual(approvals.list(), [b]);
  assert.equal(store.getSession(id)?.status, 'needs_permission');
  assert.ok(approvals.decide(b.id, 'deny'));
  assert.equal(await second, 'deny');
  assert.equal(store.getSession(id)?.status, 'working');
});

test('a parallel question can finish first without losing the permission hook', async t => {
  const { sessions, store, env, input, response } = fixture(t, 'claude-code');
  const approvals = new Approvals(store, sessions, () => {}, () => true);
  t.after(() => approvals.release());
  const first = approvals.wait(env, input, response);
  const question: EventEnvelope = { ...env, event: { kind: 'attention.needed', reason: 'question', tool: 'AskUserQuestion' } };
  sessions.handleEvent(question);
  const second = approvals.wait(question, { tool_input: { questions: [
    { question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] },
  ] } }, new EventEmitter() as ServerResponse);
  const [a, b] = approvals.list();
  assert.ok(a && b);
  assert.ok(approvals.answer(b.id, [[0]]));
  assert.ok(await second);
  assert.equal(store.getSession(id)?.attention?.reason, 'permission');
  assert.deepEqual(approvals.list(), [a]);
  sessions.handleEvent({ ...env, event: { kind: 'turn.ended' } });
  assert.equal(await first, undefined);
  assert.equal(approvals.decide(a.id, 'allow'), false);
});

test('timeouts, disconnects, session changes and desktop release fall back without a decision', async (t) => {
  const { approvals, env, input, sessions, response } = fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let wait = approvals.wait(env, input, response);
  const oldId = approvals.list()[0]!.id;
  t.mock.timers.tick(WAIT_SECONDS * 1000);
  assert.equal(await wait, undefined);
  wait = approvals.wait(env, input, response);
  assert.equal(approvals.decide(oldId, 'allow'), false);
  response.emit('close');
  assert.equal(await wait, undefined);
  wait = approvals.wait(env, input, response);
  approvals.release();
  assert.equal(await wait, undefined);
  wait = approvals.wait(env, input, response);
  sessions.turnInterrupted(id);
  assert.equal(await wait, undefined);
  assert.deepEqual(approvals.list(), []);
});

test('no mobile decision on questions or missing and oversized inputs', (t) => {
  const { approvals, env, input, response } = fixture(t);
  assert.equal(approvals.wait(env, {}, response), undefined);
  assert.equal(approvals.wait(env, { tool_input: { content: 'x'.repeat(32001) } }, response), undefined);
  assert.equal(
    approvals.wait({ ...env, event: { kind: 'attention.needed', reason: 'question' } }, input, response),
    undefined,
  );
  assert.equal(approvals.wait({ ...env, terminalId: null }, input, response), undefined);
});

test('only push services can receive a notification', () => {
  const keys = { p256dh: 'x'.repeat(87), auth: 'x'.repeat(22) };
  assert.ok(subscription({ endpoint: 'https://web.push.apple.com/token', keys }));
  for (const endpoint of [
    'http://127.0.0.1',
    'https://fcm.googleapis.com.evil.net',
    'https://web.push.apple.com@localhost',
  ]) {
    assert.equal(subscription({ endpoint, keys }), null);
  }
});

test('Web Push creates an encrypted request and drops an expired subscription', async (t) => {
  const { default: https } = await import('node:https');
  const { generateVAPIDKeys } = await import('web-push');
  const { randomBytes } = await import('node:crypto');
  const { devices } = fixture(t);
  const token = devices.pair(devices.invite().code, 'Phone')!;
  const device = devices.identify(token)!;
  const keys = { p256dh: generateVAPIDKeys().publicKey, auth: randomBytes(16).toString('base64url') };
  devices.subscribe(device.id, { endpoint: 'https://web.push.apple.com/example', keys });
  let statusCode = 201;
  const sent: Buffer[] = [];
  t.mock.method(https, 'request', (options: { hostname: string }, callback: (res: EventEmitter) => void) => {
    assert.equal(options.hostname, 'web.push.apple.com');
    return Object.assign(new EventEmitter(), {
      write(buffer: Buffer) {
        sent.push(buffer);
      },
      end() {
        const response = Object.assign(new EventEmitter(), { statusCode });
        callback(response);
        response.emit('end');
      },
    });
  });
  assert.equal(await devices.testPush(token), true);
  assert.equal(await devices.testPush(token), false);
  assert.equal(sent.length, 1);
  assert.ok(!sent[0]!.includes('{"test":true}'));
  statusCode = 410;
  devices.notify('request-id');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 2);
  assert.equal(devices.identify(token)?.push, undefined);
});

test('Continue is opt-in per phone and checks the observed turn, action and device before delivery', async (t) => {
  const f = fixture(t);
  const { devices, sessions, env, store } = f;
  const sent: unknown[] = [];
  const terminals = {
    async phoneInput(terminal: string, agent: string, message: string | undefined, current: () => boolean) {
      assert.ok(current());
      sent.push({ terminal, agent, message });
      return true;
    },
  };
  const app = await phoneServer({ ...f, terminals }, devices, f.approvals);
  t.after(() => app.close());
  const token = devices.pair(devices.invite().code, 'Test')!;
  const auth = { ...headers, cookie: '__Host-agentvan_phone=' + token };
  const device = devices.identify(token)!;
  const state = async () => (await app.inject({ url: '/api/state', headers: auth })).json();
  const send = (payload: object) =>
    app.inject({ method: 'POST', url: '/api/sessions/' + id + '/continue', headers: auth, payload });
  sessions.handleEvent({ ...env, event: { kind: 'turn.ended' } });
  assert.equal((await state()).sessions[0].action, undefined);
  assert.equal((await send({ kind: 'message', token: 'fake', message: 'hello' })).statusCode, 403);
  devices.setContinue(device.id, true);
  assert.equal(new Devices(f.config.home).identify(token)?.canContinue, true);
  const ready = (await state()).sessions[0].action;
  assert.equal(ready.kind, 'message');
  for (const message of [' ', '/exit', ' !whoami', 'foo\nbar', '\u001b', '\u007f', 'x'.repeat(1001), 42, undefined]) {
    assert.equal((await send({ ...ready, message })).statusCode, 400);
  }
  assert.equal((await send({ ...ready, kind: 'stop' })).statusCode, 409);
  assert.equal(sent.length, 0);
  const payload = { ...ready, message: 'Testleri de yaz.' };
  const results = await Promise.all([send(payload), send(payload)]);
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
  assert.deepEqual(sent, [{ terminal: terminalId, agent: 'codex', message: payload.message }]);
  assert.equal(store.getSession(id)?.status, 'waiting', 'wait for the actual hook before marking working');
  devices.setContinue(device.id, false);
  assert.equal((await send(payload)).statusCode, 403);
});

for (const agent of ['claude-code', 'codex', 'gemini', 'antigravity']) {
  test(`Continue sends a message and stops the next live ${agent} turn`, async (t) => {
    const f = fixture(t, agent);
    const calls: (string | undefined)[] = [];
    const app = await phoneServer({
      ...f,
      terminals: {
        async phoneInput(terminal, kind, text, current) {
          assert.equal(terminal, terminalId);
          assert.equal(kind, agent);
          assert.ok(current());
          calls.push(text);
          return true;
        },
      },
    }, f.devices, f.approvals);
    t.after(() => app.close());
    const token = f.devices.pair(f.devices.invite().code, 'Phone')!;
    const auth = { ...headers, cookie: '__Host-agentvan_phone=' + token };
    const action = async () => (await app.inject({ url: '/api/state', headers: auth })).json().sessions[0].action;
    const send = (payload: object) =>
      app.inject({ method: 'POST', url: '/api/sessions/' + id + '/continue', headers: auth, payload });
    f.sessions.handleEvent({ ...f.env, event: { kind: 'turn.ended' } });
    assert.equal(await action(), undefined);
    f.devices.setContinue(f.devices.identify(token)!.id, true);
    const ready = await action();
    assert.equal(ready.kind, 'message');
    assert.equal((await send({ ...ready, message: 'Continue' })).statusCode, 200);
    f.sessions.handleEvent({ ...f.env, event: { kind: 'turn.started' } });
    const stop = await action();
    assert.equal(stop.kind, 'stop');
    assert.equal((await send(stop)).statusCode, 200);
    assert.deepEqual(calls, ['Continue', undefined]);
  });
}

test('an interrupt cannot be replayed on another turn or sent to a replaced terminal', async (t) => {
  const f = fixture(t);
  const { devices, sessions, env, store } = f;
  const calls: (string | undefined)[] = [];
  const app = await phoneServer(
    {
      ...f,
      terminals: {
        async phoneInput(_terminal, _agent, text) {
          calls.push(text);
          return true;
        },
      },
    },
    devices,
    f.approvals,
  );
  t.after(() => app.close());
  const token = devices.pair(devices.invite().code, 'Test')!;
  const auth = { ...headers, cookie: '__Host-agentvan_phone=' + token };
  devices.setContinue(devices.identify(token)!.id, true);
  const action = async () => (await app.inject({ url: '/api/state', headers: auth })).json().sessions[0].action;
  const send = (payload: object) =>
    app.inject({ method: 'POST', url: '/api/sessions/' + id + '/continue', headers: auth, payload });
  assert.equal(await action(), undefined);
  sessions.handleEvent({ ...env, event: { kind: 'turn.started' } });
  const first = await action();
  assert.equal(first.kind, 'stop');
  sessions.handleEvent({
    ...env,
    at: new Date(Date.parse(env.at) + 1000).toISOString(),
    event: { kind: 'turn.started' },
  });
  assert.equal((await send(first)).statusCode, 409);
  const stop = await action();
  const t1 = store.getTerminal(terminalId)!;
  store.saveTerminal({ ...t1, currentSessionId: 'other' });
  assert.equal((await send(stop)).statusCode, 409);
  store.saveTerminal(t1);
  assert.equal((await send({ ...stop, message: 'text' })).statusCode, 400);
  assert.equal((await send(stop)).statusCode, 200);
  assert.equal((await send(stop)).statusCode, 409);
  assert.deepEqual(calls, [undefined]);
  assert.equal(store.getTerminal(terminalId)?.closedAt, null);
});

test('structured Claude questions use the original input and cannot be answered with generic approval', async (t) => {
  const f = fixture(t);
  const { store, sessions, devices, response } = f;
  const terminal = 't99999999';
  store.saveTerminal({
    ...store.getTerminal(terminalId)!,
    id: terminal,
    currentSessionId: 'claude',
    agentKind: 'claude-code',
  });
  const env: EventEnvelope = {
    ...f.env,
    terminalId: terminal,
    session: { agentKind: 'claude-code', agentSessionId: 'claude' },
    event: { kind: 'attention.needed', reason: 'question', tool: 'AskUserQuestion' },
  };
  sessions.handleEvent(env);
  const options = [
    { label: 'A', description: 'first' },
    { label: 'B', description: 'second' },
  ];
  const input = {
    questions: [
      { question: 'Which?', header: 'One', options },
      { question: 'Any?', multiSelect: true, options },
      { question: 'Other?', options },
    ],
  };
  const body = { tool_input: input };
  const approvals = new Approvals(
    store,
    sessions,
    () => {},
    () => devices.active.some((d) => d.canContinue),
  );
  const app = await phoneServer(f, devices, approvals);
  t.after(() => app.close());
  const token = devices.pair(devices.invite().code, 'Test')!;
  const auth = { ...headers, cookie: '__Host-agentvan_phone=' + token };
  const device = devices.identify(token)!;
  assert.equal(approvals.wait(env, body, response), undefined);
  devices.setContinue(device.id, true);
  assert.equal(
    approvals.wait(
      { ...env, event: { kind: 'attention.needed', reason: 'question', tool: 'ExitPlanMode' } },
      body,
      response,
    ),
    undefined,
  );
  const wait = approvals.wait(env, body, response);
  const request = (await app.inject({ url: '/api/state', headers: auth })).json().approvals[0];
  assert.equal(request.questions.length, 3);
  assert.equal(approvals.decide(request.id, 'allow'), false);
  const answer = (answers: unknown[]) =>
    app.inject({ method: 'POST', url: '/api/questions/' + request.id, headers: auth, payload: { answers } });
  for (const bad of [[], [[3], [0], 'text'], [[1, 0], [1], 'text'], [[1], [1, 1], 'text'], [[0], [0], ' ']]) {
    assert.equal((await answer(bad)).statusCode, 409);
  }
  const valid = [[1], [0, 1], 'Türkçe'];
  const second = devices.pair(devices.invite().code, 'Other')!;
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/questions/' + request.id,
        headers: { ...headers, cookie: '__Host-agentvan_phone=' + second },
        payload: { answers: valid },
      })
    ).statusCode,
    403,
  );
  assert.equal((await answer(valid)).statusCode, 200);
  assert.deepEqual(await wait, {
    behavior: 'allow',
    updatedInput: { ...input, answers: { 'Which?': 'B', 'Any?': 'A, B', 'Other?': 'Türkçe' } },
  });
  assert.equal((await answer(valid)).statusCode, 409);
  sessions.handleEvent(env);
  const pending = approvals.wait(env, body, response);
  devices.setContinue(device.id, false);
  assert.deepEqual(approvals.list(), []);
  assert.equal(await pending, undefined);
});

for (const agent of ['gemini', 'antigravity']) {
  const call = (tool: string, input: object) => agent === 'gemini'
    ? { session_id: id, hook_event_name: 'BeforeTool', tool_name: tool, tool_input: input }
    : { conversationId: id, hookEventName: 'PreToolUse', toolCall: { id: 'call-1', name: tool, args: input } };
  const command = (text: string) => agent === 'gemini'
    ? call('run_shell_command', { command: text })
    : call('run_command', { CommandLine: text });
  const question = agent === 'gemini'
    ? call('ask_user', { questions: [
        { question: 'Which?', type: 'choice', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] },
        { question: 'Ready?', type: 'yesno' },
        { question: 'Why?', type: 'text' },
      ] })
    : call('ask_question', { questions: [{ question: 'Which?', is_multi_select: true, options: ['A', 'B'] }] });

  async function setup(t: TestContext) {
    const f = fixture(t, agent);
    const { sessions, env, store, devices, pushed } = f;
    sessions.handleEvent({ ...env, event: { kind: 'turn.started' } });
    const token = devices.pair(devices.invite().code, 'Phone')!;
    const auth = { ...headers, cookie: '__Host-agentvan_phone=' + token };
    const device = devices.identify(token)!.id;
    const approvals = new Approvals(store, sessions, (key) => pushed.push(key),
      () => devices.active.some((d) => d.canContinue), () => devices.googleReviews);
    const app = await phoneServer(f, devices, approvals);
    t.after(() => {
      approvals.release();
      return app.close();
    });
    const wait = (body: object, response = new EventEmitter() as ServerResponse) =>
      approvals.reviewGoogle(agent, terminalId, body, response);
    const state = async () => (await app.inject({ url: '/api/state', headers: auth })).json<PhoneState>();
    const post = async (url: string, payload: object) =>
      (await app.inject({ method: 'POST', url: '/api/' + url, headers: auth, payload })).statusCode;
    return { ...f, approvals, device, wait, state, post };
  }

  test(`${agent} reviews are opt-in, bound to each live hook, and preserve CLI policy`, async (t) => {
    const { wait, store, devices, state, post, pushed, config, sessions, env } = await setup(t);
    assert.deepEqual(await wait(command('npm test')), {});
    devices.setGoogleReviews(true);
    assert.equal(new Devices(config.home).googleReviews, true);
    for (const invalid of [
      command(''), command('x'.repeat(32001)), call('read_file', { path: 'test' }),
      call('exit_plan_mode', { plan: 'plan' }), call('toString', {}),
      { ...command('test'), session_id: 'other', conversationId: 'other' },
      { ...command('test'), rootConversationId: 'other', mcp_context: { server: 'test' } },
      { ...command('test'), hook_event_name: 'Notification', hookEventName: 'PostToolUse' },
    ]) assert.deepEqual(await wait(invalid), {});
    assert.equal(store.getSession(id)?.status, 'working');
    assert.deepEqual(pushed, []);
    const first = wait(command('npm test'));
    const second = wait(command('npm run build'));
    const pending = (await state()).approvals;
    assert.equal(pending.length, 2);
    assert.equal(pending[0]?.preTool, true);
    assert.match(pending[0]!.input, /npm test/);
    assert.equal(store.getSession(id)?.status, 'needs_permission');
    const url = 'approvals/' + pending[0]!.id;
    assert.equal(await post(url, { decision: 'always' }), 400);
    assert.equal(await post(url, { decision: 'allow' }), 200);
    assert.deepEqual(await first, { decision: agent === 'gemini' ? 'allow' : 'auto_approve' });
    sessions.handleEvent({ ...env, event: { kind: 'tool.finished', tool: 'shell', ok: true } });
    assert.equal(await post(url, { decision: 'allow' }), 409);
    assert.equal(store.getSession(id)?.status, 'needs_permission');
    assert.equal(await post('approvals/' + pending[1]!.id, { decision: 'deny' }), 200);
    assert.deepEqual(await second, { decision: 'deny', reason: 'The user rejected this tool call on AgentVan mobile.' });
    assert.equal(store.getSession(id)?.status, 'working');
  });

  test(`${agent} keeps a mixed question and tool batch bound to separate hooks`, async t => {
    const { wait, store, devices, device, approvals, sessions, env } = await setup(t);
    devices.setContinue(device, true);
    devices.setGoogleReviews(true);
    const first = wait(command('npm test'));
    const second = wait(question);
    const [a, b] = approvals.list();
    assert.ok(a && b);
    assert.ok(approvals.decide(a.id, 'allow'));
    await first;
    sessions.handleEvent({ ...env, event: { kind: 'tool.finished', tool: 'shell', ok: true } });
    assert.equal(store.getSession(id)?.attention?.reason, 'question');
    assert.deepEqual(approvals.list(), [b]);
    assert.ok(approvals.answer(b.id, agent === 'gemini' ? [[0], [1], 'Yes'] : [[0]]));
    await second;
    assert.equal(store.getSession(id)?.status, 'working');
  });

  test(`${agent} answers require Continue, validate choices and return feedback only to the question hook`, async (t) => {
    const { wait, state, post, devices, store, device, approvals } = await setup(t);
    assert.deepEqual(await wait(question), {});
    devices.setContinue(device, true);
    const pending = wait(question);
    const request = (await state()).approvals[0]!;
    assert.equal(request.questions?.[0]?.multiSelect, true);
    assert.equal(await post('approvals/' + request.id, { decision: 'allow' }), 409);
    const url = 'questions/' + request.id;
    assert.equal(await post(url, { answers: [[4]] }), 409);
    const answers = agent === 'gemini' ? [[0, 1], [1], 'Türkçe'] : [[0, 1]];
    assert.equal(await post(url, { answers }), 200);
    const result = await pending;
    assert.ok('decision' in result && result.decision === 'deny');
    assert.ok('reason' in result && result.reason?.includes('"Which?":"A, B"'));
    if (agent === 'gemini') assert.match(result.reason!, /"Ready\?":"No","Why\?":"Türkçe"/);
    assert.equal(await post(url, { answers }), 409);
    const revoked = wait(question);
    const next = approvals.list()[0]!;
    devices.setContinue(device, false);
    assert.equal(await post('questions/' + next.id, { answers }), 403);
    assert.equal((await state()).approvals.length, 0);
    assert.deepEqual(await revoked, {});
    assert.equal(store.getSession(id)?.status, 'working');
  });

  test(`${agent} returns no decision on disconnect, disable, release, expiry or a newer prompt`, async (t) => {
    const { wait, response, store, devices, approvals, env, sessions } = await setup(t);
    devices.setGoogleReviews(true);
    const disconnected = wait(command('test'), response);
    response.emit('close');
    assert.deepEqual(await disconnected, {});
    const released = wait(command('test'));
    approvals.release();
    assert.deepEqual(await released, {});
    const disabled = wait(command('test'));
    devices.setGoogleReviews(false);
    assert.deepEqual(approvals.list(), []);
    assert.deepEqual(await disabled, {});
    devices.setGoogleReviews(true);
    const expired = wait(command('test'));
    const ticket = approvals.list()[0]!;
    ticket.expires = Date.now() - 1;
    assert.equal(approvals.decide(ticket.id, 'allow'), false);
    assert.deepEqual(await expired, {});
    const stale = wait(command('test'));
    const old = approvals.list()[0]!;
    sessions.handleEvent({ ...env, at: new Date(Date.now() + 5000).toISOString() });
    assert.deepEqual(await stale, {});
    assert.equal(approvals.decide(old.id, 'allow'), false);
    assert.equal(store.getSession(id)?.status, 'needs_permission');
  });
}

async function taskFixture(t: TestContext) {
  const f = fixture(t);
  const { devices, config, store, sessions } = f;
  const cwd = join(realpathSync(config.home), 'example');
  mkdirSync(cwd);
  const token = devices.pair(devices.invite().code, 'Phone')!;
  const device = devices.identify(token)!.id;
  const auth = { ...headers, cookie: '__Host-agentvan_phone=' + token };
  const codex = createCodexAdapter({ port: config.port });
  codex.detect = async () => ({ installed: true });
  const other = { ...codex, detect: async () => ({ installed: false }) };
  const adapters = new Map([
    ['codex', codex],
    ['gemini', other],
  ]);
  const tmux = new Tmux('unused', 'unused', join(config.home, 'tmux.conf'));
  const launches: Parameters<Tmux['newSession']>[0][] = [];
  tmux.newSession = async (o) => {
    launches.push(o);
  };
  const terminals = new TerminalManager(tmux, store, sessions, adapters);
  const app = await phoneServer({ ...f, adapters, terminals }, devices, f.approvals);
  t.after(() => app.close());
  const options = async () => (await app.inject({ headers: auth, url: '/api/tasks/options' })).json();
  const post = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', headers: auth, url: '/api/tasks', payload });
  return { ...f, app, auth, cwd, launches, options, post, device, codex };
}

test('New task requires a separate desktop grant and only exposes available projects to that device', async (t) => {
  const { app, config, devices, device, options, cwd, auth } = await taskFixture(t);
  assert.equal((await app.inject({ headers, url: '/api/tasks/options' })).statusCode, 401);
  for (const url of ['/api/terminals', '/api/projects', '/api/mobile'])
    assert.equal((await app.inject({ url, headers: auth })).statusCode, 404);
  devices.setContinue(device, true);
  assert.deepEqual((await options()).projects, []);
  const second = devices.pair(devices.invite().code, 'Tablet')!;
  assert.ok(devices.allowProject(device, cwd));
  const restored = new Devices(config.home);
  assert.equal(restored.active.find((d) => d.id === device)?.projects?.[0]?.path, cwd);
  const form = await options();
  assert.deepEqual(form.agents, ['codex']);
  assert.deepEqual(form.projects, [{ id: form.projects[0].id, name: 'example' }]);
  assert.ok(!JSON.stringify(form).includes(config.home));
  const response = await app.inject({
    url: '/api/tasks/options',
    headers: { ...headers, cookie: '__Host-agentvan_phone=' + second },
  });
  assert.deepEqual(response.json().projects, []);
  devices.removeProject(device, form.projects[0].id);
  assert.deepEqual((await options()).projects, []);
});

test('New task creates one workspace-write Codex tab and resolves the session after the first hook', async (t) => {
  const { devices, device, cwd, options, post, launches, sessions, env, app, auth } = await taskFixture(t);
  devices.allowProject(device, cwd);
  const form = await options();
  const body = {
    ticket: form.ticket,
    project: form.projects[0].id,
    agent: 'codex',
    prompt: 'Review the tests.\nSummarize findings.',
  };
  for (const extra of [
    { agent: 'shell' },
    { agent: 'gemini' },
    { permissionMode: 'auto' },
    { cwd },
    { resumeSessionId: id },
    { prompt: ' ' },
    { prompt: '--help' },
    { prompt: ' /clear' },
    { prompt: '!command' },
    { prompt: 'a\u001bb' },
    { prompt: 'a'.repeat(4001) },
  ])
    assert.equal((await post({ ...body, ...extra })).statusCode, 400);
  assert.equal((await post({ ...body, project: cwd })).statusCode, 403);
  assert.equal(launches.length, 0);
  const results = await Promise.all([post(body), post(body)]);
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
  assert.equal(launches.length, 1);
  const launch = launches[0]!;
  assert.equal(launch.cwd, cwd);
  assert.ok(launch.shellCommand?.includes(body.prompt));
  assert.ok(launch.shellCommand?.includes('workspace-write'));
  assert.ok(launch.shellCommand?.includes('on-request'));
  assert.deepEqual(results.find((r) => r.statusCode === 200)!.json(), { terminalId: launch.id });
  const nextId = '01812345-9da3-7801-a345-111111113333';
  sessions.handleEvent({
    ...env,
    terminalId: launch.id,
    cwd,
    session: { agentKind: 'codex', agentSessionId: nextId },
    event: { kind: 'turn.started', prompt: body.prompt },
  });
  const state = (await app.inject({ url: '/api/state', headers: auth })).json();
  assert.equal(state.sessions.find((s: { id: string }) => s.id === nextId).terminalId, launch.id);
  assert.equal(state.canContinue, false);
});

test('New task fails closed when a project changes, a grant is revoked mid-launch or the CLI fails', async (t) => {
  const { devices, device, cwd, options, post, launches, codex, store } = await taskFixture(t);
  devices.allowProject(device, cwd);
  const task = async () => {
    const { ticket, projects } = await options();
    return { ticket, project: projects[0].id, agent: 'codex', prompt: 'Review tests' };
  };
  const original = await task();
  renameSync(cwd, cwd + '-old');
  mkdirSync(cwd);
  assert.equal((await post(original)).statusCode, 403);
  assert.deepEqual((await options()).projects, []);
  devices.allowProject(device, cwd);
  const pending = await task();
  codex.detect = async () => {
    devices.removeProject(device, pending.project);
    return { installed: true };
  };
  assert.equal((await post(pending)).statusCode, 409);
  assert.equal(launches.length, 0);
  assert.equal(store.listTerminals({ openOnly: true }).length, 1);
  codex.detect = async () => ({ installed: true });
  devices.allowProject(device, cwd);
  const failed = await task();
  codex.buildLaunch = () => {
    throw new Error('private ' + cwd);
  };
  const result = await post(failed);
  assert.equal(result.statusCode, 409);
  assert.ok(!result.body.includes(cwd));
  assert.equal(launches.length, 0);
});

async function reviewFixture(t: TestContext) {
  const f = fixture(t);
  const { devices, config } = f;
  const root = realpathSync(config.home);
  const cwd = join(root, 'widget');
  mkdirSync(cwd);
  const token = devices.pair(devices.invite().code, 'Reader')!;
  const device = devices.identify(token)!.id;
  const auth = { ...headers, cookie: '__Host-agentvan_phone=' + token };
  const run = {
    id: 'allowed-run',
    cwd,
    branch: 'main',
    phase: 'review',
    goal: 'Review mobile',
    updatedAt: f.env.at,
    leader: 'codex',
    plan: { tasks: [{ id: 'first', brief: 'Cover reviews', agent: 'codex' }], checks: [['npm', 'test']] },
    evidence: ['["npm","test"] ✓\nprivate output'],
    pendingDecision: { kind: 'approve_delivery', title: 'Approve local delivery', detail: 'private detail' },
    work: { first: { status: 'done', workspace: '/private/worker' } },
    diff: 'diff --git a/a b/a\n@@ -1 +1 @@\n-old\n+new\n',
    note: 'private note',
    accountAssignments: [{ id: 'private account' }],
  } as unknown as OrchestrationRun;
  const other = { ...run, id: 'other-run', cwd: root, goal: 'private goal' };
  const orchestration = {
    summaries: () => [run, other].map((r) => ({ ...r, pendingDecision: r.pendingDecision ?? null })),
    get: (id: string) => (id === run.id ? run : other),
  };
  const app = await phoneServer({ ...f, orchestration }, devices, f.approvals);
  t.after(() => app.close());
  const get = (url: string) => app.inject({ url, headers: auth });
  const state = async () => (await get('/api/state')).json<PhoneState>();
  const grant = () => {
    assert.ok(devices.allowProject(device, cwd, 'reviews'));
    return devices.identify(token)!.reviews![0]!.id;
  };
  return { ...f, root, cwd, device, auth, app, get, grant, state, run };
}

test('Review grants are opt-in, independent of launches, and bound to one phone and directory', async (t) => {
  const { devices, device, cwd, state, grant, app, get, config } = await reviewFixture(t);
  devices.setContinue(device, true);
  devices.allowProject(device, cwd);
  const launch = devices.active[0]!.projects![0]!;
  assert.deepEqual((await state()).reviews, []);
  assert.equal((await get('/api/review/' + launch.id + '/runs')).statusCode, 404);
  const id = grant();
  const url = '/api/review/' + id + '/runs';
  assert.equal(new Devices(config.home).active[0]!.reviews![0]!.id, id);
  assert.deepEqual((await state()).reviews, [{ id, name: 'widget' }]);
  assert.equal((await app.inject({ url, headers })).statusCode, 401);
  const second = devices.pair(devices.invite().code, 'Tablet')!;
  assert.equal(
    (await app.inject({ url, headers: { ...headers, cookie: '__Host-agentvan_phone=' + second } })).statusCode,
    404,
  );
  devices.removeProject(device, id, 'reviews');
  assert.equal((await get(url)).statusCode, 404);
  assert.equal(devices.active[0]!.projects![0]!.id, launch.id);
  const fresh = grant();
  renameSync(cwd, cwd + '-old');
  mkdirSync(cwd);
  assert.equal((await get('/api/review/' + fresh + '/runs')).statusCode, 404);
});

test('Review restricts the working tree diff to the granted folder and counts untracked files without exposing them', async (t) => {
  const { root, cwd, grant, get } = await reviewFixture(t);
  const url = '/api/review/' + grant() + '/changes';
  assert.equal((await get(url)).statusCode, 409);
  await git(root, ['init', '-b', 'main']);
  writeFileSync(join(root, 'unrelated'), 'outside\n');
  writeFileSync(join(cwd, 'tracked file'), 'before\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'initial']);
  assert.deepEqual((await get(url)).json(), { diff: { files: [], truncated: false }, untracked: 0 });
  writeFileSync(join(root, 'unrelated'), 'private outside\n');
  writeFileSync(join(cwd, 'tracked file'), 'after\n');
  await git(cwd, ['add', 'tracked file']);
  writeFileSync(join(cwd, 'tracked file'), 'after\nunstaged\n');
  writeFileSync(join(cwd, 'private-notes'), 'private untracked');
  const response = await get(url + '?cwd=' + encodeURIComponent(root));
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.ok(!response.body.includes('private'));
  assert.deepEqual((await get(url + '?stats=1')).json(), {
    count: 1,
    added: 2,
    removed: 1,
    names: ['tracked file'],
    untracked: 1,
  });
  const value = response.json();
  assert.equal(value.untracked, 1);
  assert.deepEqual(value.diff.files, [
    { name: 'tracked file', added: 2, removed: 1, lines: ['@@ -1 +1,2 @@', '-before', '+after', '+unstaged'] },
  ]);
});

test('Review exposes a read-only run projection with no private activity, account or check logs', async (t) => {
  const { grant, get, app, auth, run } = await reviewFixture(t);
  const url = '/api/review/' + grant() + '/runs';
  const list = await get(url);
  assert.deepEqual(
    list.json().map((r: { id: string }) => r.id),
    [run.id],
  );
  assert.ok(!list.body.includes('private'));
  assert.equal((await get(url + '/other-run')).statusCode, 404);
  const result = await get(url + '/' + run.id);
  assert.ok(!result.body.includes('private'));
  assert.equal(result.json().decision, 'Approve local delivery');
  assert.equal(result.json().tasks[0].status, 'done');
  assert.deepEqual(result.json().checks, [{ command: 'npm test', status: 'passed' }]);
  assert.equal(result.json().diff.files[0].added, 1);
  assert.equal(
    (await app.inject({ url: url + '/' + run.id, method: 'POST', headers: auth, payload: { action: 'apply' } }))
      .statusCode,
    404,
  );
  assert.equal((await get('/api/orchestration/runs')).statusCode, 404);
  run.phase = 'running';
  const running = (await get(url + '/' + run.id)).json();
  assert.equal(running.diff, undefined);
  assert.equal(running.checks[0].status, 'pending');
});

test('Review marks incomplete previews and omits binary payloads', () => {
  const header = 'diff --git a/image b/image\n';
  const patch = preview(
    header + 'GIT binary patch\nliteral 123\nsecret\n' + header + '@@ -1 +1 @@\n+' + 'x'.repeat(1100),
  );
  assert.equal(patch.truncated, true);
  assert.deepEqual(patch.files[0]?.lines, ['Binary content hidden']);
  assert.ok(!JSON.stringify(patch).includes('secret'));
  assert.equal(patch.files[1]?.lines[1]?.length, 1001);
  assert.equal(preview(header.repeat(55)).files.length, 50);
  assert.equal(preview(header + '+a\n'.repeat(1800)).truncated, true);
  assert.equal(preview(header + 'a'.repeat(100000)).truncated, true);
});

test('Codex stays busy across compaction and ignores late Stop and SessionEnd hooks', async (t) => {
  const f = fixture(t);
  const { devices, sessions, store } = f;
  const codex = createCodexAdapter({ port: f.config.port });
  const hooks = (name: string, body: object = {}) => {
    const [event] = codex.parseEvent(
      { session_id: id, hook_event_name: name, ...body },
      { 'x-agentvan-terminal': terminalId },
    );
    sessions.handleEvent(event!);
  };
  const app = await phoneServer({ ...f, terminals: { phoneInput: async () => false } }, devices, f.approvals);
  t.after(() => app.close());
  const token = devices.pair(devices.invite().code, 'Phone')!;
  devices.setContinue(devices.identify(token)!.id, true);
  const auth = { ...headers, cookie: '__Host-agentvan_phone=' + token };
  const current = async () => (await app.inject({ url: '/api/state', headers: auth })).json<PhoneState>().sessions[0]!;

  hooks('UserPromptSubmit', { turn_id: 'a' });
  hooks('PostToolUse', { turn_id: 'a' });
  hooks('SessionStart', { source: 'compact' });
  assert.equal((await current()).status, 'working');
  hooks('SessionStart', { source: 'startup' });
  hooks('PostToolUse', { turn_id: 'a' });
  assert.equal((await current()).action?.kind, 'stop');
  hooks('PermissionRequest', { turn_id: 'a' });
  hooks('SessionStart', { source: 'compact' });
  assert.equal((await current()).status, 'needs_permission');
  assert.equal((await current()).action, undefined);
  hooks('PostToolUse', { turn_id: 'a' });
  hooks('Stop', { turn_id: 'a' });
  assert.equal((await current()).action?.kind, 'message');

  hooks('UserPromptSubmit', { turn_id: 'b' });
  hooks('Stop', { turn_id: 'a' });
  assert.equal((await current()).status, 'working');
  hooks('SessionEnd', { session_id: '01812345-9da3-7801-a345-111111113333' });
  assert.equal(store.getTerminal(terminalId)?.currentSessionId, id);
  assert.equal((await current()).action?.kind, 'stop');
  hooks('Stop', { turn_id: 'b' });
  hooks('PostToolUse', { turn_id: 'a' });
  assert.equal((await current()).action?.kind, 'message');
});

test('phone conversation pages stay ordered across new messages and never expose tool output or closed tabs', async (t) => {
  const { search, get, sessions } = await reviewFixture(t);
  const url = '/api/messages/' + id;
  for (let i = 0; i < 27; i++) {
    search.add(id, [{ id: String(i), at: null, kind: i % 2 ? 'assistant' : 'user', text: String(i) }]);
    search.add(id, [{ id: 'tool' + i, at: null, kind: 'tool', name: 'private', summary: 'private' }]);
  }
  search.add('other', [{ id: 'other', kind: 'user', at: null, text: 'private' }]);
  const page = async (before?: number) => (await get(url + (before ? '?before=' + before : ''))).json<PhoneMessage[]>();
  const latest = await page();
  assert.equal(latest.length, 12);
  search.add(id, [{ id: 'new', at: null, kind: 'assistant', text: 'x'.repeat(5000) }]);
  const middle = await page(latest[0]!.id);
  const oldest = await page(middle[0]!.id);
  assert.deepEqual(
    [...oldest, ...middle, ...latest].map((m) => m.text),
    Array.from({ length: 27 }, (_, i) => String(i)),
  );
  const last = (await page()).at(-1)!;
  assert.equal(last.truncated, true);
  assert.equal(last.text.length, 4000);
  for (const bad of ['-1', '0', '1.5', 'a', '1&before=2', '9007199254740992'])
    assert.equal((await get(url + '?before=' + bad)).statusCode, 400);
  sessions.terminalClosed(terminalId);
  assert.equal((await get(url + '?before=20')).statusCode, 404);
});

async function trackingFixture(t: TestContext, agentKind = 'codex') {
  const f = fixture(t, agentKind);
  const sent: { endpoint: string; payload: object }[] = [];
  const devices = new Devices(f.config.home, async (sub, payload) => {
    sent.push({ endpoint: sub.endpoint, payload: JSON.parse(String(payload)) });
    return { statusCode: 201, headers: {}, body: '' };
  });
  const app = await phoneServer(f, devices, f.approvals);
  t.after(() => app.close());
  const pair = (name: string) => {
    const token = devices.pair(devices.invite().code, name)!;
    const device = devices.identify(token)!.id;
    const auth = { ...headers, cookie: '__Host-agentvan_phone=' + token };
    const endpoint = 'https://web.push.apple.com/' + name;
    return {
      token,
      device,
      endpoint,
      subscribe: () => devices.subscribe(device, { endpoint, keys: { auth: 'x'.repeat(22), p256dh: 'x'.repeat(87) } }),
      watch: (enabled: unknown, session = id) =>
        app.inject({ method: 'POST', url: '/api/sessions/' + session + '/watch', headers: auth, payload: { enabled } }),
      state: async () => (await app.inject({ url: '/api/state', headers: auth })).json<PhoneState>().sessions[0],
    };
  };
  const event = (event: EventEnvelope['event'], turnId?: string) => f.sessions.handleEvent({ ...f.env, event, turnId });
  return { ...f, devices, sent, pair, event };
}

test('Claude waiting for background subagents stays working and only the final Stop notifies the phone', async t => {
  const { sessions, store, sent, pair } = await trackingFixture(t, 'claude-code');
  const phone = pair('phone');
  phone.subscribe();
  await phone.watch(true);
  const hook = (hook_event_name: string, fields = {}) => {
    const [env] = parseHook({ hook_event_name, session_id: id, ...fields },
      { 'x-agentvan-terminal': terminalId }, new Date().toISOString());
    sessions.handleEvent(env!);
  };
  const a = { id: 'a', type: 'subagent', status: 'running' };
  const b = { ...a, id: 'b' };
  const shell = { id: 'c', type: 'shell', status: 'running' };
  hook('UserPromptSubmit');
  hook('SubagentStart', { agent_id: a.id });
  hook('SubagentStart', { agent_id: b.id });
  hook('Stop', { background_tasks: [shell, a, b] });
  assert.equal((await phone.state())!.status, 'working');
  assert.equal(store.getSession(id)!.unread, false);
  hook('SubagentStop', { agent_id: a.id });
  hook('UserPromptSubmit');
  hook('Stop', { background_tasks: [b] });
  hook('SubagentStop', { agent_id: b.id });
  assert.equal((await phone.state())!.status, 'working');
  assert.deepEqual(sent, []);
  hook('UserPromptSubmit');
  hook('Stop', { background_tasks: [shell, { ...b, status: 'completed' }] });
  const ready = (await phone.state())!;
  assert.equal(ready.status, 'waiting');
  assert.equal(store.getSession(id)!.unread, true);
  assert.deepEqual(sent, [{ endpoint: phone.endpoint, payload: { watch: ready.watchId, result: 'done' } }]);
});

test('following requires a live session, persists per phone and delivers only an opaque key and the outcome', async (t) => {
  const { devices, config, sent, event, pair, sessions } = await trackingFixture(t);
  const phone = pair('phone');
  const tablet = pair('tablet');
  assert.equal((await phone.watch(true)).statusCode, 409);
  phone.subscribe();
  tablet.subscribe();
  assert.equal((await phone.watch('true')).statusCode, 400);
  assert.equal((await phone.watch(true, 'private')).statusCode, 404);
  assert.equal((await phone.watch(true)).statusCode, 200);
  const watch = (await phone.state())!.watchId;
  assert.ok(watch && watch !== id);
  assert.equal(new Devices(config.home).identify(phone.token)!.watches![0]!.key, watch);
  assert.equal((await tablet.state())!.watchId, undefined);
  assert.equal((await phone.watch(true)).statusCode, 200);
  event({ kind: 'turn.started', prompt: 'private' }, 'a');
  event({ kind: 'session.started', source: 'compact' });
  event({ kind: 'tool.finished', tool: 'private', ok: false }, 'a');
  event({ kind: 'attention.needed', reason: 'permission' }, 'a');
  event({ kind: 'turn.ended', lastMessage: 'private' }, 'a');
  event({ kind: 'turn.ended' }, 'a');
  sessions.markSeen(id);
  event({ kind: 'turn.started' }, 'b');
  event({ kind: 'turn.ended' }, 'a');
  event({ kind: 'turn.failed', error: 'private' });
  event({ kind: 'turn.failed' });
  event({ kind: 'turn.started' }, 'c');
  sessions.turnInterrupted(id);
  assert.deepEqual(
    sent,
    ['done', 'failed', 'stopped'].map((result) => ({ endpoint: phone.endpoint, payload: { watch, result } })),
  );
  await phone.watch(false);
  assert.equal((await phone.state())!.watchId, undefined);
  event({ kind: 'turn.started' });
  event({ kind: 'turn.ended' });
  await tablet.watch(true);
  devices.revoke(tablet.device);
  event({ kind: 'turn.started' });
  event({ kind: 'turn.ended' });
  assert.equal(sent.length, 3);
  sessions.terminalClosed(terminalId);
  assert.equal((await phone.watch(true)).statusCode, 404);
});

test('rollout errors are failures, completions are deduplicated and replaced tabs cannot notify', async (t) => {
  const { pair, event, sessions, env, store, sent } = await trackingFixture(t);
  const phone = pair('phone');
  phone.subscribe();
  await phone.watch(true);
  const watch = (await phone.state())!.watchId;
  const summary = emptySummary();
  const record = (n: number, turn: string, error?: object) => {
    const timestamp = new Date(Date.parse(env.at) + 1000 * n).toISOString();
    const payload = { type: 'task_complete', turn_id: turn, error };
    foldLine(summary, JSON.stringify({ timestamp, type: 'event_msg', payload }));
    sessions.applyTranscript({
      sessionId: id,
      agentKind: 'codex',
      transcriptPath: '/example.jsonl',
      summary,
      offset: n,
      fileModifiedAt: timestamp,
    });
  };
  event({ kind: 'turn.started' }, 'a');
  record(1, 'a', { message: 'private' });
  assert.equal(store.getSession(id)!.status, 'error');
  event({ kind: 'turn.started' }, 'b');
  record(2, 'b');
  event({ kind: 'turn.ended' }, 'b');
  event({ kind: 'turn.started' }, 'c');
  store.saveTerminal({ ...store.getTerminal(terminalId)!, currentSessionId: 'other' });
  event({ kind: 'turn.ended' }, 'c');
  assert.deepEqual(
    sent.map((s) => s.payload),
    [
      { watch, result: 'failed' },
      { watch, result: 'done' },
    ],
  );
});

async function chatFixture(t: TestContext, agent: ChatAgent = 'claude-code') {
  const f = fixture(t);
  const notifications: { endpoint: string; payload: object }[] = [];
  const devices = new Devices(f.config.home, async (sub, payload) => {
    notifications.push({ endpoint: sub.endpoint, payload: JSON.parse(String(payload)) });
    return { statusCode: 201, headers: {}, body: '' };
  });
  const cwd = realpathSync(f.config.home);
  let emit!: (event: ChatEvent) => void;
  const steered: string[] = [];
  const provider: ChatProvider = (_chat, _resume, _text, send) => {
    emit = send;
    return { interrupt() {}, close() {}, async steer(_id, text) { steered.push(text); } };
  };
  const chats = new ChatService(f.db, { [agent]: provider }, () => {});
  const adapters = new Map([['codex', {
    detect: async () => ({ installed: true, kind: 'codex' as const }),
    listModels: async () => [{ value: 'sample', label: 'Sample', efforts: [] }],
  }]]);
  const app = await phoneServer({ ...f, chats, adapters }, devices, f.approvals);
  t.after(() => app.close());
  const chat = chats.command({ action: 'create', agent, cwd, turnId: randomUUID(), model: '', text: 'Private first prompt' });
  if (agent !== 'claude-code') emit({ type: 'session', id: randomUUID() });
  const token = devices.pair(devices.invite().code, 'shared')!;
  const device = devices.identify(token)!.id;
  const auth = { ...headers, cookie: '__Host-agentvan_phone=' + token };
  const url = '/api/chat/' + chat.id;
  const get = (path = url) => app.inject({ url: path, headers: auth });
  const list = async () => (await get('/api/state')).json<PhoneState>().chats;
  const grant = () => devices.identify(token)?.chatProjects?.[0]?.id;
  const post = (body: object) => app.inject({ method: 'POST', url, headers: auth,
    payload: { grant: grant(), turnId: chat.turnId, ...body } });
  return { chat, chats, auth, notifications, steered, send: (e: ChatEvent) => emit(e), devices, device, cwd, get, list, grant, post, app, url };
}

test('machine overview follows the exact phone grants and returns only switcher fields', async t => {
  const { devices, device, app, cwd, chat, get, grant, send } = await chatFixture(t, 'codex');
  const url = '/api/machine';
  assert.equal((await app.inject({ url, headers })).statusCode, 401);
  const overview = async () => (await get(url)).json();
  assert.deepEqual(await overview(), { machineId: devices.machineId, working: 0, waiting: 0, rows: [], requests: [] });
  devices.allowProject(device, cwd, 'chatProjects');
  const state = (await get('/api/state')).json<PhoneState>();
  assert.match(state.machineId!, /^[a-f0-9]{32}$/);
  assert.deepEqual(await overview(), {
    machineId: state.machineId, working: 1, waiting: 0, requests: [],
    rows: [{ id: chat.id, title: state.chats[0]!.title || state.chats[0]!.project, status: 'working' }],
  });
  send({ type: 'end' });
  devices.removeProject(device, grant()!, 'chatProjects');
  assert.deepEqual((await overview()).rows, []);
  devices.revoke(device);
  assert.equal((await get(url)).statusCode, 401);
});

test('background activity sends only shared counts, retries pending starts, and stops on revocation', async t => {
  const { devices, device, app, auth, cwd, grant, send, chats } = await chatFixture(t, 'codex');
  const channel = '8'.repeat(64);
  const url = '/api/push/activity';
  const calls: unknown[] = [];
  let pending = false;
  devices.ios.activity = async (...args) => {
    calls.push(args);
    if (pending) throw new Error('pending');
    return true;
  };
  const revoked: string[] = [];
  devices.ios.revoke = id => { revoked.push(id); };
  const sync = (time = 1000) => devices.syncActivities(chats.activeChats(), time);
  await sync();
  assert.equal(calls.length, 0);
  const register = (headers: typeof auth, value = channel) =>
    app.inject({ url, method: 'POST', headers, payload: { channel: value } });
  assert.equal((await register(auth, 'oops')).statusCode, 400);
  assert.equal((await register(auth)).statusCode, 200);
  const state = await app.inject({ url: '/api/state', headers: auth });
  assert.equal(state.json().iosActivity, true);
  assert.equal(state.json().iosAlerts, false);
  assert.ok(!state.body.includes(channel));
  await sync();
  devices.allowProject(device, cwd, 'chatProjects');
  pending = true;
  await sync();
  pending = false;
  await sync();
  await sync();
  assert.deepEqual(calls, [[channel, 0, 0], [channel, 1, 0], [channel, 1, 0]]);
  await sync(541000);
  assert.equal(calls.length, 4);
  send({ type: 'request', request: { id: 'patch', tool: 'Patch',
    changes: [{ path: 'x', diff: '+one', kind: 'add' }] }, answer() {} });
  await sync();
  assert.deepEqual(calls.at(-1), [channel, 0, 1]);
  devices.removeProject(device, grant()!, 'chatProjects');
  await sync();
  assert.deepEqual(calls.at(-1), [channel, 0, 0]);
  assert.equal((await app.inject({ url, method: 'DELETE', headers: auth })).statusCode, 200);
  await sync();
  assert.equal(calls.length, 6);
  assert.deepEqual(revoked, [channel]);
  send({ type: 'cancel', id: 'patch' });
  send({ type: 'end' });
});

test('draft keys require opt-in, Continue and the original device and folder grant', async t => {
  const { devices, device, cwd, get, grant, send, app, auth } = await chatFixture(t);
  send({ type: 'end' });
  const change = (enabled: unknown) => app.inject({ method: 'POST', url: '/api/drafts', headers: auth, payload: { enabled } });
  const keys = async () => (await get('/api/state')).json<PhoneState>().draftKeys;
  devices.allowProject(device, cwd, 'chatProjects');
  assert.equal((await change(true)).statusCode, 403);
  devices.setContinue(device, true);
  assert.equal(await keys(), undefined);
  assert.equal((await change('yes')).statusCode, 400);
  assert.equal((await change(true)).statusCode, 200);
  const first = grant()!;
  const secret = (await keys())![first]!;
  assert.equal(Buffer.from(secret, 'base64').length, 32);
  await change(true);
  assert.equal((await keys())![first], secret);
  devices.setChatCreation(device, first, true);
  devices.setChatAccess(device, first, { gitHandoff: true });
  assert.equal(grant(), first);
  assert.equal((await keys())![first], secret);
  devices.removeProject(device, first, 'chatProjects');
  devices.allowProject(device, cwd, 'chatProjects');
  assert.equal((await keys())![first], undefined);
  assert.notEqual((await keys())![grant()!], secret);
  await change(false);
  assert.equal(await keys(), undefined);
  await change(true);
  devices.setContinue(device, false);
  devices.setContinue(device, true);
  assert.equal(await keys(), undefined);
  devices.revoke(device);
  assert.equal((await change(true)).statusCode, 401);
});

test('phone setup counts current shared folders even when the folder has no chats', async t => {
  const { devices, device, cwd, get, grant, send } = await chatFixture(t);
  send({ type: 'end' });
  const state = async () => (await get('/api/state')).json<PhoneState>();
  assert.equal((await state()).sharedChatFolders, 0);
  const empty = join(cwd, 'empty');
  mkdirSync(empty);
  devices.allowProject(device, empty, 'chatProjects');
  const shared = await state();
  assert.equal(shared.sharedChatFolders, 1);
  assert.deepEqual(shared.chats, []);
  assert.equal(shared.canContinue, false);
  assert.equal(shared.canCreateChat, false);
  renameSync(empty, join(cwd, 'renamed'));
  assert.equal((await state()).sharedChatFolders, 0);
  devices.removeProject(device, grant()!, 'chatProjects');
  assert.equal((await state()).sharedChatFolders, 0);
});

test('chat result alerts are opt-in, private, queue-aware and scoped to one grant', async t => {
  const { devices, device, cwd, grant, chat, chats, send, notifications, app, auth, url, list } = await chatFixture(t);
  const watch = (enabled: boolean, id = grant()) => app.inject({ method: 'POST', url: url + '/watch', headers: auth,
    payload: { enabled, grant: id } });
  assert.equal((await watch(true)).statusCode, 403);
  devices.allowProject(device, cwd, 'chatProjects');
  assert.equal((await watch(true)).statusCode, 409);
  devices.subscribe(device, { endpoint: 'https://web.push.apple.com/test', keys: { auth: 'test', p256dh: 'test' } });
  assert.equal((await watch(true)).statusCode, 200);
  devices.setChatCreation(device, grant()!, true);
  devices.setChatAccess(device, grant()!, { gitHandoff: true });
  assert.equal((await list())[0]?.following, true);
  chats.command({ action: 'queue', id: chat.id, turnId: chat.turnId, text: 'later', messageId: randomUUID() });
  send({ type: 'end' });
  assert.equal(notifications.length, 0);
  send({ type: 'end' });
  assert.deepEqual(notifications.map(n => n.payload), [{ chat: chat.id, result: 'done' }]);
  devices.subscribe(device);
  assert.ok(!(await list())[0]?.following);
  devices.notifyChatResult(chat.id, cwd, 'done');
  devices.subscribe(device, { endpoint: 'https://web.push.apple.com/test', keys: { auth: 'test', p256dh: 'test' } });
  assert.ok((await list())[0]?.following);
  assert.equal((await watch(false)).statusCode, 200);
  devices.notifyChatResult(chat.id, cwd, 'failed');
  assert.equal((await watch(true)).statusCode, 200);
  const old = grant()!;
  devices.removeProject(device, old, 'chatProjects');
  devices.allowProject(device, cwd, 'chatProjects');
  assert.equal((await watch(true, old)).statusCode, 403);
  assert.ok(!(await list())[0]?.following);
  devices.notifyChatResult(chat.id, cwd, 'stopped');
  assert.equal(notifications.length, 1);
});

test('phone exposes archive state, stable turn keys and effective new chat permissions', async t => {
  const { devices, device, cwd, grant, get, list, chats, chat, send } = await chatFixture(t);
  const canCreate = async () => (await get('/api/state')).json<PhoneState>().canCreateChat;
  devices.allowProject(device, cwd, 'chatProjects');
  assert.equal(await canCreate(), false);
  devices.setChatCreation(device, grant()!, true);
  assert.equal(await canCreate(), false);
  devices.setContinue(device, true);
  assert.equal(await canCreate(), true);
  send({ type: 'end' });
  chats.setArchived({ chats: [{ id: chat.id, turnId: chat.turnId }], archived: true });
  assert.equal((await list())[0]?.archived, true);
  assert.equal((await get()).json().messages[0].turnKey, chat.turnId);
});

test('phone replies preserve desktop tools and permissions while rejecting client overrides', async t => {
  for (const agent of ['codex', 'claude-code'] as const) {
    const { devices, device, cwd, post, list, send, chats, chat, grant } = await chatFixture(t, agent);
    devices.allowProject(device, cwd, 'chatProjects');
    send({ type: 'end' });
    const turnId = randomUUID();
    const turn = chats.command({ action: 'send', id: chat.id, previous: chat.turnId, turnId, text: 'desktop',
      ...(agent === 'codex' ? { codexProfile: 'full', permission: 'auto' } :
        { claudeProfile: 'full', permission: 'accept-edits' }) });
    if (agent === 'codex') send({ type: 'session', id: randomUUID() });
    const confirmedSessionId = chats.get(chat.id).sessionId;
    const reply = { action: 'send', turnId, text: 'next' };
    devices.setContinue(device, true);
    assert.equal((await post(reply)).statusCode, 409);
    assert.equal((await list())[0]?.action, 'stop');
    send({ type: 'end' });
    assert.equal((await list())[0]?.action, 'send');
    assert.equal((await post({ ...reply, action: 'send-safe' })).statusCode, 409);
    assert.equal((await post({ ...reply, text: '/command' })).statusCode, 400);
    assert.equal((await post({ ...reply, turnId: chat.turnId })).statusCode, 409);
    devices.setContinue(device, false);
    assert.equal((await list())[0]?.action, undefined);
    assert.equal((await post(reply)).statusCode, 403);
    devices.setContinue(device, true);
    const old = grant()!;
    devices.removeProject(device, old, 'chatProjects');
    devices.allowProject(device, cwd, 'chatProjects');
    assert.equal((await post({ ...reply, grant: old })).statusCode, 403);
    assert.equal(chats.get(chat.id).turnId, turnId);
    // The route preserves the chat's existing settings. Extra client-supplied settings cannot change them.
    assert.equal((await post({ ...reply, permission: 'full', confirmFull: true, codexProfile: 'core' })).statusCode, 200);
    const next = chats.get(chat.id);
    assert.equal(next.sessionId, confirmedSessionId ?? turn.sessionId);
    if (agent === 'codex') {
      assert.equal(next.permission, 'auto');
      assert.equal(next.codexProfile, 'full');
      assert.equal(next.claudeProfile, undefined);
    } else {
      assert.equal(next.permission, 'accept-edits');
      assert.equal(next.claudeProfile, 'full');
      assert.equal(next.codexProfile, undefined);
    }
    assert.equal((await post(reply)).statusCode, 409);
    send({ type: 'end' });
    assert.equal((await list())[0]?.action, 'send');
  }
});

test('phone replies preserve auto mode and cannot bypass a pending approval request', async t => {
  const { devices, device, cwd, post, list, send, chats, chat } = await chatFixture(t, 'codex');
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  send({ type: 'end' });
  const turnId = randomUUID();
  chats.command({ action: 'send', id: chat.id, previous: chat.turnId, turnId, text: 'desktop', permission: 'auto' });
  const next = { action: 'send', turnId, text: 'continue' };
  send({ type: 'request', request: { id: 'patch', tool: 'Patch',
    changes: [{ path: 'x', diff: '+one', kind: 'add' }] }, answer() {} });
  assert.equal((await list())[0]?.action, 'decide');
  assert.equal((await post(next)).statusCode, 409);
  send({ type: 'cancel', id: 'patch' });
  send({ type: 'end' });
  assert.equal((await list())[0]?.action, 'send');
  assert.equal((await post(next)).statusCode, 200);
  assert.equal(chats.get(chat.id).permission, 'auto');
  let approved = false;
  send({ type: 'request', request: { id: 'new', tool: 'Patch',
    changes: [{ path: 'x', diff: '+one', kind: 'add' }] }, answer(value) { approved = value; } });
  assert.equal((await list())[0]?.action, 'decide');
  assert.equal(approved, false);
  send({ type: 'cancel', id: 'new' });
  send({ type: 'end' });
});

test('a one-turn Full access turn accepts no phone steering or decisions and expires before a phone reply', async t => {
  const { devices, device, cwd, post, list, send, chats, chat, steered } = await chatFixture(t, 'codex');
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  send({ type: 'end' });
  const turnId = randomUUID();
  chats.command({ action: 'send', id: chat.id, previous: chat.turnId, turnId, text: 'desktop', permission: 'full', confirmFull: true });
  assert.equal((await list())[0]?.canQueue, true);
  assert.equal((await list())[0]?.canSteer, false);
  assert.equal((await post({ action: 'steer', turnId, text: 'run this too', messageId: randomUUID() })).statusCode, 409);
  assert.deepEqual(steered, []);
  let answered = false;
  send({ type: 'request', request: { id: 'question', tool: 'AskUserQuestion',
    questions: [{ id: 'q', question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }], multiSelect: false, allowCustom: false }] },
    answer() { answered = true; } });
  assert.equal((await list())[0]?.action, undefined);
  assert.equal((await post({ action: 'decide', turnId, requestId: 'question', allow: true, choice: 0 })).statusCode, 409);
  assert.equal(answered, false);
  send({ type: 'cancel', id: 'question' });
  send({ type: 'end' });
  assert.equal((await list())[0]?.action, 'send');
  assert.equal((await post({ action: 'send', turnId, text: 'continue' })).statusCode, 200);
  assert.equal(chats.get(chat.id).permission, 'supervised');
  send({ type: 'end' });
});

test('mobile steer and queue are turn-bound, idempotent and recheck access at dispatch', async t => {
  const { devices, device, cwd, post, list, send, chats, chat, steered } = await chatFixture(t, 'codex');
  devices.allowProject(device, cwd, 'chatProjects');
  const steer = { action: 'steer', text: 'Bir\niki', messageId: randomUUID() };
  assert.equal((await post(steer)).statusCode, 403);
  devices.setContinue(device, true);
  assert.equal((await list())[0]?.canSteer, true);
  assert.equal((await post({ ...steer, turnId: randomUUID() })).statusCode, 409);
  assert.equal((await post(steer)).statusCode, 200);
  assert.equal((await post(steer)).statusCode, 200);
  assert.deepEqual(steered, [steer.text]);
  const queue = { action: 'queue', messageId: randomUUID(), text: 'later' };
  assert.equal((await post({ ...queue, attachments: [] })).statusCode, 409);
  assert.equal((await post(queue)).statusCode, 200);
  assert.equal((await post(queue)).statusCode, 200);
  assert.equal((await list())[0]?.queuedCount, 1);
  devices.setContinue(device, false);
  send({ type: 'end' });
  assert.equal(chats.get(chat.id).status, 'error');
  assert.equal(chats.page(chat.id).turns.length, 1);
  assert.equal(chats.page(chat.id).turns[0]?.queued?.[0]?.text, 'later');
});

test('mobile queue runs after success, Claude refuses steering and approval blocks queue', async t => {
  const { devices, device, cwd, post, send, list, chats, chat } = await chatFixture(t);
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  const queue = { action: 'queue', messageId: randomUUID(), text: 'next' };
  assert.equal((await list())[0]?.canSteer, false);
  assert.equal((await post({ ...queue, action: 'steer' })).statusCode, 409);
  assert.equal((await post(queue)).statusCode, 200);
  send({ type: 'end' });
  assert.equal(chats.get(chat.id).turnId, queue.messageId);
  send({ type: 'request', request: { tool: 'Write', id: 'p', path: 'file', after: 'change' }, answer() {} });
  assert.equal((await post({ ...queue, turnId: queue.messageId, messageId: randomUUID() })).statusCode, 409);
  send({ type: 'end' });
});

test('queued phone messages cannot inherit saved rules or follow a replacement grant', async t => {
  const { devices, device, cwd, post, send, chats, chat, grant } = await chatFixture(t);
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  const file = join(cwd, 'queued.txt');
  writeFileSync(file, 'before');
  const request = { id: 'first', tool: 'Edit' as const, path: file, after: 'after' };
  send({ type: 'request', request, answer: allowed => assert.ok(allowed) });
  chats.command({ action: 'decide', id: chat.id, turnId: chat.turnId, requestId: request.id, allow: true, grant: 'project' });
  const first = { action: 'queue', messageId: randomUUID(), text: 'first queued' };
  const second = { ...first, messageId: randomUUID(), text: 'second queued' };
  assert.equal((await post(first)).statusCode, 200);
  assert.equal((await post(second)).statusCode, 200);
  send({ type: 'end' });
  send({ type: 'request', request: { ...request, id: 'second' }, answer: () => assert.fail('applied project rule') });
  assert.equal(chats.pending(chat.id)?.id, 'second');
  send({ type: 'cancel', id: 'second' });
  devices.removeProject(device, grant()!, 'chatProjects');
  devices.allowProject(device, cwd, 'chatProjects');
  send({ type: 'end' });
  assert.equal(chats.get(chat.id).turnId, first.messageId);
  assert.equal(chats.page(chat.id).turns.at(-1)?.queued?.[0]?.id, second.messageId);
});

test('chat accepts multiline lists and attachments without exposing bytes or filenames to other devices', async t => {
  const { devices, device, cwd, post, send, get, auth, grant, app, chats } = await chatFixture(t);
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  send({ type: 'end' });
  const attachments = [{ name: 'private.txt', data: 'aGVsbG8=' }];
  for (const text of ['a'.repeat(4001), '/clear', 'bad\u0000text'])
    assert.equal((await post({ action: 'send', text, attachments })).statusCode, 400);
  assert.equal((await post({ action: 'send', text: '', attachments: [{ name: 'x', data: '???' }] })).statusCode, 400);
  const text = '- one\n- two\n\tindented';
  assert.equal((await post({ action: 'send', text, attachments })).statusCode, 200);
  const page = await get();
  assert.ok(page.json().messages.at(-1).text.endsWith(text));
  assert.doesNotMatch(page.body, /private.txt|aGVsbG8=/);
  send({ type: 'end' });
  devices.setChatCreation(device, grant()!, true);
  const { ticket } = (await get('/api/chats/options')).json();
  const payload = { ticket, project: grant(), agent: 'claude-code', model: '', prompt: '', attachments };
  const start = await app.inject({ method: 'POST', url: '/api/chats', headers: auth, payload });
  assert.equal(start.statusCode, 200);
  assert.equal(chats.page(start.json().id).turns[0]?.attachments?.[0]?.bytes, 5);
  assert.doesNotMatch((await get('/api/state')).body, /private.txt|aGVsbG8=/);
  send({ type: 'end' });
});

test('phone chat sharing is opt-in, per device and directory, and read-only without Continue', async t => {
  const { devices, device, cwd, get, list, post, send, app, url, grant } = await chatFixture(t);
  devices.allowProject(device, cwd, 'reviews');
  devices.allowProject(device, cwd, 'projects');
  assert.deepEqual(await list(), []);
  assert.equal((await get()).statusCode, 404);
  devices.allowProject(device, cwd, 'chatProjects');
  const other = devices.pair(devices.invite().code, 'other')!;
  assert.equal((await app.inject({ url, headers: { ...headers, cookie: '__Host-agentvan_phone=' + other } })).statusCode, 404);
  send({ type: 'tool', name: 'Read', detail: 'private tool log' });
  send({ type: 'text', text: 'a'.repeat(4100) });
  send({ type: 'request', request: { tool: 'Edit', id: 'edit', path: 'file', after: 'private patch' }, answer: () => assert.fail() });
  const state = (await list())[0]!;
  assert.equal(state.action, undefined);
  assert.equal(state.grant, grant());
  const page = await get();
  assert.equal(page.json().messages[1].text.length, 4000);
  assert.equal(page.json().messages[1].truncated, true);
  assert.doesNotMatch(page.body, /private patch|private tool log/);
  assert.equal((await post({ action: 'decide', requestId: 'edit', allow: true })).statusCode, 403);
  devices.setContinue(device, true);
  assert.equal((await get()).json().pending.id, 'edit');
  devices.revoke(device);
  send({ type: 'end' });
  assert.equal((await get()).statusCode, 401);
  assert.equal((await post({ action: 'decide', requestId: 'edit', allow: true })).statusCode, 401);
});

test('phone and desktop share exactly one pending decision, guarded by routing and project identity', async t => {
  const { chat, chats, devices, device, cwd, get, list, send, post, grant } = await chatFixture(t, 'codex');
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  const decisions: boolean[] = [];
  const request = { tool: 'Patch' as const, id: 'patch', changes: [{ path: 'x', diff: '+one', kind: 'add' as const }] };
  send({ type: 'request', request, answer: yes => decisions.push(yes) });
  const phone = { action: 'decide', requestId: request.id, allow: true };
  devices.route(false);
  assert.equal((await post(phone)).statusCode, 409);
  devices.route(true);
  const old = grant();
  devices.removeProject(device, old!, 'chatProjects');
  assert.equal((await get()).statusCode, 404);
  devices.allowProject(device, cwd, 'chatProjects');
  assert.equal((await post({ ...phone, grant: old })).statusCode, 403);
  assert.equal((await post({ ...phone, turnId: randomUUID() })).statusCode, 409);
  assert.equal((await list())[0]?.action, 'decide');
  assert.equal((await post(phone)).statusCode, 200);
  const desktop = { action: 'decide' as const, id: chat.id, turnId: chat.turnId, requestId: request.id, allow: false };
  assert.throws(() => chats.command(desktop), ChatError);
  send({ type: 'request', request: { ...request, id: 'new' }, answer: yes => decisions.push(yes) });
  chats.command({ ...desktop, requestId: 'new' });
  assert.equal((await post({ ...phone, requestId: 'new' })).statusCode, 409);
  assert.deepEqual(decisions, [true, false]);
  send({ type: 'end' });
});

test('Continue answers a single listed choice, stops a live turn and rejects stale follow-ups', async t => {
  const { devices, device, cwd, send, post, list } = await chatFixture(t);
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  let answer: string | undefined;
  send({ type: 'request', request: { tool: 'AskUserQuestion', id: 'q', questions: [{ id: 'q', question: 'Color?', options: ['Blue'].map(label => ({ label })), multiSelect: false, allowCustom: false }] },
    answer: (_, text) => { answer = text?.[0]?.[0]; } });
  const decision = { action: 'decide', requestId: 'q', allow: true };
  assert.equal((await post({ ...decision, choice: 1 })).statusCode, 409);
  assert.equal((await post({ ...decision, choice: 0 })).statusCode, 200);
  assert.equal(answer, 'Blue');
  assert.equal((await post({ action: 'stop' })).statusCode, 200);
  send({ type: 'end' });
  assert.equal((await list())[0]?.status, 'stopped');
  assert.equal((await post({ action: 'send', text: '/command' })).statusCode, 400);
  assert.equal((await post({ action: 'send', text: 'continue' })).statusCode, 200);
  assert.equal((await post({ action: 'send', text: 'continue' })).statusCode, 409);
  send({ type: 'end' });
});

test('phone chat decisions check every patch path before exposing a decision', async t => {
  const { devices, device, cwd, get, send, post } = await chatFixture(t, 'codex');
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  const request = { tool: 'Edit' as const, path: 'test', id: '1', after: 'reviewed' };
  send({ type: 'request', request, answer: () => {} });
  assert.equal((await get()).json().pending.id, '1');
  assert.equal((await post({ action: 'decide', requestId: '1', allow: false })).statusCode, 200);
  send({ type: 'request', request: { ...request, path: '../outside', id: '2' }, answer: () => assert.fail() });
  assert.equal((await get()).json().pending, undefined);
  assert.equal((await post({ action: 'decide', requestId: '2', allow: true })).statusCode, 409);
  send({ type: 'end' });
});

test('phone chat pages stay within one chat and a replaced directory invalidates the grant', async t => {
  const { devices, device, cwd, get, list, url, chats, chat, send } = await chatFixture(t);
  const folder = join(cwd, 'selected');
  mkdirSync(folder);
  send({ type: 'end' });
  const second = chats.command({ action: 'create', cwd: folder, model: '', turnId: randomUUID(), text: 'selected' });
  devices.allowProject(device, folder, 'chatProjects');
  send({ type: 'end' });
  let previous = second.turnId;
  for (let i = 0; i < 6; i++) {
    const turnId = randomUUID();
    chats.command({ action: 'send', id: second.id, previous, turnId, text: 'turn ' + i });
    send({ type: 'end' });
    previous = turnId;
  }
  assert.deepEqual((await list()).map(c => c.id), [second.id]);
  assert.equal((await get(url)).statusCode, 404);
  const target = '/api/chat/' + second.id;
  const latest = (await get(target)).json();
  assert.equal(latest.messages.length, 6);
  const older = (await get(target + '?before=' + latest.before)).json();
  assert.deepEqual(older.messages.map((m: PhoneMessage) => m.text), ['selected']);
  assert.equal((await get(target + '?before=-1')).statusCode, 400);
  assert.notEqual(second.id, chat.id);
  renameSync(folder, folder + '-old');
  mkdirSync(folder);
  assert.deepEqual(await list(), []);
  assert.equal((await get(target)).statusCode, 404);
});

test('oversized previews stay on desktop without leaking a partial approval', async t => {
  const { devices, device, cwd, get, send, post } = await chatFixture(t);
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  send({ type: 'request', request: { tool: 'Write', path: 'file', id: 'big', after: 'x'.repeat(32001) },
    answer: () => assert.fail() });
  assert.equal((await get()).json().pending, undefined);
  assert.equal((await post({ action: 'decide', requestId: 'big', allow: true })).statusCode, 409);
  send({ type: 'end' });
});

test('creating phone chats needs a separate folder grant, Continue and a single-use model selection', async t => {
  const { devices, device, cwd, send, grant, get, app, auth, chats } = await chatFixture(t);
  send({ type: 'end' });
  const options = async () => (await get('/api/chats/options')).json();
  const start = (payload: object) => app.inject({ method: 'POST', url: '/api/chats', headers: auth, payload });
  devices.allowProject(device, cwd, 'projects');
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  assert.deepEqual((await options()).projects, []);
  devices.setContinue(device, false);
  assert.ok(devices.setChatCreation(device, grant()!, true));
  assert.deepEqual((await options()).projects, []);
  devices.setContinue(device, true);
  const form = await options();
  assert.equal(form.projects[0].id, grant());
  assert.ok(!JSON.stringify(form).includes(cwd));
  assert.deepEqual(form.agents.map((a: { agent: string }) => a.agent), ['claude-code']);
  const body = { ticket: form.ticket, project: grant(), agent: 'claude-code', model: 'sonnet', prompt: 'First message' };
  for (const extra of [{ agent: 'codex' }, { cwd }, { model: '--test' }, { permission: 'auto' }, { prompt: '/clear' }])
    assert.equal((await start({ ...body, ...extra })).statusCode, 400);
  assert.equal((await start({ ...body, project: cwd })).statusCode, 403);
  const attempts = await Promise.all([start(body), start(body)]);
  assert.deepEqual(attempts.map(a => a.statusCode).sort(), [200, 409]);
  const created = chats.get(attempts.find(a => a.statusCode === 200)!.json().id);
  assert.equal(created.cwd, cwd);
  assert.equal(created.model, body.model);
  assert.equal(created.permission, 'ask');
  send({ type: 'end' });
  body.ticket = (await options()).ticket;
  devices.setChatAccess(device, grant()!, { gitHandoff: true });
  devices.setChatAccess(device, grant()!, { gitHandoff: false });
  assert.equal((await start(body)).statusCode, 403);
  body.ticket = (await options()).ticket;
  devices.setChatCreation(device, grant()!, false);
  devices.setChatCreation(device, grant()!, true);
  assert.equal((await start(body)).statusCode, 403);
  assert.equal(chats.list().length, 2);
});

test('handoff survives disconnect during checkout and an identical retry returns one chat', async t => {
  const { devices, device, cwd, send, grant, get, app, auth, chats } = await chatFixture(t, 'codex');
  send({ type: 'end' });
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  devices.setChatCreation(device, grant()!, true);
  let disconnected = false;
  app.addHook('preHandler', async (req, reply) => {
    if (req.method === 'POST') Object.defineProperty(reply.raw, 'destroyed', { configurable: true, get: () => disconnected });
  });
  const { ticket } = (await get('/api/chats/options')).json();
  const submit = chats.submit.bind(chats);
  t.mock.method(chats, 'submit', async (...args: Parameters<typeof submit>) => {
    const launch = submit(...args);
    disconnected = true;
    try { return await launch; } finally { disconnected = false; }
  });
  const start = (prompt = 'Review') => app.inject({ method: 'POST', url: '/api/chats', headers: auth,
    payload: { ticket, project: grant(), agent: 'codex', model: 'sample', prompt, handoff: 'ask' } });
  const first = await start();
  assert.equal(first.statusCode, 200);
  assert.deepEqual((await start()).json(), first.json());
  assert.equal((await start('Changed')).statusCode, 409);
  assert.equal(chats.list().length, 2);
  send({ type: 'end' });
  // Ordinary phone submissions still cancel on disconnect.
  const fresh = (await get('/api/chats/options')).json();
  const ordinary = await app.inject({ method: 'POST', url: '/api/chats', headers: auth,
    payload: { ticket: fresh.ticket, project: grant(), agent: 'codex', model: 'sample', prompt: 'Review' } });
  assert.equal(ordinary.statusCode, 409);
  assert.equal(chats.list().length, 2);
});

test('phone Codex launch rechecks Continue after asynchronous checkout', async t => {
  const { devices, device, cwd, send, grant, get, app, auth, chats } = await chatFixture(t, 'codex');
  send({ type: 'end' });
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  devices.setChatCreation(device, grant()!, true);
  const form = (await get('/api/chats/options')).json();
  assert.deepEqual(form.agents, [{ agent: 'codex', models: [{ value: 'sample', label: 'Sample' }] }]);
  const submit = chats.submit.bind(chats);
  t.mock.method(chats, 'submit', (...args: Parameters<typeof submit>) => {
    const launch = submit(...args);
    devices.setContinue(device, false);
    return launch;
  });
  const response = await app.inject({ method: 'POST', url: '/api/chats', headers: auth,
    payload: { ticket: form.ticket, project: grant(), agent: 'codex', model: 'sample', prompt: 'Check the layout' } });
  assert.equal(response.statusCode, 409);
  assert.equal(chats.list().length, 1);
});

test('chat alerts reach only subscribed phones allowed to decide, and contain no project details', async t => {
  const { devices, device, chat, cwd, send, notifications, app } = await chatFixture(t);
  await app.ready();
  const subscribe = (id: string) => devices.subscribe(id, {
    endpoint: 'https://web.push.apple.com/' + id, keys: { auth: 'test', p256dh: 'test' },
  });
  const other = devices.identify(devices.pair(devices.invite().code, 'other')!)!.id;
  subscribe(device);
  subscribe(other);
  devices.setContinue(other, true);
  devices.allowProject(device, cwd, 'chatProjects');
  const question = (id: string) => {
    send({ type: 'request', request: { tool: 'AskUserQuestion', id, questions: [{ id: 'q', question: 'Private', options: [{ label: 'Yes' }], multiSelect: false, allowCustom: false }] },
      answer() {} });
    send({ type: 'cancel', id });
  };
  question('read-only');
  devices.setContinue(device, true);
  devices.route(false);
  question('paused');
  devices.route(true);
  send({ type: 'request', request: { tool: 'Write', id: 'outside', path: '../other', after: 'secret' }, answer() {} });
  send({ type: 'cancel', id: 'outside' });
  question('approved');
  devices.revoke(device);
  question('revoked');
  send({ type: 'end' });
  assert.deepEqual(notifications, [{ endpoint: 'https://web.push.apple.com/' + device, payload: { chat: chat.id, question: true } }]);
});

test('phone stream filters tool data and ends when its grant is withdrawn', async t => {
  const { devices, device, grant, chat, cwd, send, url, get, chats } = await chatFixture(t);
  const live = url + '/live?turn=' + chat.turnId;
  assert.equal((await get(live)).statusCode, 404);
  devices.allowProject(device, cwd, 'chatProjects');
  assert.equal((await get(url + '/live?turn=old')).statusCode, 204);
  let ready!: () => void;
  const subscribed = new Promise<void>(resolve => { ready = resolve; });
  const follow = chats.followTurn.bind(chats);
  t.mock.method(chats, 'followTurn', (...args: Parameters<typeof follow>) => {
    const off = follow(...args);
    ready();
    return off;
  });
  const reading = get(live).then(r => r);
  await subscribed;
  send({ type: 'tool', name: 'Read', detail: 'hidden arguments' });
  send({ type: 'tool', name: 'hidden custom name', detail: '' });
  send({ type: 'text', text: 'first update' });
  await new Promise(resolve => setTimeout(resolve, 300));
  devices.removeProject(device, grant()!, 'chatProjects');
  send({ type: 'text', text: 'hidden second update' });
  send({ type: 'end' });
  const stream = await reading;
  assert.match(stream.headers['content-type']!, /text\/event-stream/);
  assert.match(stream.body, /first update/);
  assert.match(stream.body, /"activity":\["Read","Tool"\]/);
  assert.doesNotMatch(stream.body, /hidden/);
});

test('Continue never exposes or authorizes desktop-only command and access requests', async t => {
  const { devices, device, cwd, send, list, get, post } = await chatFixture(t, 'codex');
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  for (const request of [
    { tool: 'Command' as const, cwd, command: 'private command', id: 'cmd' },
    { tool: 'Permissions' as const, cwd, network: true, files: [], id: 'access' },
  ]) {
    send({ type: 'request', request, answer: () => assert.fail() });
    assert.equal((await list())[0]?.action, undefined);
    assert.equal((await get()).json().pending, undefined);
    assert.equal((await post({ action: 'decide', requestId: request.id, allow: true })).statusCode, 409);
    send({ type: 'cancel', id: request.id });
  }
  send({ type: 'end' });
});

test('a shared chat accepts one validated form from the phone and returns question history', async t => {
  const { devices, device, cwd, get, send, post } = await chatFixture(t);
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  const replies: string[][][] = [];
  send({ type: 'request', request: { tool: 'AskUserQuestion', id: 'form', questions: [
    { id: 'tools', question: 'Browsers?', options: [{ label: 'Chrome' }, { label: 'Safari' }], multiSelect: true, allowCustom: false },
    { id: 'notes', question: 'Notes?', options: [], multiSelect: false, allowCustom: true },
  ] }, answer: (_, answers) => replies.push(answers!) });
  const decision = { action: 'decide', requestId: 'form', allow: true };
  const notes = { id: 'notes', value: 'Check shortcuts' };
  assert.equal((await post({ ...decision, answers: [{ id: 'tools', value: 'unlisted' }, notes] })).statusCode, 409);
  const body = { ...decision, answers: [{ id: 'tools', value: [0, 1] }, notes] };
  assert.equal((await post(body)).statusCode, 200);
  assert.equal((await post(body)).statusCode, 409);
  assert.deepEqual(replies, [[['Chrome', 'Safari'], ['Check shortcuts']]]);
  const messages = (await get()).json().messages;
  assert.equal(messages[0].turnStart, true);
  assert.equal(messages.filter((m: { turnStart?: boolean }) => m.turnStart).length, 1);
  assert.deepEqual(messages.slice(-4).map((m: { text: string }) => m.text),
    ['Browsers?', 'Chrome, Safari', 'Notes?', 'Check shortcuts']);
  send({ type: 'end' });
});

test('a phone can attach files to a shared custom answer without exposing raw bytes in history', async t => {
  const { devices, device, cwd, get, send, post, grant } = await chatFixture(t);
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  let reply = '';
  send({ type: 'request', request: { tool: 'AskUserQuestion', id: 'form', questions: [
    { id: 'notes', question: 'Notes?', options: [], multiSelect: false, allowCustom: true },
  ] }, answer: (_, answers) => { reply = answers![0]![0]!; } });
  const data = Buffer.from('private '.repeat(1600)).toString('base64');
  const body = { action: 'decide', requestId: 'form', allow: true,
    answers: [{ id: 'notes', value: '', attachments: [{ name: 'notes.txt', data }] }] };
  assert.equal((await post(body)).statusCode, 200);
  assert.match(reply, /private private/);
  const messages = (await get()).json().messages;
  assert.match(messages.at(-1).text, /notes.txt/);
  assert.doesNotMatch(JSON.stringify(messages), /private private/);
  devices.removeProject(device, grant()!, 'chatProjects');
  devices.allowProject(device, cwd, 'chatProjects');
  assert.doesNotMatch((await get()).body, /notes.txt|Notes\?/);
  send({ type: 'end' });
});

test('phone launches skip desktop project rules and defaults', async t => {
  const { devices, device, cwd, send, grant, get, app, auth, chats, chat } = await chatFixture(t);
  const file = join(cwd, 'shared.txt');
  writeFileSync(file, 'before');
  const request = { id: 'edit', tool: 'Edit' as const, path: file, after: 'after' };
  send({ type: 'request', request, answer: allowed => assert.ok(allowed) });
  chats.command({ action: 'decide', id: chat.id, turnId: chat.turnId, requestId: request.id, allow: true, grant: 'project' });
  send({ type: 'end' });
  const agent = 'claude-code';
  const { projectId } = chats.preferences({ action: 'read', agent, cwd });
  chats.preferences({ action: 'default', agent, cwd, projectId, mode: 'accept-edits' });
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  devices.setChatCreation(device, grant()!, true);
  const { ticket } = (await get('/api/chats/options')).json();
  const start = await app.inject({ method: 'POST', url: '/api/chats', headers: auth,
    payload: { ticket, project: grant(), agent, model: '', prompt: 'Update shared file' } });
  assert.equal(start.statusCode, 200);
  const created = chats.get(start.json().id);
  assert.equal(created.permission, 'ask');
  send({ type: 'request', request, answer: () => assert.fail('desktop rule applied to phone') });
  assert.equal(chats.pending(created.id)?.id, request.id);
  assert.equal(chats.pending(created.id)?.projectRule, undefined);
  send({ type: 'end' });
});

test('mobile chat options, list, creation, continuation, and approvals explicitly exclude Gemini Chat', async t => {
  const { devices, device, cwd, send, grant, list, get, post, app, auth, chats, chat } = await chatFixture(t, 'gemini');
  assert.deepEqual(chats.available(), ['gemini']);
  devices.allowProject(device, cwd, 'chatProjects');
  devices.setContinue(device, true);
  devices.setChatCreation(device, grant()!, true);

  // Gemini is excluded from phone options and chat list
  const opts = (await get('/api/chats/options')).json();
  assert.deepEqual(opts.agents, []);
  assert.deepEqual(await list(), []);

  // Direct read, handoff, continuation, stop, and approval requests for a Gemini chat are rejected
  assert.equal((await get()).statusCode, 404);
  assert.equal((await get('/api/chat/' + chat.id + '/handoff')).statusCode, 403);
  assert.equal((await get('/api/chat/' + chat.id + '/machine-patch')).statusCode, 403);
  assert.equal((await post({ action: 'stop' })).statusCode, 403);
  assert.equal((await post({ action: 'send', text: 'follow up' })).statusCode, 403);
  assert.equal((await post({ action: 'decide', requestId: 'req-1', allow: true })).statusCode, 403);

  // Direct creation with agent=gemini is rejected even with a valid form ticket from another agent
  const created = await app.inject({
    method: 'POST',
    url: '/api/chats',
    headers: auth,
    payload: { ticket: opts.ticket, project: grant(), agent: 'gemini', model: '', prompt: 'Hello' },
  });
  assert.ok(created.statusCode === 400 || created.statusCode === 409);

  send({ type: 'end' });
});
