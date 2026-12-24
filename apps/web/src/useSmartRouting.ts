import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AgentModelChoice,
  ChatAgent,
  ChatPermission,
  ChatToolProfile,
  UsageWindow,
} from '@agentvan/shared';
import { api } from './api.ts';
import { CLAUDE_FALLBACK_MODELS, cachedAgentModels, fetchAgentModels } from './chatModels.ts';
import {
  ROUTABLE_CHAT_AGENTS,
  checkAgentSettingsCompatibility,
  classifyChatTask,
  evaluateAgentUsage,
  rankChatRoutes,
  type ChatRoutingSettings,
  type ChatTaskClass,
  type CurrentChatSelection,
  type DefiniteChatTaskClass,
  type RankChatRoutesResult,
  type RankedChatRoute,
  type RouteExclusionCode,
  type TaskClassification,
  type UsageObservation,
} from './smartRouting.ts';

export const ROUTING_BUDGET_MS = 3_000;

const VALID_CHAT_AGENTS = new Set<string>(ROUTABLE_CHAT_AGENTS);
const USAGE_SUPPORTED_AGENTS = new Set<ChatAgent>(['claude-code', 'codex']);

type LimitsResponse = { windows: UsageWindow[] };
type TimerHandle = ReturnType<typeof setTimeout>;

// Shared in-flight usage lookups for the default client so concurrent requests reuse a single probe.
const sharedPendingLimits = new Map<ChatAgent, Promise<LimitsResponse>>();

export interface SmartRoutingContext {
  /** True only for plain, local, text-only new chats ready for suggestion. */
  eligible: boolean;
  /** Current draft text; classified strictly in memory and never sent in lookup requests. */
  draftText: string;
  /** Current project folder; used only to invalidate previews on project change. */
  cwd: string;
  /** Installed chat agents (`undefined` while discovery has not completed). */
  availableAgents: readonly ChatAgent[] | undefined;
  /** Currently selected agent/model/effort/fast tuple. */
  current: CurrentChatSelection;
  /** Current permission and tool profile settings (with optional per-agent target defaults). */
  settings: ChatRoutingSettings;
  /** Optional custom task-to-effort mapping. */
  effortPolicy?: Partial<Record<DefiniteChatTaskClass, string>>;
}

export type SmartRoutingStatus = 'idle' | 'loading' | 'ready' | 'expired';

export interface SmartRoutingState {
  status: SmartRoutingStatus;
  revision: number;
  contextKey: string;
  classification: TaskClassification | null;
  task: ChatTaskClass | null;
  taskOverridden: boolean;
  result: RankChatRoutesResult | null;
  /** True when the 3-second UI budget elapsed before all lookups settled. */
  timedOut: boolean;
  /** True when at least one model or usage lookup failed or timed out. */
  partial: boolean;
  /** Agents whose live model lookup failed or timed out (using cached/fallback list). */
  missingModels: ChatAgent[];
  /** Agents whose live usage lookup failed or timed out. */
  missingUsage: ChatAgent[];
  evaluatedAt: number | null;
}

export type ApplyVerificationFailureReason =
  | 'not_ready'
  | 'stale_revision'
  | 'context_changed'
  | 'ineligible'
  | 'agent_unavailable'
  | 'expired'
  | 'invalid_effort'
  | RouteExclusionCode;

export interface VerifiedRouteSelection {
  agent: ChatAgent;
  model: string;
  effort: string;
  fast: boolean;
  permission: ChatPermission;
  toolProfile: ChatToolProfile;
}

export type ApplyVerificationResult =
  | { ok: true; selection: VerifiedRouteSelection }
  | { ok: false; reason: ApplyVerificationFailureReason };

export interface SmartRoutingDeps {
  fetchModels?: (agent: ChatAgent) => Promise<AgentModelChoice[]>;
  cachedModels?: (agent: ChatAgent) => readonly AgentModelChoice[];
  fallbackModels?: (agent: ChatAgent) => readonly AgentModelChoice[];
  fetchLimits?: (agent: ChatAgent) => Promise<LimitsResponse>;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout?: (handle: TimerHandle) => void;
  budgetMs?: number;
}

