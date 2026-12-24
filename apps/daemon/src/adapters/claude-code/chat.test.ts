import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChatEvent } from '../../chat/service.ts';
import { chatRequest, chatToolArgs, claudeChatArgs, claudeProtocol } from './chat.ts';
import { readClaudeSubagentTranscript } from './subagents.ts';

test('Claude dispatches verified native commands without enabling slash expansion for normal messages', () => {
  const base = { id: 'chat', cwd: '/project', model: '' };
  for (const text of ['hello', '/clear', '/unknown']) assert.ok(claudeChatArgs(base, true, text).includes('--disable-slash-commands'));
  for (const [text, expected] of [['/compact keep tasks', '/compact keep tasks'], ['/goal pass tests', '/goal pass tests'],
    ['/skill:verify check', '/verify check'], ['/skill:clear', null], ['/skill:absent', null]] as const) {
    const args = claudeChatArgs(base, true, text);
    assert.ok(!args.includes('--disable-slash-commands') && args.includes('--restricted') && args.includes('--safe-mode'));
    const sent: any[] = [], events: ChatEvent[] = [];
    const rpc = claudeProtocol(base, text, m => sent.push(m), e => events.push(e));
    rpc.start();
    rpc.receive({ type: 'control_response', response: { subtype: 'success', request_id: sent[0].request_id,
      response: { commands: ['compact', 'goal', 'verify', 'clear'].map(name => ({ name, builtin: true })) } } });
    if (expected === null) {
      assert.equal(sent.length, 1);
      assert.equal(events[0]?.type, 'end');
      continue;
    }
    assert.equal(sent[1].message.content, expected);
    rpc.receive({ type: 'result', session_id: base.id, subtype: 'success', result: 'Native response',
      queued_turn_count: text.startsWith('/goal') ? 1 : 0 });
    assert.deepEqual(events[0], { type: 'text', text: 'Native response' });
    if (text.startsWith('/goal')) {
      assert.equal(events.length, 1);
      rpc.receive({ type: 'result', session_id: base.id, subtype: 'success', queued_turn_count: 0 });
    }
    assert.equal(events.at(-1)?.type, 'end');
  }
});

test('Claude Chat keeps legacy chats and read-only launches restricted to files', () => {
  const cwd = '/project';
  for (const claudeProfile of [undefined, 'files', 'core', 'lean', 'full'] as const) {
    const args = chatToolArgs({ cwd, claudeProfile });
    const tools = args[args.indexOf('--tools') + 1]!.split(',');
    const shell = !!claudeProfile && claudeProfile !== 'files';
    const browser = claudeProfile === 'lean' || claudeProfile === 'full';
    assert.ok(args.includes('--restricted'));
    assert.equal(args.includes('--strict-mcp-config'), claudeProfile !== 'full');
    assert.equal(args.includes('--safe-mode'), claudeProfile !== 'full');
    assert.equal(args.includes('--chrome'), browser);
    assert.equal(tools.includes('Agent'), browser);
    assert.equal(tools.includes('Bash'), shell);
    assert.equal(tools.includes('WebFetch'), shell);
    if (shell) {
      const settings = JSON.parse(args[args.indexOf('--settings') + 1]!);
      assert.ok(settings.permissions.ask.includes('Bash'));
      assert.ok(settings.permissions.ask.includes('Agent'));
    }
    const read = chatToolArgs({ cwd, claudeProfile, permission: 'deny-edits' });
    assert.equal(read[read.indexOf('--tools') + 1], 'Read,Glob,Grep,AskUserQuestion');
    assert.ok(read.includes('--strict-mcp-config') && read.includes('--no-chrome'));
  }
});

test('Claude tool reviews preserve complete input and stay within the selected profile', () => {
  const core = { cwd: '/project', claudeProfile: 'core' } as const;
  const lean = { ...core, claudeProfile: 'lean' } as const;
  const full = { ...core, claudeProfile: 'full' } as const;
  const input = { command: 'pwd\nls', run_in_background: true };
  const request = chatRequest('id', 'Bash', input, core);
  assert.equal(request?.tool, 'ClaudeTool');
  assert.deepEqual(request.input, input);
  assert.equal(request.cwd, core.cwd);
  assert.equal(chatRequest('id', 'Bash', {}, core), undefined);
  assert.equal(chatRequest('id', 'Bash', input, { ...full, permission: 'deny-edits' }), undefined);
  for (const tool of ['Agent', 'Task', 'mcp__claude-in-chrome__navigate']) {
    assert.equal(chatRequest('id', tool, {}, core), undefined);
    assert.equal(chatRequest('id', tool, {}, lean)?.tool, 'ClaudeTool');
  }
  assert.equal(chatRequest('id', 'mcp__fixture__ping', {}, lean), undefined);
  assert.equal(chatRequest('id', 'mcp__fixture__ping', {}, full)?.tool, 'ClaudeTool');
  assert.equal(chatRequest('id', 'mcp__fixture__ping', { text: 'a'.repeat(150001) }, full), undefined);
  assert.equal(chatRequest('id', 'Unknown', {}, full), undefined);
});

