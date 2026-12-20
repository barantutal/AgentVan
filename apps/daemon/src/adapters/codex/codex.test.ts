import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodexAdapter, foldLine } from './index.ts';
import { emptySummary } from '../types.ts';

const id = '12345678-1234-1234-1234-123456789abc';
const adapter = createCodexAdapter({ port: 5180 });

test('Codex starts without a fabricated session ID and resumes the real UUID', () => {
  const launch = adapter.buildLaunch({ cwd: '/project', sessionId: '', model: 'gpt-5.4', effort: 'high', permissionMode: 'acceptEdits', initialPrompt: '--hello' });
  assert.equal(adapter.capabilities.presetSessionId, false);
  assert.ok(launch.args.includes('model_reasoning_effort="high"'));
  assert.ok(launch.args.includes('workspace-write'));
  assert.deepEqual(launch.args.slice(-2), ['--', '--hello']);
  assert.ok(!launch.args.includes('--dangerously-bypass-approvals-and-sandbox'));
  const resume = adapter.buildLaunch({ cwd: '/project', sessionId: id, resume: id });
  assert.equal(resume.args[0], 'resume');
  assert.equal(resume.args.at(-1), id);
});

test('Codex defaults to fullscreen and supports inline for new and resumed sessions', () => {
  for (const resume of [undefined, id]) {
    const base = { cwd: '/project', sessionId: id, resume };
    const fullscreen = adapter.buildLaunch(base).args;
    assert.ok(fullscreen.includes('tui.alternate_screen="always"'));
    assert.ok(!fullscreen.includes('--no-alt-screen'));
    const inline = adapter.buildLaunch({ ...base, codexDisplayMode: 'inline' }).args;
    assert.ok(inline.includes('--no-alt-screen'));
    assert.ok(!inline.includes('tui.alternate_screen="always"'));
  }
});

test('Codex auto mode never requests approval but retains the workspace sandbox', () => {
  for (const resume of [undefined, id]) {
    const { args } = adapter.buildLaunch({ cwd: '/project', sessionId: id, resume, permissionMode: 'auto' });
    assert.equal(args[args.indexOf('--sandbox') + 1], 'workspace-write');
    assert.equal(args[args.indexOf('--ask-for-approval') + 1], 'never');
    assert.ok(!args.includes('danger-full-access'));
    assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
  }
});

test('rollout parsing indexes conversation once, context and project metadata', () => {
  const s = emptySummary();
  const record = (type: string, payload: object) => foldLine(s, JSON.stringify({ type, payload, timestamp: '2026-11-20T00:00:00Z' }));
  record('session_meta', { cwd: '/project', git: { branch: 'main' } });
  record('turn_context', { model: 'gpt-5.4' });
  assert.equal(record('event_msg', { type: 'user_message', message: 'Hello' })[0]?.kind, 'user');
  assert.equal(record('response_item', { type: 'message', role: 'user' }).length, 0);
  assert.equal(record('event_msg', { type: 'agent_message', message: 'Hi' })[0]?.kind, 'assistant');
  record('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 123 } } });
  assert.equal(s.contextTokens, 123);
  assert.equal(s.messageCount, 2);
  assert.equal(s.firstPrompt, 'Hello');
  assert.equal(s.model, 'gpt-5.4');
  assert.equal(s.cwd, '/project');
  assert.equal(adapter.sessionIdFromTranscript(`2026/11/20/rollout-date-${id}.jsonl`), id);
});

test('rollout parsing: effort from the turn context, compaction estimate instead of zero', () => {
  const s = emptySummary();
  const record = (type: string, payload: object) => foldLine(s, JSON.stringify({ type, payload, timestamp: '2026-11-20T00:00:00Z' }));
  record('turn_context', { model: 'gpt-6.2', effort: 'medium' });
  assert.equal(s.effort, 'medium');
  record('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 448_303, total_tokens: 448_601 } } });
  assert.equal(s.contextTokens, 448_303);
  record('compacted', { message: '' });
  assert.equal(s.contextTokens, null, 'the pre-compaction size no longer applies');
  record('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 0, total_tokens: 49_555 } } });
  assert.equal(s.contextTokens, 49_555);
  assert.equal(s.contextEstimated, true);
  record('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 0, total_tokens: 0 } } });
  assert.equal(s.contextTokens, 49_555, 'an empty count is not a context size');
  record('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 36_293, total_tokens: 36_354 } } });
  assert.equal(s.contextTokens, 36_293);
  assert.equal(s.contextEstimated, false);
});

test('hooks map Codex real session and terminal identity', () => {
  const p = { session_id: id, cwd: '/project', hook_event_name: 'SessionStart' };
  assert.equal(adapter.parseEvent(p, {}).length, 0);
  const [event] = adapter.parseEvent(p, { 'x-agentvan-terminal': 't12345678' });
  assert.equal(event?.session.agentSessionId, id);
  assert.equal(event?.event.kind, 'session.started');
  assert.equal(event?.terminalId, 't12345678');
});

test('current rollout item_completed events contain conversation text', () => {
  const s = emptySummary();
  const record = (type: string, text: string) => foldLine(s, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type, content: [{ type: 'text', text }] } } }));
  assert.equal(record('UserMessage', 'Hello')[0]?.kind, 'user');
  assert.equal(record('AgentMessage', 'Answer')[0]?.kind, 'assistant');
  assert.equal(s.messageCount, 2);
});

test('Codex retains compaction source and native turn identities', () => {
  const headers = { 'x-agentvan-terminal': 't12345678' };
  const compact = { session_id: id, hook_event_name: 'SessionStart', source: 'compact' };
  assert.deepEqual(adapter.parseEvent(compact, headers)[0]?.event, { kind: 'session.started', source: 'compact' });
  for (const hook_event_name of ['UserPromptSubmit', 'PostToolUse', 'Stop']) {
    const payload = { session_id: id, hook_event_name, turn_id: 'turn-1' };
    assert.equal(adapter.parseEvent(payload, headers)[0]?.turnId, 'turn-1');
  }
});
