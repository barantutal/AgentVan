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
