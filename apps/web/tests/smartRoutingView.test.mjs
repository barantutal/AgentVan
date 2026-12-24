import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyChatTask, rankChatRoutes } from '../src/smartRouting.ts';
import {
  buildSmartRoutingViewModel,
  computeSmartRouteApplyTransition,
  formatApplyFailure,
  formatWindowDuration,
  isPermissionMorePermissive,
  projectPermissionKey,
} from '../src/smartRoutingView.ts';
import { createSmartRoutingController } from '../src/useSmartRouting.ts';

const NOW = Date.parse('2026-12-24T12:00:00Z');
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const fixedFormatTime = ts => (ts === NOW + 3.5 * HOUR ? '15:30' : ts === NOW + 5 * HOUR ? '17:00' : 'Mon 09:00');

const CATALOGS = {
  'claude-code': [
    { value: 'opus', label: 'Model B', efforts: ['low', 'medium', 'high'], isDefault: true },
    { value: 'sonnet', label: 'Model S', efforts: ['low', 'medium'] },
  ],
  codex: [
    { value: 'codex-a', label: 'Model A', efforts: ['medium', 'high'], isDefault: true, fast: true },
    { value: 'codex-b', label: 'Model B-Lite', efforts: ['low', 'medium'] },
  ],
  antigravity: [
    { value: 'agy-a', label: 'Agy A', efforts: ['low', 'medium', 'high'], isDefault: true },
  ],
};

function fresh(windows) {
  return { status: 'ok', receivedAt: NOW - 5_000, windows };
}

test('view model formats the opening scenario, reversed readings, and all-unknown uncertainty cleanly', () => {
  const prompt = 'Find the root cause of the intermittent test failure';
  const classification = classifyChatTask(prompt);

  const openingResult = rankChatRoutes(
    {
      task: classification.task,
      availableAgents: ['claude-code', 'codex', 'antigravity'],
      catalogs: CATALOGS,
      usage: {
        'claude-code': fresh([{ minutes: 300, used: 96, resetsAt: NOW + 3.5 * HOUR }]),
        codex: fresh([
          { minutes: 300, used: 35, resetsAt: NOW + 2 * HOUR },
          { minutes: 10080, used: 62, resetsAt: NOW + 4 * DAY },
        ]),
        antigravity: { status: 'unsupported' },
      },
      current: { agent: 'claude-code', model: 'opus', effort: '' },
      settings: { permission: 'ask', toolProfile: 'full' },
    },
    NOW,
  );

  const openingVm = buildSmartRoutingViewModel(
    {
      status: 'ready',
      revision: 1,
      contextKey: 'k1',
      classification,
      task: classification.task,
      taskOverridden: false,
      result: openingResult,
      timedOut: false,
      partial: false,
      missingModels: [],
      missingUsage: [],
      evaluatedAt: NOW,
    },
    { now: NOW, formatTime: fixedFormatTime },
  );

  assert.equal(openingVm.visible, true);
  assert.equal(openingVm.showApply, true);
  assert.equal(openingVm.keepsCurrentSelection, false);
  assert.equal(openingVm.heading, 'Codex · Model A · High');
  assert.equal(
    openingVm.rationale,
    'Investigation · This model offers high reasoning effort. The tightest reported limit is weekly, with 38% remaining.',
  );
  assert.equal(openingVm.alternativeText, 'Claude Code · Model B · High · 4% remaining until 15:30.');

  // When the current choice wins, show rationale and alternative without requiring reapply.
  const reversedResult = rankChatRoutes(
    {
      task: classification.task,
      availableAgents: ['claude-code', 'codex', 'antigravity'],
      catalogs: CATALOGS,
      usage: {
        'claude-code': fresh([
          { minutes: 300, used: 35, resetsAt: NOW + 2 * HOUR },
          { minutes: 10080, used: 62, resetsAt: NOW + 4 * DAY },
        ]),
        codex: fresh([{ minutes: 300, used: 96, resetsAt: NOW + 3.5 * HOUR }]),
        antigravity: { status: 'unsupported' },
      },
      current: { agent: 'claude-code', model: 'opus', effort: 'high' },
      settings: { permission: 'ask', toolProfile: 'full' },
    },
    NOW,
  );

  const reversedVm = buildSmartRoutingViewModel(
    {
      status: 'ready',
      revision: 2,
      contextKey: 'k2',
      classification,
      task: classification.task,
      taskOverridden: false,
      result: reversedResult,
      timedOut: false,
      partial: false,
      missingModels: [],
      missingUsage: [],
      evaluatedAt: NOW,
    },
    { now: NOW, formatTime: fixedFormatTime },
  );

  assert.equal(reversedVm.heading, 'Claude Code · Model B · High');
  assert.equal(reversedVm.keepsCurrentSelection, true);
  assert.equal(reversedVm.showApply, false);
  assert.equal(reversedVm.alternativeText, 'Codex · Model A · High · 4% remaining until 15:30.');

  // All usage unknown makes uncertainty explicit and offers Refresh.
  const unknownResult = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['claude-code', 'codex'],
      catalogs: CATALOGS,
      usage: {
        'claude-code': { status: 'failed' },
        codex: { status: 'timed-out' },
      },
      current: { agent: 'claude-code', model: 'opus', effort: 'high' },
      settings: { permission: 'ask', toolProfile: 'full' },
    },
    NOW,
  );

  const unknownVm = buildSmartRoutingViewModel(
    {
      status: 'ready',
      revision: 3,
      contextKey: 'k3',
      classification,
      task: 'investigation',
      taskOverridden: false,
      result: unknownResult,
      timedOut: true,
      partial: true,
      missingModels: [],
      missingUsage: ['claude-code', 'codex'],
      evaluatedAt: NOW,
    },
    { now: NOW, formatTime: fixedFormatTime },
  );

  assert.ok(unknownVm.rationale?.includes('Usage limits could not be checked'));
  assert.equal(unknownVm.rationale?.includes('0%'), false);
  assert.equal(unknownVm.showRefresh, true);
  assert.ok(unknownVm.notice?.includes('Showing partial results after 3s'));
  assert.ok(unknownVm.notice?.includes('Claude Code'));
  assert.ok(unknownVm.notice?.includes('Codex'));
});

