import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ROUTING_BUDGET_MS,
  canSuggestChatRoute,
  createSmartRoutingController,
} from '../src/useSmartRouting.ts';
import { USAGE_FRESHNESS_MS } from '../src/smartRouting.ts';

const BASE_NOW = Date.parse('2026-12-24T12:00:00Z');
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

const MODELS = {
  'claude-code': [
    { value: 'opus', label: 'Model B', efforts: ['low', 'medium', 'high'], isDefault: true, resolvedModel: 'claude-b' },
    { value: 'sonnet', label: 'Model S', efforts: ['low', 'medium'], resolvedModel: 'claude-s' },
  ],
  codex: [
    { value: 'codex-a', label: 'Model A', efforts: ['medium', 'high'], isDefault: true, resolvedModel: 'codex-a' },
    { value: 'codex-b', label: 'Model B-Lite', efforts: ['low', 'medium'], resolvedModel: 'codex-b' },
  ],
  antigravity: [
    { value: 'agy-a', label: 'Agy A', efforts: ['low', 'medium', 'high'], isDefault: true },
  ],
};

function makeContext(overrides = {}) {
  return {
    eligible: true,
    draftText: 'Find the root cause of the intermittent test failure',
    cwd: '/Users/dev/project',
    availableAgents: ['claude-code', 'codex', 'antigravity'],
    current: { agent: 'claude-code', model: 'opus', effort: '' },
    settings: { permission: 'ask', toolProfile: 'full' },
    ...overrides,
  };
}

function createFakeClock(start = BASE_NOW) {
  let current = start;
  let nextId = 1;
  const timers = new Map();

  return {
    now: () => current,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: current + Math.max(0, ms), fn });
      return /** @type {any} */ (id);
    },
    clearTimeout(handle) {
      timers.delete(handle);
    },
    advance(ms) {
      const target = current + ms;
      for (;;) {
        let earliestId = null;
        let earliest = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.at <= target && (!earliest || entry.at < earliest.at)) {
            earliest = entry;
            earliestId = id;
          }
        }
        if (!earliest || earliestId === null) break;
        timers.delete(earliestId);
        current = earliest.at;
        earliest.fn();
      }
      current = target;
    },
    pendingCount: () => timers.size,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('canSuggestChatRoute hides routing for existing chats, continuations, handoffs, attachments, slash commands, empty drafts and pending discovery', () => {
  const valid = {
    isNewChat: true,
    hasOrigin: false,
    isSeededHandoff: false,
    hasAttachments: false,
    draftText: 'Find the root cause of the flaky test',
    connected: true,
    availableAgents: ['claude-code', 'codex'],
  };
  assert.equal(canSuggestChatRoute(valid), true);
  assert.equal(canSuggestChatRoute({ ...valid, isNewChat: false }), false);
  assert.equal(canSuggestChatRoute({ ...valid, hasOrigin: true }), false);
  assert.equal(canSuggestChatRoute({ ...valid, isSeededHandoff: true }), false);
  assert.equal(canSuggestChatRoute({ ...valid, hasAttachments: true }), false);
  assert.equal(canSuggestChatRoute({ ...valid, draftText: '   ' }), false);
  assert.equal(canSuggestChatRoute({ ...valid, draftText: '/usage-limits' }), false);
  assert.equal(canSuggestChatRoute({ ...valid, draftText: '  /goal ship feature' }), false);
  assert.equal(canSuggestChatRoute({ ...valid, connected: false }), false);
  assert.equal(canSuggestChatRoute({ ...valid, availableAgents: undefined }), false);
  assert.equal(canSuggestChatRoute({ ...valid, availableAgents: [] }), false);
});

