import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { resourceMonitor, usedPercent } from './resources.ts';

test('usage includes the endpoints and omits invalid counters', () => {
  assert.equal(usedPercent(100, 0), 100);
  assert.equal(usedPercent(100, 100), 0);
  assert.equal(usedPercent(3, 1), 67);
  for (const [total, free] of [[0, 0], [5, -1], [5, 6], [NaN, 1], [2, Infinity]] as const)
    assert.equal(usedPercent(total, free), undefined);
});

test('CPU uses intervals shared between polls and resets after a long gap or core change', async () => {
  let calls = 0, count = 2;
  const read = resourceMonitor('.', () => ({ count, total: ++calls * 200, idle: calls * 50 }), async () => 47);
  assert.equal(read(0).cpu, undefined);
  assert.equal(read(500).cpu, undefined);
  assert.equal(calls, 1);
  await setImmediate();
  assert.equal(read(3000).cpu, 75);
  assert.equal(read(3000).disk, 47);
  assert.equal(read(34000).cpu, undefined);
  count = 1;
  assert.equal(read(37000).cpu, undefined);
  assert.equal(read(40000).cpu, 75);
});

test('slow or failed disk reads do not block CPU sampling or pile up', async () => {
  let fail!: (error: Error) => void;
  const disk = new Promise<number>((_, reject) => { fail = reject; });
  let calls = 0, io = 0;
  const read = resourceMonitor('.', () => ({ count: 1, total: ++calls, idle: 0 }), async () => {
    io++;
    return disk;
  });
  assert.equal(read(0).disk, undefined);
  assert.equal(read(4000).cpu, 100);
  assert.equal(io, 1);
  fail(new Error('unavailable'));
  await setImmediate();
  assert.equal(read(5000).disk, undefined);
  assert.equal(read(8000).cpu, 100);
  assert.equal(io, 2);
});
