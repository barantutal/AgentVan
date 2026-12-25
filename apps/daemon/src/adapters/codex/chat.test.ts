import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatSummary } from '@agentvan/shared';
import type { ChatEvent } from '../../chat/service.ts';
import { codexChatArgs, codexProtocol } from './chat.ts';

const chat: ChatSummary = {
  id: 'local', agent: 'codex', title: 'Test', model: 'example', turnId: 'local-turn',
  status: 'working', cwd: '/example', updatedAt: '',
};
const thread = { thread: { id: 'native' }, cwd: chat.cwd, sandbox: { type: 'readOnly', networkAccess: false },
  approvalPolicy: 'on-request', approvalsReviewer: 'user', modelProvider: 'openai' };
const params = { threadId: 'native', turnId: 'turn' };
const changes = [{ path: '/example/file', kind: { type: 'update', move_path: null }, diff: '-old\n+new' }];
const approval = { id: 9, method: 'item/fileChange/requestApproval', params: { ...params, itemId: 'diff' } };
function fixture(custom: Partial<ChatSummary> = {}, prompt = 'prompt') {
  const events: ChatEvent[] = [];
  const sent: any[] = [];
  const rpc = codexProtocol({ ...chat, ...custom }, prompt, msg => sent.push(msg), e => events.push(e));
  rpc.start();
  const receive = rpc.receive;
  receive({ id: 'init', result: {} });
  function begin() {
    receive({ id: 'account', result: { account: { type: 'chatgpt' } } });
    receive({ id: 'config', result: { config: { mcp_servers: { local: {} } } } });
    receive({ id: 'thread', result: thread });
    if (sent.at(-1).method === 'turn/start') receive({ id: 'turn', result: { turn: { id: 'turn' } } });
  }
  function notify(method: string, extra: object) {
    receive({ method, params: { ...params, ...extra } });
  }
  return { rpc, receive, sent, events, begin, notify };
}

test('Codex compaction waits for native completion and never submits a literal prompt', () => {
  const { begin, sent, receive, notify, events } = fixture({ sessionId: 'native' }, '/compact');
  begin();
  assert.equal(sent.at(-1).method, 'thread/compact/start');
  receive({ id: 'compact', result: {} });
  assert.equal(events.at(-1)?.type, 'session');
  notify('turn/started', { turn: { id: 'compact-turn' } });
  notify('turn/completed', { turn: { id: 'compact-turn', status: 'completed' } });
  assert.equal(events.at(-2)?.type, 'text');
  assert.equal(events.at(-1)?.type, 'end');
  assert.ok(!sent.some(m => m.method === 'turn/start'));
});

test('Codex goals use native continuation across turns and stop when the goal completes', () => {
  const { begin, sent, receive, notify, events } = fixture({}, '/goal pass tests');
  begin();
  const goal = { threadId: 'native', objective: 'pass tests', status: 'active' };
  assert.deepEqual(sent.at(-1), { id: 'goal', method: 'thread/goal/set', params: { ...goal, origin: 'user' } });
  receive({ id: 'goal', result: { goal } });
  for (const id of ['first', 'second']) {
    notify('turn/started', { turn: { id } });
    assert.ok(!events.some(e => e.type === 'end'));
    notify('turn/completed', { turn: { id, status: 'completed' } });
    assert.equal(sent.at(-1).method, 'thread/goal/get');
    receive({ id: sent.at(-1).id, result: { goal: { ...goal, status: id === 'first' ? 'active' : 'complete' } } });
  }
  assert.ok(!sent.some(m => m.method === 'turn/start'));
  assert.equal(events.filter(e => e.type === 'end').length, 1);
  assert.ok(events.some(e => e.type === 'text' && e.text.includes('complete')));
});

