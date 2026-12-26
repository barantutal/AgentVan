import assert from 'node:assert/strict';
import test from 'node:test';
import {
  USAGE_FRESHNESS_MS,
  checkAgentSettingsCompatibility,
  classifyChatTask,
  evaluateAgentUsage,
  rankChatRoutes,
} from '../src/smartRouting.ts';

const NOW = Date.parse('2026-12-24T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const SYNTHETIC_CATALOGS = {
  'claude-code': [
    {
      value: 'opus',
      label: 'Model B',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      resolvedModel: 'claude-model-b-5-6',
      isDefault: true,
    },
    {
      value: 'sonnet',
      label: 'Model S',
      efforts: ['low', 'medium'],
      resolvedModel: 'claude-model-s-5-6',
    },
    {
      value: 'claude-fable-5-2',
      label: 'Fable 5.2',
      efforts: ['medium', 'high'],
      resolvedModel: 'claude-fable-5-2',
    },
    {
      value: 'claude-legacy-4',
      label: 'Legacy 4',
      efforts: ['low', 'medium', 'high'],
      legacy: true,
      resolvedModel: 'claude-legacy-4',
    },
    {
      value: 'claude-legacy-no-effort',
      label: 'Legacy Fast',
      efforts: [],
      legacy: true,
      resolvedModel: 'claude-legacy-no-effort',
    },
  ],
  codex: [
    {
      value: 'codex-a',
      label: 'Model A',
      efforts: ['medium', 'high'],
      fast: true,
      isDefault: true,
      resolvedModel: 'codex-model-a',
    },
    {
      value: 'codex-b',
      label: 'Model B-Lite',
      efforts: ['low', 'medium'],
      resolvedModel: 'codex-model-b',
    },
  ],
  antigravity: [
    {
      value: 'agy-high',
      label: 'Agy High',
      efforts: ['low', 'medium', 'high'],
      isDefault: true,
    },
  ],
};

const ASK_FULL = { permission: 'ask', toolProfile: 'full' };

function freshUsage(windows, ageMs = 5_000) {
  return { status: 'ok', receivedAt: NOW - ageMs, windows };
}

test('classifyChatTask classifies English and Turkish prompts across all task classes', () => {
  // Investigation or design (EN & TR)
  for (const prompt of [
    'Find the root cause of the intermittent test failure',
    'Debug why the websocket reconnects in a loop',
    'Propose an architecture for multi-region failover',
    'Do a complex refactor of the state machine',
    'Karmaşık bir hata analizi yapmak istiyorum',
    'Aralıklı fail eden testin kök nedenini bul',
    'Bu servisin mimari tasarımını çıkar',
    'Sunucudaki bellek sızıntısını araştır',
  ]) {
    const result = classifyChatTask(prompt);
    assert.equal(result.task, 'investigation', `Expected investigation for: ${prompt}`);
    assert.equal(result.preferredEffort, 'high');
    assert.equal(result.conflicting, false);
    assert.ok(result.matchedSignals.length > 0);
  }

  // Implementation or review (EN & TR)
  for (const prompt of [
    'Implement pagination for the sessions list',
    'Add unit tests for the token parser',
    'Review a diff before I push this branch',
    'Refactor the date formatting helper',
    "Bu PR'ı incele ve eksikleri söyle",
    'Yeni özellik ekle ve birim testleri yaz',
    'Kodu incele ve olası edge case leri listele',
  ]) {
    const result = classifyChatTask(prompt);
    assert.equal(result.task, 'implementation', `Expected implementation for: ${prompt}`);
    assert.equal(result.preferredEffort, 'medium');
    assert.equal(result.conflicting, false);
  }

  // Small edit (EN & TR)
  for (const prompt of [
    'Fix a typo in the README',
    'Format this markdown table',
    'Write a short summary of the changelog',
    "README'deki yazım hatasını düzelt",
    'Değişikliklerin kısa bir özetini çıkar',
    'Basit bir düzenleme: şu değişkenin adını değiştir',
    'Dosyayı biçimlendir',
  ]) {
    const result = classifyChatTask(prompt);
    assert.equal(result.task, 'small-edit', `Expected small-edit for: ${prompt}`);
    assert.equal(result.preferredEffort, 'low');
    assert.equal(result.conflicting, false);
  }
});