export interface SmartRoutingController {
  getState: () => SmartRoutingState;
  subscribe: (listener: (state: SmartRoutingState) => void) => () => void;
  updateContext: (next: SmartRoutingContext) => void;
  suggest: () => Promise<SmartRoutingState>;
  refresh: () => Promise<SmartRoutingState>;
  overrideTask: (task: ChatTaskClass) => SmartRoutingState;
  dismiss: () => void;
  verifyApply: (
    route: RankedChatRoute,
    expectedRevision: number,
    latestContext?: SmartRoutingContext,
  ) => ApplyVerificationResult;
  dispose: () => void;
}

export function canSuggestChatRoute(params: {
  isNewChat: boolean;
  hasOrigin: boolean;
  isSeededHandoff: boolean;
  hasAttachments: boolean;
  draftText: string;
  connected: boolean;
  availableAgents: readonly ChatAgent[] | undefined;
}): boolean {
  if (!params.isNewChat || params.hasOrigin || params.isSeededHandoff || params.hasAttachments) return false;
  if (!params.connected || !params.availableAgents || params.availableAgents.length === 0) return false;
  const trimmed = params.draftText.trim();
  if (!trimmed || trimmed.startsWith('/')) return false;
  return true;
}

function normalizedAgents(available: readonly ChatAgent[] | undefined): ChatAgent[] | null {
  if (!available) return null;
  return Array.from(
    new Set(available.filter((agent): agent is ChatAgent => VALID_CHAT_AGENTS.has(agent))),
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function stableRecordEntries<T extends string>(record?: Partial<Record<ChatAgent, T>>): [ChatAgent, T][] {
  if (!record) return [];
  return ROUTABLE_CHAT_AGENTS.flatMap(agent => {
    const value = record[agent];
    return value !== undefined ? [[agent, value] as [ChatAgent, T]] : [];
  });
}

/** Deterministic snapshot key covering every state change that invalidates a routing preview. */
export function routingContextKey(ctx: SmartRoutingContext): string {
  return JSON.stringify({
    eligible: ctx.eligible,
    draftText: ctx.draftText,
    cwd: ctx.cwd,
    availableAgents: normalizedAgents(ctx.availableAgents),
    current: {
      agent: ctx.current.agent,
      model: ctx.current.model,
      effort: ctx.current.effort ?? '',
      fast: Boolean(ctx.current.fast),
    },
    settings: {
      permission: ctx.settings.permission,
      toolProfile: ctx.settings.toolProfile,
      targetPermissions: stableRecordEntries(ctx.settings.targetPermissions),
      targetToolProfiles: stableRecordEntries(ctx.settings.targetToolProfiles),
    },
    effortPolicy: ctx.effortPolicy
      ? [
          ctx.effortPolicy.investigation ?? null,
          ctx.effortPolicy.implementation ?? null,
          ctx.effortPolicy['small-edit'] ?? null,
        ]
      : null,
  });
}

function defaultFallbackModels(agent: ChatAgent): readonly AgentModelChoice[] {
  return agent === 'claude-code' ? CLAUDE_FALLBACK_MODELS : [];
}

function defaultFetchLimits(agent: ChatAgent): Promise<LimitsResponse> {
  return api.providerLimits(agent);
}

function idleState(revision: number, contextKey: string): SmartRoutingState {
  return {
    status: 'idle',
    revision,
    contextKey,
    classification: null,
    task: null,
    taskOverridden: false,
    result: null,
    timedOut: false,
    partial: false,
    missingModels: [],
    missingUsage: [],
    evaluatedAt: null,
  };
}

/**
 * Pure, testable controller for on-demand Smart Agent Routing lookups.
 * Handles concurrent model/limit fetching, in-flight request reuse, the 3-second UI budget,
 * context invalidation, automatic reset/freshness expiry, task override and Apply verification.
 */
export function createSmartRoutingController(
  initialContext: SmartRoutingContext,
  deps: SmartRoutingDeps = {},
): SmartRoutingController {
  const fetchModels = deps.fetchModels ?? fetchAgentModels;
  const cachedModels = deps.cachedModels ?? cachedAgentModels;
  const fallbackModels = deps.fallbackModels ?? defaultFallbackModels;
  const fetchLimits = deps.fetchLimits ?? defaultFetchLimits;
  const now = deps.now ?? (() => Date.now());
  const scheduleTimer = deps.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const cancelTimer = deps.clearTimeout ?? (handle => globalThis.clearTimeout(handle));
  const budgetMs = deps.budgetMs ?? ROUTING_BUDGET_MS;

  // Use the module-level in-flight map for default API calls, and an isolated map for injected mocks.
  const pendingLimits = deps.fetchLimits
    ? new Map<ChatAgent, Promise<LimitsResponse>>()
    : sharedPendingLimits;
  const pendingModels = deps.fetchModels
    ? new Map<ChatAgent, Promise<AgentModelChoice[]>>()
    : null;

  let ctx = initialContext;
  let ctxKey = routingContextKey(initialContext);
  let revision = 0;
  let disposed = false;
  let budgetTimer: TimerHandle | null = null;
  let expiryTimer: TimerHandle | null = null;
  let cancelPendingResolve: (() => void) | null = null;

  // Snapshot of the active preview's fetched data (in draft memory only) for task override and Apply verification.
  let snapshot: {
    revision: number;
    contextKey: string;
    agents: ChatAgent[];
    catalogs: Partial<Record<ChatAgent, readonly AgentModelChoice[]>>;
    usage: Partial<Record<ChatAgent, UsageObservation>>;
  } | null = null;

  let state: SmartRoutingState = idleState(revision, ctxKey);
  const listeners = new Set<(next: SmartRoutingState) => void>();

  function emit(next: SmartRoutingState) {
    state = next;
    for (const listener of listeners) listener(state);
  }

  function clearBudgetTimer() {
    if (budgetTimer !== null) {
      cancelTimer(budgetTimer);
      budgetTimer = null;
    }
  }

  function clearExpiryTimer() {
    if (expiryTimer !== null) {
      cancelTimer(expiryTimer);
      expiryTimer = null;
    }
  }

  function clearTimers() {
    clearBudgetTimer();
    clearExpiryTimer();
  }

  function reuseModelLookup(agent: ChatAgent): Promise<AgentModelChoice[]> {
    if (!pendingModels) return fetchModels(agent);
    const inflight = pendingModels.get(agent);
    if (inflight) return inflight;
    const req = Promise.resolve()
      .then(() => fetchModels(agent))
      .finally(() => {
        if (pendingModels.get(agent) === req) pendingModels.delete(agent);
      });
    pendingModels.set(agent, req);
    return req;
  }

  function reuseLimitLookup(agent: ChatAgent): Promise<LimitsResponse> {
    const inflight = pendingLimits.get(agent);
    if (inflight) return inflight;
    const req = Promise.resolve()
      .then(() => fetchLimits(agent))
      .finally(() => {
        if (pendingLimits.get(agent) === req) pendingLimits.delete(agent);
      });
    pendingLimits.set(agent, req);
    return req;
  }

  function resolveModelFallback(agent: ChatAgent): readonly AgentModelChoice[] {
    const cached = cachedModels(agent);
    if (cached.length > 0) return cached;
    return fallbackModels(agent);
  }

  function scheduleExpiry(activeRev: number, expiresAt: number | null) {
    clearExpiryTimer();
    if (expiresAt === null || disposed) return;
    const delay = Math.max(0, expiresAt - now());
    expiryTimer = scheduleTimer(() => {
      expiryTimer = null;
      if (disposed || revision !== activeRev || state.status !== 'ready' || !snapshot) return;
      const evaluatedAt = now();
      const refreshedResult = rankChatRoutes(
        {
          task: state.task ?? 'unclear',
          availableAgents: snapshot.agents,
          catalogs: snapshot.catalogs,
          usage: snapshot.usage,
          current: ctx.current,
          settings: ctx.settings,
          effortPolicy: ctx.effortPolicy,
        },
        evaluatedAt,
      );
      emit({
        ...state,
        status: 'expired',
        result: refreshedResult,
        evaluatedAt,
      });
    }, delay);
  }

  function settlePendingPromise() {
    const cancel = cancelPendingResolve;
    cancelPendingResolve = null;
    cancel?.();
  }

  function invalidate() {
    clearTimers();
    revision += 1;
    snapshot = null;
    emit(idleState(revision, ctxKey));
    settlePendingPromise();
  }

  function updateContext(next: SmartRoutingContext) {
    if (disposed) return;
    const nextKey = routingContextKey(next);
    ctx = next;
    if (nextKey === ctxKey) return;
    ctxKey = nextKey;
    // Invalidate any active preview or in-flight lookup; never probe on keystrokes or state changes.
    if (state.status !== 'idle' || snapshot !== null) {
      invalidate();
    } else {
      state = { ...state, contextKey: ctxKey };
    }
  }

  function runRequest(preserveTaskOverride: boolean): Promise<SmartRoutingState> {
    if (disposed) return Promise.resolve(state);

    const agents = normalizedAgents(ctx.availableAgents);
    // Wait for agent discovery and enforce plain, local, text-only new-chat eligibility.
    if (!ctx.eligible || agents === null) {
      if (state.status !== 'idle') invalidate();
      return Promise.resolve(state);
    }

    clearTimers();
    settlePendingPromise();
    const requestRev = ++revision;
    const requestKey = ctxKey;
    const requestCtx = ctx;
    const classification = classifyChatTask(requestCtx.draftText, requestCtx.effortPolicy);
    const preservedTask =
      preserveTaskOverride && state.taskOverridden && state.contextKey === requestKey && state.task
        ? state.task
        : null;
    const effectiveTask = preservedTask ?? classification.task;
    const taskOverridden = preservedTask !== null;

    snapshot = null;

    if (agents.length === 0) {
      const evaluatedAt = now();
      const emptyResult = rankChatRoutes(
        {
          task: effectiveTask,
          availableAgents: [],
          catalogs: {},
          usage: {},
          current: requestCtx.current,
          settings: requestCtx.settings,
          effortPolicy: requestCtx.effortPolicy,
        },
        evaluatedAt,
      );
      snapshot = {
        revision: requestRev,
        contextKey: requestKey,
        agents: [],
        catalogs: {},
        usage: {},
      };
      const ready: SmartRoutingState = {
        status: 'ready',
        revision: requestRev,
        contextKey: requestKey,
        classification,
        task: effectiveTask,
        taskOverridden,
        result: emptyResult,
        timedOut: false,
        partial: false,
        missingModels: [],
        missingUsage: [],
        evaluatedAt,
      };
      emit(ready);
      return Promise.resolve(ready);
    }

    emit({
      status: 'loading',
      revision: requestRev,
      contextKey: requestKey,
      classification,
      task: effectiveTask,
      taskOverridden,
      result: null,
      timedOut: false,
      partial: false,
      missingModels: [],
      missingUsage: [],
      evaluatedAt: null,
    });

    const catalogs: Partial<Record<ChatAgent, readonly AgentModelChoice[]>> = {};
    const usage: Partial<Record<ChatAgent, UsageObservation>> = {};
    const settledModels = new Set<ChatAgent>();
    const failedModels = new Set<ChatAgent>();
    const settledUsage = new Set<ChatAgent>();
    const failedUsage = new Set<ChatAgent>();

    for (const agent of agents) {
      if (!USAGE_SUPPORTED_AGENTS.has(agent)) {
        // Antigravity has unknown usage and is never probed for limits.
        usage[agent] = { status: 'unsupported' };
        settledUsage.add(agent);
      }
    }

    let finalized = false;

    return new Promise<SmartRoutingState>(resolve => {
      const cancelSelf = () => {
        if (finalized) return;
        finalized = true;
        clearBudgetTimer();
        resolve(state);
      };
      cancelPendingResolve = cancelSelf;

      function finalize(timedOut: boolean) {
        if (finalized) return;
        finalized = true;
        if (cancelPendingResolve === cancelSelf) cancelPendingResolve = null;
        clearBudgetTimer();

        if (disposed || revision !== requestRev) {
          resolve(state);
          return;
        }

        const missingModels: ChatAgent[] = [];
        const missingUsage: ChatAgent[] = [];

        for (const agent of agents!) {
          if (!settledModels.has(agent)) {
            catalogs[agent] = resolveModelFallback(agent);
            missingModels.push(agent);
          } else if (failedModels.has(agent)) {
            missingModels.push(agent);
          }

          if (USAGE_SUPPORTED_AGENTS.has(agent)) {
            if (!settledUsage.has(agent)) {
              usage[agent] = { status: 'timed-out' };
              missingUsage.push(agent);
            } else if (failedUsage.has(agent)) {
              missingUsage.push(agent);
            }
          }
        }

        const evaluatedAt = now();
        const result = rankChatRoutes(
          {
            task: effectiveTask,
            availableAgents: agents!,
            catalogs,
            usage,
            current: requestCtx.current,
            settings: requestCtx.settings,
            effortPolicy: requestCtx.effortPolicy,
          },
          evaluatedAt,
        );

        snapshot = {
          revision: requestRev,
          contextKey: requestKey,
          agents: agents!,
          catalogs: { ...catalogs },
          usage: { ...usage },
        };

        const nextState: SmartRoutingState = {
          status: 'ready',
          revision: requestRev,
          contextKey: requestKey,
          classification,
          task: effectiveTask,
          taskOverridden,
          result,
          timedOut,
          partial: timedOut || missingModels.length > 0 || missingUsage.length > 0,
          missingModels,
          missingUsage,
          evaluatedAt,
        };
        emit(nextState);
        scheduleExpiry(requestRev, result.expiresAt);
        resolve(nextState);
      }

      const totalTasks =
        agents.length + agents.filter(agent => USAGE_SUPPORTED_AGENTS.has(agent)).length;
      let doneCount = 0;

      function onSubtaskDone() {
        doneCount += 1;
        if (doneCount >= totalTasks) finalize(false);
      }

      budgetTimer = scheduleTimer(() => {
        budgetTimer = null;
        finalize(true);
      }, budgetMs);

      for (const agent of agents) {
        void reuseModelLookup(agent).then(
          list => {
            if (!finalized && !disposed && revision === requestRev) {
              catalogs[agent] = list.length > 0 ? list : resolveModelFallback(agent);
              settledModels.add(agent);
              onSubtaskDone();
            }
          },
          () => {
            if (!finalized && !disposed && revision === requestRev) {
              catalogs[agent] = resolveModelFallback(agent);
              settledModels.add(agent);
              failedModels.add(agent);
              onSubtaskDone();
            }
          },
        );

        if (USAGE_SUPPORTED_AGENTS.has(agent)) {
          void reuseLimitLookup(agent).then(
            data => {
              if (!finalized && !disposed && revision === requestRev) {
                // Stamp successful lookups locally at receipt.
                usage[agent] = {
                  status: 'ok',
                  receivedAt: now(),
                  windows: Array.isArray(data?.windows) ? data.windows : [],
                };
                settledUsage.add(agent);
                onSubtaskDone();
              }
            },
            () => {
              if (!finalized && !disposed && revision === requestRev) {
                usage[agent] = { status: 'failed' };
                settledUsage.add(agent);
                failedUsage.add(agent);
                onSubtaskDone();
              }
            },
          );
        }
      }
    });
  }

  function overrideTask(task: ChatTaskClass): SmartRoutingState {
    if (disposed || !snapshot || (state.status !== 'ready' && state.status !== 'expired')) {
      return state;
    }
    const evaluatedAt = now();
    const result = rankChatRoutes(
      {
        task,
        availableAgents: snapshot.agents,
        catalogs: snapshot.catalogs,
        usage: snapshot.usage,
        current: ctx.current,
        settings: ctx.settings,
        effortPolicy: ctx.effortPolicy,
      },
      evaluatedAt,
    );
    const expired =
      state.status === 'expired' ||
      (state.result?.expiresAt !== null &&
        state.result?.expiresAt !== undefined &&
        evaluatedAt >= state.result.expiresAt);
    const nextState: SmartRoutingState = {
      ...state,
      status: expired ? 'expired' : 'ready',
      task,
      taskOverridden: true,
      result,
      evaluatedAt,
    };
    emit(nextState);
    if (!expired) scheduleExpiry(snapshot.revision, result.expiresAt);
    return nextState;
  }

  function verifyApply(
    route: RankedChatRoute,
    expectedRevision: number,
    latestContext?: SmartRoutingContext,
  ): ApplyVerificationResult {
    const activeCtx = latestContext ?? ctx;
    if (state.status === 'expired') return { ok: false, reason: 'expired' };
    if (state.status !== 'ready' || !snapshot) return { ok: false, reason: 'not_ready' };
    if (state.revision !== expectedRevision || snapshot.revision !== expectedRevision) {
      return { ok: false, reason: 'stale_revision' };
    }
    if (!activeCtx.eligible) return { ok: false, reason: 'ineligible' };
    if (routingContextKey(activeCtx) !== state.contextKey) {
      return { ok: false, reason: 'context_changed' };
    }
    const agents = normalizedAgents(activeCtx.availableAgents);
    if (!agents || !agents.includes(route.agent)) {
      return { ok: false, reason: 'agent_unavailable' };
    }

    const currentTime = now();
    if (state.result?.expiresAt !== null && state.result?.expiresAt !== undefined && currentTime >= state.result.expiresAt) {
      clearExpiryTimer();
      emit({ ...state, status: 'expired', evaluatedAt: currentTime });
      return { ok: false, reason: 'expired' };
    }

    const compat = checkAgentSettingsCompatibility(
      route.agent,
      activeCtx.settings,
      route.agent === activeCtx.current.agent,
    );
    if (!compat.compatible) {
      return { ok: false, reason: compat.reason };
    }

    const rawObservation = snapshot.usage[route.agent];
    const currentUsage = evaluateAgentUsage(rawObservation, currentTime);
    if (currentUsage.status === 'exhausted') {
      return { ok: false, reason: 'quota_exhausted' };
    }
    if (rawObservation?.status === 'ok' && route.usage.status !== 'unknown' && currentUsage.status === 'unknown') {
      clearExpiryTimer();
      emit({ ...state, status: 'expired', evaluatedAt: currentTime });
      return { ok: false, reason: 'expired' };
    }

    if (route.effort !== '' && !route.supportedEfforts.includes(route.effort)) {
      return { ok: false, reason: 'invalid_effort' };
    }

    return {
      ok: true,
      selection: {
        agent: route.agent,
        model: route.model,
        effort: route.effort,
        fast: route.fast,
        permission: activeCtx.settings.permission,
        toolProfile: activeCtx.settings.toolProfile,
      },
    };
  }

  function dismiss() {
    if (disposed) return;
    invalidate();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimers();
    revision += 1;
    snapshot = null;
    settlePendingPromise();
    listeners.clear();
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    updateContext,
    suggest: () => runRequest(false),
    refresh: () => runRequest(true),
    overrideTask,
    dismiss,
    verifyApply,
    dispose,
  };
}

/**
 * React hook wrapping `createSmartRoutingController`.
 * Never probes on mount or keystrokes; only queries models and provider limits when `suggest()` or `refresh()` is called.
 */
export function useSmartRouting(context: SmartRoutingContext, deps?: SmartRoutingDeps) {
  const controllerRef = useRef<SmartRoutingController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createSmartRoutingController(context, deps);
  }
  const controller = controllerRef.current;

  const [state, setState] = useState<SmartRoutingState>(() => controller.getState());

  useEffect(() => {
    const unsubscribe = controller.subscribe(setState);
    setState(controller.getState());
    return () => {
      unsubscribe();
      controller.dismiss();
    };
  }, [controller]);

  const contextKey = routingContextKey(context);
  const latestContextRef = useRef(context);
  latestContextRef.current = context;

  useEffect(() => {
    controller.updateContext(latestContextRef.current);
  }, [controller, contextKey]);

  const suggest = useCallback(() => controller.suggest(), [controller]);
  const refresh = useCallback(() => controller.refresh(), [controller]);
  const overrideTask = useCallback((task: ChatTaskClass) => controller.overrideTask(task), [controller]);
  const dismiss = useCallback(() => controller.dismiss(), [controller]);
  const verifyApply = useCallback(
    (route: RankedChatRoute, expectedRevision: number) =>
      controller.verifyApply(route, expectedRevision, latestContextRef.current),
    [controller],
  );

  return {
    state,
    suggest,
    refresh,
    overrideTask,
    dismiss,
    verifyApply,
  };
}