test('Codex goal controls operate only on the bound thread and Stop pauses continuation', () => {
  for (const [suffix, method] of [['', 'get'], [' clear', 'clear'], [' pause', 'set'], [' resume', 'set']]) {
    const { begin, sent, rpc, notify } = fixture({ sessionId: 'native' }, '/goal' + suffix);
    begin();
    assert.equal(sent.at(-1).method, 'thread/goal/' + method);
    assert.equal(sent.at(-1).params.threadId, 'native');
    if (suffix === ' resume') {
      assert.equal(sent.at(-1).params.status, 'active');
      notify('turn/started', { turn: { id: 'now' } });
      rpc.interrupt();
      assert.equal(sent.at(-2).params.status, 'paused');
      assert.equal(sent.at(-1).method, 'turn/interrupt');
    }
  }
});

test('Codex skill invocation resolves only the enabled path in the confirmed project', () => {
  for (const enabled of [false, true]) {
    const { begin, sent, receive, events } = fixture({}, '/skill:pdf check the file');
    begin();
    assert.equal(sent.at(-1).method, 'skills/list');
    const skill = { name: 'pdf', path: '/skills/pdf/SKILL.md', enabled };
    receive({ id: 'skills', result: { data: [
      { cwd: '/other', skills: [{ ...skill, enabled: true, path: '/wrong' }] },
      { cwd: chat.cwd, skills: [skill] },
    ] } });
    if (enabled) assert.deepEqual(sent.at(-1).params.input, [
      { type: 'text', text: '$pdf check the file', text_elements: [] },
      { type: 'skill', name: 'pdf', path: skill.path },
    ]);
    else {
      assert.ok(!sent.some(m => m.method === 'turn/start'));
      assert.equal(events.at(-1)?.type, 'end');
    }
  }
});

test('Codex distinguishes depleted workspace credits from a usage limit without copying diagnostics', () => {
  for (const [message, expected, expectedKind] of [
    ['Your workspace is out of credits. Add credits to continue.', /workspace is out of credits/i, 'credits_depleted'],
    ["You've hit your usage limit.", /usage limit.*reset/i, 'usage_limit'],
  ] as const) {
    const { begin, notify, events } = fixture();
    begin();
    const error = { codexErrorInfo: 'usageLimitExceeded', message: message + ' private', additionalDetails: 'private' };
    notify('turn/completed', { turn: { id: 'turn', status: 'failed', error } });
    const end = events.at(-1)!;
    assert.equal(end.type, 'end');
    assert.equal(end.errorKind, expectedKind);
    assert.match(end.error!, expected);
    assert.doesNotMatch(end.error!, /private/);
  }
});

test('Codex identifies depleted credits even when turn/start itself is rejected', () => {
  const { receive, events } = fixture();
  receive({ id: 'thread', result: thread });
  receive({ id: 'turn', error: { message: 'Your workspace is out of credits. Add credits to continue.',
    data: { codexErrorInfo: 'usageLimitExceeded' } } });
  const end = events.at(-1)!;
  assert.equal(end.type, 'end');
  assert.match(end.error!, /workspace is out of credits/i);
});

test('Codex uses a terminal error for the active turn when completion lacks details', () => {
  const { begin, notify, events } = fixture();
  begin();
  notify('error', { willRetry: false, error: { codexErrorInfo: 'rateLimitExceeded' } });
  assert.equal(events.at(-1)?.type, 'session');
  notify('turn/completed', { turn: { id: 'turn', status: 'failed', error: null } });
  const end = events.at(-1)!;
  assert.equal(end.type, 'end');
  assert.equal(end.errorKind, undefined);
  assert.match(end.error!, /rate limit/i);
  assert.doesNotMatch(end.error!, /credits|usage limit/i);
});

test('Codex completion takes precedence over earlier error notifications', () => {
  for (const status of ['completed', 'failed']) {
    const { begin, notify, events } = fixture();
    begin();
    notify('error', { willRetry: false, error: { codexErrorInfo: 'usageLimitExceeded' } });
    const error = status === 'failed' ? { codexErrorInfo: 'contextWindowExceeded' } : null;
    notify('turn/completed', { turn: { id: 'turn', status, error } });
    const end = events.at(-1)!;
    assert.equal(end.type, 'end');
    if (status === 'completed') assert.equal(end.error, undefined);
    else {
      assert.equal(end.errorKind, undefined);
      assert.match(end.error!, /context window/i);
    }
  }
});