test('classifyChatTask prefers specific phrases over isolated words and flags ambiguous/conflicting prompts', () => {
  // Phrase overrides isolated word from another class.
  assert.equal(classifyChatTask('Complex refactor of the authentication module').task, 'investigation');
  assert.equal(classifyChatTask('Fix a typo in the architecture guide').task, 'small-edit');
  assert.equal(classifyChatTask('Write a short summary of the debug logs').task, 'small-edit');
  assert.equal(classifyChatTask('Add tests for the debug helper').task, 'implementation');

  // General or empty prompts -> unclear (not conflicting).
  for (const prompt of ['', '   ', 'Can you help me with this repository?', 'Merhaba, buraya bir bakalım']) {
    const res = classifyChatTask(prompt);
    assert.equal(res.task, 'unclear', `Expected unclear for: ${prompt}`);
    assert.equal(res.preferredEffort, null);
    assert.equal(res.conflicting, false);
  }

  // Multiple distinct task classes -> unclear (conflicting).
  for (const prompt of [
    'Find the root cause of the crash and write a short summary',
    'Kök nedeni bul ve kısa bir özet çıkar',
    'Debug the deadlock and check formatting',
    'Add unit tests and fix a typo in docs',
  ]) {
    const res = classifyChatTask(prompt);
    assert.equal(res.task, 'unclear', `Expected conflicting unclear for: ${prompt}`);
    assert.equal(res.preferredEffort, null);
    assert.equal(res.conflicting, true);
  }

  // Effort preference is configurable.
  const custom = classifyChatTask('Find the root cause', { investigation: 'xhigh' });
  assert.equal(custom.task, 'investigation');
  assert.equal(custom.preferredEffort, 'xhigh');
});

test('opening scenario recommends Codex High, reversing readings flips to Claude, and unknown usage stays labeled', () => {
  const prompt = 'Find the root cause of the intermittent test failure';
  const task = classifyChatTask(prompt).task;
  assert.equal(task, 'investigation');

  const opening = rankChatRoutes(
    {
      task,
      availableAgents: ['claude-code', 'codex', 'antigravity'],
      catalogs: SYNTHETIC_CATALOGS,
      usage: {
        'claude-code': freshUsage([{ minutes: 300, used: 96, resetsAt: NOW + 3 * HOUR }]),
        codex: freshUsage([
          { minutes: 300, used: 35, resetsAt: NOW + 2 * HOUR },
          { minutes: 10080, used: 62, resetsAt: NOW + 4 * DAY },
        ]),
        antigravity: { status: 'unsupported' },
      },
      current: { agent: 'claude-code', model: 'opus', effort: '' },
      settings: ASK_FULL,
    },
    NOW,
  );

  assert.equal(opening.winner?.agent, 'codex');
  assert.equal(opening.winner?.model, 'codex-a');
  assert.equal(opening.winner?.effort, 'high');
  assert.equal(opening.winner?.fast, false);
  assert.equal(opening.winner?.usage.status, 'available');
  assert.equal(opening.winner?.usage.limitingWindow?.minutes, 10080);
  assert.equal(opening.winner?.usage.limitingWindow?.remaining, 38);
  assert.ok(opening.winner?.reasons.includes('quota_available'));
  assert.ok(opening.winner?.reasons.includes('effort_matched'));
  assert.ok(opening.winner?.reasons.includes('current_agent_near_limit'));

  // Near-limit Claude beats unknown Antigravity as the single different-agent alternative.
  assert.equal(opening.alternative?.agent, 'claude-code');
  assert.equal(opening.alternative?.model, 'opus');
  assert.equal(opening.alternative?.effort, 'high');
  assert.equal(opening.alternative?.usage.status, 'near-limit');
  assert.equal(opening.alternative?.usage.limitingWindow?.remaining, 4);
  assert.equal(opening.routes.length, 3);
  assert.equal(opening.routes[2]?.agent, 'antigravity');
  assert.equal(opening.routes[2]?.usage.status, 'unknown');
  assert.equal(opening.keepsCurrentSelection, false);
  assert.equal(opening.allUsageUnknown, false);

  // Reversing the two usage readings flips the recommendation to Claude Code.
  const reversed = rankChatRoutes(
    {
      task,
      availableAgents: ['claude-code', 'codex', 'antigravity'],
      catalogs: SYNTHETIC_CATALOGS,
      usage: {
        'claude-code': freshUsage([
          { minutes: 300, used: 35, resetsAt: NOW + 2 * HOUR },
          { minutes: 10080, used: 62, resetsAt: NOW + 4 * DAY },
        ]),
        codex: freshUsage([{ minutes: 300, used: 96, resetsAt: NOW + 3 * HOUR }]),
        antigravity: { status: 'unsupported' },
      },
      current: { agent: 'claude-code', model: 'opus', effort: 'high' },
      settings: ASK_FULL,
    },
    NOW,
  );

  assert.equal(reversed.winner?.agent, 'claude-code');
  assert.equal(reversed.winner?.model, 'opus');
  assert.equal(reversed.winner?.effort, 'high');
  assert.equal(reversed.keepsCurrentSelection, true);
  assert.equal(reversed.alternative?.agent, 'codex');

  // When every eligible agent has unknown usage, compare model fit and label missing limits.
  const allUnknown = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['claude-code', 'codex'],
      catalogs: {
        'claude-code': [{ value: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium'], isDefault: true }],
        codex: [{ value: 'codex-a', label: 'Model A', efforts: ['medium', 'high'], isDefault: true }],
      },
      usage: {
        'claude-code': { status: 'failed' },
        codex: { status: 'timed-out' },
      },
      current: { agent: 'claude-code', model: 'sonnet', effort: 'medium' },
      settings: ASK_FULL,
    },
    NOW,
  );

  assert.equal(allUnknown.allUsageUnknown, true);
  assert.equal(allUnknown.winner?.agent, 'codex');
  assert.equal(allUnknown.winner?.model, 'codex-a');
  assert.equal(allUnknown.winner?.effort, 'high');
  assert.ok(allUnknown.winner?.reasons.includes('all_usage_unknown'));
  assert.ok(allUnknown.winner?.reasons.includes('usage_unknown'));

  // For an unclear task with no usable quota signal, keep an eligible current choice.
  const unclearUnknown = rankChatRoutes(
    {
      task: 'unclear',
      availableAgents: ['claude-code', 'codex'],
      catalogs: SYNTHETIC_CATALOGS,
      usage: {
        'claude-code': { status: 'timed-out' },
        codex: { status: 'failed' },
      },
      current: { agent: 'claude-code', model: 'sonnet', effort: 'medium' },
      settings: ASK_FULL,
    },
    NOW,
  );

  assert.equal(unclearUnknown.allUsageUnknown, true);
  assert.equal(unclearUnknown.winner?.agent, 'claude-code');
  assert.equal(unclearUnknown.winner?.model, 'sonnet');
  assert.equal(unclearUnknown.winner?.effort, 'medium');
  assert.equal(unclearUnknown.keepsCurrentSelection, true);
  assert.ok(unclearUnknown.winner?.reasons.includes('effort_preserved'));
});

