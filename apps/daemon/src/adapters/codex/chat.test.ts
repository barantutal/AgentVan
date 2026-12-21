import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatSummary } from '@agentvan/shared';
import type { ChatEvent } from '../../chat/service.ts';
import { codexProtocol } from './chat.ts';

const chat: ChatSummary = {
  id: 'local', agent: 'codex', title: 'Test', model: 'example', turnId: 'local-turn',
  status: 'working', cwd: '/example', updatedAt: '',
};
const thread = { thread: { id: 'native' }, cwd: chat.cwd, sandbox: { type: 'readOnly', networkAccess: false },
  approvalPolicy: 'on-request', approvalsReviewer: 'user', modelProvider: 'openai' };
const params = { threadId: 'native', turnId: 'turn' };
const changes = [{ path: '/example/file', kind: { type: 'update', move_path: null }, diff: '-old\n+new' }];
const approval = { id: 9, method: 'item/fileChange/requestApproval', params: { ...params, itemId: 'diff' } };
function fixture(custom: Partial<ChatSummary> = {}) {
  const events: ChatEvent[] = [];
  const sent: any[] = [];
  const rpc = codexProtocol({ ...chat, ...custom }, 'prompt', msg => sent.push(msg), e => events.push(e));
  rpc.start();
  const receive = rpc.receive;
  receive({ id: 'init', result: {} });
  function begin() {
    receive({ id: 'account', result: { account: { type: 'chatgpt' } } });
    receive({ id: 'config', result: { config: { mcp_servers: { local: {} } } } });
    receive({ id: 'thread', result: thread });
    receive({ id: 'turn', result: { turn: { id: 'turn' } } });
  }
  function notify(method: string, extra: object) {
    receive({ method, params: { ...params, ...extra } });
  }
  return { rpc, receive, sent, events, begin, notify };
}

test('Codex resumes the stored thread, filters duplicated streamed text and targets the native turn for stop', () => {
  const { rpc, sent, events, begin, notify } = fixture({ sessionId: 'native' });
  begin();
  const resume = sent.find(m => m.method === 'thread/resume');
  assert.equal(resume.params.threadId, 'native');
  assert.equal(resume.params.config.mcp_servers.local.enabled, false);
  assert.equal(sent.at(-1).params.clientUserMessageId, chat.turnId);
  notify('item/agentMessage/delta', { itemId: 'a', delta: 'hello' });
  notify('item/completed', { item: { type: 'agentMessage', id: 'a', text: 'hello' } });
  notify('item/agentMessage/delta', { turnId: 'other', itemId: 'b', delta: 'wrong' });
  assert.equal(events.filter(e => e.type === 'text').length, 1);
  rpc.interrupt();
  assert.deepEqual(sent.at(-1).params, params);
  notify('turn/completed', { turn: { id: 'turn', status: 'interrupted' } });
  assert.equal(events.at(-1)?.type, 'end');
});

test('Codex refuses a different thread, unsafe sandbox, auto-review or API key login', () => {
  for (const invalid of [{ cwd: '/other' }, { approvalsReviewer: 'auto_review' },
    { sandbox: { type: 'workspaceWrite' } }, { thread: { id: 'wrong' } }]) {
    const { receive, sent, events } = fixture({ sessionId: 'native' });
    receive({ id: 'thread', result: { ...thread, ...invalid } });
    assert.equal(events.at(-1)?.type, 'end');
    assert.ok(!sent.some(m => m.method === 'turn/start'));
  }
  const { receive, events } = fixture();
  receive({ id: 'account', result: { account: { type: 'apiKey' } } });
  assert.equal(events.at(-1)?.type, 'end');
});

test('patch approvals use the displayed item, resolve once and cannot grant a root', () => {
  for (const allow of [true, false]) {
    const { begin, receive, events, sent, notify } = fixture();
    begin();
    notify('item/started', { item: { id: 'diff', type: 'fileChange', changes } });
    receive(approval);
    const event = events.at(-1)!;
    assert.equal(event.type, 'request');
    assert.equal(event.request.tool, 'Patch');
    assert.equal(event.request.changes[0]?.diff, changes[0]?.diff);
    event.answer(allow);
    event.answer(!allow);
    assert.deepEqual(sent.filter(m => m.id === 9), [{ id: 9, result: { decision: allow ? 'accept' : 'decline' } }]);
    receive({ ...approval, id: 10, params: { ...approval.params, grantRoot: '/example' } });
    assert.equal(sent.at(-1).result.decision, 'decline');
  }
});