test('view model handles expired previews and all-agents-exhausted exclusions with earliest reset time', () => {
  const exhaustedResult = rankChatRoutes(
    {
      task: 'investigation',
      availableAgents: ['claude-code', 'codex'],
      catalogs: CATALOGS,
      usage: {
        'claude-code': fresh([{ minutes: 300, used: 100, resetsAt: NOW + 3.5 * HOUR }]),
        codex: fresh([{ minutes: 300, used: 100, resetsAt: NOW + 5 * HOUR }]),
      },
      current: { agent: 'claude-code', model: 'opus' },
      settings: { permission: 'ask', toolProfile: 'full' },
    },
    NOW,
  );

  const exhaustedVm = buildSmartRoutingViewModel(
    {
      status: 'ready',
      revision: 4,
      contextKey: 'k4',
      classification: null,
      task: 'investigation',
      taskOverridden: false,
      result: exhaustedResult,
      timedOut: false,
      partial: false,
      missingModels: [],
      missingUsage: [],
      evaluatedAt: NOW,
    },
    { now: NOW, formatTime: fixedFormatTime },
  );

  assert.equal(exhaustedVm.heading, 'No eligible agent right now');
  assert.equal(exhaustedVm.showApply, false);
  assert.equal(exhaustedVm.showRefresh, true);
  assert.deepEqual(exhaustedVm.exclusions, [
    'Claude Code: 5-hour limit reached until 15:30.',
    'Codex: 5-hour limit reached until 17:00.',
  ]);
  assert.equal(exhaustedVm.retryHint, 'Earliest reset: 15:30. Refresh after reset to check availability.');

  // Expired previews disable Apply and ask the user to Refresh.
  const expiredVm = buildSmartRoutingViewModel(
    {
      status: 'expired',
      revision: 5,
      contextKey: 'k5',
      classification: null,
      task: 'investigation',
      taskOverridden: false,
      result: rankChatRoutes(
        {
          task: 'investigation',
          availableAgents: ['codex'],
          catalogs: CATALOGS,
          current: { agent: 'claude-code', model: 'opus' },
          settings: { permission: 'ask', toolProfile: 'full' },
        },
        NOW,
      ),
      timedOut: false,
      partial: false,
      missingModels: [],
      missingUsage: [],
      evaluatedAt: NOW,
    },
    { now: NOW, formatTime: fixedFormatTime },
  );

  assert.equal(expiredVm.expired, true);
  assert.equal(expiredVm.showApply, false);
  assert.equal(expiredVm.showRefresh, true);
  assert.ok(expiredVm.notice?.includes('expired'));
  assert.equal(formatWindowDuration(300), '5-hour');
  assert.equal(formatWindowDuration(10080), 'weekly');
  assert.equal(formatWindowDuration(1440), 'daily');
});