test('changing only the task can change the winning model on the same agent', () => {
  const base = {
    availableAgents: ['codex'],
    catalogs: {
      codex: [
        { value: 'model-a', label: 'Model A', efforts: ['medium', 'high'] },
        { value: 'model-b', label: 'Model B', efforts: ['low', 'medium'] },
      ],
    },
    usage: {
      codex: freshUsage([{ minutes: 300, used: 20, resetsAt: NOW + HOUR }]),
    },
    settings: ASK_FULL,
  };

  // Investigation favors Model A even when Model B is currently selected.
  const investigation = rankChatRoutes(
    { ...base, task: classifyChatTask('Find the root cause of the race condition').task, current: { agent: 'codex', model: 'model-b' } },
    NOW,
  );
  assert.equal(investigation.winner?.model, 'model-a');
  assert.equal(investigation.winner?.effort, 'high');

  // Typo fix favors Model B even when Model A is currently selected.
  const typo = rankChatRoutes(
    { ...base, task: classifyChatTask('Fix a typo in the README').task, current: { agent: 'codex', model: 'model-a' } },
    NOW,
  );
  assert.equal(typo.winner?.model, 'model-b');
  assert.equal(typo.winner?.effort, 'low');

  // Adding tests keeps whichever of A or B is already selected.
  const testsWithA = rankChatRoutes(
    { ...base, task: classifyChatTask('Add tests for the router').task, current: { agent: 'codex', model: 'model-a', effort: 'medium' } },
    NOW,
  );
  const testsWithB = rankChatRoutes(
    { ...base, task: classifyChatTask('Add tests for the router').task, current: { agent: 'codex', model: 'model-b', effort: 'medium' } },
    NOW,
  );
  assert.equal(testsWithA.winner?.model, 'model-a');
  assert.equal(testsWithA.winner?.effort, 'medium');
  assert.equal(testsWithA.keepsCurrentSelection, true);
  assert.equal(testsWithB.winner?.model, 'model-b');
  assert.equal(testsWithB.winner?.effort, 'medium');
  assert.equal(testsWithB.keepsCurrentSelection, true);
});

