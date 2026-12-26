import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactDismissalHolds, continuationPrompt, contextWeight, isActiveTab } from '@agentvan/shared';
import { openDb } from './db.ts';
import { Settings } from './settings.ts';

const NOW = Date.parse('2026-11-17T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const weight = (tokens: number | null, idleMin: number) =>
  contextWeight({ contextTokens: tokens, lastActivityAt: ago(idleMin), lastModelCallAt: ago(idleMin) }, NOW);

test('context weight: cache expires after one hour', () => {
  assert.equal(weight(200_000, 55).cacheExpired, false);
  assert.equal(weight(200_000, 60).cacheExpired, true);
  assert.equal(Math.round(weight(200_000, 99).idleMinutes), 99);
});

test('context weight: levels', () => {
  // Small session: nothing to say even if the cache has expired.
  assert.equal(weight(30_000, 600).level, 'none');
  assert.equal(weight(90_000, 10).level, 'none');
  // Medium-sized with an expired cache: info.
  assert.equal(weight(60_000, 120).level, 'info');
  // Heavy but cache valid: info (re-read every turn).
  assert.equal(weight(300_000, 5).level, 'info');
  // Heavy with an expired cache: warn.
  assert.equal(weight(300_000, 120).level, 'warn');
  assert.equal(weight(100_000, 60).level, 'warn');
});

test('context weight: missing data produces no warning', () => {
  assert.deepEqual(contextWeight({ contextTokens: null, lastActivityAt: null, lastModelCallAt: null }, NOW), { tokens: 0, idleMinutes: 0, cacheExpired: false, level: 'none', compact: 'none', cacheMinutesLeft: 60 });
  assert.equal(contextWeight({ contextTokens: 500_000, lastActivityAt: 'broken date', lastModelCallAt: null }, NOW).level, 'info');
});

test('context weight: cache ages from the last model call, not the last activity', () => {
  // Session last called the model two hours ago and was closed a minute ago: cache expired.
  const closedJustNow = contextWeight({ contextTokens: 300_000, lastActivityAt: ago(1), lastModelCallAt: ago(120) }, NOW);
  assert.equal(closedJustNow.cacheExpired, true);
  assert.equal(closedJustNow.level, 'warn');
  // Older records without a model call time fall back to the last activity.
  assert.equal(contextWeight({ contextTokens: 300_000, lastActivityAt: ago(120), lastModelCallAt: null }, NOW).level, 'warn');
});

test('compact suggestion: only while the cache is valid', () => {
  assert.equal(weight(140_000, 5).compact, 'none');
  assert.equal(weight(150_000, 5).compact, 'now');
  // Heavy and cache about to expire: the threshold drops to 100,000.
  assert.equal(weight(90_000, 45).compact, 'none');
  assert.equal(weight(100_000, 39).compact, 'none');
  assert.equal(weight(100_000, 40).compact, 'closing');
  assert.equal(weight(300_000, 45).compact, 'closing');
  assert.equal(weight(300_000, 45.5).cacheMinutesLeft, 15);
  // Once the cache expires compacting is expensive; the suggestion becomes summarize-and-start-new.
  assert.equal(weight(300_000, 60).compact, 'none');
  assert.equal(weight(300_000, 60).cacheMinutesLeft, 0);
});

test('compact suggestion: once dismissed, stays hidden until context grows by 50,000', () => {
  assert.equal(compactDismissalHolds(undefined, 160_000), false);
  assert.equal(compactDismissalHolds(160_000, 160_000), true);
  assert.equal(compactDismissalHolds(160_000, 209_000), true);
  assert.equal(compactDismissalHolds(160_000, 210_000), false);
  // Small fluctuations keep the dismissal; after compaction it is void.
  assert.equal(compactDismissalHolds(160_000, 155_000), true);
  assert.equal(compactDismissalHolds(160_000, 20_000), false);
});

test('continuation prompt: filled sections are written, empty ones skipped', () => {
  const prompt = continuationPrompt({
    title: 'Hook experiments',
    goal: 'Verify hook behaviour.',
    done: ['Ran eight experiments'],
    decisions: [],
    open: ['Plan approval not tested', 'Rejection event not tested'],
    files: ['docs/01.md', 'apps/daemon/src/main.ts'],
  });
  assert.ok(prompt.startsWith("I'm continuing work from an earlier session."));
  assert.ok(prompt.includes('Topic: Hook experiments\n\nGoal: Verify hook behaviour.\n\nDone:\n- Ran eight experiments\n\nOpen items:\n- Plan approval not tested\n- Rejection event not tested'));
  assert.ok(!prompt.includes('Decisions'));
  assert.ok(prompt.includes('Relevant files: docs/01.md, apps/daemon/src/main.ts'));
  assert.ok(prompt.endsWith('First look at the open items and briefly tell me where we should pick up.'));

  const bare = continuationPrompt({ title: 'Small task', goal: '', done: [], decisions: [], open: [], files: [] });
  assert.ok(!bare.includes('Goal') && !bare.includes('Relevant files'));
  assert.ok(bare.endsWith("No open work was recorded; I'll tell you what I want to do."));
});

test('isActiveTab: working sessions are always active; finished ones depend on recency window', () => {
  // Currently working or starting: always included, even when old or window is 0.
  assert.equal(isActiveTab({ status: 'working', lastActivityAt: ago(120) }, 15, NOW), true);
  assert.equal(isActiveTab({ status: 'starting', lastActivityAt: ago(120) }, 0, NOW), true);

  // Finished / waiting / attention / ended within the window: included.
  assert.equal(isActiveTab({ status: 'waiting', lastActivityAt: ago(5) }, 15, NOW), true);
  assert.equal(isActiveTab({ status: 'waiting', lastActivityAt: ago(15) }, 15, NOW), true);
  assert.equal(isActiveTab({ status: 'ended', lastActivityAt: ago(10) }, 15, NOW), true);
  assert.equal(isActiveTab({ status: 'needs_permission', lastActivityAt: ago(10) }, 15, NOW), true);

  // Older than the window: excluded.
  assert.equal(isActiveTab({ status: 'waiting', lastActivityAt: ago(15.1) }, 15, NOW), false);
  assert.equal(isActiveTab({ status: 'ended', lastActivityAt: ago(60) }, 15, NOW), false);

  // Window of 0 disables recency fallback.
  assert.equal(isActiveTab({ status: 'waiting', lastActivityAt: ago(0) }, 0, NOW), false);

  // Terminal with no session yet falls back to terminalCreatedAt.
  assert.equal(isActiveTab(null, 15, NOW, ago(3)), true);
  assert.equal(isActiveTab(null, 15, NOW, ago(20)), false);
  assert.equal(isActiveTab(null, 0, NOW, ago(1)), false);
  assert.equal(isActiveTab(null, 15, NOW, null), false);
});

test('settings: activeTabWindowMinutes defaults to 15 and validates bounds', () => {
  const db = openDb(':memory:');
  const settings = new Settings(db);
  assert.equal(settings.get().activeTabWindowMinutes, 15);

  assert.equal(settings.update({ activeTabWindowMinutes: 30 }).activeTabWindowMinutes, 30);
  assert.equal(settings.get().activeTabWindowMinutes, 30);

  assert.equal(settings.update({ activeTabWindowMinutes: 0 }).activeTabWindowMinutes, 0);
  assert.equal(settings.update({ activeTabWindowMinutes: 1440 }).activeTabWindowMinutes, 1440);

  assert.throws(() => settings.update({ activeTabWindowMinutes: -1 }));
  assert.throws(() => settings.update({ activeTabWindowMinutes: 1441 }));
  assert.throws(() => settings.update({ activeTabWindowMinutes: 12.5 }));
  assert.throws(() => settings.update({ activeTabWindowMinutes: '15' }));
  db.close();
});

test('settings: launcher defaults are stored and validated', () => {
  const db = openDb(':memory:');
  const settings = new Settings(db);
  const initial = settings.get();
  assert.equal(initial.launchSurface, 'chat');
  assert.equal(initial.launchAgent, 'claude-code');
  assert.equal(initial.launchModel, '');
  assert.equal(initial.launchEffort, '');
  assert.equal(initial.launchPermissionMode, '');
  assert.equal(initial.launchProfile, 'lean');
  assert.equal(initial.launchCodexDisplayMode, 'fullscreen');

  const next = settings.update({
    launchSurface: 'terminal',
    launchAgent: 'codex',
    launchModel: 'sonnet',
    launchEffort: 'max',
    launchPermissionMode: 'acceptEdits',
    launchProfile: 'full',
    launchCodexDisplayMode: 'inline',
  });
  assert.equal(new Settings(db).get().launchSurface, 'terminal');
  assert.throws(() => settings.update({ launchSurface: 'auto' }));
  assert.equal(settings.update({ launchSurface: 'chat' }).launchAgent, 'codex');
  assert.equal(next.launchAgent, 'codex');
  assert.equal(next.launchModel, 'sonnet');
  assert.equal(next.launchEffort, 'max');
  assert.equal(next.launchPermissionMode, 'acceptEdits');
  assert.equal(next.launchProfile, 'full');
  assert.equal(next.launchCodexDisplayMode, 'inline');

  assert.throws(() => settings.update({ launchAgent: 'shell' }));
  assert.throws(() => settings.update({ launchProfile: 'custom' }));
  assert.throws(() => settings.update({ launchModel: 'gpt-5' }));
  assert.throws(() => settings.update({ launchPermissionMode: 'yolo' }));
  assert.equal(settings.get().launchProfile, 'full');
  db.close();
});

test('settings: memoryRequireApproval and memoryApprovalMode stay in sync and validate', () => {
  const db = openDb(':memory:');
  const settings = new Settings(db);
  assert.equal(settings.get().memoryRequireApproval, true);
  assert.equal(settings.get().memoryApprovalMode, 'always');

  assert.equal(settings.update({ memoryRequireApproval: false }).memoryRequireApproval, false);
  assert.equal(settings.get().memoryRequireApproval, false);
  assert.equal(settings.get().memoryApprovalMode, 'auto');

  assert.equal(settings.update({ memoryRequireApproval: true }).memoryRequireApproval, true);
  assert.equal(settings.get().memoryRequireApproval, true);
  assert.equal(settings.get().memoryApprovalMode, 'always');

  assert.equal(settings.update({ memoryApprovalMode: 'confident' }).memoryApprovalMode, 'confident');
  assert.equal(new Settings(db).get().memoryApprovalMode, 'confident');
  assert.equal(new Settings(db).get().memoryRequireApproval, true);

  assert.equal(settings.update({ memoryApprovalMode: 'auto' }).memoryRequireApproval, false);
  assert.throws(() => settings.update({ memoryRequireApproval: 'no' }));
  assert.throws(() => settings.update({ memoryApprovalMode: 'sometimes' }));
  db.close();
});

test('settings: legacy automation flags are ignored', () => {
  const db = openDb(':memory:');
  const write = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
  write.run('setting:summary_auto', '1');
  write.run('setting:memory_auto_extract', '1');
  write.run('setting:summary_idle_minutes', '15');
  const settings = new Settings(db, {}, '/tmp').get();
  assert.ok(!('summaryAuto' in settings));
  assert.ok(!('memoryAutoExtract' in settings));
  assert.ok(!('summaryIdleMinutes' in settings));
  db.close();
});

test('settings: summary settings respect defaults, persist, and validate', () => {
  const db = openDb(':memory:');
  const settings = new Settings(db, {}, '/tmp', {
    summaryModel: 'sonnet',
  });

  const initial = settings.get();
  assert.equal(initial.summaryProvider, 'auto');
  assert.equal(initial.summaryModel, 'sonnet');

  const updated = settings.update({
    summaryProvider: 'codex',
    summaryModel: 'gpt-5-codex',
  });
  assert.equal(updated.summaryProvider, 'codex');
  assert.equal(updated.summaryModel, 'gpt-5-codex');

  assert.throws(() => settings.update({ summaryProvider: 'invalid-cli' }));
  assert.throws(() => settings.update({ summaryModel: 'bad\nmodel' }));
  db.close();
});

test('settings: global chat permission and tool defaults persist, merge, and validate', () => {
  const db = openDb(':memory:');
  const settings = new Settings(db);
  assert.deepEqual(settings.get().chatDefaults, {
    'claude-code': { mode: 'ask', toolProfile: 'full' },
    codex: { mode: 'supervised', toolProfile: 'full' },
    antigravity: { mode: 'supervised', toolProfile: 'full' },
  });

  const updated = settings.update({
    chatDefaults: {
      'claude-code': { mode: 'auto', toolProfile: 'full' },
      codex: { mode: 'accept-edits', toolProfile: 'core' },
    },
  });
  assert.deepEqual(updated.chatDefaults, {
    'claude-code': { mode: 'auto', toolProfile: 'full' },
    codex: { mode: 'accept-edits', toolProfile: 'core' },
    antigravity: { mode: 'supervised', toolProfile: 'full' },
  });

  // Partial update preserves untouched fields and persists across instances
  const partial = settings.update({
    chatDefaults: {
      'claude-code': { toolProfile: 'lean' },
      antigravity: { mode: 'deny-edits', toolProfile: 'files' },
    },
  });
  assert.deepEqual(partial.chatDefaults, {
    'claude-code': { mode: 'auto', toolProfile: 'lean' },
    codex: { mode: 'accept-edits', toolProfile: 'core' },
    antigravity: { mode: 'deny-edits', toolProfile: 'files' },
  });
  assert.deepEqual(new Settings(db).get().chatDefaults, partial.chatDefaults);

  // Validation rejects invalid modes, agents, profiles, and unknown keys without mutating saved state
  assert.throws(() => settings.update({ chatDefaults: 'auto' as never }));
  assert.throws(() => settings.update({ chatDefaults: [] as never }));
  assert.throws(() => settings.update({ chatDefaults: { gemini: { mode: 'deny-edits' } } as never }));
  assert.throws(() => settings.update({ chatDefaults: { 'claude-code': { mode: 'supervised' } } as never }));
  assert.throws(() => settings.update({ chatDefaults: { 'claude-code': { mode: 'full' } } as never }));
  assert.throws(() => settings.update({ chatDefaults: { codex: { mode: 'plan' } } as never }));
  assert.throws(() => settings.update({ chatDefaults: { codex: { mode: 'full' } } as never }));
  assert.throws(() => settings.update({ chatDefaults: { antigravity: { mode: 'plan' } } as never }));
  assert.throws(() => settings.update({ chatDefaults: { 'claude-code': { toolProfile: 'custom' } } as never }));
  assert.throws(() => settings.update({ chatDefaults: { 'claude-code': { mode: 'plan', extra: true } } as never }));
  assert.deepEqual(settings.get().chatDefaults, partial.chatDefaults);
  db.close();
});
