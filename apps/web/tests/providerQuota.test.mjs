import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildQuotaSnapshot,
  emptyProviderQuotaState,
  formatQuotaStatusText,
  formatRemainingPct,
  formatResetTime,
  normalizeProviderLimits,
  PROVIDER_QUOTA_SLOTS,
  QUOTA_STALE_MS,
  quotaTone,
  selectLimitingQuota,
} from '../src/providerQuota.ts';

const NOW = Date.parse('2026-12-24T12:00:00Z');
const IN_1H = NOW + 60 * 60_000;
const IN_2D = NOW + 2 * 24 * 60 * 60_000;

test('ring slot order stays fixed clockwise starting at 12 o clock', () => {
  assert.deepEqual(
    PROVIDER_QUOTA_SLOTS.map((s) => [s.agent, s.position, s.rotation]),
    [
      ['codex', 'Top', 0],
      ['antigravity', 'Lower right', 120],
      ['claude-code', 'Lower left', 240],
    ],
  );
});

test('color thresholds and percentage formatting cover exact boundaries', () => {
  assert.equal(quotaTone(0), 'critical');
  assert.equal(formatRemainingPct(0), '0% left');
  assert.equal(formatQuotaStatusText(0), 'Limit reached');

  assert.equal(quotaTone(0.5), 'critical');
  assert.equal(formatRemainingPct(0.5), '<1% left');
  assert.equal(formatQuotaStatusText(0.5), 'Critical');

  assert.equal(quotaTone(10), 'critical');
  assert.equal(formatRemainingPct(10), '10% left');
  assert.equal(formatQuotaStatusText(10), 'Critical');

  assert.equal(quotaTone(10.1), 'low');
  assert.equal(formatRemainingPct(10.1), '10.1% left');
  assert.equal(formatQuotaStatusText(10.1), 'Low');

  assert.equal(quotaTone(10.04), 'low');
  assert.equal(formatRemainingPct(10.04), '10.04% left');

  assert.equal(quotaTone(30), 'low');
  assert.equal(formatRemainingPct(30), '30% left');
  assert.equal(formatQuotaStatusText(30), 'Low');

  assert.equal(quotaTone(30.1), 'available');
  assert.equal(formatRemainingPct(30.1), '30.1% left');
  assert.equal(formatQuotaStatusText(30.1), 'Available');

  assert.equal(quotaTone(30.04), 'available');
  assert.equal(formatRemainingPct(30.04), '30.04% left');

  assert.equal(quotaTone(100), 'available');
  assert.equal(formatRemainingPct(100), '100% left');
  assert.equal(formatQuotaStatusText(100), 'Available');

  assert.equal(quotaTone(null), 'unavailable');
});

test('normalization converts used percentages, drops expired windows and preserves partial coverage', () => {
  const codex = normalizeProviderLimits(
    'codex',
    {
      windows: [
        { minutes: 300, used: 18, resetsAt: IN_1H },
        { minutes: 10080, used: 94, resetsAt: IN_2D },
        { minutes: 300, used: 50, resetsAt: NOW - 1000 }, // expired -> dropped, not partial
      ],
    },
    NOW,
  );
  assert.equal(codex.partial, false);
  assert.deepEqual(codex.limits, [
    { minutes: 300, remainingPct: 82, resetsAt: IN_1H },
    { minutes: 10080, remainingPct: 6, resetsAt: IN_2D },
  ]);

  const codexInvalid = normalizeProviderLimits(
    'codex',
    {
      windows: [
        { minutes: 300, used: 20, resetsAt: IN_1H },
        { minutes: 300, used: Number.NaN, resetsAt: IN_1H },
      ],
    },
    NOW,
  );
  assert.equal(codexInvalid.partial, true);
  assert.equal(codexInvalid.limits.length, 1);

  const agy = normalizeProviderLimits(
    'antigravity',
    {
      partial: true,
      limits: [
        { group: 'Group A', minutes: 300, remainingPct: 24, resetsAt: IN_1H },
        { group: 'Group B', minutes: 10080, remainingPct: 100 },
        { group: 'Expired Group', minutes: 300, remainingPct: 0, resetsAt: NOW },
      ],
    },
    NOW,
  );
  assert.equal(agy.partial, true);
  assert.deepEqual(agy.limits, [
    { group: 'Group A', minutes: 300, remainingPct: 24, resetsAt: IN_1H },
    { group: 'Group B', minutes: 10080, remainingPct: 100 },
  ]);
  assert.equal(formatResetTime(undefined, NOW), 'Reset unknown');
});

