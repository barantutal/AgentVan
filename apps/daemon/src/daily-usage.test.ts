import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptySummary } from './adapters/types.ts';
import { foldLine as claude } from './adapters/claude-code/transcript.ts';
import { foldLine as codex } from './adapters/codex/index.ts';
import { foldLine as antigravity } from './adapters/antigravity/index.ts';
import { foldMessage as gemini } from './adapters/gemini/index.ts';
import { addUsage } from './daily-usage.ts';

const midnight = new Date(2026, 11, 24).getTime();
const yesterday = new Date(midnight - 1000).toISOString();
const today = new Date(midnight + 1000).toISOString();

test('Claude counts split messages once, includes cache and output, and only adds today’s cost delta', () => {
  const s = emptySummary();
  const message = (timestamp: string, id: string) => JSON.stringify({ type: 'assistant', timestamp,
    message: { id, usage: { input_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 4 } } });
  claude(s, message(yesterday, 'a'));
  claude(s, '{"type":"cost-state","totalCostUSD":2}');
  claude(s, message(today, 'b'));
  claude(s, message(today, 'b'));
  claude(s, '{"type":"cost-state","totalCostUSD":2.25}');
  claude(s, '{"type":"cost-state","totalCostUSD":2.25}');
  assert.deepEqual(s.dailyUsage, { midnight, tokens: 10, costUsd: 0.25 });
  assert.equal(s.costUsd, 2.25);
});

test('Codex cumulative readings survive index restarts and repeated events', () => {
  const s = emptySummary();
  const event = (timestamp: string, total_tokens: number) => JSON.stringify({ type: 'event_msg', timestamp,
    payload: { type: 'token_count', info: { total_token_usage: { total_tokens } } } });
  codex(s, event(yesterday, 1000));
  const resumed = JSON.parse(JSON.stringify(s));
  for (const total of [1000, 1100, 1100, 1123]) codex(resumed, event(today, total));
  assert.deepEqual(resumed.dailyUsage, { midnight, tokens: 123 });
});

test('Gemini and Antigravity totals do not turn missing prices into zero', () => {
  const s = emptySummary();
  gemini(s, { type: 'gemini', timestamp: today, tokens: { total: 120, input: 90, output: 30 } });
  assert.deepEqual(s.dailyUsage, { midnight, tokens: 120 });
  const other = emptySummary();
  antigravity(other, JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: today,
    input_tokens: 100, cache_read_tokens: 20, output_tokens: 30 }));
  addUsage(other, yesterday, 500, 50);
  addUsage(other, today, -1, NaN);
  assert.deepEqual(other.dailyUsage, { midnight, tokens: 150 });
});
