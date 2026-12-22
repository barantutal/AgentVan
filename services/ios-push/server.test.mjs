import assert from 'node:assert/strict';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { gateway } from './server.mjs';

const channel = 'a'.repeat(64), token = 'b'.repeat(64), ref = 'c'.repeat(32);
const message = { event: 'approval', ref };

async function setup(t, status = 204) {
  const db = new DatabaseSync(':memory:');
  const calls = [];
  const server = gateway(db, async (...args) => { calls.push(args); return status; });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); db.close(); });
  const post = async (path, data, headers = {}) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/v1/' + path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ channel, ...data }),
    });
    assert.equal(await response.text(), '');
    return response.status;
  };
  return { db, post, calls };
}

test('registration, rotation, duplicate suppression and revocation', async t => {
  const { db, post, calls } = await setup(t);
  assert.equal(await post('send', message), 410);
  assert.equal(await post('register', { token }), 204);
  assert.notEqual(db.prepare('SELECT id FROM phones').get().id, channel);
  assert.equal(await post('send', message), 204);
  assert.equal(await post('send', message), 204);
  assert.deepEqual(calls, [[token, 'approval', ref]]);
  const newToken = 'd'.repeat(64);
  assert.equal(await post('register', { token: newToken }), 204);
  assert.equal(await post('send', { ...message, ref: '0'.repeat(32) }), 204);
  assert.equal(calls.at(-1)[0], newToken);
  assert.equal(await post('revoke'), 204);
  assert.equal(await post('send', message), 410);
});

test('rejects browser requests, arbitrary text, invalid channels and oversized inputs', async t => {
  const { post, calls } = await setup(t);
  assert.equal(await post('register', { token }, { origin: 'https://example.org' }), 403);
  assert.equal(await post('register', { token: 'x' }), 400);
  assert.equal(await post('register', { token, channel: 'x' }), 400);
  assert.equal(await post('register', { token: 'a'.repeat(2000) }), 413);
  assert.equal(await post('register', { token }), 204);
  for (const event of ['constructor', 'Untrusted alert', 0, null])
    assert.equal(await post('send', { ref, event }), 400);
  assert.equal(await post('send', { ...message, ref: '../../chat' }), 400);
  assert.equal(calls.length, 0);
});

test('invalidated tokens and expired registrations stop delivery', async t => {
  const { db, post, calls } = await setup(t, 410);
  await post('register', { token });
  assert.equal(await post('send', message), 410);
  assert.equal(await post('send', message), 410);
  await post('register', { token });
  db.exec('UPDATE phones SET expires=0');
  assert.equal(await post('send', message), 410);
  assert.equal(calls.length, 1);
});

test('allows simultaneous results within a bounded per-channel budget', async t => {
  const { post, calls } = await setup(t);
  await post('register', { token });
  for (let i = 0; i < 16; i++)
    assert.equal(await post('send', { ...message, ref: i.toString(16).repeat(32) }), i < 15 ? 204 : 429);
  assert.equal(calls.length, 15);
});
