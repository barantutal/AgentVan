import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChatEvent } from '../../chat/service.ts';
import { chatRequest, chatToolArgs, claudeChat, claudeChatArgs, claudeProtocol, claudeSessionTranscriptState, classifyClaudeError } from './chat.ts';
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
  assert.match(genericEnd.error!, /context window/i);
  assert.doesNotMatch(genericEnd.error!, /sign-in/i);
});

test('Claude Chat supports Auto and Plan permission modes and handles ExitPlanMode cleanly', () => {
  const autoArgs = claudeChatArgs({ id: 'chat-auto', cwd: '/project', model: '', claudeProfile: 'lean', permission: 'auto' }, false);
  assert.equal(autoArgs[autoArgs.indexOf('--permission-mode') + 1], 'auto');
  assert.ok(autoArgs.includes('--permission-prompt-tool'));
  assert.ok(!autoArgs.includes('--settings'));
  const autoTools = autoArgs[autoArgs.indexOf('--tools') + 1]!.split(',');
  assert.ok(autoTools.includes('Edit') && autoTools.includes('Bash') && autoTools.includes('Agent'));

  const planArgs = claudeChatArgs({ id: 'chat-plan', cwd: '/project', model: '', claudeProfile: 'lean', permission: 'plan' }, false);
  assert.equal(planArgs[planArgs.indexOf('--permission-mode') + 1], 'plan');
  assert.ok(planArgs.includes('--settings'));
  const planTools = planArgs[planArgs.indexOf('--tools') + 1]!.split(',');
  assert.ok(!planTools.includes('Edit') && !planTools.includes('Write'));
  assert.ok(planTools.includes('Read') && planTools.includes('Bash') && planTools.includes('Agent'));

  const customSessionArgs = claudeChatArgs({ id: 'chat-1', sessionId: 'sess-2', cwd: '/project', model: '' }, true);
  assert.equal(customSessionArgs[customSessionArgs.indexOf('--resume') + 1], 'sess-2');

  const sent: any[] = [];
  const events: ChatEvent[] = [];
  const rpc = claudeProtocol(
    { id: 'chat-plan', sessionId: 'sess-plan', cwd: '/project', claudeProfile: 'lean', permission: 'plan' },
    'Design the fix',
    m => sent.push(m),
    e => events.push(e),
  );
  rpc.start();
  rpc.receive({ type: 'control_response', response: { subtype: 'success', request_id: sent[0].request_id, response: {} } });
  assert.equal(sent[1].session_id, 'sess-plan');
  rpc.receive({
    type: 'control_request',
    request_id: 'req-exit-plan',
    request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: 'Step 1' } },
  });
  assert.equal(events.at(-1)?.type, 'tool');
  assert.equal((events.at(-1) as Extract<ChatEvent, { type: 'tool' }>).name, 'ExitPlanMode');
  assert.equal(sent.at(-1)?.response?.response?.behavior, 'deny');
  assert.match(sent.at(-1)?.response?.response?.message ?? '', /Plan mode stays active/i);
});

test('a failed resume alone does not justify replaying a turn in a new session', () => {
  for (const [reason, hint] of [
    ['authentication failed', /claude login/i],
    ['network error', /network connection/i],
    ['session is in use', /could not complete/i],
  ] as const) {
    const failure = classifyClaudeError('Cannot resume session: ' + reason);
    assert.equal(failure.sessionMissing, undefined);
    assert.match(failure.error, hint);
  }
  assert.equal(classifyClaudeError('Cannot resume session: session not found').sessionMissing, true);
});

