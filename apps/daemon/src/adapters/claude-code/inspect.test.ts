import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { ContextReport } from '@agentvan/shared';
import { inspectTranscript } from './inspect.ts';

// Record formats match those in real transcripts (docs/08-context-inspector.md, section 1).

const T = (minute: number) => `2026-11-17T${String(9 + Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}:00.000Z`;
const x = (n: number) => 'x'.repeat(n);

const shape = (tools: object[]) => ({ type: 'api-request-shape', shape: { system: [{ type: 'text', text: x(1000) }], tools } });
const tool = (name: string, size: number, extra: object = {}) => ({ name, description: x(size), input_schema: {}, ...extra });
const attachment = (type: string, rendered: number, extra: object = {}) => ({
  type: 'attachment',
  timestamp: T(0),
  attachment: { type, ...extra },
  rendered: rendered ? [{ content: x(rendered) }] : null,
});
const user = (text: string, minute: number, extra: object = {}) => ({ type: 'user', timestamp: T(minute), message: { role: 'user', content: text }, ...extra });
const call = (id: string, minute: number, usage: { read?: number; write?: number; fresh?: number }, content: object[] = []) => ({
  type: 'assistant',
  timestamp: T(minute),
  message: {
    id,
    model: 'claude-fable-5-2',
    content,
    usage: { input_tokens: usage.fresh ?? 0, cache_read_input_tokens: usage.read ?? 0, cache_creation_input_tokens: usage.write ?? 0, output_tokens: 50 },
  },
});
const toolResult = (id: string, content: unknown, minute: number) => ({
  type: 'user',
  timestamp: T(minute),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
});

async function inspect(records: object[]): Promise<ContextReport> {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-inspect-')), 't.jsonl');
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n'));
  return inspectTranscript('s1', file);
}

const item = (section: ContextReport['current'], key: string) => section.items.find((i) => i.key === key);

const STARTUP = [
  shape([tool('Bash', 3000), tool('Artifact', 30_000), tool('mcp__slack__send', 2000), tool('mcp__gmail__search', 9000, { defer_loading: true })]),
  attachment('skill_listing', 20_000),
  attachment('deferred_tools_delta', 12_000),
  attachment('mcp_instructions_delta', 8000),
  attachment('nested_memory', 4000, { displayPath: 'memory/MEMORY.md' }),
  attachment('hook_success', 1000, { hookEvent: 'SessionStart', hookName: 'postman' }),
  attachment('credential_org', 0),
  user('my prompt', 0),
];

test('startup load: categories, deferred definitions not counted, token estimate', async () => {
  const r = await inspect([...STARTUP, call('m1', 1, { write: 30_000 })]);
  assert.equal(r.startup.tokens, 30_000);
  assert.deepEqual(
    r.startup.items.map((i) => [i.key, i.chars]),
    [
      ['tools', 33_016], // Bash 3000+2+4, Artifact 30000+2+8 (description + empty schema + name); no deferred tool
      ['skills', 20_000],
      ['deferred_tools', 12_000],
      ['mcp_instructions', 8000],
      ['instructions', 4000],
      ['mcp_tools', 2018],
      ['hooks', 1000],
      ['system', 1000],
      ['user', 9],
    ],
  );
  assert.deepEqual(item(r.startup, 'tools')?.detail?.map((d) => d.label), ['Artifact', 'Bash']);
  assert.deepEqual(item(r.startup, 'instructions')?.detail, [{ label: 'memory/MEMORY.md', chars: 4000, tokens: 1481 }]);
  // Estimates are scaled to the real call; their sum should be close to that call's tokens.
  const estimated = r.startup.items.reduce((sum, i) => sum + (i.tokens ?? 0), 0);
  assert.ok(Math.abs(estimated - 30_000) < 10, `estimate total ${estimated}`);
  assert.equal(r.model, 'claude-fable-5-2');
});

