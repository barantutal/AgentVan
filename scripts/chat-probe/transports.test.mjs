import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claude, codex } from './transports.mjs';
import claudeTrace from './fixtures/claude.json' with { type: 'json' };
import codexTrace from './fixtures/codex.json' with { type: 'json' };

function probe(factory, step) {
  const sent = [];
  const events = [];
  const state = { step, deltas: 0 };
  const client = factory({ cwd: '/example', check: assert.ok, send: m => sent.push(m) });
  const receive = m => client.receive(m, state, e => events.push(e), () => { state.done = true; });
  if (factory === codex) {
    receive({ id: 'thread', result: {
      thread: { id: 'sample' }, sandbox: { type: 'readOnly' }, approvalPolicy: 'on-request',
      approvalsReviewer: 'user', modelProvider: 'openai',
    } });
    events.length = 0;
    state.done = false;
    receive({ method: 'turn/started', params: { threadId: 'sample', turn: { id: 'active' } } });
  }
  return { sent, events, state, receive, client };
}

test('Claude sends a single interrupt and waits for the matching acknowledgment and result', () => {
  const { sent, events, state, receive, client } = probe(claude, 'interrupt');
  const chunk = { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'one' } } };
  receive(chunk);
  receive(chunk);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].request.subtype, 'interrupt');
  receive({ type: 'control_response', response: { subtype: 'success', request_id: sent[0].request_id } });
  assert.ok(!state.done);
  receive({ type: 'result', session_id: client.session, is_error: true });
  assert.ok(state.interrupted && state.done);
  assert.deepEqual(events, claudeTrace.events.find(e => e.step === 'interrupt').events);
});

test('Claude declines edits and never treats a different tool as a question', () => {
  for (const step of ['deny', 'question']) {
    const { sent, receive, state } = probe(claude, step);
    receive({ type: 'control_request', request_id: 'request', request: {
      subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: '/example/probe.txt' },
    } });
    assert.equal(sent[0].response.response.behavior, 'deny');
    assert.equal(Boolean(state.denied), step === 'deny');
  }
});

test('Codex rejects a stale request and declines the active edit', () => {
  const { sent, receive } = probe(codex, 'deny');
  const approval = turnId => ({ id: 1, method: 'item/fileChange/requestApproval', params: { threadId: 'sample', turnId } });
  assert.throws(() => receive(approval('stale')), /identity/);
  assert.equal(sent.length, 0);
  receive(approval('active'));
  assert.deepEqual(sent, [{ id: 1, result: { decision: 'decline' } }]);
});

test('Codex routes a message question to the active turn once', () => {
  const { sent, events, receive, state } = probe(codex, 'question');
  const params = { threadId: 'sample', turnId: 'active' };
  const item = { type: 'agentMessage', questions: [{ options: ['Indigo', 'Amber'] }] };
  const message = { method: 'item/completed', params: { ...params, item } };
  receive(message);
  receive(message);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'turn/steer');
  assert.equal(sent[0].params.expectedTurnId, 'active');
  receive({ id: 'answer', result: { turnId: 'active' } });
  receive({ method: 'item/agentMessage/delta', params: { ...params, delta: 'Indigo' } });
  receive({ method: 'item/completed', params: { ...params, item: { type: 'agentMessage', text: 'Indigo' } } });
  receive({ method: 'turn/completed', params: { threadId: 'sample', turn: { id: 'active', status: 'completed' } } });
  assert.ok(state.answered && state.done);
  assert.equal(state.reply, 'Indigo');
  assert.deepEqual(events, codexTrace.events.find(e => e.step === 'question').events);
});