test('handles aliases, resolvedModel deduplication, legacy choices and unlisted IDs', () => {
  // Alias `fable` resolves to `claude-fable-5-2`, keeps picker value, and counts as current pair.
  const aliased = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['claude-code'],
      catalogs: SYNTHETIC_CATALOGS,
      usage: { 'claude-code': freshUsage([{ minutes: 300, used: 10, resetsAt: NOW + HOUR }]) },
      current: { agent: 'claude-code', model: 'fable', effort: 'high' },
      settings: ASK_FULL,
    },
    NOW,
  );
  assert.equal(aliased.winner?.model, 'claude-fable-5-2');
  assert.equal(aliased.winner?.isCurrentPair, true);
  assert.equal(aliased.keepsCurrentSelection, true);

  // Legacy model is excluded when NOT currently selected, even if it would match effort.
  const legacyExcluded = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['claude-code'],
      catalogs: {
        'claude-code': [
          { value: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium'], isDefault: true },
          { value: 'claude-legacy-high', label: 'Legacy High', efforts: ['high'], legacy: true },
        ],
      },
      usage: { 'claude-code': freshUsage([{ minutes: 300, used: 10, resetsAt: NOW + HOUR }]) },
      current: { agent: 'claude-code', model: 'sonnet' },
      settings: ASK_FULL,
    },
    NOW,
  );
  assert.equal(legacyExcluded.winner?.model, 'sonnet');
  assert.equal(legacyExcluded.winner?.effort, '');
  assert.ok(legacyExcluded.winner?.reasons.includes('effort_default_fallback'));

  // Legacy model IS kept eligible when currently selected and listed.
  const legacyCurrent = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['claude-code'],
      catalogs: SYNTHETIC_CATALOGS,
      usage: { 'claude-code': freshUsage([{ minutes: 300, used: 10, resetsAt: NOW + HOUR }]) },
      current: { agent: 'claude-code', model: 'claude-legacy-4', effort: 'high' },
      settings: ASK_FULL,
    },
    NOW,
  );
  assert.equal(legacyCurrent.winner?.model, 'claude-legacy-4');
  assert.equal(legacyCurrent.winner?.isLegacy, true);
  assert.equal(legacyCurrent.winner?.isCurrentPair, true);

  // Deduplicates entries with the same resolvedModel regardless of order.
  const dupCatalogA = [
    { value: 'opus', label: 'Opus 5.6', efforts: ['high'], isDefault: true, resolvedModel: 'claude-opus-5-6' },
    { value: 'claude-opus-5-6', label: 'Opus 5.6', efforts: ['high'], resolvedModel: 'claude-opus-5-6' },
  ];
  const dupCatalogB = [...dupCatalogA].reverse();
  const dedupA = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['claude-code'],
      catalogs: { 'claude-code': dupCatalogA },
      current: { agent: 'claude-code', model: 'claude-opus-5-6', effort: 'high' },
      settings: ASK_FULL,
    },
    NOW,
  );
  const dedupB = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['claude-code'],
      catalogs: { 'claude-code': dupCatalogB },
      current: { agent: 'claude-code', model: 'claude-opus-5-6', effort: 'high' },
      settings: ASK_FULL,
    },
    NOW,
  );
  assert.equal(dedupA.winner?.model, 'claude-opus-5-6');
  assert.equal(dedupA.winner?.isCatalogDefault, true);
  assert.deepEqual(dedupA, dedupB);

  // Unlisted current model ID is never fabricated or recommended.
  const unlisted = rankChatRoutes(
    {
      task: 'unclear',
      availableAgents: ['claude-code'],
      catalogs: SYNTHETIC_CATALOGS,
      current: { agent: 'claude-code', model: 'claude-unlisted-99' },
      settings: ASK_FULL,
    },
    NOW,
  );
  assert.equal(unlisted.winner?.model, 'opus');
  assert.equal(unlisted.winner?.isCurrentPair, false);
  assert.equal(unlisted.winner?.isCatalogDefault, true);
});