test('Claude edit previews include the complete change and replace-all scope', () => {
  const input = { file_path: 'example', old_string: 'before', new_string: 'after', replace_all: true };
  assert.deepEqual(chatRequest('id', 'Edit', input), {
    id: 'id', tool: 'Edit', path: 'example', before: 'before', after: 'after', replaceAll: true,
  });
  assert.deepEqual(chatRequest('id', 'Write', { file_path: 'example', content: '' }), {
    id: 'id', tool: 'Write', path: 'example', after: '',
  });
  assert.equal(chatRequest('id', 'Edit', { ...input, replace_all: 'false' }), undefined);
  assert.equal(chatRequest('id', 'Edit', { ...input, new_string: 'a'.repeat(150001) }), undefined);
  assert.equal(chatRequest('id', 'Bash', { command: 'echo' }), undefined);
});

test('Claude forms preserve selection rules and reject ambiguous question keys', () => {
  const question = { question: 'Color?', options: [{ label: 'Blue' }, { label: 'Green' }] };
  const request = chatRequest('q', 'AskUserQuestion', { questions: [question] });
  assert.equal(request?.tool, 'AskUserQuestion');
  assert.equal(request.questions[0]?.allowCustom, true);
  assert.equal(chatRequest('q', 'AskUserQuestion', { questions: [question, question] }), undefined);
  const multi = chatRequest('q', 'AskUserQuestion', { questions: [{ ...question, multiSelect: true }, { question: 'Why?' }] });
  assert.equal(multi?.tool, 'AskUserQuestion');
  assert.equal(multi.questions[0]?.multiSelect, true);
  assert.equal(multi.questions.length, 2);
});

test('Claude Chat passes switched model and effort on resumed turns and omits them for defaults', () => {
  const base = { id: 'chat-1', cwd: '/project', model: 'opus', effort: 'high' };
  const resumed = claudeChatArgs(base, true);
  assert.equal(resumed[resumed.indexOf('--model') + 1], 'opus');
  assert.equal(resumed[resumed.indexOf('--effort') + 1], 'high');
  assert.equal(resumed[resumed.indexOf('--resume') + 1], 'chat-1');
  assert.ok(!resumed.includes('--session-id'));

  const defaults = claudeChatArgs({ ...base, model: '', effort: undefined }, true);
  assert.ok(!defaults.includes('--model'));
  assert.ok(!defaults.includes('--effort'));
  assert.equal(defaults[defaults.indexOf('--resume') + 1], 'chat-1');
});

