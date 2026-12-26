import type { AntigravityUsageReport, UsageWindow } from '@agentvan/shared';

export type QuotaProvider = 'codex' | 'antigravity' | 'claude-code';
export type QuotaTone = 'available' | 'low' | 'critical' | 'unavailable';

export interface QuotaSlotDefinition {
  agent: QuotaProvider;
  label: string;
  position: 'Top' | 'Lower right' | 'Lower left';
  rotation: 0 | 120 | 240;
}

/** Fixed clockwise ring positions starting at 12 o'clock. Never reorder or omit slots. */
export const PROVIDER_QUOTA_SLOTS: readonly [QuotaSlotDefinition, QuotaSlotDefinition, QuotaSlotDefinition] = [
  { agent: 'codex', label: 'Codex', position: 'Top', rotation: 0 },
  { agent: 'antigravity', label: 'Antigravity', position: 'Lower right', rotation: 120 },
  { agent: 'claude-code', label: 'Claude', position: 'Lower left', rotation: 240 },
] as const;

export const QUOTA_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
export const QUOTA_RECHECK_MIN_AGE_MS = 60 * 1000;
export const QUOTA_STALE_MS = 10 * 60 * 1000;
export const QUOTA_MANUAL_COOLDOWN_MS = 2_000;
export const QUOTA_RESET_COOLDOWN_MS = 5_000;
export const QUOTA_BACKOFF_STEPS_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000];

const MAX_WINDOW_MINUTES = 31 * 1440;
const MAX_EPOCH_MS = 8_640_000_000_000_000;

export interface QuotaLimit {
  group?: string;
  minutes: number;
  remainingPct: number;
  resetsAt?: number;
}

export interface QuotaObservation {
  limits: QuotaLimit[];
  partial: boolean;
  fetchedAt: number;
  cycleId: number;
}

export interface ProviderQuotaRawState {
  installed: boolean | null;
  loading: boolean;
  observation: QuotaObservation | null;
  error: string | null;
  lastAttemptAt: number | null;
}

export interface ProviderQuotaSlotView {
  agent: QuotaProvider;
  label: string;
  position: 'Top' | 'Lower right' | 'Lower left';
  rotation: 0 | 120 | 240;
  tone: QuotaTone;
  statusText: string;
  percentText: string | null;
  limiting: QuotaLimit | null;
  limits: QuotaLimit[];
  partial: boolean;
  stale: boolean;
  loading: boolean;
  installed: boolean | null;
  fetchedAt: number | null;
  error: string | null;
  detailText: string;
  resetText: string | null;
}

export interface ProviderQuotaSnapshot {
  slots: readonly [ProviderQuotaSlotView, ProviderQuotaSlotView, ProviderQuotaSlotView];
  summaryText: string;
  ariaLabel: string;
  sharedCheckedAt: number | null;
  anyLoading: boolean;
  connected: boolean;
  nextResetAt: number | null;
  nextExpiryAt: number | null;
}

