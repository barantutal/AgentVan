import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeChatCommand } from '@agentvan/shared';
import { claudeCommands, providerLimits } from './nativeCommands.ts';

test('native command parsing preserves ACP, normal paths and mid-message text', () => {
  for (const text of ['/goal', '/compact', '/skill:pdf']) assert.equal(nativeChatCommand('antigravity', text), undefined);
  for (const text of ['/goal/file', 'hello /compact', '/compact.txt', '/unknown']) assert.equal(nativeChatCommand('codex', text), undefined);
  assert.deepEqual(nativeChatCommand('codex', '/skill:plugin:pdf  first\nsecond'),
    { kind: 'skill', name: 'plugin:pdf', args: 'first\nsecond' });
});

test('Claude scopes skill suggestions to the active profile and omits account and terminal commands', () => {
  const raw = [{ name: 'clear', builtin: true }, { name: 'goal', builtin: true },
    { name: 'verify', builtin: true, menuDescription: 'Verify', description: 'long' },
    { name: 'team:docs', builtin: false }, { name: 'bad name' }];
  const safe = claudeCommands(raw, false);
  assert.deepEqual(safe.map(c => c.name), ['goal', 'skill:verify']);
  assert.equal(safe[1]?.description, 'Verify');
  assert.deepEqual(claudeCommands(raw, true).map(c => c.name), ['goal', 'skill:verify', 'skill:team:docs']);
});

test('usage probes expose only valid time windows and never invent missing readings', () => {
  const reset = 1900000000;
  const expected = [{ minutes: 300, resetsAt: reset * 1000, used: 37 }];
  assert.deepEqual(providerLimits('codex', { accountId: 'private', rateLimits: {
    primary: { windowDurationMins: 300, usedPercent: 37, resetsAt: reset },
    secondary: { windowDurationMins: 10080, usedPercent: 104, resetsAt: reset },
  } }), expected);
  assert.deepEqual(providerLimits('claude-code', { rate_limits: {
    five_hour: { utilization: 37, resets_at: new Date(reset * 1000).toISOString() },
  } }), expected);
  assert.deepEqual(providerLimits('claude-code', { rate_limits_available: true, rate_limits: null }), []);
});

test('Claude usage adds model-scoped weekly limits such as Fable after the account windows', () => {
  const reset = 1900000000;
  const at = new Date(reset * 1000).toISOString();
  const fable = { kind: 'weekly_scoped', group: 'weekly', percent: 24, resets_at: at, scope_key: 'fable',
    scope: { model: { id: null, display_name: ' Fable ' }, surface: null } };
  assert.deepEqual(providerLimits('claude-code', { subscription_type: 'private', rate_limits: {
    five_hour: { utilization: 26, resets_at: at },
    seven_day: { utilization: 21, resets_at: at },
    limits: [
      { kind: 'session', group: 'session', percent: 26, resets_at: at, scope: null },
      { kind: 'weekly_all', group: 'weekly', percent: 21, resets_at: at, scope: null },
      fable,
      { ...fable, scope: { model: null, surface: 'private' } },
      { ...fable, scope: { model: { display_name: 7 } } },
      { ...fable, percent: 'many' },
      { ...fable, resets_at: 'never' },
      null,
    ],
  } }), [
    { minutes: 300, used: 26, resetsAt: reset * 1000 },
    { minutes: 10080, used: 21, resetsAt: reset * 1000 },
    { minutes: 10080, used: 24, resetsAt: reset * 1000, label: 'Fable' },
  ]);
  assert.deepEqual(providerLimits('claude-code', { rate_limits: { limits: 'private' } }), []);
});