test('handles empty catalogs, CLI default effort inference, unsupported effort and Codex priority tier', () => {
  // Empty catalog keeps CLI default eligible and does NOT fabricate effort options without explicit isDefault.
  const emptyCatalog = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['claude-code'],
      catalogs: { 'claude-code': [] },
      usage: { 'claude-code': freshUsage([{ minutes: 300, used: 10, resetsAt: NOW + HOUR }]) },
      current: { agent: 'claude-code', model: '', effort: 'high' },
      settings: ASK_FULL,
    },
    NOW,
  );
  assert.equal(emptyCatalog.winner?.model, '');
  assert.equal(emptyCatalog.winner?.isCliDefault, true);
  assert.deepEqual(emptyCatalog.winner?.supportedEfforts, []);
  assert.equal(emptyCatalog.winner?.effort, '');
  assert.equal(emptyCatalog.winner?.offersRequestedEffort, false);
  assert.ok(emptyCatalog.winner?.reasons.includes('effort_default_fallback'));
  assert.ok(emptyCatalog.winner?.reasons.includes('cli_default'));

  // Selected CLI default infers efforts ONLY from an explicit `isDefault` catalog entry.
  const cliDefaultWithExplicit = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['codex'],
      catalogs: SYNTHETIC_CATALOGS,
      usage: { codex: freshUsage([{ minutes: 300, used: 15, resetsAt: NOW + HOUR }]) },
      current: { agent: 'codex', model: '', effort: '' },
      settings: ASK_FULL,
    },
    NOW,
  );
  assert.equal(cliDefaultWithExplicit.winner?.model, '');
  assert.equal(cliDefaultWithExplicit.winner?.effort, 'high');
  assert.equal(cliDefaultWithExplicit.winner?.offersRequestedEffort, true);
  assert.equal(cliDefaultWithExplicit.winner?.isCurrentPair, true);

  // Without an explicit `isDefault`, CLI default has no inferred efforts so a model offering high wins.
  const cliDefaultWithoutExplicit = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['codex'],
      catalogs: {
        codex: [{ value: 'codex-a', label: 'Model A', efforts: ['medium', 'high'] }],
      },
      usage: { codex: freshUsage([{ minutes: 300, used: 15, resetsAt: NOW + HOUR }]) },
      current: { agent: 'codex', model: '', effort: '' },
      settings: ASK_FULL,
    },
    NOW,
  );
  assert.equal(cliDefaultWithoutExplicit.winner?.model, 'codex-a');
  assert.equal(cliDefaultWithoutExplicit.winner?.effort, 'high');

  // Unclear task preserves supported current effort and drops unsupported current effort to default.
  const unsupportedCurrentEffort = rankChatRoutes(
    {
      task: 'unclear',
      availableAgents: ['codex'],
      catalogs: {
        codex: [{ value: 'codex-b', label: 'Model B', efforts: ['low', 'medium'], isDefault: true }],
      },
      current: { agent: 'codex', model: 'codex-b', effort: 'xhigh' },
      settings: ASK_FULL,
    },
    NOW,
  );
  assert.equal(unsupportedCurrentEffort.winner?.effort, '');
  assert.ok(unsupportedCurrentEffort.winner?.reasons.includes('effort_unspecified'));

  // Codex priority tier (`fast`) is never enabled as a side effect.
  const noSideEffectFast = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['claude-code', 'codex'],
      catalogs: SYNTHETIC_CATALOGS,
      usage: {
        'claude-code': freshUsage([{ minutes: 300, used: 95, resetsAt: NOW + HOUR }]),
        codex: freshUsage([{ minutes: 300, used: 20, resetsAt: NOW + HOUR }]),
      },
      current: { agent: 'claude-code', model: 'opus', fast: false },
      settings: ASK_FULL,
    },
    NOW,
  );
  assert.equal(noSideEffectFast.winner?.agent, 'codex');
  assert.equal(noSideEffectFast.winner?.model, 'codex-a');
  assert.equal(noSideEffectFast.winner?.fast, false);

  // Staying on the same Codex model preserves an explicit `fast: true` choice.
  const keepFast = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['codex'],
      catalogs: SYNTHETIC_CATALOGS,
      usage: { codex: freshUsage([{ minutes: 300, used: 20, resetsAt: NOW + HOUR }]) },
      current: { agent: 'codex', model: 'codex-a', effort: 'high', fast: true },
      settings: ASK_FULL,
    },
    NOW,
  );
  assert.equal(keepFast.winner?.fast, true);
  assert.equal(keepFast.keepsCurrentSelection, true);
});

