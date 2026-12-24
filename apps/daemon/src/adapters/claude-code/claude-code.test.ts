import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readNewLines } from '../../tail.ts';
import { emptySummary } from '../types.ts';
import { parseHook } from './hooks.ts';
import { listNativeMemory, parseFrontmatter } from './memory.ts';
import { parseClaudeModels, readClaudeModelsCache, writeClaudeModelsCache } from './models.ts';
import { foldLine, readItems } from './transcript.ts';

const AT = '2026-11-17T09:00:00.000Z';
const SID = 'fad1bfc1-083e-40f0-a635-27b753fbf5e7';

// --- hook mapping (payloads matching real Claude Code hook events) ---

test('permission request: permission or question depending on the tool name', () => {
  const [write] = parseHook({ hook_event_name: 'PermissionRequest', session_id: SID, tool_name: 'Write' }, {}, AT);
  assert.deepEqual(write?.event, { kind: 'attention.needed', reason: 'permission', tool: 'Write' });

  const [ask] = parseHook({ hook_event_name: 'PermissionRequest', session_id: SID, tool_name: 'AskUserQuestion' }, {}, AT);
  assert.deepEqual(ask?.event, { kind: 'attention.needed', reason: 'question', tool: 'AskUserQuestion' });
});

test('permission request: the question, command or file goes into the message', () => {
  const [ask] = parseHook(
    {
      hook_event_name: 'PermissionRequest',
      session_id: SID,
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Çay mı kahve mi?', header: 'İçecek', options: [] }] },
    },
    {},
    AT,
  );
  assert.deepEqual(ask?.event, {
    kind: 'attention.needed',
    reason: 'question',
    tool: 'AskUserQuestion',
    message: 'Çay mı kahve mi?',
  });

  const [bash] = parseHook(
    { hook_event_name: 'PermissionRequest', session_id: SID, tool_name: 'Bash', tool_input: { command: 'npm\n  test' } },
    {},
    AT,
  );
  assert.equal(bash?.event.kind === 'attention.needed' && bash.event.message, 'npm test');

  const [edit] = parseHook(
    { hook_event_name: 'PermissionRequest', session_id: SID, tool_name: 'Edit', tool_input: { file_path: '/a/b.ts' } },
    {},
    AT,
  );
  assert.equal(edit?.event.kind === 'attention.needed' && edit.event.message, '/a/b.ts');
});

test('terminal header: taken if set; empty or missing means outside the panel', () => {
  const payload = { hook_event_name: 'Stop', session_id: SID, cwd: '/tmp/x' };
  assert.equal(parseHook(payload, { 'x-agentvan-terminal': 't1a2b3c4d' }, AT)[0]?.terminalId, 't1a2b3c4d');
  assert.equal(parseHook(payload, { 'x-agentvan-terminal': '' }, AT)[0]?.terminalId, null);
  assert.equal(parseHook(payload, {}, AT)[0]?.terminalId, null);
});

test('permission_prompt notification is ignored, idle_prompt is taken', () => {
  assert.deepEqual(
    parseHook({ hook_event_name: 'Notification', session_id: SID, notification_type: 'permission_prompt' }, {}, AT),
    [],
  );
  const [idle] = parseHook({ hook_event_name: 'Notification', session_id: SID, notification_type: 'idle_prompt' }, {}, AT);
  assert.equal(idle?.event.kind, 'attention.needed');
});

test('session start and end sources map to the common model', () => {
  const start = (source: string) =>
    parseHook({ hook_event_name: 'SessionStart', session_id: SID, source }, {}, AT)[0]?.event;
  assert.deepEqual(start('startup'), { kind: 'session.started', source: 'new', transcriptPath: undefined, contextTokens: undefined });
  assert.equal((start('clear') as { source: string }).source, 'clear');

  const end = (reason: string) => parseHook({ hook_event_name: 'SessionEnd', session_id: SID, reason }, {}, AT)[0]?.event;
  assert.deepEqual(end('prompt_input_exit'), { kind: 'session.ended', reason: 'exit' });
  assert.deepEqual(end('clear'), { kind: 'session.ended', reason: 'clear' });
  assert.deepEqual(end('other'), { kind: 'session.ended', reason: 'other' });
});

test('unknown events and payloads without a session ID are skipped', () => {
  assert.deepEqual(parseHook({ hook_event_name: 'FileChanged', session_id: SID }, {}, AT), []);
  assert.deepEqual(parseHook({ hook_event_name: 'Stop' }, {}, AT), []);
  assert.deepEqual(parseHook('broken', {}, AT), []);
});

test('unmatched SubagentStop is taken if it has an ID; empty agent_type is fine', () => {
  const [e] = parseHook({ hook_event_name: 'SubagentStop', session_id: SID, agent_id: 'a76b', agent_type: '' }, {}, AT);
  assert.deepEqual(e?.event, { kind: 'subagent.ended', agentId: 'a76b', transcriptPath: undefined });
});

