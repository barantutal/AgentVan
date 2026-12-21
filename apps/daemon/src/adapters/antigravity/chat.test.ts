import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatSummary } from '@agentvan/shared';
import type { ChatEvent } from '../../chat/service.ts';
import { antigravityProtocol } from './chat.ts';

const chat: ChatSummary = { id: 'local', title: 'Test', agent: 'antigravity', cwd: '/example', status: 'working',
  turnId: 'turn', model: 'example-low', sessionId: 'native', updatedAt: '' };
const session = { sessionId: 'native', modes: { currentModeId: 'default' }, models: { availableModels: [{ modelId: chat.model }] } };
const input = { Path: '/example/file', Target: 'before', Replacement: 'after' };
const edit = { name: 'edit_file', kind: 'edit', toolCallId: 'edit', status: 'pending', rawInput: input, args: input,
  content: [{ type: 'diff', path: input.Path, oldText: input.Target, newText: input.Replacement }] };
const options = [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }];
const permission = { sessionId: 'native', toolCall: edit, options };

function fixture() {
  const sent: any[] = [];
  const events: ChatEvent[] = [];
  const rpc = antigravityProtocol(chat, 'message', m => sent.push(m), e => events.push(e));
  const receive = rpc.receive;
  const update = (update: object, sessionId = 'native') => receive({ method: 'session/update', params: { sessionId, update } });
  const ask = (params: object = permission) => receive({ method: 'session/request_permission', id: 7, params });
  rpc.start();
  receive({ id: 'init', result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  function start() {
    receive({ id: 'session', result: session });
    receive({ id: 'model', result: {} });
  }
  return { sent, events, rpc, receive, ask, update, start };
}

test('Antigravity filters load replay, other sessions and thoughts, then cancels the current prompt', () => {
  const { sent, events, rpc, receive, update, start } = fixture();
  assert.equal(sent.at(-1).method, 'session/load');
  const chunk = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } };
  update(chunk);
  start();
  assert.equal(sent.at(-2).params.modelId, chat.model);
  assert.equal(sent.at(-1).method, 'session/prompt');
  update(chunk, 'other');
  update({ ...chunk, sessionUpdate: 'agent_thought_chunk' });
  update(chunk);
  rpc.interrupt();
  assert.equal(sent.at(-1).method, 'session/cancel');
  update(chunk);
  receive({ id: 'prompt', result: { stopReason: 'cancelled' } });
  assert.deepEqual(events.map(e => e.type), ['session', 'text', 'end']);
});

test('Antigravity cannot silently change session, permission mode or selected model', () => {
  for (const change of [{ sessionId: 'other' }, { modes: { currentModeId: 'auto' } }, { models: {} }]) {
    const { sent, events, receive } = fixture();
    receive({ id: 'session', result: { ...session, ...change } });
    assert.equal(events.at(-1)?.type, 'end');
    assert.ok(!sent.some(m => m.method === 'session/prompt'));
  }
});

test('Antigravity requires an exact diff with a one-time choice and reports only confirmed edits', () => {
  const { sent, events, ask, start, update } = fixture();
  start();
  for (const patch of [{ options: [] }, { sessionId: 'other' }, { toolCall: { ...edit, name: 'run_command' } },
    { toolCall: { ...edit, rawInput: { ...input, Target: 'different' } } }]) {
    ask({ ...permission, ...patch });
    assert.equal(sent.at(-1).result.outcome.outcome, 'cancelled');
  }
  assert.ok(!events.some(e => e.type === 'request'));
  ask();
  const event = events.at(-1)!;
  assert.equal(event.type, 'request');
  event.answer(true);
  event.answer(false);
  assert.deepEqual(sent.at(-1).result.outcome, { outcome: 'selected', optionId: 'yes' });
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'completed' });
  assert.deepEqual(events.at(-1), { type: 'edited', paths: [input.Path] });
});

test('Antigravity invalidates a permission when its contents change during review', () => {
  const { sent, events, ask, start, update } = fixture();
  start();
  ask();
  const event = events.at(-1)!;
  assert.equal(event.type, 'request');
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'pending', content: [] });
  event.answer(true);
  assert.equal(events.at(-1)?.type, 'end');
  assert.ok(!sent.some(m => m.result?.outcome?.optionId === 'yes'));
});