test('evaluateAgentUsage enforces thresholds, staleness, past resets, invalid windows and multi-window exhaustion', () => {
  // 89.9 / 90 / 99.9 / 100 boundaries.
  const below = evaluateAgentUsage(freshUsage([{ minutes: 300, used: 89.9, resetsAt: NOW + HOUR }]), NOW);
  assert.equal(below.status, 'available');
  assert.equal(below.limitingWindow?.remaining, 10.1);

  const atNear = evaluateAgentUsage(freshUsage([{ minutes: 300, used: 90, resetsAt: NOW + HOUR }]), NOW);
  assert.equal(atNear.status, 'near-limit');
  assert.equal(atNear.limitingWindow?.remaining, 10);

  const highNear = evaluateAgentUsage(freshUsage([{ minutes: 300, used: 99.9, resetsAt: NOW + HOUR }]), NOW);
  assert.equal(highNear.status, 'near-limit');
  assert.equal(highNear.limitingWindow?.remaining, 0.1);

  const exhausted = evaluateAgentUsage(freshUsage([{ minutes: 300, used: 100, resetsAt: NOW + HOUR }]), NOW);
  assert.equal(exhausted.status, 'exhausted');
  assert.equal(exhausted.retryAt, NOW + HOUR);

  // Weekly 100% binds even when 5h window is only 5% used.
  const weeklyExhausted = evaluateAgentUsage(
    freshUsage([
      { minutes: 300, used: 5, resetsAt: NOW + HOUR },
      { minutes: 10080, used: 100, resetsAt: NOW + 3 * DAY },
    ]),
    NOW,
  );
  assert.equal(weeklyExhausted.status, 'exhausted');
  assert.equal(weeklyExhausted.limitingWindow?.minutes, 10080);
  assert.equal(weeklyExhausted.retryAt, NOW + 3 * DAY);

  // Multiple exhausted windows on one agent require ALL to reset.
  const bothExhausted = evaluateAgentUsage(
    freshUsage([
      { minutes: 300, used: 100, resetsAt: NOW + 2 * HOUR },
      { minutes: 10080, used: 100, resetsAt: NOW + 5 * DAY },
    ]),
    NOW,
  );
  assert.equal(bothExhausted.status, 'exhausted');
  assert.equal(bothExhausted.exhaustedWindows.length, 2);
  assert.equal(bothExhausted.retryAt, NOW + 5 * DAY);

  // Freshness boundary: 59,999ms is fresh, 60,000ms is stale (unknown, never zero usage).
  const justFresh = evaluateAgentUsage(
    freshUsage([{ minutes: 300, used: 50, resetsAt: NOW + HOUR }], USAGE_FRESHNESS_MS - 1),
    NOW,
  );
  assert.equal(justFresh.status, 'available');

  const stale = evaluateAgentUsage(
    freshUsage([{ minutes: 300, used: 50, resetsAt: NOW + HOUR }], USAGE_FRESHNESS_MS),
    NOW,
  );
  assert.equal(stale.status, 'unknown');
  assert.equal(stale.unknownReason, 'stale');
  assert.equal(stale.limitingWindow, null);

  // Past resets and invalid windows are ignored.
  const pastAndValid = evaluateAgentUsage(
    freshUsage([
      { minutes: 300, used: 100, resetsAt: NOW },
      { minutes: 300, used: 100, resetsAt: NOW - 1_000 },
      { minutes: -5, used: 99, resetsAt: NOW + HOUR },
      { minutes: 300, used: 150, resetsAt: NOW + HOUR },
      { minutes: 10080, used: 40, resetsAt: NOW + DAY },
    ]),
    NOW,
  );
  assert.equal(pastAndValid.status, 'available');
  assert.equal(pastAndValid.limitingWindow?.used, 40);

  const onlyPast = evaluateAgentUsage(freshUsage([{ minutes: 300, used: 40, resetsAt: NOW }]), NOW);
  assert.equal(onlyPast.status, 'unknown');
  assert.equal(onlyPast.unknownReason, 'expired');

  const empty = evaluateAgentUsage(freshUsage([]), NOW);
  assert.equal(empty.status, 'unknown');
  assert.equal(empty.unknownReason, 'empty');
});

test('all agents exhausted returns no winner, explains exclusions and computes earliest useful retry time', () => {
  const res = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['claude-code', 'codex'],
      catalogs: SYNTHETIC_CATALOGS,
      usage: {
        'claude-code': freshUsage([
          { minutes: 300, used: 100, resetsAt: NOW + 1 * HOUR },
          { minutes: 10080, used: 100, resetsAt: NOW + 4 * DAY },
        ]),
        codex: freshUsage([
          { minutes: 300, used: 100, resetsAt: NOW + 3 * HOUR },
          { minutes: 10080, used: 55, resetsAt: NOW + 6 * DAY },
        ]),
      },
      current: { agent: 'claude-code', model: 'opus', effort: 'high' },
      settings: ASK_FULL,
    },
    NOW,
  );

  assert.equal(res.winner, null);
  assert.equal(res.alternative, null);
  assert.equal(res.routes.length, 0);
  assert.equal(res.exclusions.length, 2);
  // Claude needs 4 days (both windows exhausted); Codex needs 3 hours -> earliest useful retry is 3 hours.
  assert.equal(res.earliestRetryAt, NOW + 3 * HOUR);
  // Expiry triggers at the freshness deadline (55s remaining) before the 1h reset.
  assert.equal(res.expiresAt, NOW + USAGE_FRESHNESS_MS - 5_000);

  // When an exhausted agent resets before the freshness deadline, expiresAt reflects the reset.
  const soonReset = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['codex'],
      catalogs: SYNTHETIC_CATALOGS,
      usage: {
        codex: freshUsage([{ minutes: 300, used: 100, resetsAt: NOW + 15_000 }], 5_000),
      },
      current: { agent: 'codex', model: 'codex-a' },
      settings: ASK_FULL,
    },
    NOW,
  );
  assert.equal(soonReset.expiresAt, NOW + 15_000);
});