test('a changed or expired patch cannot be approved later', () => {
  for (const changed of [false, true]) {
    const { begin, receive, events, sent, notify } = fixture();
    begin();
    notify('item/started', { item: { id: 'diff', type: 'fileChange', changes } });
    receive(approval);
    const event = events.at(-1)!;
    assert.equal(event.type, 'request');
    if (changed) notify('item/fileChange/patchUpdated', { itemId: 'diff', changes: [] });
    else notify('serverRequest/resolved', { requestId: 9 });
    assert.equal(events.at(-1)?.type, changed ? 'end' : 'cancel');
    event.answer(true);
    assert.ok(!sent.some(m => m.id === 9));
  }
});

test('both question protocols route a selection to its original request', () => {
  const { begin, notify, receive, events, sent } = fixture();
  begin();
  notify('item/completed', { item: { type: 'agentMessage', id: 'q', questions: [{ title: 'Choose', options: ['Blue'] }] } });
  const asyncQuestion = events.at(-1)!;
  assert.equal(asyncQuestion.type, 'request');
  asyncQuestion.answer(true, 'Blue');
  assert.equal(sent.at(-1).method, 'turn/steer');
  assert.equal(sent.at(-1).params.expectedTurnId, 'turn');
  receive({ method: 'item/tool/requestUserInput', id: 'input', params: {
    ...params, questions: [{ id: 'q1', question: 'Choose', options: [{ label: 'Green' }] }],
  } });
  const direct = events.at(-1)!;
  assert.equal(direct.type, 'request');
  direct.answer(true, 'Green');
  assert.deepEqual(sent.at(-1), { id: 'input', result: { answers: { q1: { answers: ['Green'] } } } });
});

test('only a completed approved patch records a chat edit', () => {
  for (const status of ['completed', 'failed', 'declined']) {
    const { begin, receive, events, notify } = fixture();
    begin();
    notify('item/started', { item: { id: 'diff', type: 'fileChange', changes } });
    receive(approval);
    const event = events.at(-1)!;
    assert.equal(event.type, 'request');
    event.answer(status !== 'declined');
    assert.equal(events.filter(e => e.type === 'edited').length, 0);
    notify('item/completed', { item: { id: 'diff', type: 'fileChange', status } });
    assert.deepEqual(events.filter(e => e.type === 'edited'),
      status === 'completed' ? [{ type: 'edited', paths: ['/example/file'] }] : []);
  }
});

test('Codex forks only the first turn, then resumes the copy and rejects a reused source ID', () => {
  const source = { id: 'original', mode: 'fork' as const, revision: 'v1' };
  const first = fixture({ source });
  first.begin();
  const fork = first.sent.find(m => m.method === 'thread/fork');
  assert.equal(fork.params.threadId, source.id);
  assert.equal(fork.params.sandbox, 'read-only');
  assert.equal(first.sent.at(-1).method, 'turn/start');
  const next = fixture({ source, sessionId: 'native' });
  next.begin();
  assert.equal(next.sent.find(m => m.method === 'thread/resume').params.threadId, 'native');
  const unrelated = fixture({ source });
  unrelated.receive({ id: 'thread', result: { ...thread, thread: { id: 'other', forkedFromId: 'different' } } });
  assert(!unrelated.sent.some(m => m.method === 'turn/start'));
  const bad = fixture({ source: { ...source, id: 'native' } });
  bad.begin();
  assert(!bad.sent.some(m => m.method === 'turn/start'));
  assert.equal(bad.events.at(-1)?.type, 'end');
});

test('Codex sends the chosen effort with the turn and the priority tier with the thread', () => {
  const plain = fixture();
  plain.begin();
  assert.equal(plain.sent.find(m => m.method === 'thread/start').params.serviceTier, undefined);
  assert.equal(plain.sent.find(m => m.method === 'turn/start').params.effort, undefined);
  const tuned = fixture({ effort: 'high', fast: true, sessionId: 'native' });
  tuned.begin();
  assert.equal(tuned.sent.find(m => m.method === 'thread/resume').params.serviceTier, 'priority');
  assert.equal(tuned.sent.find(m => m.method === 'turn/start').params.effort, 'high');
});
