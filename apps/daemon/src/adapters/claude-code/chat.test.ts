import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatRequest, chatToolArgs, claudeChatArgs } from './chat.ts';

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
