import type { AntigravityUsageReport, ChatAgent, UsageWindow } from '@agentvan/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.ts';
import {
  buildQuotaSnapshot,
  emptyProviderQuotaState,
  isObservationStale,
  normalizeProviderLimits,
  PROVIDER_QUOTA_SLOTS,
  QUOTA_BACKOFF_STEPS_MS,
  QUOTA_MANUAL_COOLDOWN_MS,
  QUOTA_RECHECK_MIN_AGE_MS,
  QUOTA_REFRESH_INTERVAL_MS,
  QUOTA_RESET_COOLDOWN_MS,
  type ProviderQuotaRawState,
  type ProviderQuotaSnapshot,
  type QuotaProvider,
} from './providerQuota.ts';
import { useStore } from './store.ts';

export type QuotaFetchResponse = { windows: UsageWindow[] } | AntigravityUsageReport;
type TimerHandle = ReturnType<typeof setTimeout>;

export interface ProviderQuotaControllerDeps {
  fetchProvider: (agent: QuotaProvider, signal: AbortSignal) => Promise<QuotaFetchResponse>;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout?: (handle: TimerHandle) => void;
  onSnapshot: (snapshot: ProviderQuotaSnapshot) => void;
}

export interface ProviderQuotaController {
  setEnvironment(env: { connected: boolean; visible: boolean; chatAgents: readonly ChatAgent[] | undefined }): void;
  onPopoverOpen(): void;
  refresh(): void;
  getSnapshot(): ProviderQuotaSnapshot;
  dispose(): void;
}

const PROVIDERS: readonly QuotaProvider[] = PROVIDER_QUOTA_SLOTS.map((s) => s.agent);

function agentsSignature(chatAgents: readonly ChatAgent[] | undefined): string {
  if (chatAgents === undefined) return 'pending';
  return PROVIDERS.filter((agent) => chatAgents.includes(agent)).join(',');
}

/**
 * Coordinates visible-only quota polling, per-provider coalescing, reset scheduling,
 * stale expiry, failure backoff and out-of-order response protection.
 */
