import type { ChatAgent, ChatPermission, ChatToolProfile, ProjectMode } from '@agentvan/shared';
import { agents, effortLabel } from './chatModels.ts';
import type {
  ChatTaskClass,
  LimitingUsageWindow,
  RankChatRoutesResult,
  RankedChatRoute,
  RouteExclusion,
} from './smartRouting.ts';
import type {
  ApplyVerificationFailureReason,
  SmartRoutingState,
  VerifiedRouteSelection,
} from './useSmartRouting.ts';

export const TASK_CLASS_OPTIONS: ReadonlyArray<{ value: ChatTaskClass; label: string; shortLabel: string }> = [
  { value: 'investigation', label: 'Investigation & design', shortLabel: 'Investigation' },
  { value: 'implementation', label: 'Implementation & review', shortLabel: 'Implementation' },
  { value: 'small-edit', label: 'Small edit', shortLabel: 'Small edit' },
  { value: 'unclear', label: 'General / unclear', shortLabel: 'General' },
];

const PERMISSION_ORDER: Readonly<Record<ChatPermission, number>> = {
  'deny-edits': 0,
  plan: 1,
  ask: 2,
  supervised: 3,
  'accept-edits': 4,
  auto: 5,
  full: 6,
};

export interface SmartRoutingFormatOptions {
  now?: number;
  formatTime?: (timestampMs: number, now: number) => string;
}

export function taskShortLabel(task: ChatTaskClass): string {
  return TASK_CLASS_OPTIONS.find(option => option.value === task)?.shortLabel ?? 'General';
}

