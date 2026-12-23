import { statfs } from 'node:fs/promises';
import { cpus, freemem, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import type { HostResources } from '@agentvan/shared';

type Cpu = { count: number; total: number; idle: number };

function cpuSample(): Cpu {
  const cores = cpus();
  let total = 0, idle = 0;
  for (const { times } of cores) {
    total += times.user + times.nice + times.sys + times.irq + times.idle;
    idle += times.idle;
  }
  return { count: cores.length, total, idle };
}

export function usedPercent(total: number, free: number): number | undefined {
  if (!Number.isFinite(total) || !Number.isFinite(free) || total <= 0 || free < 0 || free > total) return;
  return Math.round(100 * (total - free) / total);
}

// Sample on demand. Share results across clients and never make a phone poll wait for disk I/O.
export function resourceMonitor(home: string, readCpu = cpuSample,
    readDisk = async () => {
      const { blocks, bfree } = await statfs(home);
      return usedPercent(blocks, bfree);
    }) {
  let previous: Cpu | undefined;
  let last = -Infinity;
  let sample: HostResources = {};
  let pending = false;
  return (now = performance.now()): HostResources => {
    const elapsed = now - last;
    if (elapsed < 3000) return sample;
    last = now;
    const next: HostResources = {};
    if (elapsed <= 30_000) next.disk = sample.disk;
    try {
      const cpu = readCpu();
      if (elapsed <= 30_000 && previous && cpu.count === previous.count && cpu.count > 0)
        next.cpu = usedPercent(cpu.total - previous.total, cpu.idle - previous.idle);
      previous = cpu;
    } catch { previous = undefined; }
    try { next.ram = usedPercent(totalmem(), freemem()); } catch { /* unavailable */ }
    sample = next;
    if (!pending) {
      pending = true;
      void readDisk().then(
        disk => { sample = { ...sample, disk }; },
        () => { sample = { ...sample, disk: undefined }; },
      ).finally(() => { pending = false; });
    }
    return sample;
  };
}
