import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectChatSubagents,
  formatSubagentDuration,
  formatSubagentTokens,
  subagentSummaryLabel,
  visibleBarSubagents,
} from '../src/chatSubagents.ts';

const sub = (id, overrides = {}) => ({
  id,
  role: 'general-purpose',
  status: 'running',
  startedAt: '2026-12-23T12:00:00.000Z',
  ...overrides,
});

test('collectChatSubagents preserves order and keeps the latest state per subagent ID', () => {
  const turns = [
    { id: 't1', items: [], subagents: [sub('s1', { activity: 'Reading A.ts' }), sub('s2', { status: 'completed' })] },
    { id: 't2', items: [], subagents: [sub('s1', { status: 'completed', tokens: 12000 }), sub('s3')] },
  ];
  const collected = collectChatSubagents(turns);
  assert.deepEqual(collected.map(s => s.id), ['s1', 's2', 's3']);
  assert.equal(collected[0].status, 'completed');
  assert.equal(collected[0].tokens, 12000);
});

test('visibleBarSubagents hides finished tasks unless currently selected', () => {
  const list = [
    sub('s1', { status: 'completed' }),
    sub('s2', { status: 'running' }),
    sub('s3', { status: 'failed' }),
  ];
  assert.deepEqual(visibleBarSubagents(list, null).map(s => s.id), ['s2']);
  assert.deepEqual(visibleBarSubagents(list, 's1').map(s => s.id), ['s1', 's2']);
  assert.deepEqual(visibleBarSubagents([sub('s1', { status: 'completed' })], null), []);
});

test('formatSubagentDuration formats seconds, minutes and hours', () => {
  const start = '2026-12-23T12:00:00.000Z';
  assert.equal(formatSubagentDuration(start, undefined, Date.parse(start) + 42_000), '42s');
  assert.equal(formatSubagentDuration(start, '2026-12-23T12:08:31.000Z'), '8m 31s');
  assert.equal(formatSubagentDuration(start, '2026-12-23T13:05:09.000Z'), '1h 05m');
});

test('formatSubagentTokens formats raw, k and M token counts', () => {
  assert.equal(formatSubagentTokens(undefined), '');
  assert.equal(formatSubagentTokens(0), '');
  assert.equal(formatSubagentTokens(850), '850 tokens');
  assert.equal(formatSubagentTokens(263000), '263.0k tokens');
  assert.equal(formatSubagentTokens(1250000), '1.3M tokens');
});

test('subagentSummaryLabel distinguishes running background tasks from viewing a finished subagent', () => {
  assert.equal(subagentSummaryLabel([sub('s1')]), '1 background task');
  assert.equal(subagentSummaryLabel([sub('s1'), sub('s2'), sub('s3', { status: 'completed' })]), '2 background tasks');
  assert.equal(subagentSummaryLabel([sub('s1', { status: 'completed' })]), 'Viewing finished subagent');
});
