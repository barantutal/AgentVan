import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { agentEventReader } from '../src/agentEvents.ts';

const head = (seq, epoch = 'db') => ({ seq, epoch });
const page = (seq, reset = false, more = false, epoch = 'db') =>
  ({ cursor: head(seq, epoch), events: [{ seq }], reset, more });

test('a reconnect catches up in order, coalesces duplicate notifications and drains every page', async () => {
  const reads = [];
  let events;
  const reader = agentEventReader(async cursor => {
    reads.push(cursor);
    return !cursor ? page(1, true) : cursor.seq === 1 ? page(3, false, true) : page(6);
  }, value => { events = value; });
  reader.update(head(1));
  await tick();
  reader.disconnect();
  reader.update(head(3));
  reader.update(head(3));
  await tick();
  reader.update(head(6));
  await tick();
  assert.deepEqual(reads, [undefined, head(1), head(3)]);
  assert.deepEqual(events.map(e => e.seq), [1, 3, 6]);
});

test('deletion and reconnect discard in-flight results from a previous database epoch', async () => {
  let resolveOld;
  let count = 0;
  let events;
  const reader = agentEventReader(async () => {
    count++;
    if (count === 1) return page(1, true);
    if (count === 2) return new Promise(resolve => { resolveOld = resolve; });
    return page(9, true, false, 'changed');
  }, value => { events = value; });
  reader.update(head(1));
  await tick();
  reader.update(head(2));
  reader.disconnect();
  reader.update(head(9, 'changed'));
  assert.deepEqual(events, []);
  resolveOld(page(2));
  await tick();
  assert.deepEqual(events, [{ seq: 9 }]);
});