test('computeSmartRouteApplyTransition preserves read-only, permissions, tools and draft text without creating a chat', async () => {
  const cwd = '/Users/dev/my-app';
  const draftText = 'Find the root cause of the intermittent test failure';
  let chatCreateCalled = false;

  const controller = createSmartRoutingController(
    {
      eligible: true,
      draftText,
      cwd,
      availableAgents: ['claude-code', 'codex'],
      current: { agent: 'claude-code', model: 'opus', effort: '' },
      settings: { permission: 'deny-edits', toolProfile: 'files' },
    },
    {
      now: () => NOW,
      fetchModels: async agent => CATALOGS[agent] ?? [],
      fetchLimits: async agent => ({
        windows:
          agent === 'claude-code'
            ? [{ minutes: 300, used: 96, resetsAt: NOW + 3.5 * HOUR }]
            : [{ minutes: 300, used: 20, resetsAt: NOW + 2 * HOUR }],
      }),
    },
  );

  const ready = await controller.suggest();
  assert.equal(ready.status, 'ready');
  assert.ok(ready.result?.winner);

  const verified = controller.verifyApply(ready.result.winner, ready.revision);
  assert.equal(verified.ok, true);
  assert.equal(chatCreateCalled, false);

  // Cross-agent switch pins permission & tools to the target agent's project key so read-only
  // is preserved and Codex's default (`supervised`) or a permissive project default (`auto`) cannot load.
  const crossAgent = computeSmartRouteApplyTransition('claude-code', verified.selection, cwd);
  assert.equal(crossAgent.switchedAgent, true);
  assert.equal(crossAgent.agent, 'codex');
  assert.deepEqual(crossAgent.choice, { model: 'codex-a', effort: 'high', fast: false });
  assert.deepEqual(crossAgent.mode, {
    key: projectPermissionKey(cwd, 'codex'),
    value: 'deny-edits',
  });
  assert.deepEqual(crossAgent.tools, {
    key: projectPermissionKey(cwd, 'codex'),
    value: 'files',
  });

  // Same-agent transition updates only the model/effort/fast choice and leaves mode/tools untouched.
  const sameAgent = computeSmartRouteApplyTransition('codex', verified.selection, cwd);
  assert.equal(sameAgent.switchedAgent, false);
  assert.equal(sameAgent.mode, undefined);
  assert.equal(sameAgent.tools, undefined);
  assert.deepEqual(sameAgent.choice, { model: 'codex-a', effort: 'high', fast: false });

  // Permission restrictiveness helper and apply failure copy.
  assert.equal(isPermissionMorePermissive('auto', 'ask'), true);
  assert.equal(isPermissionMorePermissive('supervised', 'deny-edits'), true);
  assert.equal(isPermissionMorePermissive('ask', 'ask'), false);
  assert.equal(isPermissionMorePermissive('deny-edits', 'ask'), false);
  assert.ok(formatApplyFailure('expired').includes('draft was kept'));
  assert.ok(formatApplyFailure('preferences_unavailable').includes('draft was kept'));

  controller.dispose();
});