// --- transcript ---

const user = (text: string, extra: object = {}) =>
  JSON.stringify({ parentUuid: null, isSidechain: false, type: 'user', uuid: `u-${text.length}`, timestamp: '2026-11-17T05:49:00.000Z', cwd: '/proj', gitBranch: 'main', message: { role: 'user', content: text }, ...extra });
const assistant = (text: string, usage = { input_tokens: 10, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 5 }) =>
  JSON.stringify({ parentUuid: 'x', isSidechain: false, message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text }], usage }, type: 'assistant', uuid: `a-${text.length}`, timestamp: '2026-11-17T05:49:05.000Z' });

test('summary: prompts, title, cost, context and skipped types', () => {
  const s = emptySummary();
  const lines = [
    '{"type":"mode","mode":"normal","sessionId":"x"}',
    user('first prompt'),
    JSON.stringify({ attachment: { type: 'environment', big: 'x'.repeat(100) }, type: 'attachment', timestamp: '2026-11-17T05:49:01.000Z' }),
    assistant('reply'),
    user('<local-command-stdout>output</local-command-stdout>'),
    user('<system-reminder>hidden</system-reminder>\nsecond prompt'),
    JSON.stringify({ type: 'user', timestamp: '2026-11-17T05:49:07.000Z', message: { role: 'user', content: [{ type: 'tool_result', content: 'result' }] } }),
    '{"type":"ai-title","aiTitle":"Test session","sessionId":"x"}',
    '{"type":"cost-state","sessionId":"x","totalCostUSD":0.25}',
    '{"type":"api-request-blob","hash":"h","message":{"content":[{"type":"text","text":"must not count"}]}}',
    '{partial line',
  ];
  for (const line of lines) foldLine(s, line);

  assert.equal(s.firstPrompt, 'first prompt');
  assert.equal(s.lastPrompt, 'second prompt');
  assert.equal(s.lastAssistantText, 'reply');
  assert.equal(s.messageCount, 3);
  assert.equal(s.title, 'Test session');
  assert.equal(s.costUsd, 0.25);
  assert.equal(s.contextTokens, 50_015);
  assert.equal(s.model, 'claude-haiku-5-5');
  assert.equal(s.cwd, '/proj');
  assert.equal(s.startedAt, '2026-11-17T05:49:00.000Z');
  assert.equal(s.lastActivityAt, '2026-11-17T05:49:07.000Z');
  assert.equal(s.lastModelCallAt, '2026-11-17T05:49:05.000Z', 'the later tool result record is not a model call');
  assert.equal(s.lastIsInterrupt, false);
});

test('summary: an Esc interrupt is flagged, the next prompt clears the flag', () => {
  const s = emptySummary();
  foldLine(s, user('long task'));
  foldLine(s, user('[Request interrupted by user]', { interruptedMessageId: 'msg_1', timestamp: '2026-11-17T05:50:00.000Z' }));
  assert.equal(s.lastIsInterrupt, true);
  assert.equal(s.lastInterruptAt, '2026-11-17T05:50:00.000Z');
  assert.equal(s.messageCount, 1, 'the interrupt record does not count as a prompt');

  foldLine(s, user('go on'));
  assert.equal(s.lastIsInterrupt, false);
});

const apiRequest = (querySource: string, effort?: string) =>
  JSON.stringify({ type: 'api-request', sessionId: 'x', timestamp: '2026-11-17T05:49:04.000Z', querySource, params: { model: 'claude-opus-5-5', ...(effort ? { output_config: { effort } } : {}) } });