test('Codex ignores unrelated and retryable quota errors and keeps unknown failures private', () => {
  const { begin, notify, events } = fixture();
  begin();
  const error = { codexErrorInfo: 'usageLimitExceeded' };
  notify('error', { willRetry: false, error, turnId: 'other' });
  notify('error', { willRetry: false, error, threadId: 'other' });
  notify('error', { willRetry: true, error });
  notify('turn/completed', { turn: { id: 'turn', status: 'failed', error: { message: 'private 429' } } });
  assert.deepEqual(events.at(-1), { type: 'end', error: 'Codex did not complete the turn. Check the project before continuing.' });
});

test('Codex tool selection is independent of Full access, sandbox and reviewer', () => {
  for (const codexProfile of [undefined, 'core', 'lean', 'full'] as const) {
    const args = codexChatArgs({ ...chat, codexProfile, permission: 'supervised' });
    assert.deepEqual(codexChatArgs({ ...chat, codexProfile, permission: 'full' }), args);
    const enabled = (name: string) => args[args.indexOf(name) - 1] === '--enable';
    assert.ok(args.includes(codexProfile ? 'web_search="live"' : 'web_search="disabled"'));
    assert.equal(enabled('multi_agent'), codexProfile === 'lean' || codexProfile === 'full');
    assert.ok(args.includes('agents.enabled=' + enabled('multi_agent')));
    assert.equal(enabled('hooks'), false);
    for (const name of ['apps', 'plugins', 'browser_use']) assert.equal(enabled(name), codexProfile === 'full');
    const { begin, sent } = fixture({ codexProfile, permission: 'supervised' });
    begin();
    const start = sent.find(m => m.method === 'thread/start').params;
    assert.equal(start.config['mcp_servers.local.enabled'], codexProfile === 'full' ? undefined : false);
    assert.equal(start.sandbox, 'read-only');
    assert.equal(start.approvalPolicy, 'on-request');
    assert.equal(start.approvalsReviewer, 'user');
    assert.equal(start.config['features.request_permissions_tool'], true);
  }
  assert.deepEqual(codexChatArgs({ ...chat, permission: 'deny-edits', codexProfile: 'full' }), codexChatArgs(chat));
});

const mcpCall = { id: 'mcp-item', type: 'mcpToolCall', server: 'fixture', tool: 'ping', arguments: { value: 'hello' } };
const mcpRequest = { id: 88, method: 'mcpServer/elicitation/request', params: {
  ...params, serverName: 'fixture', mode: 'form', message: 'Run ping?',
  requestedSchema: { type: 'object', properties: {} },
  _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'ping', tool_params: mcpCall.arguments },
} };

test('Codex MCP review is bound to the active invocation and consumed once', () => {
  for (const allow of [true, false]) {
    const { begin, notify, receive, events, sent } = fixture({ codexProfile: 'full' });
    begin();
    notify('item/started', { item: mcpCall });
    receive(mcpRequest);
    const pending = events.at(-1)!;
    assert.equal(pending.type, 'request');
    assert.equal(pending.request.tool, 'CodexTool');
    assert.equal(pending.request.name, 'fixture / ping');
    assert.deepEqual(pending.request.input, mcpCall.arguments);
    pending.answer(allow);
    pending.answer(!allow);
    assert.deepEqual(sent.filter(m => m.id === 88), [{ id: 88, result: {
      action: allow ? 'accept' : 'decline', content: allow ? {} : null, _meta: null,
    } }]);
    notify('item/completed', { item: { ...mcpCall, status: 'completed' } });
    assert.deepEqual(events.at(-1), { type: 'result', key: 'mcp-item', status: 'Completed' });
  }
});

test('Codex declines ambiguous forms, missing turns and mismatched MCP tool inputs', () => {
  for (const override of [{ mode: 'url' }, { serverName: 'other' }, { turnId: null },
    { requestedSchema: { type: 'object', properties: { password: {} } } },
    { _meta: { ...mcpRequest.params._meta, tool_params: { value: 'different' } } }]) {
    const { begin, notify, receive, events, sent } = fixture({ codexProfile: 'full' });
    begin();
    notify('item/started', { item: mcpCall });
    receive({ ...mcpRequest, params: { ...mcpRequest.params, ...override } });
    assert.equal(sent.at(-1).result.action, 'decline');
    assert.ok(!events.some(e => e.type === 'request'));
  }
  const { begin, notify, receive, sent } = fixture({ codexProfile: 'lean' });
  begin();
  notify('item/started', { item: mcpCall });
  receive(mcpRequest);
  assert.equal(sent.at(-1).result.action, 'decline');
});

