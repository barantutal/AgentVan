import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { machineClient, machineOrigin } from '../src/machines.js';

const alpha = 'https://alpha.example.ts.net:8443';
const beta = 'https://beta.example.ts.net';
const code = '01234567';
const chat = randomUUID();
const token = 'f'.repeat(64);
const secure = {
  isEncryptionAvailable: () => true,
  encryptString: s => Buffer.from(s),
  decryptString: b => b.toString(),
};
const pair = (origin, replace) => ({ op: 'pair', origin, code, replace });
const paired = value => Response.json({ ok: true }, {
  headers: { 'set-cookie': '__Host-agentvan_phone=' + value + '; Path=/; HttpOnly; Secure; SameSite=Strict' },
});
function fixture(t, request, storage = secure) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-machines-'));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const start = () => machineClient(home, storage, request);
  return { start, client: start(), file: path.join(home, 'desktop-machines.json') };
}

test('pairing accepts only a private Tailscale HTTPS origin and an eight-digit code', async t => {
  assert.equal(machineOrigin(alpha + '/'), alpha);
  assert.equal(machineOrigin(beta.toUpperCase()), beta);
  const calls = [];
  const { client } = fixture(t, (...args) => calls.push(args));
  for (const origin of [alpha + '/path', beta + '.evil.org', beta + '?x', beta + '#pair=' + code,
    beta + ':0', beta + ':65536', 'https://u@b.a.ts.net', 'http://b.a.ts.net', 'https://localhost', 'file:///tmp']) {
    assert.equal((await client(pair(origin))).error, 'invalid');
  }
  assert.equal((await client({ ...pair(alpha), code: 'bad' })).error, 'invalid');
  assert.equal(calls.length, 0);
});

test('machine summaries pass only whole usage percentages, independently of chat access', async t => {
  let resources = { cpu: 0, ram: 100, disk: 47, home: '/private' };
  const { client } = fixture(t, async url => url.endsWith('/pair') ? paired(token)
    : Response.json({ chats: [], resources }));
  const { id } = (await client(pair(alpha))).data;
  const summary = async () => (await client({ op: 'summary', id })).data;
  assert.deepEqual((await summary()).resources, { cpu: 0, ram: 100, disk: 47 });
  resources = { cpu: -1, ram: '85', disk: 37 };
  assert.deepEqual((await summary()).resources, { disk: 37 });
  resources = { cpu: 104, ram: 0.3, disk: null };
  assert.equal((await summary()).resources, undefined);
});

test('sessions survive restart with exact origin binding, scoped IPC and independent removal', async t => {
  const calls = [];
  const { start, client, file } = fixture(t, async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/pair')) return paired(url.startsWith(alpha) ? token : 'a'.repeat(64));
    if (url.endsWith('/state')) return Response.json({ chats: [], canCreateChat: true, draftKeys: { private: true }, sessions: ['hidden'] });
    if (init.method === 'POST') return Response.json({ ok: true });
    return Response.json({ messages: [], turnId: 't' });
  });
  const a = (await client(pair(alpha))).data.id;
  const b = (await client(pair(beta))).data.id;
  assert.notEqual(a, b);
  assert.equal((await client(pair(alpha))).error, 'duplicate');
  const disk = fs.readFileSync(file, 'utf8');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!disk.includes(code) && !disk.includes(token));
  const restored = start();
  const list = await restored({ op: 'list' });
  assert.deepEqual(list.data, [{ id: a, origin: alpha, saved: true }, { id: b, origin: beta, saved: true }]);
  assert.deepEqual((await restored({ op: 'summary', id: a })).data, { chats: [], canContinue: false, canCreate: true });
  await restored({ op: 'history', id: b, origin: alpha, chat, before: 35 });
  const body = { grant: 'g', turnId: 't', action: 'send', text: 'test' };
  assert.deepEqual((await restored({ op: 'act', chat, id: a, body })).data, { ok: true });
  assert.deepEqual(calls.map(c => c.url), [alpha + '/pair', beta + '/pair', alpha + '/api/state',
    beta + '/api/chat/' + chat + '?before=35', alpha + '/api/chat/' + chat]);
  assert.deepEqual(calls.map(c => c.init.headers.Cookie), [undefined, undefined, '__Host-agentvan_phone=' + token,
    '__Host-agentvan_phone=' + 'a'.repeat(64), '__Host-agentvan_phone=' + token]);
  assert.deepEqual(JSON.parse(calls.at(-1).init.body), body);
  assert.ok(calls.every(c => c.init.redirect === 'error' && c.init.headers.Origin === new URL(c.url).origin));
  for (const invalid of [{ op: 'history', chat: '../../auth' }, { op: 'history', chat, before: '1&query' },
    { op: 'act', chat, body: { ...body, action: 'command' } }, { op: 'url', url: beta }])
    assert.equal((await restored({ id: a, ...invalid })).error, 'invalid');
  await restored({ op: 'forget', id: a });
  assert.equal((await restored({ op: 'summary', id: a })).error, 'removed');
  assert.deepEqual((await start()({ op: 'list' })).data.map(h => h.id), [b]);
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  stored[0].origin = alpha;
  fs.writeFileSync(file, JSON.stringify(stored));
  assert.equal((await start()({ op: 'summary', id: b })).error, 'storage');
  assert.equal(calls.length, 5);
});

test('no plaintext fallback, revoked pairing and late response from replaced machine', async t => {
  let finish;
  const { client, start, file } = fixture(t, async url => {
    if (url.endsWith('/pair')) return paired(token);
    if (url.endsWith('/state')) return new Response(null, { status: 401 });
    return new Promise(resolve => { finish = resolve; });
  }, { ...secure, getSelectedStorageBackend: () => 'basic_text' });
  const { id, machines } = (await client(pair(alpha))).data;
  assert.equal(machines[0].saved, false);
  assert.equal(fs.readFileSync(file, 'utf8'), '[]');
  assert.deepEqual((await start()({ op: 'list' })).data, []);
  assert.equal((await client({ op: 'summary', id })).error, 'unpaired');
  const read = client({ op: 'history', id, chat });
  const replacement = await client(pair(alpha, id));
  assert.notEqual(replacement.data.id, id);
  finish(Response.json({ messages: [], turnId: 't' }));
  assert.equal((await read).error, 'removed');
});

test('untrusted responses do not open arbitrary tool requests or expose network errors', async t => {
  const { client } = fixture(t, async url => {
    if (url.endsWith('/pair')) return paired(token);
    if (url.endsWith('/state')) throw Error('secret response');
    return Response.json({ messages: [], turnId: 't', pending: { id: 'request', tool: 'Command' } });
  });
  const id = (await client(pair(beta))).data.id;
  assert.deepEqual(await client({ op: 'summary', id }), { error: 'offline' });
  assert.deepEqual(await client({ op: 'history', id, chat }), { error: 'offline' });
});