const compactBoundary = (meta: object) =>
  JSON.stringify({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', uuid: 'cb-1', timestamp: '2026-11-17T06:00:00.000Z', compactMetadata: { trigger: 'manual', ...meta } });

test('summary: effort follows main-thread requests; subagent and side calls are ignored', () => {
  const s = emptySummary();
  foldLine(s, apiRequest('repl_main_thread', 'xhigh'));
  assert.equal(s.effort, 'xhigh');
  foldLine(s, apiRequest('agent:builtin:Explore', 'low'));
  foldLine(s, apiRequest('compact', 'low'));
  assert.equal(s.effort, 'xhigh');
  foldLine(s, apiRequest('repl_main_thread'));
  assert.equal(s.effort, null, 'a model without effort clears it');
});

test('summary: a compaction replaces the stale context size with an estimate until the next call', () => {
  const s = emptySummary();
  foldLine(s, user('first prompt'));
  foldLine(s, assistant('first', { input_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 50_000 }));
  foldLine(s, assistant('later', { input_tokens: 5, cache_read_input_tokens: 400_000, cache_creation_input_tokens: 0 }));
  assert.equal(s.contextTokens, 400_005);
  assert.equal(s.startupTokens, 50_005, 'the first call is the baseline');

  const items = foldLine(s, compactBoundary({ preTokens: 401_000, postTokens: 20_000 }));
  assert.deepEqual(items.map((i) => i.kind), ['marker']);
  assert.equal(s.contextTokens, 70_005, 'startup context plus the kept messages');
  assert.equal(s.contextEstimated, true);

  foldLine(s, assistant('after', { input_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 72_000 }));
  assert.equal(s.contextTokens, 72_005);
  assert.equal(s.contextEstimated, false);
  assert.equal(s.startupTokens, 50_005);
});

test('summary: a compaction without metadata leaves the size unknown, never stale', () => {
  const s = emptySummary();
  foldLine(s, assistant('reply', { input_tokens: 5, cache_read_input_tokens: 300_000, cache_creation_input_tokens: 0 }));
  foldLine(s, compactBoundary({}));
  assert.equal(s.contextTokens, null);
  assert.equal(s.contextEstimated, false);

  const t = emptySummary();
  foldLine(t, assistant('reply', { input_tokens: 5, cache_read_input_tokens: 60_000, cache_creation_input_tokens: 0 }));
  foldLine(t, compactBoundary({ preTokens: 61_000, postTokens: 15_000 }));
  assert.equal(t.contextTokens, 61_000, 'the estimate never exceeds the size before compaction');
});

test('summary: subagent turns in the main transcript do not change the session context', () => {
  const s = emptySummary();
  foldLine(s, assistant('main'));
  foldLine(s, JSON.stringify({ ...JSON.parse(assistant('side', { input_tokens: 1, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 0 })), isSidechain: true }));
  assert.equal(s.contextTokens, 50_015);
});

test('incremental read: a partial line is held back, the offset is in bytes', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-tail-')), 't.jsonl');
  const first = `${user('café naïve — first')}\n`;
  const second = user('second');
  fs.writeFileSync(file, first + second.slice(0, 20));

  const seen: string[] = [];
  const offset = await readNewLines(file, 0, (l) => seen.push(l));
  assert.equal(seen.length, 1);
  assert.equal(offset, Buffer.byteLength(first), 'the offset covers only the complete line');

  fs.appendFileSync(file, `${second.slice(20)}\n`);
  const next = await readNewLines(file, offset, (l) => seen.push(l));
  assert.equal(seen.length, 2);
  assert.equal(JSON.parse(seen[1] ?? '{}').message.content, 'second');
  assert.equal(next, fs.statSync(file).size);
});

test('display: prompt, reply, tool call and interrupt come in order', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-items-')), 't.jsonl');
  const toolCall = JSON.stringify({ type: 'assistant', uuid: 'a-tool', timestamp: AT, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm   test' } }] } });
  fs.writeFileSync(
    file,
    [user('hello'), assistant('hi there'), toolCall, user('[Request interrupted by user]', { interruptedMessageId: 'm' })].join('\n'),
  );
  const { items, hasBefore, hasAfter } = await readItems(file, { limit: 10 });
  assert.deepEqual(items.map((i) => i.kind), ['user', 'assistant', 'tool', 'marker']);
  assert.deepEqual(items[2], { kind: 'tool', id: 'toolu_1', at: AT, name: 'Bash', summary: 'npm test' });
  assert.equal(hasBefore || hasAfter, false);

  // The default window is at the end.
  const tail = await readItems(file, { limit: 2 });
  assert.deepEqual(tail.items.map((i) => i.kind), ['tool', 'marker']);
  assert.deepEqual([tail.hasBefore, tail.hasAfter], [true, false]);

  // `around` brings the given item into the window.
  const first = items[0];
  const around = await readItems(file, { limit: 2, around: first?.id });
  assert.equal(around.items[0]?.id, first?.id);
  assert.deepEqual([around.hasBefore, around.hasAfter], [false, true]);
});

test('line folding returns items for the search index', () => {
  const s = emptySummary();
  assert.deepEqual(foldLine(s, user('prompt to index')).map((i) => i.kind), ['user']);
  assert.deepEqual(foldLine(s, '{"type":"ai-title","aiTitle":"Title","sessionId":"x"}'), []);
  assert.deepEqual(foldLine(s, user('<local-command-stdout>x</local-command-stdout>')), []);
});

// --- built-in memory ---

test('frontmatter: plain, quoted and nested fields', () => {
  const { fields, nested, body } = parseFrontmatter(
    ['---', 'name: real-db-in-tests', 'description: "No mocks: real database"', 'metadata:', '  type: feedback', '  modified: 2026-11-01T10:00:00.000Z', '---', '', 'Body [[other-entry]].'].join('\n'),
  );
  assert.equal(fields.name, 'real-db-in-tests');
  assert.equal(fields.description, 'No mocks: real database');
  assert.deepEqual(nested.metadata, { type: 'feedback', modified: '2026-11-01T10:00:00.000Z' });
  assert.equal(body.trim(), 'Body [[other-entry]].');
});

test('without frontmatter the whole text is the body', () => {
  const { fields, body } = parseFrontmatter('just text');
  assert.deepEqual(fields, {});
  assert.equal(body, 'just text');
});

test('memory directory: index is measured, entries are read, projects without memory are skipped', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-mem-'));
  const mem = path.join(root, '-Users-x-proj', 'memory');
  fs.mkdirSync(mem, { recursive: true });
  fs.mkdirSync(path.join(root, '-Users-x-empty'));
  fs.writeFileSync(path.join(mem, 'MEMORY.md'), '- [Rule](rule.md) — description\n- [Other](other.md) — description\n');
  fs.writeFileSync(
    path.join(mem, 'rule.md'),
    '---\nname: rule\ndescription: A rule\nmetadata:\n  type: feedback\n  originSessionId: abc\n---\n\nBody, see [[other]] and [[other]].\n',
  );

  const projects = await listNativeMemory(root);
  assert.equal(projects.length, 1);
  const [project] = projects;
  assert.equal(project?.dir, '-Users-x-proj');
  assert.deepEqual(project?.index, { chars: 66, lines: 2, pointers: 2 });
  const [memory] = project?.memories ?? [];
  assert.equal(memory?.name, 'rule');
  assert.equal(memory?.type, 'feedback');
  assert.equal(memory?.originSessionId, 'abc');
  assert.deepEqual(memory?.links, ['other'], 'the same link is counted once');
});

// --- model catalog ---

test('parseClaudeModels marks default, preserves primary vs legacy versions and effort levels', () => {
  const models = parseClaudeModels([
    {
      value: 'default',
      resolvedModel: 'claude-opus-5-6',
      displayName: 'Default (recommended)',
      description: 'Opus 5.6 · For complex work and everyday tasks',
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      value: 'opus',
      resolvedModel: 'claude-opus-5-6',
      displayName: 'Opus 5.6',
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      value: 'claude-fable-5-2',
      resolvedModel: 'claude-fable-5-2',
      displayName: 'Fable 5.2',
      supportsFastMode: true,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      value: 'claude-opus-5-5',
      resolvedModel: 'claude-opus-5-5',
      displayName: 'Opus 5.5',
      overflow: true,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      value: 'claude-haiku-4-5-20251001',
      resolvedModel: 'claude-haiku-4-5-20251001',
      displayName: 'Haiku 4.5',
      overflow: true,
    },
    {
      value: '--invalid-flag',
      displayName: 'Bad',
    },
  ]);

  assert.equal(models.length, 4);
  assert.deepEqual(models[0], {
    value: 'opus',
    label: 'Opus 5.6',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    resolvedModel: 'claude-opus-5-6',
    isDefault: true,
  });
  assert.equal(models[1]?.value, 'claude-fable-5-2');
  assert.equal(models[1]?.legacy, undefined);
  assert.equal(models[1]?.fast, undefined);
  assert.equal(models[2]?.value, 'claude-opus-5-5');
  assert.equal(models[2]?.legacy, true);
  assert.deepEqual(models[3], {
    value: 'claude-haiku-4-5-20251001',
    label: 'Haiku 4.5',
    efforts: [],
    legacy: true,
    resolvedModel: 'claude-haiku-4-5-20251001',
  });
});

test('parseClaudeModels synthesizes default entry when resolvedModel is not in listed entries', () => {
  const models = parseClaudeModels([
    {
      value: 'default',
      resolvedModel: 'claude-custom-9-0',
      displayName: 'Default (recommended)',
      description: 'Custom 9.0 · Pinned in settings',
      supportedEffortLevels: ['high'],
    },
    {
      value: 'sonnet',
      resolvedModel: 'claude-sonnet-5-6',
      displayName: 'Sonnet 5.6',
      supportedEffortLevels: ['low', 'medium', 'high'],
    },
  ]);

  assert.deepEqual(models[0], {
    value: 'claude-custom-9-0',
    label: 'Custom 9.0',
    efforts: ['high'],
    resolvedModel: 'claude-custom-9-0',
    isDefault: true,
  });
});

test('claude models disk cache round-trips legacy, isDefault and resolvedModel flags', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-claude-models-'));
  const cacheFile = path.join(dir, 'claude-models.json');
  const list = [
    { value: 'opus', label: 'Opus 5.6', efforts: ['low', 'high'], isDefault: true, resolvedModel: 'claude-opus-5-6' },
    { value: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'high'], legacy: true, resolvedModel: 'claude-opus-5-5' },
  ];
  writeClaudeModelsCache(cacheFile, list);
  assert.deepEqual(readClaudeModelsCache(cacheFile), list);
});