test('Claude protocol routes subagent traffic separately from main stream and tracks progress, tokens and async lifecycle', async t => {
  const sessionId = randomUUID();
  const sent: any[] = [];
  const events: ChatEvent[] = [];
  const rpc = claudeProtocol(
    { id: sessionId, cwd: '/project', claudeProfile: 'lean', permission: 'ask' },
    'Investigate auth and events',
    data => sent.push(data),
    event => events.push(event),
  );

  rpc.start();
  const initId = sent[0].request_id;
  rpc.receive({ type: 'control_response', response: { subtype: 'success', request_id: initId } });

  // Main thread launches a subagent via Agent tool
  rpc.receive({
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      content: [
        {
          type: 'tool_use',
          id: 'toolu_sub_1',
          name: 'Agent',
          input: {
            subagent_type: 'general-purpose',
            description: 'Inspect OAuth registration',
            prompt: 'Read OAuthServerRegistration.cs and summarize handlers.',
          },
        },
      ],
    },
  });

  // System task_started links task_id -> tool_use_id
  rpc.receive({
    type: 'system',
    subtype: 'task_started',
    task_id: 'a7b8c9',
    tool_use_id: 'toolu_sub_1',
    description: 'Inspect OAuth registration',
    task_type: 'general-purpose',
  });

  // Child stream_event and assistant frames must NOT emit main-thread text or tools
  rpc.receive({
    type: 'stream_event',
    parent_tool_use_id: 'toolu_sub_1',
    event: { delta: { type: 'text_delta', text: 'Checking OAuth file…' } },
  });
  rpc.receive({
    type: 'assistant',
    parent_tool_use_id: 'toolu_sub_1',
    message: {
      id: 'msg_child_1',
      model: 'claude-sonnet-4-6',
      usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 500 },
      content: [
        { type: 'tool_use', id: 'toolu_read_1', name: 'Read', input: { file_path: '/project/src/OAuthServerRegistration.cs' } },
      ],
    },
  });
  rpc.receive({
    type: 'user',
    parent_tool_use_id: 'toolu_sub_1',
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_read_1', is_error: false }] },
  });

  // Task progress updates token usage and activity
  rpc.receive({
    type: 'system',
    subtype: 'task_progress',
    task_id: 'a7b8c9',
    tool_use_id: 'toolu_sub_1',
    description: 'Reading OAuthServerRegistration.cs',
    usage: { total_tokens: 263000, tool_uses: 3, duration_ms: 511000 },
    last_tool_name: 'Read',
  });

  // Async background launch tool_result keeps subagent running until task_notification
  rpc.receive({
    type: 'user',
    parent_tool_use_id: null,
    tool_use_result: { isAsync: true, status: 'async_launched', agentId: 'a7b8c9' },
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_sub_1', is_error: false }] },
  });

  // Final task_notification completes it
  rpc.receive({
    type: 'system',
    subtype: 'task_notification',
    task_id: 'a7b8c9',
    status: 'completed',
    summary: 'Summarized OAuth handlers',
    usage: { total_tokens: 280000 },
  });

  // Main thread never received child text or Read tool
  assert.ok(!events.some(e => e.type === 'text'));
  const rootTools = events.filter((e): e is Extract<ChatEvent, { type: 'tool' }> => e.type === 'tool');
  assert.equal(rootTools.length, 1);
  assert.equal(rootTools[0]?.name, 'Agent');
  assert.equal(rootTools[0]?.subagentId, 'toolu_sub_1');

  const subEvents = events.filter((e): e is Extract<ChatEvent, { type: 'subagent' }> => e.type === 'subagent');
  assert.ok(subEvents.every(e => e.id === 'toolu_sub_1'));
  assert.ok(subEvents.some(e => e.activity === 'Reading OAuthServerRegistration.cs'));
  assert.ok(subEvents.some(e => e.tokens === 263000));
  assert.equal(subEvents.at(-1)?.status, 'completed');
  assert.equal(subEvents.at(-1)?.tokens, 280000);

  // Disk transcript reader handles isSidechain records for model and token counts
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sub-'));
  t.after(() => fs.rmSync(projectsDir, { recursive: true, force: true }));
  const subDir = path.join(projectsDir, '-project', sessionId, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(
    path.join(subDir, 'agent-a7b8c9.jsonl'),
    [
      JSON.stringify({ type: 'user', uuid: 'u1', isSidechain: true, message: { content: 'Read OAuthServerRegistration.cs' } }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        isSidechain: true,
        message: {
          id: 'm1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 4000, output_tokens: 500, cache_read_input_tokens: 1500 },
          content: [{ type: 'text', text: 'Found 3 handlers.' }],
        },
      }),
    ].join('\n') + '\n',
  );
  const disk = await readClaudeSubagentTranscript(sessionId, 'a7b8c9', projectsDir);
  assert.ok(disk);
  assert.equal(disk.model, 'claude-sonnet-4-6');
  assert.equal(disk.tokens, 6000);
  assert.equal(disk.items.length, 2);
  assert.equal(await readClaudeSubagentTranscript(sessionId, '../escape', projectsDir), undefined);
});

test('Claude Chat classifies usage limits and depleted credits without leaking raw diagnostics', () => {
  const base = { id: 'chat-limit', cwd: '/project' };

  const runCase = (messages: object[]) => {
    const sent: any[] = [];
    const events: ChatEvent[] = [];
    const rpc = claudeProtocol(base, 'continue', m => sent.push(m), e => events.push(e));
    rpc.start();
    rpc.receive({ type: 'control_response', response: { subtype: 'success', request_id: sent[0].request_id, response: {} } });
    for (const msg of messages) rpc.receive(msg);
    return events.at(-1)!;
  };

  const usageEnd = runCase([
    { type: 'result', session_id: base.id, is_error: true, subtype: 'error', result: "You've hit your limit · private-org-id" },
  ]);
  assert.equal(usageEnd.type, 'end');
  assert.equal(usageEnd.errorKind, 'usage_limit');
  assert.match(usageEnd.error!, /usage limit/i);
  assert.doesNotMatch(usageEnd.error!, /private-org-id/);

  const rateLimitEventEnd = runCase([
    { type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } },
    { type: 'result', session_id: base.id, is_error: true, subtype: 'error', result: 'generic error' },
  ]);
  assert.equal(rateLimitEventEnd.type, 'end');
  assert.equal(rateLimitEventEnd.errorKind, 'usage_limit');

  const creditsEnd = runCase([
    { type: 'result', session_id: base.id, is_error: true, subtype: 'error', result: 'You are out of extra usage (secret-acct)' },
  ]);
  assert.equal(creditsEnd.type, 'end');
  assert.equal(creditsEnd.errorKind, 'credits_depleted');
  assert.doesNotMatch(creditsEnd.error!, /secret-acct/);

  const genericEnd = runCase([
    { type: 'result', session_id: base.id, is_error: true, subtype: 'error', result: 'Prompt is too long for context window' },
  ]);
  assert.equal(genericEnd.type, 'end');
  assert.equal(genericEnd.errorKind, undefined);
});