test('selectLimitingQuota picks minimum remaining pct and breaks ties by shorter window then group label', () => {
  // 82% 5h vs 6% weekly -> 6% weekly wins.
  const weeklyWins = selectLimitingQuota(
    [
      { minutes: 300, remainingPct: 82, resetsAt: IN_1H },
      { minutes: 10080, remainingPct: 6, resetsAt: IN_2D },
    ],
    NOW,
  );
  assert.equal(weeklyWins.limiting?.minutes, 10080);
  assert.equal(weeklyWins.limiting?.remainingPct, 6);

  // Ties: shorter duration wins, then alphabetical group label.
  const tied = selectLimitingQuota(
    [
      { group: 'Group B', minutes: 10080, remainingPct: 20, resetsAt: IN_2D },
      { group: 'Group B', minutes: 300, remainingPct: 20, resetsAt: IN_1H },
      { group: 'Group A', minutes: 300, remainingPct: 20, resetsAt: IN_1H },
    ],
    NOW,
  );
  assert.equal(tied.limiting?.group, 'Group A');
  assert.equal(tied.limiting?.minutes, 300);
  assert.equal(tied.active.length, 3);

  // Expired limiting window is dropped and recomputed from remaining active windows.
  const afterReset = selectLimitingQuota(
    [
      { group: 'Group A', minutes: 300, remainingPct: 2, resetsAt: NOW },
      { group: 'Group B', minutes: 10080, remainingPct: 80, resetsAt: IN_2D },
    ],
    NOW,
  );
  assert.equal(afterReset.limiting?.group, 'Group B');
  assert.equal(afterReset.limiting?.remainingPct, 80);

  // For Antigravity, Gemini model group limits drive the ring when present,
  // while third-party pools (e.g. Claude and GPT models) remain available in All limits.
  const antigravityPreferred = selectLimitingQuota(
    [
      { group: 'Claude and GPT models', minutes: 10080, remainingPct: 0.8, resetsAt: IN_2D },
      { group: 'Claude and GPT models', minutes: 300, remainingPct: 100 },
      { group: 'Gemini Models', minutes: 300, remainingPct: 43, resetsAt: IN_1H },
      { group: 'Gemini Models', minutes: 10080, remainingPct: 40, resetsAt: IN_2D },
    ],
    NOW,
    'antigravity',
  );
  assert.equal(antigravityPreferred.limiting?.group, 'Gemini Models');
  assert.equal(antigravityPreferred.limiting?.minutes, 10080);
  assert.equal(antigravityPreferred.limiting?.remainingPct, 40);
  assert.deepEqual(
    antigravityPreferred.active.map((l) => [l.group, l.remainingPct]),
    [
      ['Gemini Models', 40],
      ['Gemini Models', 43],
      ['Claude and GPT models', 0.8],
      ['Claude and GPT models', 100],
    ],
  );

  // If no Gemini group is reported, Antigravity falls back to the lowest active limit.
  const antigravityFallback = selectLimitingQuota(
    [
      { group: 'Group A', minutes: 300, remainingPct: 24, resetsAt: IN_1H },
      { group: 'Group B', minutes: 10080, remainingPct: 80, resetsAt: IN_2D },
    ],
    NOW,
    'antigravity',
  );
  assert.equal(antigravityFallback.limiting?.group, 'Group A');
  assert.equal(antigravityFallback.limiting?.remainingPct, 24);
});