test('Claude Chat classifies specific errors accurately from protocol and stderr without false sign-in hints', async t => {
  const missing = classifyClaudeError('No conversation found with session ID: 11111111-1111-1111-1111-111111111111');
  assert.equal(missing.sessionMissing, true);
  assert.match(missing.error, /local session/i);
  assert.doesNotMatch(missing.error, /sign-in/i);

  const auth = classifyClaudeError('Not logged in · Please run claude login (secret-user@example.com)');
  assert.match(auth.error, /claude login/i);
  assert.doesNotMatch(auth.error, /secret-user/);

  const modeUnavailable = classifyClaudeError('Auto mode is not available for your current plan');
  assert.match(modeUnavailable.error, /permission mode is unavailable/i);

  const modelUnavailable = classifyClaudeError('Model claude-unknown-99 not found');
  assert.match(modelUnavailable.error, /model is unavailable/i);

  const overloaded = classifyClaudeError('API error 529: overloaded_error');
  assert.match(overloaded.error, /temporarily overloaded/i);

  const network = classifyClaudeError('fetch failed: ECONNREFUSED 127.0.0.1');
  assert.match(network.error, /network connection/i);

  const unknown = classifyClaudeError('Unexpected internal failure xyz-secret-token');
  assert.doesNotMatch(unknown.error, /sign-in/i);
  assert.doesNotMatch(unknown.error, /xyz-secret-token/);

  // Verify claudeChat captures stderr on immediate exit and surfaces sessionMissing.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-stderr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fakeBin = path.join(dir, 'fake-claude.mjs');
  fs.writeFileSync(
    fakeBin,
    `#!/usr/bin/env node\nprocess.stderr.write('No conversation found with session ID: 00000000-0000-0000-0000-000000000001\\n');\nprocess.exit(1);\n`,
    { mode: 0o755 },
  );
  const chat = {
    id: '00000000-0000-0000-0000-000000000001',
    agent: 'claude-code' as const,
    sessionId: '00000000-0000-0000-0000-000000000001',
    cwd: dir,
    model: '',
    title: 'Test',
    updatedAt: new Date().toISOString(),
    turnId: randomUUID(),
    status: 'working' as const,
  };
  const endEvent = await new Promise<Extract<ChatEvent, { type: 'end' }>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for stderr close')), 5000);
    const runtime = claudeChat(fakeBin)(chat, true, 'hello', event => {
      if (event.type === 'end') {
        clearTimeout(timer);
        runtime.close();
        resolve(event);
      }
    }, []);
  });
  assert.equal(endEvent.sessionMissing, true);
  assert.match(endEvent.error!, /local session/i);
});

test('claudeSessionTranscriptState distinguishes missing, empty and present session transcripts', t => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-state-'));
  t.after(() => fs.rmSync(projectsDir, { recursive: true, force: true }));
  const id = randomUUID();
  assert.equal(claudeSessionTranscriptState(id, path.join(projectsDir, 'nonexistent')), 'missing');
  assert.equal(claudeSessionTranscriptState(id, projectsDir), 'missing');

  const projDir = path.join(projectsDir, '-tmp-project');
  fs.mkdirSync(projDir, { recursive: true });
  const file = path.join(projDir, `${id}.jsonl`);
  fs.writeFileSync(file, '');
  assert.equal(claudeSessionTranscriptState(id, projectsDir), 'empty');

  fs.writeFileSync(file, '{"type":"user"}\n');
  assert.equal(claudeSessionTranscriptState(id, projectsDir), 'present');
});

test('claudeChatArgs appends --add-dir only when provided and keeps --restricted across all profiles and permissions', () => {
  const base = { id: '00000000-0000-0000-0000-000000000010', cwd: '/project', model: 'sonnet', effort: 'high' };
  const stagedDir = '/tmp/agentvan-home/chat-uploads/turn-abc123';

  for (const claudeProfile of [undefined, 'files', 'core', 'lean', 'full'] as const) {
    for (const permission of ['ask', 'deny-edits', 'plan', 'accept-edits', 'auto'] as const) {
      for (const resume of [false, true]) {
        const without = claudeChatArgs({ ...base, claudeProfile, permission }, resume, 'hello');
        assert.ok(without.includes('--restricted'));
        assert.ok(!without.includes('--add-dir'));

        const withDir = claudeChatArgs({ ...base, claudeProfile, permission }, resume, 'hello', stagedDir);
        assert.ok(withDir.includes('--restricted'));
        const idx = withDir.indexOf('--add-dir');
        assert.ok(idx > 0);
        assert.equal(withDir[idx + 1], stagedDir);
        assert.deepEqual(
          [...withDir.slice(0, idx), ...withDir.slice(idx + 2)],
          without,
          'adding --add-dir must not alter any profile, permission or session flag',
        );
      }
    }
  }
});