test('Codex shows native web and agent activity without copying the delegation prompt', () => {
  const { begin, notify, events } = fixture({ codexProfile: 'lean' });
  begin();
  notify('item/started', { item: { type: 'webSearch', id: 'w', query: 'query' } });
  notify('item/started', { item: { type: 'collabAgentToolCall', id: 'a', tool: 'spawnAgent', prompt: 'private' } });
  assert.deepEqual(events.slice(-2), [
    { type: 'tool', key: 'w', name: 'WebSearch', detail: 'query' },
    { type: 'tool', key: 'a', name: 'Agent', detail: 'spawnAgent' },
  ]);
});

test('Codex connects completed-only activity cards to child threads and keeps their output separate', () => {
  const { begin, notify, events, receive } = fixture({ codexProfile: 'lean' });
  begin();
  const activity = { type: 'subAgentActivity', id: 'start', kind: 'started', model: 'example',
    agentThreadId: 'child', agentPath: '/root/reviewer' };
  notify('item/completed', { item: activity });
  const child = { threadId: 'child', turnId: 'child-turn' };
  notify('turn/started', { ...child, turn: { id: 'child-turn' } });
  notify('item/agentMessage/delta', { ...child, itemId: 'message', delta: 'First' });
  notify('item/agentMessage/delta', { ...child, itemId: 'message', delta: ' answer' });
  notify('item/completed', { ...child, item: { type: 'agentMessage', id: 'message', text: 'First answer' } });
  const command = { type: 'commandExecution', id: 'cmd', commandActions: [{ type: 'read', path: '/repo/file.ts' }] };
  notify('item/started', { ...child, item: command });
  notify('item/completed', { ...child, item: { ...command, status: 'completed' } });
  notify('thread/tokenUsage/updated', { ...child, tokenUsage: { total: { totalTokens: 4321 } } });
  notify('item/completed', { ...child, item: { type: 'agentMessage', id: 'next', text: 'Done' } });
  notify('turn/completed', { ...child, turn: { id: 'child-turn', status: 'completed' } });
  notify('item/completed', { item: { ...activity, id: 'finish', kind: 'completed' } });
  notify('item/agentMessage/delta', { itemId: 'message', delta: 'Parent reply' });
  const updates = events.filter(e => e.type === 'subagent');
  assert.equal(updates[0]?.role, 'reviewer');
  assert.equal(updates[0]?.model, 'example');
  assert.equal(updates[0]?.status, 'running');
  assert.equal(updates.at(-1)?.status, 'completed');
  assert.ok(updates.every(e => e.id === 'child'));
  assert.ok(updates.some(e => e.tokens === 4321));
  assert.ok(updates.some(e => e.activity === 'Reading file.ts'));
  assert.deepEqual(updates.flatMap(e => e.item?.kind === 'assistant' ? [e.item.text] : []), ['First', ' answer', 'Done']);
  assert.deepEqual(updates.find(e => e.item?.kind === 'result')?.item, { kind: 'result', key: 'cmd', status: 'Completed' });
  assert.deepEqual(events.filter(e => e.type === 'tool').map(e => e.subagentId), ['child', 'child']);
  assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.text), ['Parent reply']);
  assert.ok(!events.some(e => e.type === 'end'));
  // A read-only context never inherits the parent's approval authority.
  receive({ ...approval, params: { ...approval.params, ...child } });
  assert.equal(events.at(-1)?.type, 'end');
  assert.ok(!events.some(e => e.type === 'request'));
});

