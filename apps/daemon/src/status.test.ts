import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentEvent } from '@agentvan/shared';
import { applyInterrupt, applyUserAnswered, reduceStatus, type StatusState } from './status.ts';

const AT = '2026-11-17T09:00:00.000Z';
const initial: StatusState = { status: 'starting', unread: false, attention: null };
const run = (events: AgentEvent[], from: StatusState = initial) =>
  events.reduce((s, e) => reduceStatus(s, e, AT), from);

test('a normal turn: start, work, finish', () => {
  const s = run([
    { kind: 'session.started', source: 'new' },
    { kind: 'turn.started' },
    { kind: 'turn.ended' },
  ]);
  assert.deepEqual(s, { status: 'waiting', unread: true, attention: null });
});

test('a permission request needs attention, returns to working when the tool finishes', () => {
  const asking = run([
    { kind: 'session.started', source: 'new' },
    { kind: 'turn.started' },
    { kind: 'attention.needed', reason: 'permission', tool: 'Write' },
  ]);
  assert.equal(asking.status, 'needs_permission');
  assert.deepEqual(asking.attention, { reason: 'permission', tool: 'Write', message: undefined, since: AT });

  const after = reduceStatus(asking, { kind: 'tool.finished', tool: 'Write', ok: true }, AT);
  assert.deepEqual(after, { status: 'working', unread: false, attention: null });
});

test('an idle notification does not change status', () => {
  const waiting = run([{ kind: 'session.started', source: 'new' }, { kind: 'turn.started' }, { kind: 'turn.ended' }]);
  assert.deepEqual(reduceStatus(waiting, { kind: 'attention.needed', reason: 'idle' }, AT), waiting);
});

test('a tool finishing while working leaves the unread flag alone', () => {
  const working = run([{ kind: 'session.started', source: 'new' }, { kind: 'turn.started' }]);
  assert.deepEqual(reduceStatus(working, { kind: 'tool.finished', tool: 'Bash', ok: true }, AT), working);
});

test('late events for an ended session do not reopen it', () => {
  const ended = run([{ kind: 'session.started', source: 'new' }, { kind: 'session.ended', reason: 'exit' }]);
  assert.equal(reduceStatus(ended, { kind: 'attention.needed', reason: 'permission' }, AT).status, 'ended');
  assert.equal(reduceStatus(ended, { kind: 'tool.finished', tool: 'Bash', ok: true }, AT).status, 'ended');
});

test('resume reopens an ended session', () => {
  const s = run([
    { kind: 'session.started', source: 'new' },
    { kind: 'session.ended', reason: 'exit' },
    { kind: 'session.started', source: 'resume' },
  ]);
  assert.equal(s.status, 'waiting');
});

test('an error is marked unread', () => {
  const s = run([{ kind: 'session.started', source: 'new' }, { kind: 'turn.started' }, { kind: 'turn.failed' }]);
  assert.deepEqual(s, { status: 'error', unread: true, attention: null });
});

test('an Esc interrupt moves a working session to waiting, leaves a waiting one alone', () => {
  const working = run([{ kind: 'session.started', source: 'new' }, { kind: 'turn.started' }]);
  assert.deepEqual(applyInterrupt(working), { status: 'waiting', unread: false, attention: null });

  const waiting = run([{ kind: 'session.started', source: 'new' }, { kind: 'turn.started' }, { kind: 'turn.ended' }]);
  assert.deepEqual(applyInterrupt(waiting), waiting);
});

test('a user answer only has an effect while waiting for permission', () => {
  const asking = run([
    { kind: 'session.started', source: 'new' },
    { kind: 'turn.started' },
    { kind: 'attention.needed', reason: 'question', tool: 'AskUserQuestion' },
  ]);
  assert.equal(applyUserAnswered(asking).status, 'working');
  const working = run([{ kind: 'session.started', source: 'new' }, { kind: 'turn.started' }]);
  assert.deepEqual(applyUserAnswered(working), working);
});

test('compaction preserves the current turn, permission and unread states', () => {
  const working = run([{ kind: 'turn.started' }]);
  const asking = run([{ kind: 'attention.needed', reason: 'permission', tool: 'Bash' }], working);
  const unread = run([{ kind: 'turn.ended' }], working);
  for (const state of [working, asking, unread]) {
    assert.deepEqual(reduceStatus(state, { kind: 'session.started', source: 'compact' }, AT), state);
  }
  assert.equal(reduceStatus(working, { kind: 'session.started', source: 'resume' }, AT).status, 'waiting');
  const ended = run([{ kind: 'session.ended', reason: 'exit' }, { kind: 'turn.ended' }]);
  assert.equal(ended.status, 'ended');
});