test('buildQuotaSnapshot handles all-gray states, partial results, stale expiry and shared check times', () => {
  // Disconnected -> all gray Offline.
  const offline = buildQuotaSnapshot(emptyProviderQuotaState(), {
    connected: false,
    discoveryReady: false,
    now: NOW,
  });
  assert.deepEqual(
    offline.slots.map((s) => [s.tone, s.statusText]),
    [
      ['unavailable', 'Offline'],
      ['unavailable', 'Offline'],
      ['unavailable', 'Offline'],
    ],
  );
  assert.equal(offline.sharedCheckedAt, null);

  // Connected, mixed results with one missing CLI, one partial Antigravity group and one red Claude window.
  const state = emptyProviderQuotaState();
  state.codex = {
    installed: false,
    loading: false,
    observation: null,
    error: null,
    lastAttemptAt: null,
  };
  state.antigravity = {
    installed: true,
    loading: false,
    observation: {
      limits: [
        { group: 'Group A', minutes: 300, remainingPct: 24 },
        { group: 'Group B', minutes: 10080, remainingPct: 80, resetsAt: IN_2D },
      ],
      partial: true,
      fetchedAt: NOW - 5_000,
      cycleId: 1,
    },
    error: null,
    lastAttemptAt: NOW - 5_000,
  };
  state['claude-code'] = {
    installed: true,
    loading: false,
    observation: {
      limits: [{ minutes: 300, remainingPct: 6, resetsAt: IN_1H }],
      partial: false,
      fetchedAt: NOW - 3_000,
      cycleId: 1,
    },
    error: null,
    lastAttemptAt: NOW - 3_000,
  };

  const snap = buildQuotaSnapshot(state, { connected: true, discoveryReady: true, now: NOW });
  assert.equal(snap.slots[0].agent, 'codex');
  assert.equal(snap.slots[0].tone, 'unavailable');
  assert.equal(snap.slots[0].statusText, 'Not installed');
  assert.equal(snap.slots[1].tone, 'low');
  assert.equal(snap.slots[1].percentText, '24% left');
  assert.equal(snap.slots[1].detailText, 'Group A · 5h');
  assert.equal(snap.slots[1].resetText, 'Reset unknown');
  assert.equal(snap.slots[1].partial, true);
  assert.equal(snap.slots[1].limits.length, 2);
  assert.equal(snap.slots[2].tone, 'critical');
  assert.equal(snap.slots[2].percentText, '6% left');
  assert.equal(snap.sharedCheckedAt, NOW - 3_000);
  assert.equal(snap.summaryText, 'Codex not installed · Antigravity 24% left · Claude 6% left');

  // At 10 minutes after fetchedAt, even unknown-reset Antigravity turns gray (Stale).
  const staleSnap = buildQuotaSnapshot(state, {
    connected: true,
    discoveryReady: true,
    now: NOW - 5_000 + QUOTA_STALE_MS,
  });
  assert.equal(staleSnap.slots[1].tone, 'unavailable');
  assert.equal(staleSnap.slots[1].statusText, 'Stale');
  assert.equal(staleSnap.slots[1].stale, true);
  assert.equal(staleSnap.sharedCheckedAt, null);

  // Antigravity snapshot prefers Gemini Models for the ring arc while keeping Claude/GPT in All limits.
  const geminiState = emptyProviderQuotaState();
  geminiState.codex.installed = false;
  geminiState['claude-code'].installed = false;
  geminiState.antigravity = {
    installed: true,
    loading: false,
    observation: {
      limits: [
        { group: 'Claude and GPT models', minutes: 10080, remainingPct: 0.7, resetsAt: IN_2D },
        { group: 'Gemini Models', minutes: 10080, remainingPct: 40, resetsAt: IN_2D },
        { group: 'Gemini Models', minutes: 300, remainingPct: 43, resetsAt: IN_1H },
      ],
      partial: false,
      fetchedAt: NOW - 1_000,
      cycleId: 2,
    },
    error: null,
    lastAttemptAt: NOW - 1_000,
  };
  const geminiSnap = buildQuotaSnapshot(geminiState, { connected: true, discoveryReady: true, now: NOW });
  assert.equal(geminiSnap.slots[1].tone, 'available');
  assert.equal(geminiSnap.slots[1].percentText, '40% left');
  assert.equal(geminiSnap.slots[1].detailText, 'Gemini Models · Weekly');
  assert.equal(geminiSnap.slots[1].limits.length, 3);
});

test('Claude model-scoped limits such as Fable are listed but do not drive the arc over account windows', () => {
  const { limits, partial } = normalizeProviderLimits(
    'claude-code',
    {
      windows: [
        { minutes: 300, used: 26, resetsAt: IN_1H },
        { minutes: 10080, used: 21, resetsAt: IN_2D },
        { minutes: 10080, used: 96, resetsAt: IN_2D, label: ' Fable ' },
      ],
    },
    NOW,
  );
  assert.equal(partial, false);
  assert.deepEqual(limits, [
    { minutes: 300, remainingPct: 74, resetsAt: IN_1H },
    { minutes: 10080, remainingPct: 79, resetsAt: IN_2D },
    { group: 'Fable', minutes: 10080, remainingPct: 4, resetsAt: IN_2D },
  ]);

  const { limiting, active } = selectLimitingQuota(limits, NOW, 'claude-code');
  assert.deepEqual(limiting, { minutes: 300, remainingPct: 74, resetsAt: IN_1H });
  assert.deepEqual(active.map((l) => l.group), [undefined, undefined, 'Fable']);

  // With no account-wide window left, the scoped limit is the only reading available.
  const onlyScoped = selectLimitingQuota(limits.slice(2), NOW, 'claude-code');
  assert.equal(onlyScoped.limiting?.group, 'Fable');

  const state = emptyProviderQuotaState();
  state.codex.installed = false;
  state.antigravity.installed = false;
  state['claude-code'] = {
    installed: true,
    loading: false,
    observation: { limits, partial, fetchedAt: NOW - 1_000, cycleId: 1 },
    error: null,
    lastAttemptAt: NOW - 1_000,
  };
  const slot = buildQuotaSnapshot(state, { connected: true, discoveryReady: true, now: NOW }).slots[2];
  assert.equal(slot.tone, 'available');
  assert.equal(slot.percentText, '74% left');
  assert.equal(slot.detailText, '5h');
  assert.equal(slot.limits.length, 3);
  assert.equal(slot.limits[2].group, 'Fable');
});
