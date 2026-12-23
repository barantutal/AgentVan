import test from 'node:test';
import assert from 'node:assert/strict';
import { mobileSnapshot, foregroundAlerts, iosFeedback, isAppendedMessage } from '../phone/native.ts';

test('bubble motion skips initial, prepended, streamed and replaced history', () => {
  const page = ['a:0', 'a:1'];
  assert.equal(isAppendedMessage(page, undefined, 0), false);
  assert.equal(isAppendedMessage(['older:0', ...page], 'a:1', 1), false);
  assert.equal(isAppendedMessage(page, 'a:1', 0), false);
  assert.equal(isAppendedMessage([...page, 'a:2'], 'a:1', 0), false);
  assert.equal(isAppendedMessage(page, 'missing', 0), false);
  assert.equal(isAppendedMessage(page, null, 0), true);
  assert.equal(isAppendedMessage([...page, 'b:0', 'b:1'], 'a:1', 2), true);
});

test('iOS feedback is optional and a detached handler cannot fail an action', () => {
  assert.equal(iosFeedback({}), undefined);
  assert.equal(iosFeedback({ webkit: { messageHandlers: {} } }), undefined);
  const events = [];
  const agentvanHaptic = {
    postMessage(event) {
      events.push(event);
      if (event === 'error') throw new Error('detached');
    },
  };
  const send = iosFeedback({ webkit: { messageHandlers: { agentvanHaptic } } });
  assert.deepEqual(events, []);
  send('selection');
  send('success');
  send('error');
  assert.deepEqual(events, ['selection', 'success', 'error']);
});

test('foreground alerts skip initial state, coalesce polls and keep details private', () => {
  const read = foregroundAlerts();
  const chat = { id: 'private', grant: 'g', turnId: 't', status: 'working' };
  const state = { chats: [chat], approvals: [{ id: 'existing' }] };
  assert.equal(read(state), undefined);
  chat.action = 'decide';
  chat.question = true;
  assert.deepEqual(read(state), { kind: 'question', sequence: 1 });
  assert.deepEqual(read(state), { kind: 'question', sequence: 1 });
  delete chat.action;
  chat.status = 'ready';
  assert.deepEqual(read(state), { kind: 'ready', sequence: 2 });
  state.approvals.push({ id: 'private', input: 'secret' });
  assert.deepEqual(read(state), { kind: 'approval', sequence: 3 });
  read();
  assert.equal(read(state), undefined);
  chat.status = 'working';
  read(state);
  chat.grant = 'new';
  chat.status = 'error';
  assert.equal(read(state), undefined);
});

test('a desktop-only approval replaces the working count without exposing or granting a decision', () => {
  const chat = { id: '1', title: 'Test', status: 'working', restriction: 'tools' };
  assert.equal(mobileSnapshot([chat], 1).working, 1);
  chat.status = 'approval';
  assert.deepEqual(mobileSnapshot([chat], 2), {
    updated: 2, working: 0, waiting: 1, rows: [{ id: '1', title: 'Test', status: 'On desktop' }],
  });
  assert.equal(mobileSnapshot([{ ...chat, archived: true }], 3).waiting, 0);
  assert.equal(mobileSnapshot([{ ...chat, status: 'ready' }], 4).waiting, 0);
});

test('native switcher exposes only active chat labels and aggregate workload', () => {
  const chats = [
    { id: '1', title: 'Fix', project: 'private', grant: 'private', status: 'approval', action: 'decide' },
    { id: '2', project: 'App', model: 'private', status: 'working' },
    { id: '3', title: 'private', archived: true, status: 'ready' },
  ];
  assert.deepEqual(mobileSnapshot(chats, 100), {
    updated: 100, waiting: 1, working: 1,
    rows: [{ id: '1', title: 'Fix', status: 'Needs you' }, { id: '2', title: 'App', status: 'working' }],
  });
});