test('lean profile note: share of large tools and MCP load', async () => {
  const r = await inspect([...STARTUP, call('m1', 1, { write: 30_000 })]);
  // Artifact 30,010 + deferred names 12,000 + MCP instructions 8,000 + MCP tools 2,018 = 52,028 / 81,043
  assert.ok(r.notes[0]?.startsWith('MCP servers and large helper tools make up 64% of the startup load (about 19,300 tokens): Artifact.'), r.notes[0]);
  assert.ok(r.notes.some((n) => n.startsWith('The skill list takes up')));
});

test('conversation: tool calls and results are grouped by tool, largest item is found', async () => {
  const r = await inspect([
    ...STARTUP,
    call('m1', 1, { write: 30_000 }, [
      { type: 'text', text: x(500) },
      { type: 'thinking', thinking: '', signature: x(4000) },
      { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/proj/src/big.ts' } },
      { type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'npm test' } },
    ]),
    toolResult('tu1', x(40_000), 2),
    toolResult('tu2', [{ type: 'text', text: x(3000) }, { type: 'image', source: {} }], 2),
    call('m2', 3, { read: 30_000, write: 20_000 }),
  ]);
  const results = item(r.current, 'tool_results');
  assert.equal(results?.chars, 43_000);
  assert.deepEqual(results?.detail?.map((d) => [d.label, d.chars]), [['Read', 40_000], ['Bash', 3000]]);
  assert.equal(item(r.current, 'thinking')?.chars, 4000);
  assert.equal(item(r.current, 'assistant')?.chars, 500);
  assert.equal(item(r.current, 'images')?.chars, 1);
  assert.equal(r.largest[0]?.label, 'Read result: big.ts');
  assert.equal(r.largest[0]?.chars, 40_000);
  assert.ok(r.notes.includes('Largest single item: Read result: big.ts (about 15,600 tokens).'), r.notes.join(' | '));
  assert.ok(r.notes.some((n) => n.startsWith('The context holds 1 image.')));
});

test('model calls: parts of the same message count once, synthetic messages are not counted', async () => {
  const r = await inspect([
    ...STARTUP,
    call('m1', 1, { write: 30_000 }, [{ type: 'text', text: 'a' }]),
    call('m1', 1, { write: 30_000 }, [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }]),
    { type: 'assistant', timestamp: T(2), message: { id: 'syn', model: '<synthetic>', content: [], usage: { input_tokens: 9 } } },
    call('m2', 3, { read: 30_000, write: 500 }),
  ]);
  assert.equal(r.totalCalls, 2);
  assert.deepEqual(r.calls.map((c) => [c.input, c.cold]), [[30_000, false], [30_500, false]]);
  assert.equal(r.current.tokens, 30_500);
});

test('cold calls: long idle, compaction and other causes are told apart', async () => {
  const r = await inspect([
    ...STARTUP,
    call('m1', 1, { write: 30_000 }),
    call('m2', 2, { read: 30_000, write: 1000 }), // warm
    call('m3', 130, { read: 0, write: 32_000 }), // two hours later: cache expired
    call('m4', 131, { read: 0, write: 33_000 }), // cold again right after: another cause
    { type: 'system', subtype: 'compact_boundary', timestamp: T(132), compactMetadata: { trigger: 'manual', preTokens: 33_000, postTokens: 21_000 } },
    user('summary text', 132, { isCompactSummary: true }),
    call('m5', 133, { read: 0, write: 21_000 }),
    call('m6', 134, { read: 500, write: 5000 }), // small call: not counted as cold
  ]);
  assert.deepEqual(r.calls.map((c) => c.coldReason ?? (c.cold ? '?' : '-')), ['-', '-', 'idle', 'other', 'compaction', '-']);
  assert.deepEqual(r.cache, { coldCalls: 3, coldTokens: 86_000, coldAfterIdle: 1, readTokens: 30_500, writeTokens: 122_000 });
  assert.ok(r.notes.includes('The cache was written from scratch 3 times; 86,000 tokens rewritten in total. 1 of them after a break of more than an hour.'));
  assert.ok(r.notes.includes('The session was compacted once; the last one went from 33,000 to 21,000 tokens.'));
});

