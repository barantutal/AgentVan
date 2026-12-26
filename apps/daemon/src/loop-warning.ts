import { createHash, randomUUID } from 'node:crypto';
import type { LoopWarning } from '@agentvan/shared';

export interface FailureWindow {
  key: string;
  id: string;
  failures: { at: number; event: string; commit?: string }[];
}

const rules = { check: { count: 3, ms: 600_000 }, tool: { count: 5, ms: 120_000 } };

// No command, tool arguments, stderr or free-form result is retained.
export function signature(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function toolSignature(name: unknown, input: unknown) {
  if (typeof name !== 'string' || !name || name === 'other' ||
      !input || typeof input !== 'object' || !Object.keys(input).length) return {};
  try {
    return { callSignature: signature([name, input]) };
  } catch {
    // A malformed or deeply nested provider payload must not interrupt a turn.
    return {};
  }
}

export function failure(previous: FailureWindow | undefined, kind: LoopWarning['kind'],
  key: string, event: string, at: number, commit?: string): FailureWindow {
  const { count, ms } = rules[kind];
  const prior = previous?.key === key ? previous.failures : [];
  if (prior.some(f => f.event === event)) return previous!;
  const failures = prior.filter(f => f.at <= at && at - f.at <= ms);
  const id = failures.length && (prior.length < count || failures.length >= count - 1)
    ? previous!.id : randomUUID();
  failures.push({ at, event, commit });
  return { key, id, failures: failures.slice(-50) };
}

export function warning(series: FailureWindow | undefined, kind: LoopWarning['kind'], label: string): LoopWarning | undefined {
  if (!series || series.failures.length < rules[kind].count) return;
  return { id: series.id, kind, label, samples: series.failures.map(({ at, commit }) => ({ at, commit })) };
}

// One tracker per live turn. Only a matched structured pair can count.
export class ToolFailures {
  private pending = new Map<string, string>();
  private seen = new Set<string>();
  private series?: FailureWindow;

  start(id: string, key: string) {
    if (!id || !key || this.seen.has(id)) return;
    this.seen.add(id);
    this.pending.set(id, key);
  }

  reset() {
    this.pending.clear();
    this.series = undefined;
  }

  finish(id: string, status: string, at = Date.now()) {
    const key = this.pending.get(id);
    this.pending.delete(id);
    if (status === 'Completed' || status === 'Applied') this.reset();
    else if (key && status === 'Failed') this.series = failure(this.series, 'tool', key, id, at);
    return warning(this.series, 'tool', 'Same tool call');
  }
}
