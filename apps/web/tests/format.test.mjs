import test from 'node:test';
import assert from 'node:assert/strict';
import { chatCostUsd, formatContext, formatCost } from '../src/format.ts';

test('chatCostUsd prefers transcript cost-state, falls back to accumulated chat cost, and returns null when absent', () => {
  assert.equal(chatCostUsd({ costUsd: 0.42 }, { costUsd: null }), 0.42);
  assert.equal(chatCostUsd({ costUsd: 0.42 }, undefined), 0.42);
  assert.equal(chatCostUsd({ costUsd: 0.42 }, { costUsd: 1.75 }), 1.75);
  assert.equal(chatCostUsd({ costUsd: 0 }, { costUsd: null }), 0);
  assert.equal(chatCostUsd({}, { costUsd: null }), null);
  assert.equal(chatCostUsd(undefined, undefined), null);
});

test('formatContext and formatCost format context pills and cost labels consistently', () => {
  assert.equal(formatContext({ contextTokens: 190_400, contextEstimated: false }), '190k');
  assert.equal(formatContext({ contextTokens: 64_200, contextEstimated: true }), '≈ 64k');
  assert.equal(formatCost(106.75), '$106.75');
  assert.equal(formatCost(0.004), '<$0.01');
  assert.equal(formatCost(null), '');
});
