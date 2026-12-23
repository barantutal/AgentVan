import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { machineClient } from '../src/machines.js';

// Same TypeScript loader as the daemon's own test suite.
import 'tsx/esm';
const { Devices } = await import('../../daemon/src/mobile/devices.ts');
const { phoneServer } = await import('../../daemon/src/mobile/server.ts');
const { ChatService } = await import('../../daemon/src/chat/service.ts');
const { openDb } = await import('../../daemon/src/db.ts');

test('a desktop pairs with the host, respects grants, starts a chat and loses access on revoke', async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-remote-')));
  fs.mkdirSync(path.join(home, 'phone'));
  const origin = 'https://host.private.ts.net:8443';
  const devices = new Devices(home);
  devices.enable(origin);
  const db = openDb(':memory:');
  let emit;
  const chats = new ChatService(db, {
    'claude-code': (_chat, _resume, _text, send) => {
      emit = send;
      return { interrupt() {}, close() {} };
    },
  }, () => {});
  const app = await phoneServer({
    config: { webDist: home }, sessions: {}, chats, adapters: new Map(),
    store: { listTerminals: () => [], latestCodexUsage: () => undefined },
  }, devices, { list: () => [] });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(home, { force: true, recursive: true });
  });
  const call = machineClient(home, { isEncryptionAvailable: () => false }, async (url, init) => {
    const target = new URL(url);
    assert.equal(target.origin, origin);
    const res = await app.inject({ method: init.method, url: target.pathname + target.search,
      headers: { host: target.host, ...init.headers }, payload: init.body });
    return new Response(res.body, { status: res.statusCode, headers: res.headers });
  });
  const { id } = (await call({ op: 'pair', origin, code: devices.invite().code })).data;
  const peer = devices.active[0].id;
  const summary = async () => (await call({ op: 'summary', id })).data;
  assert.equal((await summary()).canCreate, false);
  devices.allowProject(peer, home, 'chatProjects');
  devices.setChatCreation(peer, devices.active[0].chatProjects[0].id, true);
  assert.equal((await summary()).canCreate, false);
  devices.setContinue(peer, true);
  assert.equal((await summary()).canCreate, true);
  const { projects, ticket } = (await call({ op: 'options', id })).data;
  const body = { project: projects[0].id, ticket, agent: 'claude-code', prompt: 'Check the tests', model: '' };
  const chat = (await call({ op: 'create', id, body })).data.id;
  emit({ type: 'end' });
  const history = await call({ op: 'history', id, chat });
  assert.equal(history.data.messages[0].text, body.prompt);
  const [{ grant, turnId, action }] = (await summary()).chats;
  assert.equal(action, 'send');
  const act = () => call({ op: 'act', id, chat, body: { grant, turnId, action, text: 'Continue' } });
  assert.equal((await act()).data.ok, true);
  const draft = () => call({ op: 'handoff', id, chat });
  assert.equal((await draft()).error, 'handoffBusy');
  emit({ type: 'text', text: 'Result ' + 'x'.repeat(4000) + 'hidden-tail' });
  emit({ type: 'end' });
  assert.equal((await act()).error, 'changed');
  const source = (await draft()).data;
  assert.equal(source.grant, grant);
  assert.equal(source.turnId, chats.get(chat).turnId);
  assert.equal(source.readOnly, false);
  assert.match(source.prompt, /Check the tests[\s\S]*Continue[\s\S]*Result/);
  assert.ok(!source.prompt.includes(home) && !source.prompt.includes('hidden-tail'));
  const options = (await call({ op: 'options', id })).data;
  assert.equal(options.machineHandoff, true);
  const transfer = { ...body, ticket: options.ticket, handoff: 'deny-edits', prompt: 'Only reviewed text' };
  const send = (changes = {}) => call({ op: 'create', id, body: { ...transfer, ...changes } });
  assert.equal((await send({ handoff: 'full' })).error, 'invalid');
  assert.equal((await send({ attachments: [] })).error, 'invalid');
  const target = (await send()).data.id;
  assert.notEqual(target, chat);
  assert.equal(chats.get(target).permission, 'deny-edits');
  emit({ type: 'end' });
  assert.equal((await send()).data.id, target);
  assert.equal((await send({ prompt: 'modified' })).error, 'changed');
  assert.equal((await summary()).chats.length, 2);
  assert.equal((await call({ op: 'history', id, chat: target })).data.messages[0].text, transfer.prompt);
  devices.setContinue(peer, false);
  assert.equal((await draft()).error, 'denied');
  assert.equal((await send()).error, 'denied');
  assert.equal((await act()).error, 'denied');
  devices.setContinue(peer, true);
  devices.removeProject(peer, grant, 'chatProjects');
  assert.equal((await draft()).error, 'denied');
  assert.deepEqual((await summary()).chats, []);
  assert.equal((await call({ op: 'history', id, chat })).error, 'missing');
  devices.revoke(peer);
  assert.equal((await call({ op: 'summary', id })).error, 'unpaired');
});