test('claudeChat forwards --add-dir to spawned CLI, rejects unsafe paths, and classifies unsupported flag errors', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-adddir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const staged = path.join(dir, 'turn-123456');
  fs.mkdirSync(staged, { mode: 0o700 });

  const chat = {
    id: randomUUID(),
    agent: 'claude-code' as const,
    cwd: dir,
    model: '',
    title: 'Test',
    updatedAt: new Date().toISOString(),
    turnId: randomUUID(),
    status: 'working' as const,
  };

  assert.throws(() => claudeChat('/bin/false')(chat, false, 'hi', () => {}, [], { addDir: 'relative/path' }));
  assert.throws(() => claudeChat('/bin/false')(chat, false, 'hi', () => {}, [], { addDir: '--evil' }));

  const argsFile = path.join(dir, 'argv.json');
  const fakeOk = path.join(dir, 'fake-ok.mjs');
  fs.writeFileSync(
    fakeOk,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } }) + '\\n');
  } else if (msg.type === 'user') {
    process.stdout.write(JSON.stringify({ type: 'result', session_id: msg.session_id, subtype: 'success', result: 'ok' }) + '\\n');
    rl.close();
  }
});
`,
    { mode: 0o755 },
  );

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), 5000);
    const runtime = claudeChat(fakeOk)(chat, false, 'check file', event => {
      if (event.type === 'end') {
        clearTimeout(timer);
        runtime.close();
        if (event.error) reject(new Error(event.error));
        else resolve();
      }
    }, [], { addDir: staged });
  });
  const spawnedArgs = JSON.parse(fs.readFileSync(argsFile, 'utf8')) as string[];
  assert.ok(spawnedArgs.includes('--restricted'));
  assert.equal(spawnedArgs[spawnedArgs.indexOf('--add-dir') + 1], staged);

  // If an older CLI rejects --add-dir, surface an actionable error without broadening access.
  const fakeUnsupported = path.join(dir, 'fake-unsupported.mjs');
  fs.writeFileSync(
    fakeUnsupported,
    `#!/usr/bin/env node\nprocess.stderr.write("error: unknown option '--add-dir'\\n");\nprocess.exit(1);\n`,
    { mode: 0o755 },
  );
  const endEvent = await new Promise<Extract<ChatEvent, { type: 'end' }>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), 5000);
    const runtime = claudeChat(fakeUnsupported)(chat, false, 'check file', event => {
      if (event.type === 'end') {
        clearTimeout(timer);
        runtime.close();
        resolve(event);
      }
    }, [], { addDir: staged });
  });
  assert.match(endEvent.error!, /external file attachments in restricted mode/i);
});

test('only successful, matched Claude edits and writes supply review patches', () => {
  const events: ChatEvent[] = [];
  const rpc = claudeProtocol({ id: 'chat', cwd: '/project' }, 'edit', () => {}, e => events.push(e));
  rpc.start();
  const oversized = 'x'.repeat(160_000);
  for (const [id, name, input] of [
    ['edit', 'Edit', { file_path: 'a.ts', old_string: 'old', new_string: 'new' }],
    ['write', 'Write', { file_path: 'b.ts', content: 'created' }],
    ['large', 'Write', { file_path: 'big.ts', content: oversized }],
    ['malformed', 'Edit', { file_path: 'odd.ts' }],
    ['failed', 'Write', { file_path: 'c.ts', content: 'failed' }],
  ] as const) {
    rpc.receive({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
    rpc.receive({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: id === 'failed' }] } });
  }
  assert.deepEqual(events.filter(e => e.type === 'edited'), [
    { type: 'edited', itemId: 'edit', paths: ['a.ts'], changes: [{ path: 'a.ts', kind: 'update', diff: '@@\n-old\n+new' }] },
    { type: 'edited', itemId: 'write', paths: ['b.ts'], changes: [{ path: 'b.ts', kind: 'add', diff: 'created' }] },
    { type: 'edited', itemId: 'large', paths: ['big.ts'], changes: [{ path: 'big.ts', kind: 'add', diff: oversized }] },
    { type: 'edited', itemId: 'malformed', paths: ['odd.ts'], invalidEvidence: true },
  ]);
});