export function createProviderQuotaController(deps: ProviderQuotaControllerDeps): ProviderQuotaController {
  const now = deps.now ?? (() => Date.now());
  const scheduleTimer = deps.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const cancelTimer = deps.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle));

  let state: Record<QuotaProvider, ProviderQuotaRawState> = emptyProviderQuotaState();
  let connected = false;
  let visible = false;
  let discoveryReady = false;
  let lastAgentsSig = 'pending';
  let disposed = false;

  let sessionGeneration = 0;
  let cycleCounter = 0;
  let lastPeriodicAnchor: number | null = null;

  const providerGeneration: Record<QuotaProvider, number> = { codex: 0, antigravity: 0, 'claude-code': 0 };
  const inFlight = new Map<QuotaProvider, AbortController>();
  const failureCount: Record<QuotaProvider, number> = { codex: 0, antigravity: 0, 'claude-code': 0 };
  const lastManualAt: Record<QuotaProvider, number> = { codex: -Infinity, antigravity: -Infinity, 'claude-code': -Infinity };
  const lastResetFetchAt: Record<QuotaProvider, number> = { codex: -Infinity, antigravity: -Infinity, 'claude-code': -Infinity };
  const backoffTimers = new Map<QuotaProvider, TimerHandle>();

  let refreshTimer: TimerHandle | null = null;
  let resetTimer: TimerHandle | null = null;
  let expiryTimer: TimerHandle | null = null;

  let currentSnapshot = buildQuotaSnapshot(state, { connected: false, discoveryReady: false, now: now() });

  function clearTimer(handle: TimerHandle | null): null {
    if (handle !== null) cancelTimer(handle);
    return null;
  }

  function clearAllTimers() {
    refreshTimer = clearTimer(refreshTimer);
    resetTimer = clearTimer(resetTimer);
    expiryTimer = clearTimer(expiryTimer);
    for (const timer of backoffTimers.values()) cancelTimer(timer);
    backoffTimers.clear();
  }

  function abortAllInFlight() {
    for (const controller of inFlight.values()) controller.abort();
    inFlight.clear();
  }

  function emit() {
    if (disposed) return;
    currentSnapshot = buildQuotaSnapshot(state, { connected, discoveryReady, now: now() });
    deps.onSnapshot(currentSnapshot);
    rescheduleClockTimers();
  }

  function rescheduleClockTimers() {
    refreshTimer = clearTimer(refreshTimer);
    resetTimer = clearTimer(resetTimer);
    expiryTimer = clearTimer(expiryTimer);

    if (disposed || !connected || !visible || !discoveryReady) return;

    const currentNow = now();
    const installed = PROVIDERS.filter((agent) => state[agent].installed === true);
    if (installed.length > 0) {
      if (lastPeriodicAnchor === null) lastPeriodicAnchor = currentNow;
      const delay = Math.max(50, lastPeriodicAnchor + QUOTA_REFRESH_INTERVAL_MS - currentNow);
      refreshTimer = scheduleTimer(() => {
        refreshTimer = null;
        if (disposed || !connected || !visible || !discoveryReady) return;
        lastPeriodicAnchor = now();
        triggerCycle('periodic');
      }, delay);
    }

    if (currentSnapshot.nextResetAt !== null) {
      const delay = Math.max(50, currentSnapshot.nextResetAt - currentNow + 250);
      resetTimer = scheduleTimer(() => {
        resetTimer = null;
        if (disposed || !connected || !visible || !discoveryReady) return;
        handleResetTick();
      }, delay);
    }

    if (currentSnapshot.nextExpiryAt !== null) {
      const delay = Math.max(50, currentSnapshot.nextExpiryAt - currentNow + 50);
      expiryTimer = scheduleTimer(() => {
        expiryTimer = null;
        if (disposed) return;
        emit();
      }, delay);
    }
  }

  function handleResetTick() {
    const currentNow = now();
    const due: QuotaProvider[] = [];
    for (const agent of PROVIDERS) {
      const raw = state[agent];
      if (!raw.installed || !raw.observation || isObservationStale(raw.observation, currentNow)) continue;
      const hasExpiredWindow = raw.observation.limits.some((l) => l.resetsAt !== undefined && l.resetsAt <= currentNow);
      if (hasExpiredWindow && currentNow - lastResetFetchAt[agent] >= QUOTA_RESET_COOLDOWN_MS) {
        due.push(agent);
      }
    }
    emit();
    if (due.length > 0) {
      const cycleId = ++cycleCounter;
      for (const agent of due) {
        lastResetFetchAt[agent] = currentNow;
        fetchOne(agent, cycleId, 'reset');
      }
    }
  }

  function clearBackoff(agent: QuotaProvider) {
    const existing = backoffTimers.get(agent);
    if (existing !== undefined) {
      cancelTimer(existing);
      backoffTimers.delete(agent);
    }
  }

  function scheduleBackoff(agent: QuotaProvider) {
    clearBackoff(agent);
    if (disposed || !connected || !visible || !discoveryReady || state[agent].installed !== true) return;
    const stepIndex = Math.min(Math.max(0, failureCount[agent] - 1), QUOTA_BACKOFF_STEPS_MS.length - 1);
    const delay = QUOTA_BACKOFF_STEPS_MS[stepIndex]!;
    const timer = scheduleTimer(() => {
      backoffTimers.delete(agent);
      if (disposed || !connected || !visible || !discoveryReady || state[agent].installed !== true) return;
      const cycleId = ++cycleCounter;
      fetchOne(agent, cycleId, 'backoff');
    }, delay);
    backoffTimers.set(agent, timer);
  }

  function fetchOne(
    agent: QuotaProvider,
    cycleId: number,
    reason: 'initial' | 'periodic' | 'open' | 'wake' | 'manual' | 'reset' | 'backoff',
  ) {
    if (disposed || !connected || !visible || !discoveryReady) return;
    if (state[agent].installed !== true) return;
    if (inFlight.has(agent)) return;

    const currentNow = now();
    if (reason === 'manual' && currentNow - lastManualAt[agent] < QUOTA_MANUAL_COOLDOWN_MS) return;
    if (reason === 'manual') {
      lastManualAt[agent] = currentNow;
      clearBackoff(agent);
    }

    const gen = ++providerGeneration[agent];
    const sesGen = sessionGeneration;
    const controller = new AbortController();
    inFlight.set(agent, controller);

    state = {
      ...state,
      [agent]: {
        ...state[agent],
        loading: true,
        lastAttemptAt: currentNow,
      },
    };
    emit();

    void deps.fetchProvider(agent, controller.signal).then(
      (response) => {
        if (inFlight.get(agent) === controller) inFlight.delete(agent);
        if (disposed || sesGen !== sessionGeneration || gen !== providerGeneration[agent]) return;
        const receivedAt = now();
        const normalized = normalizeProviderLimits(agent, response, receivedAt);
        failureCount[agent] = 0;
        clearBackoff(agent);
        state = {
          ...state,
          [agent]: {
            ...state[agent],
            loading: false,
            error: null,
            observation: {
              limits: normalized.limits,
              partial: normalized.partial,
              fetchedAt: receivedAt,
              cycleId,
            },
          },
        };
        emit();
      },
      (err) => {
        if (inFlight.get(agent) === controller) inFlight.delete(agent);
        if (disposed || sesGen !== sessionGeneration || gen !== providerGeneration[agent]) return;
        failureCount[agent]++;
        const message = err instanceof Error && err.message ? err.message : 'Could not refresh limits';
        state = {
          ...state,
          [agent]: {
            ...state[agent],
            loading: false,
            error: message,
          },
        };
        emit();
        scheduleBackoff(agent);
      },
    );
  }

  function triggerCycle(reason: 'initial' | 'periodic' | 'open' | 'wake' | 'manual') {
    if (disposed || !connected || !visible || !discoveryReady) return;
    const currentNow = now();
    const targets = PROVIDERS.filter((agent) => {
      const raw = state[agent];
      if (raw.installed !== true || inFlight.has(agent)) return false;
      if (reason === 'manual' || reason === 'periodic') return true;
      if (reason === 'initial') return raw.observation === null && raw.lastAttemptAt === null;
      // 'open' and 'wake': recheck if never attempted, or both last attempt and observation are at least 1 minute old.
      const latestActivity = Math.max(raw.observation?.fetchedAt ?? -Infinity, raw.lastAttemptAt ?? -Infinity);
      if (!Number.isFinite(latestActivity)) return true;
      return currentNow - latestActivity >= QUOTA_RECHECK_MIN_AGE_MS;
    });
    if (targets.length === 0) return;
    if (reason === 'initial' || reason === 'periodic' || reason === 'manual' || reason === 'wake') {
      lastPeriodicAnchor = currentNow;
    }
    const cycleId = ++cycleCounter;
    for (const agent of targets) {
      fetchOne(agent, cycleId, reason);
    }
  }

  return {
    setEnvironment(env) {
      if (disposed) return;
      const prevConnected = connected;
      const prevVisible = visible;
      const prevSig = lastAgentsSig;
      const nextSig = agentsSignature(env.chatAgents);

      connected = env.connected;
      visible = env.visible;
      discoveryReady = env.chatAgents !== undefined;
      lastAgentsSig = nextSig;

      if (!connected) {
        if (prevConnected || Object.values(state).some((s) => s.observation !== null || s.loading || s.error !== null)) {
          sessionGeneration++;
          lastPeriodicAnchor = null;
          abortAllInFlight();
          clearAllTimers();
          for (const agent of PROVIDERS) {
            providerGeneration[agent]++;
            failureCount[agent] = 0;
          }
          state = emptyProviderQuotaState();
          if (env.chatAgents !== undefined) {
            for (const agent of PROVIDERS) {
              state[agent].installed = env.chatAgents.includes(agent);
            }
          }
        }
        emit();
        return;
      }

      if (prevSig !== nextSig) {
        const nextState: Record<QuotaProvider, ProviderQuotaRawState> = { ...state };
        for (const agent of PROVIDERS) {
          const isInstalled = env.chatAgents ? env.chatAgents.includes(agent) : null;
          if (state[agent].installed !== isInstalled) {
            providerGeneration[agent]++;
            const running = inFlight.get(agent);
            if (running) {
              running.abort();
              inFlight.delete(agent);
            }
            clearBackoff(agent);
            failureCount[agent] = 0;
            nextState[agent] = {
              installed: isInstalled,
              loading: false,
              observation: null,
              error: null,
              lastAttemptAt: null,
            };
          }
        }
        state = nextState;
      }

      if (!visible) {
        clearAllTimers();
        emit();
        return;
      }

      // Re-evaluate expiry on wake before deciding what needs fetching.
      emit();

      if (!discoveryReady) return;

      if (!prevConnected || prevSig !== nextSig) {
        triggerCycle('initial');
      } else if (!prevVisible && visible) {
        triggerCycle('wake');
      }
    },

    onPopoverOpen() {
      if (disposed || !connected || !visible || !discoveryReady) return;
      emit();
      triggerCycle('open');
    },

    refresh() {
      if (disposed || !connected || !visible || !discoveryReady) return;
      triggerCycle('manual');
    },

    getSnapshot() {
      return currentSnapshot;
    },

    dispose() {
      disposed = true;
      sessionGeneration++;
      abortAllInFlight();
      clearAllTimers();
    },
  };
}