export function emptyProviderQuotaState(): Record<QuotaProvider, ProviderQuotaRawState> {
  return {
    codex: { installed: null, loading: false, observation: null, error: null, lastAttemptAt: null },
    antigravity: { installed: null, loading: false, observation: null, error: null, lastAttemptAt: null },
    'claude-code': { installed: null, loading: false, observation: null, error: null, lastAttemptAt: null },
  };
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function isValidMinutes(minutes: unknown): minutes is number {
  return typeof minutes === 'number' && Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_WINDOW_MINUTES;
}

function isValidPct(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

function isValidTimestamp(ms: unknown): ms is number {
  return typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_EPOCH_MS;
}

/** Thresholds evaluated on the raw remaining percentage before display rounding. */
export function quotaTone(remainingPct: number | null): QuotaTone {
  if (remainingPct === null || !Number.isFinite(remainingPct)) return 'unavailable';
  if (remainingPct > 30) return 'available';
  if (remainingPct > 10) return 'low';
  if (remainingPct >= 0) return 'critical';
  return 'unavailable';
}

export function formatQuotaStatusText(remainingPct: number): string {
  if (remainingPct === 0) return 'Limit reached';
  if (remainingPct <= 10) return 'Critical';
  if (remainingPct <= 30) return 'Low';
  return 'Available';
}

/**
 * Formats remaining percentages as whole numbers where possible, keeping enough
 * precision at color boundaries (10% and 30%) to explain the arc color and using
 * "<1% left" for any positive remainder below 1%.
 */
export function formatRemainingPct(remainingPct: number): string {
  if (!Number.isFinite(remainingPct)) return 'Unavailable';
  const clamped = Math.max(0, Math.min(100, remainingPct));
  if (clamped === 0) return '0% left';
  if (clamped < 1) return '<1% left';

  const rounded = Math.round(clamped);
  if (clamped > 10 && rounded <= 10) {
    return `${formatAboveBoundary(clamped, 10)}% left`;
  }
  if (clamped > 30 && rounded <= 30) {
    return `${formatAboveBoundary(clamped, 30)}% left`;
  }
  return `${rounded}% left`;
}

function formatAboveBoundary(value: number, boundary: number): string {
  for (const digits of [1, 2]) {
    const fixed = Number(value.toFixed(digits));
    if (fixed > boundary) return fixed.toFixed(digits).replace(/0+$/, '').replace(/\.$/, '');
  }
  return `>${boundary}`;
}

export function formatWindowDuration(minutes: number): string {
  if (minutes === 7 * 1440) return 'Weekly';
  if (minutes === 1440) return 'Daily';
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function formatResetTime(resetsAt: number | undefined, now: number): string {
  if (resetsAt === undefined) return 'Reset unknown';
  if (!Number.isFinite(resetsAt)) return 'Reset unknown';
  const target = new Date(resetsAt);
  const current = new Date(now);
  const tomorrow = new Date(current.getFullYear(), current.getMonth(), current.getDate() + 1);
  const time = target.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

  if (sameLocalDay(target, current)) return `Resets today ${time}`;
  if (sameLocalDay(target, tomorrow)) return `Resets tomorrow ${time}`;
  const diffDays = (resetsAt - now) / (24 * 60 * 60 * 1000);
  if (diffDays > 0 && diffDays < 6.5) {
    const weekday = target.toLocaleDateString([], { weekday: 'short' });
    return `Resets ${weekday} ${time}`;
  }
  const date = target.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return `Resets ${date} ${time}`;
}

export function formatCheckedTime(checkedAt: number, now: number): string {
  const diff = Math.max(0, now - checkedAt);
  if (diff < 45_000) return 'Checked just now';
  if (diff < 60 * 60_000) return `Checked ${Math.max(1, Math.floor(diff / 60_000))}m ago`;
  return `Checked ${Math.floor(diff / (60 * 60_000))}h ago`;
}

export function normalizeProviderLimits(
  agent: QuotaProvider,
  raw: { windows?: UsageWindow[] } | AntigravityUsageReport | null | undefined,
  now: number,
): { limits: QuotaLimit[]; partial: boolean } {
  if (!raw || typeof raw !== 'object') return { limits: [], partial: false };

  if (agent === 'antigravity') {
    const report = raw as AntigravityUsageReport;
    const rawLimits = Array.isArray(report.limits) ? report.limits : [];
    let partial = report.partial === true;
    const limits: QuotaLimit[] = [];
    for (const item of rawLimits) {
      if (!item || typeof item !== 'object') {
        partial = true;
        continue;
      }
      const group = typeof item.group === 'string' ? item.group.trim() : '';
      if (!group || !isValidMinutes(item.minutes) || !isValidPct(item.remainingPct)) {
        partial = true;
        continue;
      }
      let resetsAt: number | undefined;
      if (item.resetsAt !== undefined) {
        if (!isValidTimestamp(item.resetsAt)) {
          partial = true;
          continue;
        }
        if (item.resetsAt <= now) continue;
        resetsAt = item.resetsAt;
      }
      limits.push(
        resetsAt !== undefined
          ? { group, minutes: item.minutes, remainingPct: round6(item.remainingPct), resetsAt }
          : { group, minutes: item.minutes, remainingPct: round6(item.remainingPct) },
      );
    }
    return { limits, partial };
  }

  const rawWindows = Array.isArray((raw as { windows?: UsageWindow[] }).windows)
    ? (raw as { windows: UsageWindow[] }).windows
    : [];
  let partial = false;
  const limits: QuotaLimit[] = [];
  for (const w of rawWindows) {
    if (!w || typeof w !== 'object') {
      partial = true;
      continue;
    }
    if (!isValidMinutes(w.minutes) || !isValidPct(w.used) || !isValidTimestamp(w.resetsAt)) {
      partial = true;
      continue;
    }
    if (w.resetsAt <= now) continue;
    // A label marks a limit that covers one model only, such as Claude's weekly Fable limit.
    const group = typeof w.label === 'string' ? w.label.trim().slice(0, 40) : '';
    limits.push({
      ...(group ? { group } : {}),
      minutes: w.minutes,
      remainingPct: round6(100 - w.used),
      resetsAt: w.resetsAt,
    });
  }
  return { limits, partial };
}

function compareLimits(a: QuotaLimit, b: QuotaLimit): number {
  if (a.remainingPct !== b.remainingPct) return a.remainingPct - b.remainingPct;
  if (a.minutes !== b.minutes) return a.minutes - b.minutes;
  const groupA = a.group ?? '';
  const groupB = b.group ?? '';
  if (groupA !== groupB) return groupA < groupB ? -1 : 1;
  return (a.resetsAt ?? Number.POSITIVE_INFINITY) - (b.resetsAt ?? Number.POSITIVE_INFINITY);
}

const GEMINI_GROUP_RE = /\bgemini\b/i;

function isGeminiGroup(limit: QuotaLimit): boolean {
  return limit.group !== undefined && GEMINI_GROUP_RE.test(limit.group);
}

/**
 * Drops expired windows (never inferring a refill from the clock) and selects
 * the lowest remaining percentage, breaking ties by shorter duration then group label.
 * For Antigravity, prefers Gemini model group limits when present so third-party
 * Claude/GPT pool limits do not override Antigravity's native Gemini quota on the ring,
 * while still returning all active limits for the expanded breakdown.
 * For Claude, account-wide windows come first for the same reason. A model-scoped
 * limit (such as Fable) only drives the arc when no account-wide window is active.
 */
export function selectLimitingQuota(
  limits: readonly QuotaLimit[],
  now: number,
  agent?: QuotaProvider,
): { limiting: QuotaLimit | null; active: QuotaLimit[] } {
  const active = limits
    .filter((l) => l.resetsAt === undefined || l.resetsAt > now)
    .sort((a, b) => {
      if (agent === 'antigravity') {
        const aGemini = isGeminiGroup(a);
        const bGemini = isGeminiGroup(b);
        if (aGemini !== bGemini) return aGemini ? -1 : 1;
      }
      if (agent === 'claude-code') {
        const aScoped = a.group !== undefined;
        const bScoped = b.group !== undefined;
        if (aScoped !== bScoped) return aScoped ? 1 : -1;
      }
      return compareLimits(a, b);
    });
  return { limiting: active[0] ?? null, active };
}

export function isObservationStale(observation: QuotaObservation | null, now: number): boolean {
  if (!observation) return false;
  return now - observation.fetchedAt >= QUOTA_STALE_MS;
}

export function buildQuotaSnapshot(
  state: Record<QuotaProvider, ProviderQuotaRawState>,
  options: { connected: boolean; discoveryReady: boolean; now: number },
): ProviderQuotaSnapshot {
  const { connected, discoveryReady, now } = options;
  let nextResetAt: number | null = null;
  let nextExpiryAt: number | null = null;
  let anyLoading = false;

  const installedViews: Array<{ cycleId: number; fetchedAt: number; error: string | null }> = [];
  let allInstalledHaveFreshReading = true;
  let installedCount = 0;

  const builtSlots = PROVIDER_QUOTA_SLOTS.map((slot): ProviderQuotaSlotView => {
    const raw = state[slot.agent];
    if (raw.loading) anyLoading = true;

    if (!connected) {
      return {
        ...slot,
        tone: 'unavailable',
        statusText: 'Offline',
        percentText: null,
        limiting: null,
        limits: [],
        partial: false,
        stale: false,
        loading: false,
        installed: raw.installed,
        fetchedAt: null,
        error: null,
        detailText: 'Reconnect to check local limits',
        resetText: null,
      };
    }

    if (!discoveryReady || raw.installed === null) {
      return {
        ...slot,
        tone: 'unavailable',
        statusText: 'Checking',
        percentText: null,
        limiting: null,
        limits: [],
        partial: false,
        stale: false,
        loading: true,
        installed: raw.installed,
        fetchedAt: null,
        error: null,
        detailText: 'Checking installed CLIs…',
        resetText: null,
      };
    }

    if (!raw.installed) {
      return {
        ...slot,
        tone: 'unavailable',
        statusText: 'Not installed',
        percentText: null,
        limiting: null,
        limits: [],
        partial: false,
        stale: false,
        loading: false,
        installed: false,
        fetchedAt: null,
        error: null,
        detailText: 'CLI not found on this computer',
        resetText: null,
      };
    }

    installedCount++;
    const obs = raw.observation;
    const stale = isObservationStale(obs, now);

    if (obs && !stale) {
      const expiryAt = obs.fetchedAt + QUOTA_STALE_MS;
      if (nextExpiryAt === null || expiryAt < nextExpiryAt) nextExpiryAt = expiryAt;

      const { limiting, active } = selectLimitingQuota(obs.limits, now, slot.agent);
      for (const limit of active) {
        if (limit.resetsAt !== undefined && (nextResetAt === null || limit.resetsAt < nextResetAt)) {
          nextResetAt = limit.resetsAt;
        }
      }

      if (limiting) {
        installedViews.push({ cycleId: obs.cycleId, fetchedAt: obs.fetchedAt, error: raw.error });
        const tone = quotaTone(limiting.remainingPct);
        const percentText = formatRemainingPct(limiting.remainingPct);
        const windowLabel = formatWindowDuration(limiting.minutes);
        const detailText = limiting.group ? `${limiting.group} · ${windowLabel}` : windowLabel;
        return {
          ...slot,
          tone,
          statusText: formatQuotaStatusText(limiting.remainingPct),
          percentText,
          limiting,
          limits: active,
          partial: obs.partial,
          stale: false,
          loading: raw.loading,
          installed: true,
          fetchedAt: obs.fetchedAt,
          error: raw.error,
          detailText,
          resetText: formatResetTime(limiting.resetsAt, now),
        };
      }

      // Observation exists and is not stale, but has no active (non-expired) windows.
      if (obs.limits.length > 0) {
        allInstalledHaveFreshReading = false;
        return {
          ...slot,
          tone: 'unavailable',
          statusText: raw.loading ? 'Checking' : 'Unavailable',
          percentText: null,
          limiting: null,
          limits: [],
          partial: obs.partial,
          stale: false,
          loading: raw.loading,
          installed: true,
          fetchedAt: obs.fetchedAt,
          error: raw.error,
          detailText: raw.loading ? 'Window reset — refreshing…' : 'Limit window reset; refresh for updated reading',
          resetText: null,
        };
      }

      installedViews.push({ cycleId: obs.cycleId, fetchedAt: obs.fetchedAt, error: raw.error });
      return {
        ...slot,
        tone: 'unavailable',
        statusText: obs.partial ? 'Unavailable' : 'No limits reported',
        percentText: null,
        limiting: null,
        limits: [],
        partial: obs.partial,
        stale: false,
        loading: raw.loading,
        installed: true,
        fetchedAt: obs.fetchedAt,
        error: raw.error,
        detailText: obs.partial
          ? 'Could not read reported limit groups'
          : 'The provider did not report current limits',
        resetText: null,
      };
    }

    allInstalledHaveFreshReading = false;

    if (obs && stale) {
      return {
        ...slot,
        tone: 'unavailable',
        statusText: 'Stale',
        percentText: null,
        limiting: null,
        limits: [],
        partial: obs.partial,
        stale: true,
        loading: raw.loading,
        installed: true,
        fetchedAt: obs.fetchedAt,
        error: raw.error,
        detailText: raw.error ?? 'Reading expired; refresh to update',
        resetText: null,
      };
    }

    if (raw.loading) {
      return {
        ...slot,
        tone: 'unavailable',
        statusText: 'Checking',
        percentText: null,
        limiting: null,
        limits: [],
        partial: false,
        stale: false,
        loading: true,
        installed: true,
        fetchedAt: null,
        error: null,
        detailText: 'Checking local CLI…',
        resetText: null,
      };
    }

    return {
      ...slot,
      tone: 'unavailable',
      statusText: 'Unavailable',
      percentText: null,
      limiting: null,
      limits: [],
      partial: false,
      stale: false,
      loading: false,
      installed: true,
      fetchedAt: null,
      error: raw.error,
      detailText: raw.error ?? 'Could not read limits',
      resetText: null,
    };
  }) as unknown as readonly [ProviderQuotaSlotView, ProviderQuotaSlotView, ProviderQuotaSlotView];

  let sharedCheckedAt: number | null = null;
  if (
    connected &&
    discoveryReady &&
    installedCount > 0 &&
    allInstalledHaveFreshReading &&
    installedViews.length === installedCount &&
    installedViews.every((v) => v.error === null && v.cycleId === installedViews[0]!.cycleId)
  ) {
    sharedCheckedAt = Math.max(...installedViews.map((v) => v.fetchedAt));
  }

  const summaryParts = builtSlots.map((slot) => {
    if (slot.percentText) return `${slot.label} ${slot.percentText}`;
    return `${slot.label} ${slot.statusText.toLowerCase()}`;
  });
  const summaryText = summaryParts.join(' · ');
  const ariaLabel = `Provider limits: ${summaryParts.join(', ')}`;

  return {
    slots: builtSlots,
    summaryText,
    ariaLabel,
    sharedCheckedAt,
    anyLoading,
    connected,
    nextResetAt,
    nextExpiryAt,
  };
}