test('never probes while typing or before agent discovery, and invalidates previews on context changes', async () => {
  const clock = createFakeClock();
  const modelCalls = [];
  const limitCalls = [];

  const controller = createSmartRoutingController(
    makeContext({ availableAgents: undefined, draftText: '' }),
    {
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fetchModels: async agent => {
        modelCalls.push(agent);
        return MODELS[agent] ?? [];
      },
      fetchLimits: async agent => {
        limitCalls.push(agent);
        return { windows: [{ minutes: 300, used: 20, resetsAt: clock.now() + HOUR }] };
      },
    },
  );

  // Calling suggest before agent discovery completes does not probe.
  await controller.suggest();
  assert.equal(modelCalls.length, 0);
  assert.equal(limitCalls.length, 0);

  // Typing character-by-character triggers zero probes.
  for (const draftText of ['F', 'Fi', 'Fin', 'Find the root cause']) {
    controller.updateContext(makeContext({ draftText }));
  }
  assert.equal(modelCalls.length, 0);
  assert.equal(limitCalls.length, 0);

  // Explicit request probes models for installed agents and limits for Claude/Codex only.
  const ready = await controller.suggest();
  assert.equal(ready.status, 'ready');
  assert.deepEqual([...modelCalls].sort(), ['antigravity', 'claude-code', 'codex']);
  assert.deepEqual([...limitCalls].sort(), ['claude-code', 'codex']);

  // Any draft, project, availability, model, permission or tool change invalidates without re-probing.
  const mutations = [
    makeContext({ draftText: 'Find the root cause now' }),
    makeContext({ cwd: '/Users/dev/other-project' }),
    makeContext({ availableAgents: ['claude-code', 'codex'] }),
    makeContext({ current: { agent: 'claude-code', model: 'sonnet', effort: '' } }),
    makeContext({ settings: { permission: 'deny-edits', toolProfile: 'files' } }),
    makeContext({ settings: { permission: 'ask', toolProfile: 'core' } }),
  ];

  for (const nextCtx of mutations) {
    controller.updateContext(makeContext());
    await controller.suggest();
    assert.equal(controller.getState().status, 'ready');
    const prevModelCount = modelCalls.length;
    const prevLimitCount = limitCalls.length;

    controller.updateContext(nextCtx);
    assert.equal(controller.getState().status, 'idle');
    assert.equal(modelCalls.length, prevModelCount);
    assert.equal(limitCalls.length, prevLimitCount);
  }

  controller.dispose();
});

