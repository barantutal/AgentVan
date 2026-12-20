import type { UsageWindow } from '@agentvan/shared';

// Both CLIs report reset times in epoch seconds. The phone uses milliseconds throughout.
export function usageWindow(minutes: unknown, used: unknown, reset: unknown): UsageWindow[] {
  if (
    typeof minutes !== 'number' ||
    !Number.isInteger(minutes) ||
    minutes < 1 ||
    minutes > 31 * 1440 ||
    typeof used !== 'number' ||
    !Number.isFinite(used) ||
    used < 0 ||
    used > 100 ||
    typeof reset !== 'number' ||
    !Number.isSafeInteger(reset) ||
    reset <= 0 ||
    reset > 8_640_000_000_000
  )
    return [];
  return [{ minutes, used, resetsAt: reset * 1000 }];
}
