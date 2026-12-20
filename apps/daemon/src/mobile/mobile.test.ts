import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { EventEnvelope } from '@agentvan/shared';
import { loadConfig } from '../config.ts';
import { openDb } from '../db.ts';
import { SearchIndex } from '../search.ts';
import { SessionService } from '../sessions.ts';
import { Store } from '../store.ts';
import { Approvals, WAIT_SECONDS } from './approvals.ts';
import { Devices, subscription, validOrigin } from './devices.ts';
import { phoneServer } from './server.ts';

const host = 'mac.alpha.ts.net:8443';
const origin = 'https://' + host;
const headers = { host, origin };
const id = '01812345-9da3-7801-a345-111111112222';
const terminalId = 't12345678';

function fixture(t: TestContext) {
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
    session: { agentKind: 'codex', agentSessionId: id },
    cwd: '/repo',
    event: { kind: 'attention.needed', reason: 'permission', tool: 'Bash' },
    transcriptPath: null,
    raw: null,
    at: new Date().toISOString(),
  };
  store.saveTerminal({
    id: terminalId,
    currentSessionId: id,
    agentKind: 'codex',
    cwd: '/repo',
    load: null,
    createdAt: env.at,
    closedAt: null,
    profile: 'full',
  });
  sessions.handleEvent(env);
  const response = new EventEmitter() as ServerResponse;
  const input = { tool_input: { command: 'npm test' } };
  return { config, store, sessions, search, devices, approvals, pushed, env, response, input };
}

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