test('Codex handles interruption, renewed activity and late child completion without losing failures', () => {
  const { begin, notify, events } = fixture({ codexProfile: 'lean' });
  begin();
  const activity = (kind: string) => notify('item/completed', { item: {
    type: 'subAgentActivity', id: kind, kind, agentThreadId: 'worker', agentPath: '/root/worker',
  } });
  const change = (type: string) => notify('thread/status/changed', { threadId: 'worker', status: { type } });
  const status = () => events.filter(e => e.type === 'subagent').at(-1)?.status;
  activity('started');
  change('idle');
  assert.equal(status(), 'running');
  activity('interrupted');
  assert.equal(status(), 'stopped');
  change('active');
  assert.equal(status(), 'running');
  change('systemError');
  activity('completed');
  assert.equal(status(), 'failed');
});

test('Codex resolves late spawn IDs, tracks multiple wait results and ignores unrelated threads', () => {
  const { begin, notify, events, receive } = fixture({ codexProfile: 'full' });
  begin();
  const spawn = { type: 'collabAgentToolCall', tool: 'spawnAgent', senderThreadId: 'native', prompt: 'private' };
  notify('item/started', { item: { ...spawn, id: 'a', receiverThreadIds: [] } });
  notify('item/completed', { item: { ...spawn, id: 'a', status: 'completed', receiverThreadIds: ['one'],
    agentsStates: { one: { status: 'pendingInit' } } } });
  assert.deepEqual(events.at(-1), { type: 'result', key: 'a', status: 'Completed', subagentId: 'one' });
  assert.equal(events.filter(e => e.type === 'subagent').at(-1)?.status, 'running');
  receive({ method: 'thread/started', params: { thread: { id: 'two', parentThreadId: 'native', agentNickname: 'Scout' } } });
  notify('item/completed', { item: { ...spawn, id: 'b', receiverThreadIds: ['two'] } });
  const wait = { ...spawn, id: 'wait', tool: 'wait', receiverThreadIds: ['one', 'two', 'other'], agentsStates: {
    one: { status: 'completed', message: 'Answer' }, two: { status: 'errored', message: 'private' },
    other: { status: 'completed', message: 'private' },
  } };
  notify('item/completed', { item: wait });
  notify('item/completed', { item: { ...wait, id: 'wait-again' } });
  assert.ok(!events.filter(e => e.type === 'result').at(-1)?.subagentId);
  const updates = events.filter(e => e.type === 'subagent');
  assert.ok(updates.some(e => e.id === 'two' && e.role === 'Scout'));
  assert.equal(updates.filter(e => e.id === 'one' && e.status).at(-1)?.status, 'completed');
  assert.equal(updates.filter(e => e.id === 'two').at(-1)?.status, 'failed');
  assert.equal(updates.filter(e => e.item?.kind === 'assistant').length, 1);
  assert.ok(!updates.some(e => e.id === 'other'));
  const count = events.length;
  receive({ method: 'thread/started', params: { thread: { id: 'other', parentThreadId: 'elsewhere' } } });
  notify('item/completed', { item: { ...spawn, id: 'bad', senderThreadId: 'other', receiverThreadIds: ['other'] } });
  notify('item/completed', { turnId: 'old', item: { ...spawn, id: 'stale', receiverThreadIds: ['other'] } });
  notify('item/agentMessage/delta', { threadId: 'other', itemId: 'x', delta: 'private' });
  assert.equal(events.length, count);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('Codex resumes the stored thread, filters duplicated streamed text and targets the native turn for stop', () => {
  const { rpc, sent, events, begin, notify } = fixture({ sessionId: 'native' });
  begin();
  const resume = sent.find(m => m.method === 'thread/resume');
  assert.equal(resume.params.threadId, 'native');
  assert.equal(resume.params.config['mcp_servers.local.enabled'], false);
  assert.equal(resume.params.config['features.request_permissions_tool'], false);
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
  asyncQuestion.answer(true, [['Blue']]);
  assert.equal(sent.at(-1).method, 'turn/steer');
  assert.equal(sent.at(-1).params.expectedTurnId, 'turn');
  receive({ method: 'item/tool/requestUserInput', id: 'input', params: {
    ...params, questions: [{ id: 'q1', question: 'Choose', options: [{ label: 'Green' }] }],
  } });
  const direct = events.at(-1)!;
  assert.equal(direct.type, 'request');
  direct.answer(true, [['Green']]);
  assert.deepEqual(sent.at(-1), { id: 'input', result: { answers: { q1: { answers: ['Green'] } } } });
});

test('only a completed approved patch records a chat edit and evidence', () => {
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
      status === 'completed'
        ? [{ type: 'edited', paths: ['/example/file'], itemId: 'diff', changes: [{ path: '/example/file', kind: 'update', diff: '-old\n+new', moveTo: undefined }] }]
        : []);
  }
});

