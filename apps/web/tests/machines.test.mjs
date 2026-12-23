import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { watchMachine, watchRead } from '../src/machines.ts';

test('resource polling clears stale readings on failure and preserves a zero reading', async t => {
  const events = [];
  let available = true;
  const watcher = watchRead(async () => {
    if (!available) throw new Error('offline');
    return { cpu: 0, disk: 100 };
  }, state => events.push(state));
  t.after(() => watcher.stop());
  await setImmediate();
  available = false;
  await watcher.refresh();
  assert.deepEqual(events, [{ overview: { cpu: 0, disk: 100 } }, { error: 'offline' }]);
});

test('independent machine refreshes coalesce, recover and ignore late results after removal', async t => {
  const events = [];
  let release;
  let reads = 0;
  const slow = watchMachine('slow', state => events.push(state), () => {
    reads++;
    return new Promise(resolve => { release = resolve; });
  });
  const ready = { chats: [], canCreate: false, canContinue: false };
  let offline = true;
  const fast = watchMachine('other', state => events.push(state), async () => {
    if (offline) throw new Error('unreachable');
    return ready;
  });
  t.after(() => { slow.stop(); fast.stop(); });
  await setImmediate();
  assert.deepEqual(events, [{ error: 'unreachable' }]);
  offline = false;
  await slow.refresh();
  await slow.refresh();
  assert.equal(reads, 1);
  await fast.refresh();
  assert.deepEqual(events[1], { overview: ready });
  slow.stop();
  release(ready);
  await setImmediate();
  assert.equal(events.length, 2);
});