test('rejects incompatible permission and tool combinations without silently broadening access', () => {
  // Claude Code supports auto and plan, but not supervised or full permissions.
  for (const permission of ['supervised', 'full']) {
    assert.deepEqual(
      checkAgentSettingsCompatibility('claude-code', { permission, toolProfile: 'full' }, false),
      { compatible: false, reason: 'incompatible_permission' },
    );
    assert.deepEqual(
      checkAgentSettingsCompatibility('codex', { permission, toolProfile: 'full' }, false),
      { compatible: true },
    );
    assert.deepEqual(
      checkAgentSettingsCompatibility('antigravity', { permission, toolProfile: 'full' }, false),
      { compatible: true },
    );
  }
  assert.deepEqual(
    checkAgentSettingsCompatibility('claude-code', { permission: 'auto', toolProfile: 'full' }, false),
    { compatible: true },
  );
  assert.deepEqual(
    checkAgentSettingsCompatibility('claude-code', { permission: 'plan', toolProfile: 'full' }, false),
    { compatible: true },
  );
  for (const agent of ['codex', 'antigravity']) {
    assert.deepEqual(
      checkAgentSettingsCompatibility(agent, { permission: 'plan', toolProfile: 'full' }, false),
      { compatible: false, reason: 'incompatible_permission' },
    );
  }

  // Switching away from Codex in supervised mode excludes Claude Code (even with better quota).
  const supervisedRes = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['claude-code', 'codex', 'antigravity'],
      catalogs: SYNTHETIC_CATALOGS,
      usage: {
        'claude-code': freshUsage([{ minutes: 300, used: 10, resetsAt: NOW + HOUR }]),
        codex: freshUsage([{ minutes: 300, used: 95, resetsAt: NOW + HOUR }]),
        antigravity: { status: 'unsupported' },
      },
      current: { agent: 'codex', model: 'codex-a', effort: 'high' },
      settings: { permission: 'supervised', toolProfile: 'full' },
    },
    NOW,
  );
  assert.equal(supervisedRes.winner?.agent, 'codex');
  assert.equal(supervisedRes.alternative?.agent, 'antigravity');
  assert.deepEqual(
    supervisedRes.exclusions.map(e => [e.agent, e.reason]),
    [['claude-code', 'incompatible_permission']],
  );

  // Read-only requires the `files` profile; non-files profile is rejected rather than silently changed.
  const invalidReadOnly = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['claude-code', 'codex'],
      catalogs: SYNTHETIC_CATALOGS,
      current: { agent: 'claude-code', model: 'opus' },
      settings: { permission: 'deny-edits', toolProfile: 'core' },
    },
    NOW,
  );
  assert.equal(invalidReadOnly.winner, null);
  assert.deepEqual(
    invalidReadOnly.exclusions.map(e => [e.agent, e.reason]),
    [
      ['claude-code', 'incompatible_tools'],
      ['codex', 'incompatible_tools'],
    ],
  );

  // Read-only with `files` is preserved across agents, unless a target project default would broaden access.
  const readOnlyGuard = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['claude-code', 'codex', 'antigravity'],
      catalogs: SYNTHETIC_CATALOGS,
      usage: {
        'claude-code': freshUsage([{ minutes: 300, used: 100, resetsAt: NOW + HOUR }]),
        codex: freshUsage([{ minutes: 300, used: 20, resetsAt: NOW + HOUR }]),
        antigravity: { status: 'unsupported' },
      },
      current: { agent: 'claude-code', model: 'opus' },
      settings: {
        permission: 'deny-edits',
        toolProfile: 'files',
        targetPermissions: { codex: 'accept-edits', antigravity: 'deny-edits' },
      },
    },
    NOW,
  );
  assert.equal(readOnlyGuard.winner?.agent, 'antigravity');
  assert.ok(readOnlyGuard.winner?.reasons.includes('current_agent_exhausted'));
  assert.deepEqual(
    readOnlyGuard.exclusions.map(e => [e.agent, e.reason]),
    [
      ['claude-code', 'quota_exhausted'],
      ['codex', 'incompatible_permission'],
    ],
  );

  // Target tool profile drift also blocks switching.
  const toolDriftGuard = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['claude-code', 'codex'],
      catalogs: SYNTHETIC_CATALOGS,
      usage: {
        'claude-code': freshUsage([{ minutes: 300, used: 95, resetsAt: NOW + HOUR }]),
        codex: freshUsage([{ minutes: 300, used: 10, resetsAt: NOW + HOUR }]),
      },
      current: { agent: 'claude-code', model: 'opus' },
      settings: {
        permission: 'ask',
        toolProfile: 'core',
        targetToolProfiles: { codex: 'full' },
      },
    },
    NOW,
  );
  assert.equal(toolDriftGuard.winner?.agent, 'claude-code');
  assert.deepEqual(
    toolDriftGuard.exclusions.map(e => [e.agent, e.reason]),
    [['codex', 'incompatible_tools']],
  );
});

