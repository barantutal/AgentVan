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
