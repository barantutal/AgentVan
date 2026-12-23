import assert from 'node:assert/strict';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { activityPayload, gateway } from './server.mjs';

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

const start = { activity: 'start', token };
const counts = { activity: 'counts', working: 1, waiting: 0 };
const idle = { ...counts, working: 0 };
const updateToken = '5'.repeat(128);

test('remote start, token rotation, coalescing, approval, heartbeat and immediate end', async t => {
  const { db, post, calls } = await setup(t);
  assert.equal(await post('register', start), 204);
  assert.equal(await post('send', idle), 204);
  assert.equal(await post('send', counts), 204);
  const [to, event, , state] = calls[0];
  assert.equal(to, token);
  assert.equal(event, 'start');
  const { run, timestamp } = state;
  const { aps } = activityPayload(event, state);
  assert.equal(aps['attributes-type'], 'ChatActivityAttributes');
  assert.equal(aps['input-push-token'], 1);
  assert.deepEqual(aps.attributes, { run });
  assert.deepEqual(aps['content-state'], { updated: timestamp * 1000, working: 1, waiting: 0 });
  assert.equal(aps['stale-date'], timestamp + 900);
  assert.equal(await post('register', { activity: 'rotate', token: 'c'.repeat(64) }), 204);
  assert.equal(await post('send', counts), 202);
  const bind = { activity: 'token', token: updateToken, run };
  assert.equal(await post('register', { ...bind, run: 'old' }), 410);
  assert.equal(await post('register', bind), 204);
  assert.equal(await post('send', counts), 204);
  assert.equal(calls.length, 1);
  db.exec('UPDATE activities SET stamp=stamp-2');
  const approval = { ...idle, waiting: 1 };
  assert.equal(await post('send', approval), 204);
  assert.equal(calls[1][0], updateToken);
  assert.equal(calls[1][1], 'update');
  assert.equal(activityPayload('update', calls[1][3]).aps.alert, undefined);
  db.exec('UPDATE activities SET stamp=stamp-540');
  assert.equal(await post('send', approval), 204);
  assert.equal(calls[2][1], 'update');
  db.exec('UPDATE activities SET stamp=stamp-2');
  assert.equal(await post('send', idle), 204);
  assert.equal(calls[3][1], 'end');
  const end = activityPayload('end', calls[3][3]).aps;
  assert.ok(end['dismissal-date'] < end.timestamp);
  assert.equal(await post('register', bind), 410);
  assert.equal(await post('send', counts), 204);
  assert.equal(calls[4][0], 'c'.repeat(64));
  assert.notEqual(calls[4][3].run, run);
});

test('a quick finish waits for the update token and a swipe suppresses restarts until idle', async t => {
  const { db, post, calls } = await setup(t);
  await post('register', start);
  await post('send', counts);
  const run = calls[0][3].run;
  assert.equal(await post('send', idle), 202);
  db.exec('UPDATE activities SET stamp=stamp-2');
  await post('register', { activity: 'token', token: updateToken, run });
  await post('send', idle);
  assert.equal(calls.at(-1)[1], 'end');
  await post('send', counts);
  await post('register', { activity: 'dismiss', run: calls.at(-1)[3].run });
  await post('send', { ...counts, working: 2 });
  assert.equal(calls.length, 3);
  await post('send', idle);
  await post('send', counts);
  assert.equal(calls.length, 4);
});

test('activity counts reject content, invalid numbers and expired or revoked channels', async t => {
  const { db, post, calls } = await setup(t);
  assert.equal(await post('register', start), 204);
  for (const working of [-1, 1.1, '1', null, 1000001])
    assert.equal(await post('send', { ...counts, working }), 400);
  assert.equal(await post('send', { ...counts, title: 'private' }), 400);
  assert.equal(await post('send', message), 410);
  await post('revoke');
  assert.equal(await post('register', { activity: 'rotate', token }), 410);
  assert.equal(await post('send', counts), 410);
  await post('register', start);
  db.exec('UPDATE activities SET expires=0');
  assert.equal(await post('send', counts), 410);
  assert.equal(calls.length, 0);
});

test('registration, rotation, duplicate suppression and revocation', async t => {
  const { db, post, calls } = await setup(t);
  assert.equal(await post('send', message), 410);
  assert.equal(await post('register', { token }), 204);
  assert.notEqual(db.prepare('SELECT id FROM phones').get().id, channel);
  assert.equal(await post('send', message), 204);
  assert.equal(await post('send', message), 204);
  assert.deepEqual(calls, [[token, 'approval', ref, undefined, db.prepare('SELECT id FROM phones').get().id.slice(0, 32)]]);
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