test('Codex emits verified automatic patch evidence and flags discrepancies between accepted and completed patches', () => {
  // Approved patch whose completed payload differs from accepted data marks invalidEvidence.
  const mismatch = fixture();
  mismatch.begin();
  mismatch.notify('item/started', { item: { id: 'diff', type: 'fileChange', changes } });
  mismatch.receive(approval);
  const req = mismatch.events.at(-1)!;
  assert.equal(req.type, 'request');
  req.answer(true);
  mismatch.notify('item/completed', {
    item: {
      id: 'diff',
      type: 'fileChange',
      status: 'completed',
      changes: [{ path: '/example/file', kind: { type: 'update', move_path: null }, diff: '-old\n+tampered' }],
    },
  });
  const mismatchEdits = mismatch.events.filter(e => e.type === 'edited');
  assert.equal(mismatchEdits.length, 1);
  assert.equal(mismatchEdits[0]!.invalidEvidence, true);
  assert.equal(mismatchEdits[0]!.changes, undefined);
  assert.deepEqual(mismatchEdits[0]!.paths, ['/example/file']);

  // Full / auto mode verifies automatic patch on completion without approval request.
  for (const permission of ['full', 'auto'] as const) {
    const { receive, sent, events, notify } = fixture({ permission });
    receive({ id: 'account', result: { account: { type: 'chatgpt' } } });
    receive({ id: 'config', result: { config: { mcp_servers: {} } } });
    receive({
      id: 'thread',
      result: {
        thread: { id: 'native' },
        cwd: chat.cwd,
        sandbox: permission === 'full' ? { type: 'dangerFullAccess' } : { type: 'readOnly', networkAccess: false },
        approvalPolicy: permission === 'full' ? 'never' : 'on-request',
        approvalsReviewer: permission === 'auto' ? 'auto_review' : 'user',
        modelProvider: 'openai',
      },
    });
    receive({ id: 'turn', result: { turn: { id: 'turn' } } });
    assert.ok(sent.some(m => m.method === 'turn/start'));
    notify('item/started', { item: { id: 'auto-1', type: 'fileChange', changes } });
    notify('item/completed', { item: { id: 'auto-1', type: 'fileChange', status: 'completed', changes } });
    const edits = events.filter(e => e.type === 'edited');
    assert.equal(edits.length, 1);
    assert.equal(edits[0]!.itemId, 'auto-1');
    assert.equal(edits[0]!.invalidEvidence, undefined);
    assert.equal(edits[0]!.changes?.[0]?.diff, '-old\n+new');

    // Malformed completed changes in automatic mode flag invalidEvidence.
    notify('item/completed', { item: { id: 'auto-2', type: 'fileChange', status: 'completed', changes: [{ bad: true }] } });
    const invalidEdit = events.filter(e => e.type === 'edited').at(-1);
    assert.equal(invalidEdit?.itemId, 'auto-2');
    assert.equal(invalidEdit?.invalidEvidence, true);
    assert.equal(invalidEdit?.changes, undefined);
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

test('Codex clears priority tier and restores CLI defaults when switching model, effort or speed mid-chat', () => {
  // Switching from fast back to standard sends explicit null on thread/resume and turn/start when needed
  const downgraded = fixture({ model: 'gpt-5.3-codex', effort: 'low', fast: undefined, sessionId: 'native' });
  downgraded.receive({ id: 'account', result: { account: { type: 'chatgpt' } } });
  downgraded.receive({ id: 'config', result: { config: { mcp_servers: {} } } });
  const resumeParams = downgraded.sent.find(m => m.method === 'thread/resume').params;
  assert.equal(resumeParams.model, 'gpt-5.3-codex');
  assert.equal(resumeParams.serviceTier, null);
  downgraded.receive({ id: 'thread', result: { ...thread, serviceTier: 'priority' } });
  const turnParams = downgraded.sent.find(m => m.method === 'turn/start').params;
  assert.equal(turnParams.effort, 'low');
  assert.equal(turnParams.serviceTier, null);

  // Reverting to Default model / Default effort applies config.toml defaults on resume
  const reverted = fixture({ model: '', effort: undefined, fast: undefined, sessionId: 'native' });
  reverted.receive({ id: 'account', result: { account: { type: 'chatgpt' } } });
  reverted.receive({ id: 'config', result: { config: { mcp_servers: {}, model: 'gpt-5.4', model_reasoning_effort: 'medium' } } });
  assert.equal(reverted.sent.find(m => m.method === 'thread/resume').params.model, 'gpt-5.4');
  reverted.receive({ id: 'thread', result: thread });
  assert.equal(reverted.sent.find(m => m.method === 'turn/start').params.effort, 'medium');
});

const command = { id: 40, method: 'item/commandExecution/requestApproval', params: {
  ...params, itemId: 'cmd', command: 'gh repo view org/project', cwd: '/example', kind: 'command',
  reason: 'Check repository', networkApprovalContext: { host: 'api.github.com', protocol: 'https' },
} };
const access = { id: 41, method: 'item/permissions/requestApproval', params: {
  ...params, itemId: 'rights', cwd: '/example', permissions: {
    network: { enabled: true }, fileSystem: { read: ['/example/file'], write: null, entries: [
      { access: 'read', path: { type: 'path', path: '/example/file' } },
      { access: 'write', path: { type: 'special', value: { kind: 'tmpdir' } } },
    ] },
  },
} };

test('Codex command and access requests return only the reviewed decision, bound to the original RPC', () => {
  for (const allow of [true, false]) {
    const { begin, receive, sent, events } = fixture({ permission: 'supervised' });
    begin();
    assert.equal(sent.find(m => m.method === 'thread/start').params.config['features.request_permissions_tool'], true);
    receive(command);
    const first = events.at(-1)!;
    assert.equal(first.type, 'request');
    assert.equal(first.request.tool, 'Command');
    assert.equal(first.request.command, command.params.command);
    assert.equal(first.request.reason, command.params.reason);
    assert.deepEqual(first.request.network, command.params.networkApprovalContext);
    receive(structuredClone(access));
    const second = events.at(-1)!;
    assert.equal(second.type, 'request');
    assert.equal(second.request.tool, 'Permissions');
    assert.equal(second.request.network, true);
    assert.deepEqual(second.request.files, [{ access: 'read', path: '/example/file' },
      { access: 'write', path: 'Temporary directory' }]);
    assert.equal(sent.at(-1).method, 'turn/start');
    second.answer(allow);
    first.answer(allow);
    first.answer(!allow);
    assert.deepEqual(sent.slice(-2), [
      { id: 41, result: { permissions: allow ? access.params.permissions : {}, scope: 'turn' } },
      { id: 40, result: { decision: allow ? 'accept' : 'decline' } },
    ]);
  }
});

test('incomplete commands, stdin, unknown permissions and malformed paths fail closed', () => {
  const { begin, receive, sent, events } = fixture({ permission: 'supervised' });
  begin();
  for (const invalid of [{ command: null }, { cwd: '' }, { kind: 'writeStdin' }, { command: 'ls\u202e -l' },
    { networkApprovalContext: { protocol: 'https' } }, { availableDecisions: ['cancel'] }]) {
    receive({ ...command, params: { ...command.params, ...invalid } });
    assert.equal(sent.at(-1).result.decision, 'decline');
  }
  for (const permissions of [{}, { network: { enabled: true }, extra: true }, { fileSystem: { write: ['relative'] } },
    { fileSystem: { entries: [{ access: 'write', path: { type: 'special', value: { kind: 'unknown' } } }] } }]) {
    receive({ ...access, params: { ...access.params, permissions } });
    assert.deepEqual(sent.at(-1).result, { permissions: {}, scope: 'turn' });
  }
  assert.ok(!events.some(e => e.type === 'request' || e.type === 'end'));
});

test('an async question, patch and command coexist, cancellation targets only one and stop invalidates the rest', () => {
  const { begin, receive, sent, events, notify, rpc } = fixture({ permission: 'supervised' });
  begin();
  notify('item/completed', { item: { type: 'agentMessage', id: 'q', questions: [{ title: 'Color?', options: ['Blue'] }] } });
  notify('item/started', { item: { id: 'diff', type: 'fileChange', changes } });
  receive(approval);
  receive(command);
  const requests = events.filter(e => e.type === 'request');
  assert.deepEqual(requests.map(e => e.request.tool), ['AskUserQuestion', 'Patch', 'Command']);
  notify('serverRequest/resolved', { requestId: 40 });
  assert.deepEqual(events.at(-1), { type: 'cancel', id: requests[2]!.request.id });
  requests[2]!.answer(true);
  requests[1]!.answer(true);
  assert.deepEqual(sent.at(-1), { id: 9, result: { decision: 'accept' } });
  rpc.interrupt();
  requests[0]!.answer(true, [['Blue']]);
  assert.ok(!sent.some(m => m.id === 40 || m.method === 'turn/steer'));
});

test('Codex forms retain descriptions, text answers and question IDs without exposing secret forms', () => {
  const { begin, receive, sent, events } = fixture();
  begin();
  const direct = { method: 'item/tool/requestUserInput', id: 88, params: { ...params, questions: [
    { id: 'which', question: 'Target?', header: 'Test', options: [{ label: 'Chrome', description: 'Desktop' }] },
    { id: 'why', question: 'Why?', options: null },
  ] } };
  receive(direct);
  const event = events.at(-1)!;
  assert.equal(event.type, 'request');
  assert.equal(event.request.tool, 'AskUserQuestion');
  assert.equal(event.request.questions[0]?.options[0]?.description, 'Desktop');
  assert.equal(event.request.questions[0]?.allowCustom, false);
  assert.equal(event.request.questions[1]?.allowCustom, true);
  event.answer(true, [['Chrome'], ['Test focus']]);
  assert.deepEqual(sent.at(-1).result, { answers: { which: { answers: ['Chrome'] }, why: { answers: ['Test focus'] } } });
  receive({ ...direct, id: 89, params: { ...params, questions: [...direct.params.questions, { id: 'private', isSecret: true, question: 'Key?' }] } });
  assert.deepEqual(sent.at(-1).result, { answers: {} });
  assert.ok(!JSON.stringify(events).includes('Key?'));
});

test('steering binds to the current turn and rejects stale acknowledgements without terminating it', async () => {
  const { begin, receive, sent, events, rpc } = fixture();
  await assert.rejects(rpc.steer('early', 'Wait'));
  begin();
  const pending = rpc.steer('m1', 'Check the menu first');
  assert.equal(sent.at(-1).params.expectedTurnId, 'turn');
  assert.equal(sent.at(-1).params.clientUserMessageId, 'm1');
  receive({ id: sent.at(-1).id, result: { turnId: 'turn' } });
  await pending;
  const other = rpc.steer('m2', 'Wrong turn');
  receive({ id: sent.at(-1).id, result: { turnId: 'stale' } });
  await assert.rejects(other);
  assert.ok(!events.some(e => e.type === 'end'));
});

test('Codex verifies the selected reviewer and sandbox before sending any prompt', () => {
  for (const permission of ['auto', 'full'] as const) {
    const { begin, sent, events } = fixture({ permission });
    begin();
    const selected = sent.find(m => m.method === 'thread/start').params;
    assert.equal(selected.approvalsReviewer, permission === 'auto' ? 'auto_review' : 'user');
    assert.equal(selected.sandbox, permission === 'full' ? 'danger-full-access' : 'read-only');
    assert.equal(events.at(-1)?.type, 'end');
    assert.ok(!sent.some(m => m.method === 'turn/start'));
  }
});
