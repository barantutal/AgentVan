import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { HostBattery } from '@agentvan/shared';

function battery(capacity: string, status: string): HostBattery | undefined {
  if (!/^\d{1,3}$/.test(capacity) || Number(capacity) > 100) return;
  const states = new Map<string, HostBattery['state']>([
    ['charging', 'charging'],
    ['discharging', 'discharging'],
    ['charged', 'full'],
    ['full', 'full'],
    ['not charging', 'idle'],
    ['ac attached', 'idle'],
  ]);
  return { percent: Number(capacity), state: states.get(status.trim().toLowerCase()) ?? 'unknown' };
}

export function parsePmset(text: string) {
  const match = /^\s*-InternalBattery-\d+[^\n]*?\s(\d+)%;\s*([^;\n]+)/m.exec(text);
  if (match) return battery(match[1]!, match[2]!);
}

export async function linuxBattery(root = '/sys/class/power_supply') {
  for (const name of (await readdir(root)).sort()) {
    const read = (field: string) =>
      readFile(join(root, name, field), 'utf8').then(
        (s) => s.trim(),
        () => '',
      );
    if ((await read('type')) !== 'Battery' || (await read('scope')) === 'Device' || (await read('present')) === '0')
      continue;
    const result = battery(await read('capacity'), await read('status'));
    if (result) return result;
  }
}

async function readBattery() {
  if (process.platform === 'linux') return linuxBattery();
  if (process.platform === 'darwin') {
    const { stdout } = await promisify(execFile)('/usr/bin/pmset', ['-g', 'batt'], { timeout: 2000 });
    return parsePmset(stdout);
  }
}

// Never hold up an approval poll for a system command. Share one sample across paired phones.
export function batteryMonitor(read = readBattery) {
  const interval = 30_000;
  let next = 0;
  let sample: HostBattery | undefined;
  return (now: number) => {
    if (now >= next) {
      if (now - next > interval) sample = undefined;
      next = now + interval;
      void read().then(
        (value) => {
          sample = value;
        },
        () => {
          sample = undefined;
        },
      );
    }
    return sample;
  };
}