test('breaks ties stably by headroom then agent/model IDs and ignores response order and terminal-only agents', () => {
  // Current agent is exhausted; two other available agents tie on effort and catalog default -> more headroom wins.
  const headroom = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['gemini', 'codex', 'claude-code', 'antigravity', 'codex'],
      catalogs: {
        'claude-code': [{ value: 'c-1', label: 'C1', efforts: ['high'], isDefault: true }],
        codex: [{ value: 'x-1', label: 'X1', efforts: ['high'], isDefault: true }],
        antigravity: [{ value: 'a-1', label: 'A1', efforts: ['high'], isDefault: true }],
      },
      usage: {
        antigravity: freshUsage([{ minutes: 300, used: 100, resetsAt: NOW + HOUR }]),
        'claude-code': freshUsage([{ minutes: 300, used: 60, resetsAt: NOW + HOUR }]),
        codex: freshUsage([{ minutes: 300, used: 25, resetsAt: NOW + HOUR }]),
      },
      current: { agent: 'antigravity', model: 'a-1' },
      settings: ASK_FULL,
    },
    NOW,
  );
  assert.equal(headroom.winner?.agent, 'codex');
  assert.ok(headroom.winner?.reasons.includes('more_headroom'));
  assert.ok(headroom.winner?.reasons.includes('current_agent_exhausted'));
  assert.equal(headroom.alternative?.agent, 'claude-code');
  // Terminal-only `gemini` is never included in routes or exclusions.
  assert.equal(headroom.routes.some(r => r.agent === 'gemini'), false);
  assert.equal(headroom.exclusions.some(e => e.agent === 'gemini'), false);

  // Permuting availableAgents, catalog order, and window order produces identical results.
  const order1 = rankChatRoutes(
    {
      task: 'implementation',
      availableAgents: ['codex', 'claude-code', 'antigravity'],
      catalogs: {
        'claude-code': [
          { value: 'm-z', label: 'MZ', efforts: ['medium'] },
          { value: 'm-a', label: 'MA', efforts: ['medium'] },
        ],
        codex: [
          { value: 'k-z', label: 'KZ', efforts: ['medium'] },
          { value: 'k-a', label: 'KA', efforts: ['medium'] },
        ],
        antigravity: [{ value: 'g-1', label: 'G1', efforts: ['medium'] }],
      },
      usage: {
        'claude-code': freshUsage([
          { minutes: 300, used: 40, resetsAt: NOW + HOUR },
          { minutes: 10080, used: 40, resetsAt: NOW + DAY },
        ]),
        codex: freshUsage([
          { minutes: 10080, used: 40, resetsAt: NOW + DAY },
          { minutes: 300, used: 40, resetsAt: NOW + HOUR },
        ]),
        antigravity: freshUsage([{ minutes: 300, used: 100, resetsAt: NOW + HOUR }]),
      },
      current: { agent: 'antigravity', model: 'g-1' },
      settings: ASK_FULL,
    },
    NOW,
  );

  const order2 = rankChatRoutes(
    {
      task: 'implementation',
      availableAgents: ['antigravity', 'claude-code', 'codex'],
      catalogs: {
        'claude-code': [
          { value: 'm-a', label: 'MA', efforts: ['medium'] },
          { value: 'm-z', label: 'MZ', efforts: ['medium'] },
        ],
        codex: [
          { value: 'k-a', label: 'KA', efforts: ['medium'] },
          { value: 'k-z', label: 'KZ', efforts: ['medium'] },
        ],
        antigravity: [{ value: 'g-1', label: 'G1', efforts: ['medium'] }],
      },
      usage: {
        'claude-code': freshUsage([
          { minutes: 10080, used: 40, resetsAt: NOW + DAY },
          { minutes: 300, used: 40, resetsAt: NOW + HOUR },
        ]),
        codex: freshUsage([
          { minutes: 300, used: 40, resetsAt: NOW + HOUR },
          { minutes: 10080, used: 40, resetsAt: NOW + DAY },
        ]),
        antigravity: freshUsage([{ minutes: 300, used: 100, resetsAt: NOW + HOUR }]),
      },
      current: { agent: 'antigravity', model: 'g-1' },
      settings: ASK_FULL,
    },
    NOW,
  );

  assert.deepEqual(order1, order2);
  // Stable agent ID ('claude-code' < 'codex') and model ID ('m-a' < 'm-z') break exact ties.
  assert.equal(order1.winner?.agent, 'claude-code');
  assert.equal(order1.winner?.model, 'm-a');
  assert.equal(order1.alternative?.agent, 'codex');
  assert.equal(order1.alternative?.model, 'k-a');
});

test('evaluateAgentUsage ignores model-scoped limits such as an exhausted weekly Fable window', () => {
  const account = { minutes: 300, used: 20, resetsAt: NOW + HOUR };
  const fable = { minutes: 10080, used: 100, resetsAt: NOW + 2 * HOUR, label: 'Fable' };
  const mixed = evaluateAgentUsage(freshUsage([account, fable]), NOW);
  assert.equal(mixed.status, 'available');
  assert.equal(mixed.limitingWindow.minutes, 300);
  assert.deepEqual(mixed.exhaustedWindows, []);
  assert.equal(mixed.expiresAt <= NOW + HOUR, true);

  const onlyScoped = evaluateAgentUsage(freshUsage([fable]), NOW);
  assert.equal(onlyScoped.status, 'unknown');
});