export function formatWindowDuration(minutes: number): string {
  if (minutes === 10080) return 'weekly';
  if (minutes === 300) return '5-hour';
  if (minutes % 1440 === 0) {
    const days = minutes / 1440;
    return days === 1 ? 'daily' : `${days}-day`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours}-hour`;
  }
  return `${minutes}-minute`;
}

export function formatPercent(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

export function formatLocalResetTime(timestampMs: number, now = Date.now()): string {
  const date = new Date(timestampMs);
  const current = new Date(now);
  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate();
  if (sameDay) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

export function formatRouteHeading(route: Pick<RankedChatRoute, 'agent' | 'model' | 'label' | 'effort' | 'fast' | 'isCliDefault'>): string {
  const modelText = route.label
    ? (route.isCliDefault ? `Default (${route.label})` : route.label)
    : (route.model || 'Default model');
  return [
    agents[route.agent],
    modelText,
    route.effort ? effortLabel(route.effort) : '',
    route.fast ? 'Fast' : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

function formatLimitingDetail(window: LimitingUsageWindow, now: number, formatTime: (ts: number, now: number) => string): string {
  const kind = formatWindowDuration(window.minutes);
  const remaining = formatPercent(window.remaining);
  if (window.used >= 90) {
    return `The tightest reported limit is ${kind}, with ${remaining} remaining until ${formatTime(window.resetsAt, now)}.`;
  }
  return `The tightest reported limit is ${kind}, with ${remaining} remaining.`;
}

export function formatRouteRationale(
  result: RankChatRoutesResult,
  route: RankedChatRoute,
  opts: SmartRoutingFormatOptions = {},
): string {
  const now = opts.now ?? Date.now();
  const formatTime = opts.formatTime ?? formatLocalResetTime;
  const parts: string[] = [];

  if (route.reasons.includes('effort_matched') && route.effort) {
    parts.push(`This model offers ${effortLabel(route.effort).toLowerCase()} reasoning effort.`);
  } else if (route.reasons.includes('effort_default_fallback')) {
    parts.push('Uses the model’s default reasoning effort.');
  } else if (route.reasons.includes('effort_preserved') && route.effort) {
    parts.push(`Preserves ${effortLabel(route.effort).toLowerCase()} reasoning effort.`);
  } else if (route.isCurrentPair && result.task === 'unclear') {
    parts.push('Keeps your current selection.');
  }

  if (result.allUsageUnknown) {
    parts.push('Usage limits could not be checked; ranked by model fit.');
  } else if (route.usage.limitingWindow) {
    parts.push(formatLimitingDetail(route.usage.limitingWindow, now, formatTime));
  } else {
    parts.push('Usage limits for this agent are unavailable.');
  }

  if (route.reasons.includes('current_agent_exhausted')) {
    const currentEx = result.exclusions.find(e => e.isCurrentAgent && e.reason === 'quota_exhausted');
    if (currentEx) {
      const retry = currentEx.retryAt !== null ? ` until ${formatTime(currentEx.retryAt, now)}` : '';
      parts.push(`${agents[currentEx.agent]} reached its limit${retry}.`);
    }
  } else if (route.reasons.includes('current_agent_incompatible')) {
    const currentEx = result.exclusions.find(e => e.isCurrentAgent);
    if (currentEx) {
      parts.push(`${agents[currentEx.agent]} cannot preserve the current permission or tool settings.`);
    }
  }

  return `${taskShortLabel(result.task)} · ${parts.join(' ')}`;
}

export function formatAlternativeSummary(
  route: RankedChatRoute,
  opts: SmartRoutingFormatOptions = {},
): string {
  const now = opts.now ?? Date.now();
  const formatTime = opts.formatTime ?? formatLocalResetTime;
  const heading = formatRouteHeading(route);
  if (route.usage.limitingWindow) {
    const remaining = formatPercent(route.usage.limitingWindow.remaining);
    if (route.usage.status === 'near-limit') {
      return `${heading} · ${remaining} remaining until ${formatTime(route.usage.limitingWindow.resetsAt, now)}.`;
    }
    const kind = formatWindowDuration(route.usage.limitingWindow.minutes);
    return `${heading} · ${remaining} ${kind} remaining.`;
  }
  return `${heading} · Usage limits unavailable.`;
}

export function formatExclusionSummary(
  exclusion: RouteExclusion,
  opts: SmartRoutingFormatOptions = {},
): string {
  const now = opts.now ?? Date.now();
  const formatTime = opts.formatTime ?? formatLocalResetTime;
  const name = agents[exclusion.agent];
  if (exclusion.reason === 'quota_exhausted') {
    const kind = exclusion.limitingWindow ? `${formatWindowDuration(exclusion.limitingWindow.minutes)} ` : '';
    const resetText = exclusion.retryAt !== null ? ` until ${formatTime(exclusion.retryAt, now)}` : '';
    return `${name}: ${kind}limit reached${resetText}.`;
  }
  if (exclusion.reason === 'incompatible_permission') {
    return `${name}: cannot preserve the current permission mode.`;
  }
  return `${name}: cannot preserve the current tool profile.`;
}

export function formatApplyFailure(reason: ApplyVerificationFailureReason | 'preferences_unavailable'): string {
  switch (reason) {
    case 'expired':
      return 'This suggestion expired. Your draft was kept — refresh to check current limits.';
    case 'stale_revision':
    case 'context_changed':
      return 'Draft or chat settings changed since this suggestion was generated. Refresh to update.';
    case 'quota_exhausted':
      return 'The suggested agent reached its limit. Refresh for a new suggestion.';
    case 'incompatible_permission':
    case 'incompatible_tools':
      return 'Switching agents could not safely preserve your permission or tool settings. Use the picker manually or refresh.';
    case 'agent_unavailable':
      return 'The suggested agent is no longer available. Refresh to update.';
    case 'preferences_unavailable':
      return 'Could not verify target project permissions. Your draft was kept — try refreshing.';
    case 'invalid_effort':
      return 'The suggested reasoning effort is no longer offered by this model. Refresh to update.';
    case 'ineligible':
    case 'not_ready':
    default:
      return 'Could not apply this suggestion right now. Refresh to check again.';
  }
}

export interface SmartRoutingViewModel {
  visible: boolean;
  loading: boolean;
  expired: boolean;
  showApply: boolean;
  keepsCurrentSelection: boolean;
  heading: string;
  rationale: string | null;
  alternativeText: string | null;
  exclusions: string[];
  retryHint: string | null;
  notice: string | null;
  showRefresh: boolean;
}

export function buildSmartRoutingViewModel(
  state: SmartRoutingState,
  opts: SmartRoutingFormatOptions = {},
): SmartRoutingViewModel {
  if (state.status === 'idle') {
    return {
      visible: false,
      loading: false,
      expired: false,
      showApply: false,
      keepsCurrentSelection: false,
      heading: '',
      rationale: null,
      alternativeText: null,
      exclusions: [],
      retryHint: null,
      notice: null,
      showRefresh: false,
    };
  }

  if (state.status === 'loading') {
    return {
      visible: true,
      loading: true,
      expired: false,
      showApply: false,
      keepsCurrentSelection: false,
      heading: 'Checking models and usage limits…',
      rationale: null,
      alternativeText: null,
      exclusions: [],
      retryHint: null,
      notice: null,
      showRefresh: false,
    };
  }

  const now = opts.now ?? state.evaluatedAt ?? Date.now();
  const formatTime = opts.formatTime ?? formatLocalResetTime;
  const result = state.result;
  const expired = state.status === 'expired';
  const winner = result?.winner ?? null;
  const alternative = result?.alternative ?? null;
  const keepsCurrentSelection = Boolean(result?.keepsCurrentSelection);

  const missingLabels = Array.from(
    new Set([...state.missingModels, ...state.missingUsage].map(agent => agents[agent])),
  );

  let notice: string | null = null;
  if (expired) {
    notice = 'This suggestion expired. Refresh to check current limits before applying.';
  } else if (state.timedOut) {
    notice = missingLabels.length
      ? `Showing partial results after 3s. Still unavailable: ${missingLabels.join(', ')}.`
      : 'Showing partial results after 3s. Refresh to retry.';
  } else if (state.partial && missingLabels.length) {
    notice = `Some data could not be loaded (${missingLabels.join(', ')}).`;
  }

  if (!winner || !result) {
    const exclusions = (result?.exclusions ?? []).map(ex => formatExclusionSummary(ex, { now, formatTime }));
    const retryHint =
      result?.earliestRetryAt != null
        ? `Earliest reset: ${formatTime(result.earliestRetryAt, now)}. Refresh after reset to check availability.`
        : null;
    return {
      visible: true,
      loading: false,
      expired,
      showApply: false,
      keepsCurrentSelection: false,
      heading: 'No eligible agent right now',
      rationale: exclusions.length
        ? 'Your current picker selection was left unchanged.'
        : 'Install a supported chat agent and try again.',
      alternativeText: null,
      exclusions,
      retryHint,
      notice,
      showRefresh: true,
    };
  }

  return {
    visible: true,
    loading: false,
    expired,
    showApply: !expired && !keepsCurrentSelection,
    keepsCurrentSelection,
    heading: formatRouteHeading(winner),
    rationale: formatRouteRationale(result, winner, { now, formatTime }),
    alternativeText: alternative ? formatAlternativeSummary(alternative, { now, formatTime }) : null,
    exclusions: [],
    retryHint: null,
    notice,
    showRefresh: expired || state.timedOut || state.partial || result.allUsageUnknown,
  };
}

/** Matches `useProjectPermissions` key format so Apply pins permission/tool overrides to the target agent. */
export function projectPermissionKey(cwd: string, agent: ChatAgent): string {
  return JSON.stringify([cwd.trim(), agent]);
}

export function isPermissionMorePermissive(candidate: ProjectMode | ChatPermission | undefined, current: ChatPermission): boolean {
  if (!candidate) return false;
  return PERMISSION_ORDER[candidate] > PERMISSION_ORDER[current];
}

export interface SmartRouteApplyTransition {
  switchedAgent: boolean;
  agent: ChatAgent;
  choice: { model: string; effort: string; fast: boolean };
  /** Pinned permission override on agent switch so target defaults never broaden access or exit read-only. */
  mode?: { key: string; value: ChatPermission };
  /** Pinned tool profile override on agent switch so tools are never silently reset. */
  tools?: { key: string; value: ChatToolProfile };
}

/**
 * Computes the exact composer draft state transition for Apply.
 * Never modifies draft text, never writes launch defaults, and preserves permission/tool settings on agent switch.
 */
export function computeSmartRouteApplyTransition(
  currentAgent: ChatAgent,
  selection: VerifiedRouteSelection,
  cwd: string,
): SmartRouteApplyTransition {
  const switchedAgent = selection.agent !== currentAgent;
  const choice = {
    model: selection.model,
    effort: selection.effort,
    fast: selection.fast,
  };
  if (!switchedAgent) {
    return { switchedAgent: false, agent: selection.agent, choice };
  }
  const targetKey = projectPermissionKey(cwd, selection.agent);
  return {
    switchedAgent: true,
    agent: selection.agent,
    choice,
    mode: { key: targetKey, value: selection.permission },
    tools: { key: targetKey, value: selection.toolProfile },
  };
}
