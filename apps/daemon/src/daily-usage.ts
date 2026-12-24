import type { DailyUsage } from '@agentvan/shared';
import type { TranscriptSummary } from './adapters/types.ts';

export function tokenSum(...counts: unknown[]): number | undefined {
  const known = counts.filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0);
  return known.length ? known.reduce((a, b) => a + b, 0) : undefined;
}

/** Keep only the newest local day. Never substitute context size or a price list. */
export function addUsage(target: { dailyUsage?: DailyUsage }, at: string | null | undefined,
  tokens?: number | null, costUsd?: number | null) {
  const midnight = at ? new Date(at).setHours(0, 0, 0, 0) : NaN;
  if (!Number.isFinite(midnight)) return;
  const count = tokenSum(tokens);
  const usd = typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : undefined;
  if (count === undefined && usd === undefined) return;
  if (!target.dailyUsage || midnight > target.dailyUsage.midnight) target.dailyUsage = { midnight };
  const day = target.dailyUsage;
  if (day.midnight !== midnight) return;
  if (count !== undefined) day.tokens = (day.tokens ?? 0) + count;
  if (usd !== undefined) day.costUsd = (day.costUsd ?? 0) + usd;
}

/** Count a cumulative provider counter once, including across midnight and restarts. */
export function counterDelta(value: number, previous: number | null | undefined) {
  return previous == null || value < previous ? value : value - previous;
}

// A single Claude message can be split over multiple tool and text records.
export function recordMessage(summary: TranscriptSummary, at: string | null | undefined, id: string | undefined,
  tokens: number | undefined) {
  if (!at || !tokens) return;
  if (id) {
    const recent = summary.recentUsageIds ??= [];
    if (recent.includes(id)) return;
    recent.push(id);
    if (recent.length > 32) recent.shift();
  }
  addUsage(summary, at, tokens);
}
