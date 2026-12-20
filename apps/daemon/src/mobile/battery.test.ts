import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { batteryMonitor, linuxBattery, parsePmset } from './battery.ts';

test('pmset uses only the internal battery and distinguishes charging states', () => {
  const sample = (value: string) => parsePmset("Now drawing from 'AC Power'\n -InternalBattery-0 (id=123)\t" + value);
  assert.deepEqual(sample('0%; charging; 2:00 remaining'), { percent: 0, state: 'charging' });
  assert.deepEqual(sample('18%; discharging; (no estimate)'), { percent: 18, state: 'discharging' });
  assert.deepEqual(sample('100%; charged; 0:00 remaining'), { percent: 100, state: 'full' });
  assert.deepEqual(sample('80%; AC attached; not charging'), { percent: 80, state: 'idle' });
  assert.equal(sample('101%; charging;'), undefined);
  assert.equal(parsePmset("Now drawing from 'AC Power'\n -UPS 95%; charged;"), undefined);
});

test('Linux skips peripheral, missing and malformed batteries', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentvan-battery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function supply(name: string, fields: Record<string, string>) {
    mkdirSync(join(root, name));
    for (const [key, value] of Object.entries(fields)) writeFileSync(join(root, name, key), value + '\n');
  }
  supply('AC', { type: 'Mains', capacity: '100' });
  supply('BAT0', { type: 'Battery', capacity: '2', scope: 'Device' });
  supply('BAT1', { type: 'Battery', capacity: '0', present: '0' });
  supply('BAT2', { type: 'Battery', capacity: '' });
  assert.equal(await linuxBattery(root), undefined);
  supply('BAT3', { type: 'Battery', capacity: '64', status: 'Not charging' });
  assert.deepEqual(await linuxBattery(root), { percent: 64, state: 'idle' });
});

test('battery checks never delay state, share a sample and recover from failures', async () => {
  let reads = 0;
  const sample = { percent: 30, state: 'discharging' } as const;
  const monitor = batteryMonitor(async () => {
    if (++reads === 2) throw new Error('No battery');
    return sample;
  });
  assert.equal(monitor(0), undefined);
  assert.equal(monitor(1), undefined);
  await Promise.resolve();
  assert.deepEqual(monitor(29999), sample);
  assert.equal(reads, 1);
  monitor(30000);
  await Promise.resolve();
  assert.equal(monitor(30001), undefined);
  monitor(60000);
  await Promise.resolve();
  assert.deepEqual(monitor(60001), sample);
  assert.equal(monitor(160000), undefined);
});