function defaultFetchProvider(agent: QuotaProvider, signal: AbortSignal): Promise<QuotaFetchResponse> {
  if (agent === 'antigravity') return api.antigravityLimits(signal);
  return api.providerLimits(agent, signal);
}

export function useProviderQuota() {
  const connected = useStore((s) => s.connected);
  const chatAgents = useStore((s) => s.chatAgents);
  const [visible, setVisible] = useState(() => (typeof document === 'undefined' ? true : document.visibilityState === 'visible'));
  const [snapshot, setSnapshot] = useState<ProviderQuotaSnapshot>(() =>
    buildQuotaSnapshot(emptyProviderQuotaState(), { connected: false, discoveryReady: false, now: Date.now() }),
  );
  const controllerRef = useRef<ProviderQuotaController | null>(null);
  const envRef = useRef({ connected, visible, chatAgents });
  envRef.current = { connected, visible, chatAgents };

  useEffect(() => {
    const controller = createProviderQuotaController({
      fetchProvider: defaultFetchProvider,
      onSnapshot: setSnapshot,
    });
    controllerRef.current = controller;
    controller.setEnvironment(envRef.current);

    const onVisibility = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    controllerRef.current?.setEnvironment({ connected, visible, chatAgents });
  }, [connected, visible, chatAgents]);

  const onPopoverOpen = useCallback(() => controllerRef.current?.onPopoverOpen(), []);
  const refresh = useCallback(() => controllerRef.current?.refresh(), []);

  return { snapshot, onPopoverOpen, refresh };
}