test('window after compaction: earlier conversation drops, system and tools remain', async () => {
  const r = await inspect([
    ...STARTUP,
    call('m1', 1, { write: 30_000 }, [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a.ts' } }]),
    toolResult('tu1', x(50_000), 2),
    { type: 'system', subtype: 'compact_boundary', timestamp: T(3), compactMetadata: { trigger: 'auto', preTokens: 60_000, postTokens: 15_000 } },
    user(x(6000), 3, { isCompactSummary: true }),
    user('go on', 4),
    call('m2', 5, { write: 15_000 }),
  ]);
  assert.equal(r.compacted, true);
  assert.equal(item(r.current, 'tool_results'), undefined);
  assert.equal(item(r.current, 'compact_summary')?.chars, 6000);
  assert.equal(item(r.current, 'user')?.chars, 5);
  assert.ok(item(r.current, 'tools') && item(r.current, 'system'));
  // The startup load is unaffected by compaction.
  assert.equal(item(r.startup, 'skills')?.chars, 20_000);
  assert.deepEqual(r.largest, []);
});

test('system text in the user role: loaded skill and subagent report are separated', async () => {
  const r = await inspect([
    ...STARTUP,
    call('m1', 1, { write: 30_000 }),
    user(`Base directory for this skill: /tmp/skills/abc/claude-api\n\n${x(30_000)}`, 2, { isMeta: true }),
    { type: 'user', timestamp: T(3), isMeta: true, message: { role: 'user', content: [{ type: 'text', text: `Another Claude session sent a message:\n${x(5000)}` }] } },
    user('<local-command-caveat>x</local-command-caveat>', 3, { isMeta: true }),
    call('m2', 4, { read: 30_000, write: 12_000 }),
  ]);
  assert.deepEqual(item(r.current, 'skills_loaded')?.detail?.map((d) => d.label), ['claude-api']);
  assert.ok((item(r.current, 'agent_reports')?.chars ?? 0) > 5000);
  assert.equal(item(r.current, 'reminders')?.chars, 46);
  assert.equal(r.largest[0]?.label, 'Loaded skill: claude-api');
  assert.ok(r.notes.some((n) => n.includes('Skill contents loaded into the session') && n.includes('claude-api')));
});

test('cost and usage come from the last cost-state record; no estimate when the token ratio is meaningless', async () => {
  const r = await inspect([
    shape([tool('Bash', 100)]),
    user('tiny', 0),
    // 900,000 tokens for 1,111 characters: ratio is unreliable.
    call('m1', 1, { write: 900_000 }),
    { type: 'cost-state', totalCostUSD: 1.5, modelUsage: { 'claude-fable-5-2': { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 40, costUSD: 1.5 } } },
    { type: 'cost-state', totalCostUSD: 2.25, modelUsage: { 'claude-fable-5-2': { inputTokens: 11, outputTokens: 21, cacheReadInputTokens: 31, cacheCreationInputTokens: 41, costUSD: 2.25 } } },
  ]);
  assert.equal(r.totalCostUsd, 2.25);
  assert.deepEqual(r.usage, [{ model: 'claude-fable-5-2', input: 11, output: 21, cacheRead: 31, cacheWrite: 41, costUsd: 2.25 }]);
  assert.equal(r.startup.tokens, 900_000);
  assert.ok(r.startup.items.every((i) => i.tokens === null));
});

test('session without model calls: report is empty but valid', async () => {
  const r = await inspect([user('/model', 0), { broken: true }]);
  assert.equal(r.totalCalls, 0);
  assert.equal(r.current.tokens, null);
  assert.deepEqual(r.notes, []);
});
