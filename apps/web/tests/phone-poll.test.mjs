import assert from 'node:assert/strict';
import test from 'node:test';
import { statusPoller } from '../phone/poll.ts';

test('status polling backs off, caps retries and immediately resumes normal reads', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0, visible = true, failures = 1;
  const poll = statusPoller(async () => { reads++; }, () => failures, () => visible);
  await poll.restart();
  for (const delay of [2000, 4000, 8000, 16000, 30000, 30000]) {
    const previous = reads;
    t.mock.timers.tick(delay - 1);
    assert.equal(reads, previous);
    failures++;
    t.mock.timers.tick(1);
    await Promise.resolve();
    assert.equal(reads, previous + 1);
  }
  visible = false;
  await poll.restart();
  t.mock.timers.tick(60000);
  assert.equal(reads, 7);
  visible = true;
  failures = 0;
  await poll.restart();
  assert.equal(reads, 8);
  t.mock.timers.tick(3500);
  assert.equal(reads, 9);
  poll.stop();
  await Promise.resolve();
  t.mock.timers.tick(60000);
  assert.equal(reads, 9);
});

test('a stale status response cannot create a second timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0, finish;
  const poll = statusPoller(async () => {
    if (++reads === 1) await new Promise(resolve => { finish = resolve; });
  }, () => 0, () => true);
  const slow = poll.restart();
  await poll.restart();
  finish();
  await slow;
  t.mock.timers.tick(3500);
  assert.equal(reads, 3);
  poll.stop();
});