test('verifies exact HTTP request payloads and ensures prompt, project path and Antigravity usage are never sent', async t => {
  const clock = createFakeClock();
  const requests = [];
  const originalFetch = globalThis.fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = /** @type {any} */ (async (url, init = {}) => {
    requests.push({
      url: String(url),
      method: init.method ?? 'GET',
      body: typeof init.body === 'string' ? init.body : undefined,
      headers: init.headers,
    });

    if (String(url).startsWith('/api/agents/')) {
      const agent = decodeURIComponent(String(url).split('/')[3] ?? '');
      return new Response(JSON.stringify(MODELS[agent] ?? []), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (String(url) === '/api/chat-provider-info') {
      const payload = JSON.parse(String(init.body));
      const windows =
        payload.agent === 'claude-code'
          ? [{ minutes: 300, used: 96, resetsAt: clock.now() + 2 * HOUR }]
          : [
              { minutes: 300, used: 35, resetsAt: clock.now() + 2 * HOUR },
              { minutes: 10080, used: 62, resetsAt: clock.now() + 3 * DAY },
            ];
      return new Response(JSON.stringify({ windows }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    throw new Error('Unexpected fetch URL: ' + String(url));
  });

  const sensitivePrompt = 'Find the root cause of SECRET_API_TOKEN_9981 leak in billing';
  const sensitiveCwd = '/Users/dev/top-secret-client-repo';

  // Use default fetchModels + fetchLimits (no mocks injected into deps) to test real api.ts payloads.
  const controller = createSmartRoutingController(
    makeContext({ draftText: sensitivePrompt, cwd: sensitiveCwd }),
    {
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    },
  );

  const state = await controller.suggest();
  assert.equal(state.status, 'ready');
  assert.equal(state.result?.winner?.agent, 'codex');
  assert.equal(state.result?.winner?.model, 'codex-a');
  assert.equal(state.result?.winner?.effort, 'high');

  // Verify model lookups only include agent identifier in URL and no request body.
  const modelReqs = requests.filter(r => r.url.startsWith('/api/agents/'));
  assert.deepEqual(
    modelReqs.map(r => [r.method, r.url, r.body]).sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
    [
      ['GET', '/api/agents/antigravity/models', undefined],
      ['GET', '/api/agents/claude-code/models', undefined],
      ['GET', '/api/agents/codex/models', undefined],
    ],
  );

  // Verify usage lookups only target Claude Code and Codex with exact `{ action: 'usage', agent }` payload.
  const usageReqs = requests.filter(r => r.url === '/api/chat-provider-info');
  assert.deepEqual(
    usageReqs.map(r => [r.method, JSON.parse(r.body ?? '{}')]).sort((a, b) => a[1].agent.localeCompare(b[1].agent)),
    [
      ['POST', { action: 'usage', agent: 'claude-code' }],
      ['POST', { action: 'usage', agent: 'codex' }],
    ],
  );

  // Ensure prompt and project path never appear in any request URL, header or body.
  const serialized = JSON.stringify(requests);
  assert.equal(serialized.includes('SECRET_API_TOKEN_9981'), false);
  assert.equal(serialized.includes('top-secret-client-repo'), false);
  assert.equal(serialized.includes('Find the root cause'), false);

  // Antigravity is never probed for limits and is explicitly labeled unknown/unsupported.
  const agyRoute = state.result?.routes.find(r => r.agent === 'antigravity');
  assert.equal(agyRoute?.usage.status, 'unknown');
  assert.equal(agyRoute?.usage.unknownReason, 'unsupported');

  controller.dispose();
});

test('handles partial failure, missing Antigravity data and model fallback gracefully', async () => {
  const clock = createFakeClock();
  const limitTargets = [];

  const controller = createSmartRoutingController(makeContext(), {
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    cachedModels: () => [],
    fetchModels: async agent => {
      if (agent === 'claude-code') throw new Error('network error');
      return MODELS[agent] ?? [];
    },
    fetchLimits: async agent => {
      limitTargets.push(agent);
      if (agent === 'claude-code') throw new Error('probe failed');
      return { windows: [{ minutes: 300, used: 40, resetsAt: clock.now() + HOUR }] };
    },
  });

  const state = await controller.suggest();
  assert.equal(state.status, 'ready');
  assert.equal(state.timedOut, false);
  assert.equal(state.partial, true);
  assert.deepEqual(state.missingModels, ['claude-code']);
  assert.deepEqual(state.missingUsage, ['claude-code']);
  assert.deepEqual([...limitTargets].sort(), ['claude-code', 'codex']);

  // Codex has available usage and wins; Claude falls back to CLAUDE_FALLBACK_MODELS with unknown/failed usage.
  assert.equal(state.result?.winner?.agent, 'codex');
  assert.equal(state.result?.winner?.usage.status, 'available');
  const claudeRoute = state.result?.routes.find(r => r.agent === 'claude-code');
  assert.equal(claudeRoute?.usage.status, 'unknown');
  assert.equal(claudeRoute?.usage.unknownReason, 'failed');
  assert.equal(claudeRoute?.model, 'opus');
  const agyRoute = state.result?.routes.find(r => r.agent === 'antigravity');
  assert.equal(agyRoute?.usage.status, 'unknown');
  assert.equal(agyRoute?.usage.unknownReason, 'unsupported');

  controller.dispose();
});

test('enforces 3-second UI budget, ignores late responses, and reuses in-flight requests on Refresh', async () => {
  const clock = createFakeClock();
  let claudeLimitCalls = 0;
  const slowClaude = deferred();

  const controller = createSmartRoutingController(
    makeContext({ availableAgents: ['claude-code', 'codex'] }),
    {
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fetchModels: async agent => MODELS[agent] ?? [],
      fetchLimits: agent => {
        if (agent === 'claude-code') {
          claudeLimitCalls += 1;
          if (claudeLimitCalls === 1) return slowClaude.promise;
          return Promise.resolve({ windows: [{ minutes: 300, used: 15, resetsAt: clock.now() + HOUR }] });
        }
        return Promise.resolve({ windows: [{ minutes: 300, used: 50, resetsAt: clock.now() + HOUR }] });
      },
    },
  );

  const pendingSuggest = controller.suggest();
  assert.equal(controller.getState().status, 'loading');

  // Allow fast resolved promises (models + Codex limits) to settle before the budget timer fires.
  await new Promise(resolve => setImmediate(resolve));

  // Just before the 3-second budget expires, request is still loading.
  clock.advance(ROUTING_BUDGET_MS - 1);
  assert.equal(controller.getState().status, 'loading');

  // At 3,000 ms, partial results are emitted and timed-out usage is labeled.
  clock.advance(1);
  const partialState = await pendingSuggest;
  assert.equal(partialState.status, 'ready');
  assert.equal(partialState.timedOut, true);
  assert.equal(partialState.partial, true);
  assert.deepEqual(partialState.missingUsage, ['claude-code']);
  assert.equal(partialState.result?.winner?.agent, 'codex');
  const timedOutClaude = partialState.result?.routes.find(r => r.agent === 'claude-code');
  assert.equal(timedOutClaude?.usage.status, 'unknown');
  assert.equal(timedOutClaude?.usage.unknownReason, 'timed-out');
  assert.equal(claudeLimitCalls, 1);

  // Clicking Refresh while the slow probe is STILL in-flight reuses that promise instead of spawning a duplicate probe.
  const refreshPromise = controller.refresh();
  assert.equal(claudeLimitCalls, 1);
  clock.advance(400);
  slowClaude.resolve({ windows: [{ minutes: 300, used: 12, resetsAt: clock.now() + HOUR }] });
  const refreshed = await refreshPromise;
  assert.equal(refreshed.status, 'ready');
  assert.equal(refreshed.timedOut, false);
  assert.equal(refreshed.partial, false);
  // Claude is now available (12% used) and is the current pair, so it wins!
  assert.equal(refreshed.result?.winner?.agent, 'claude-code');
  assert.equal(refreshed.result?.winner?.usage.receivedAt, clock.now());

  // Once settled, a subsequent Refresh starts a brand-new probe.
  await controller.refresh();
  assert.equal(claudeLimitCalls, 2);

  // Late response from a dismissed/superseded request is completely ignored.
  const slowDismissed = deferred();
  const c2 = createSmartRoutingController(makeContext({ availableAgents: ['claude-code'] }), {
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    fetchModels: async () => MODELS['claude-code'],
    fetchLimits: () => slowDismissed.promise,
  });
  const req = c2.suggest();
  assert.equal(c2.getState().status, 'loading');
  c2.dismiss();
  assert.equal(c2.getState().status, 'idle');
  await req;
  slowDismissed.resolve({ windows: [{ minutes: 300, used: 10, resetsAt: clock.now() + HOUR }] });
  await Promise.resolve();
  assert.equal(c2.getState().status, 'idle');

  controller.dispose();
  c2.dispose();
});

test('supports task override without re-probing, automatic expiry and Apply verification guards', async () => {
  const clock = createFakeClock();
  let modelCalls = 0;
  let limitCalls = 0;

  const controller = createSmartRoutingController(
    makeContext({
      draftText: 'Find the root cause of the race condition',
      availableAgents: ['codex'],
      current: { agent: 'codex', model: 'codex-a', effort: '' },
    }),
    {
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fetchModels: async () => {
        modelCalls += 1;
        return MODELS.codex;
      },
      fetchLimits: async () => {
        limitCalls += 1;
        return { windows: [{ minutes: 300, used: 30, resetsAt: clock.now() + HOUR }] };
      },
    },
  );

  const first = await controller.suggest();
  assert.equal(first.task, 'investigation');
  assert.equal(first.result?.winner?.model, 'codex-a');
  assert.equal(first.result?.winner?.effort, 'high');
  assert.equal(modelCalls, 1);
  assert.equal(limitCalls, 1);

  // User overrides task to small-edit without triggering any network lookup.
  const overridden = controller.overrideTask('small-edit');
  assert.equal(overridden.task, 'small-edit');
  assert.equal(overridden.taskOverridden, true);
  assert.equal(overridden.result?.winner?.model, 'codex-b');
  assert.equal(overridden.result?.winner?.effort, 'low');
  assert.equal(modelCalls, 1);
  assert.equal(limitCalls, 1);

  // Refresh preserves the user's manual task override for the same draft context.
  const refreshed = await controller.refresh();
  assert.equal(refreshed.task, 'small-edit');
  assert.equal(refreshed.taskOverridden, true);
  assert.equal(modelCalls, 2);
  assert.equal(limitCalls, 2);

  // Verify Apply succeeds with matching revision and preserves permission & tool profile.
  const winner = refreshed.result?.winner;
  assert.ok(winner);
  const okApply = controller.verifyApply(winner, refreshed.revision);
  assert.deepEqual(okApply, {
    ok: true,
    selection: {
      agent: 'codex',
      model: 'codex-b',
      effort: 'low',
      fast: false,
      permission: 'ask',
      toolProfile: 'full',
    },
  });

  // Stale revision or changed context fails Apply verification cleanly.
  assert.deepEqual(controller.verifyApply(winner, refreshed.revision - 1), {
    ok: false,
    reason: 'stale_revision',
  });
  assert.deepEqual(
    controller.verifyApply(
      winner,
      refreshed.revision,
      makeContext({
        draftText: 'Edited draft text',
        availableAgents: ['codex'],
        current: { agent: 'codex', model: 'codex-a', effort: '' },
      }),
    ),
    { ok: false, reason: 'context_changed' },
  );

  // Preview automatically expires at the 60-second freshness deadline.
  clock.advance(USAGE_FRESHNESS_MS - 1);
  assert.equal(controller.getState().status, 'ready');
  clock.advance(1);
  assert.equal(controller.getState().status, 'expired');
  assert.deepEqual(controller.verifyApply(winner, refreshed.revision), {
    ok: false,
    reason: 'expired',
  });

  // Preview also expires earlier when a usage window resets before the 60s freshness deadline.
  const shortResetController = createSmartRoutingController(
    makeContext({ availableAgents: ['codex'], current: { agent: 'codex', model: 'codex-a' } }),
    {
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fetchModels: async () => MODELS.codex,
      fetchLimits: async () => ({
        windows: [{ minutes: 300, used: 92, resetsAt: clock.now() + 12_000 }],
      }),
    },
  );
  const shortReady = await shortResetController.suggest();
  assert.equal(shortReady.status, 'ready');
  assert.equal(shortReady.result?.expiresAt, clock.now() + 12_000);
  clock.advance(11_999);
  assert.equal(shortResetController.getState().status, 'ready');
  clock.advance(1);
  assert.equal(shortResetController.getState().status, 'expired');

  controller.dispose();
  shortResetController.dispose();
});

test('covers expired resets, 89.9/90/100% boundaries, full weekly window with 5% short-term use, and all agents exhausted', async () => {
  const clock = createFakeClock();

  async function runWithUsage(usageByAgent, currentAgent = 'claude-code') {
    const controller = createSmartRoutingController(
      makeContext({
        availableAgents: ['claude-code', 'codex'],
        current: { agent: currentAgent, model: currentAgent === 'claude-code' ? 'opus' : 'codex-a' },
      }),
      {
        now: clock.now,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        fetchModels: async agent => MODELS[agent] ?? [],
        fetchLimits: async agent => ({ windows: usageByAgent[agent] ?? [] }),
      },
    );
    const res = await controller.suggest();
    controller.dispose();
    return res;
  }

  // 89.9% (available) beats 90% (near-limit).
  const boundary89vs90 = await runWithUsage({
    'claude-code': [{ minutes: 300, used: 90, resetsAt: clock.now() + HOUR }],
    codex: [{ minutes: 300, used: 89.9, resetsAt: clock.now() + HOUR }],
  });
  assert.equal(boundary89vs90.result?.winner?.agent, 'codex');
  assert.equal(boundary89vs90.result?.winner?.usage.status, 'available');
  assert.equal(boundary89vs90.result?.winner?.usage.limitingWindow?.remaining, 10.1);
  assert.equal(boundary89vs90.result?.alternative?.agent, 'claude-code');
  assert.equal(boundary89vs90.result?.alternative?.usage.status, 'near-limit');

  // Expired reset timestamp is ignored -> agent becomes unknown rather than 0% or exhausted.
  const expiredReset = await runWithUsage({
    'claude-code': [{ minutes: 300, used: 100, resetsAt: clock.now() - 1_000 }],
    codex: [{ minutes: 300, used: 92, resetsAt: clock.now() + HOUR }],
  });
  assert.equal(expiredReset.result?.winner?.agent, 'codex');
  assert.equal(expiredReset.result?.alternative?.agent, 'claude-code');
  assert.equal(expiredReset.result?.alternative?.usage.status, 'unknown');
  assert.equal(expiredReset.result?.alternative?.usage.unknownReason, 'expired');

  // Full weekly window (100%) with 5% short-term use excludes the agent as exhausted.
  const weeklyCap = await runWithUsage({
    'claude-code': [
      { minutes: 300, used: 5, resetsAt: clock.now() + HOUR },
      { minutes: 10080, used: 100, resetsAt: clock.now() + 2 * DAY },
    ],
    codex: [{ minutes: 300, used: 40, resetsAt: clock.now() + HOUR }],
  });
  assert.equal(weeklyCap.result?.winner?.agent, 'codex');
  assert.equal(weeklyCap.result?.alternative, null);
  assert.deepEqual(
    weeklyCap.result?.exclusions.map(e => [e.agent, e.reason, e.limitingWindow?.minutes, e.retryAt]),
    [['claude-code', 'quota_exhausted', 10080, clock.now() + 2 * DAY]],
  );

  // All agents exhausted -> no winner, earliest useful retry time respects multi-window reset requirement.
  const allExhausted = await runWithUsage({
    'claude-code': [
      { minutes: 300, used: 100, resetsAt: clock.now() + 1 * HOUR },
      { minutes: 10080, used: 100, resetsAt: clock.now() + 3 * DAY },
    ],
    codex: [{ minutes: 300, used: 100, resetsAt: clock.now() + 2 * HOUR }],
  });
  assert.equal(allExhausted.result?.winner, null);
  assert.equal(allExhausted.result?.alternative, null);
  assert.equal(allExhausted.result?.exclusions.length, 2);
  assert.equal(allExhausted.result?.earliestRetryAt, clock.now() + 2 * HOUR);
});
