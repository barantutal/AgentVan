import assert from 'node:assert/strict';
import test from 'node:test';
import { activeAgentTabs, stepSession, switchShortcut, updateRecent, waitingSessions } from '../src/sessionSwitching.ts';

const agents = ['a', 'b', 'c', 'd'].map((id) => ({ id, currentSessionId: 's-' + id }));

test('cycling respects the supplied tab order, wraps both ways and handles missing selections', () => {
  const visible = [agents[2], agents[0], agents[3]];
  assert.equal(stepSession(visible, 'c', 1).id, 'a');
  assert.equal(stepSession(visible, 'c', -1).id, 'd');
  assert.equal(stepSession(visible, 'd', 1).id, 'c');
  assert.equal(stepSession(visible, 'b', 1).id, 'c');
  assert.equal(stepSession(visible, undefined, -1).id, 'd');
  assert.equal(stepSession([], 'b', -1), undefined);
});

test('recent visits are unique and exclude closed terminals and non-agent selections', () => {
  const visited = updateRecent(['b', 'c', 'a', 'closed'], agents, 'a');
  assert.deepEqual(visited, ['a', 'b', 'c']);
  assert.deepEqual(updateRecent(visited, agents, 'shell'), visited);
  assert.deepEqual(updateRecent(visited, agents.slice(1), 'c'), ['c', 'b']);
});

test('waiting visits skip working and seen sessions without losing the current position', () => {
  const sessions = {
    's-a': { status: 'needs_permission' },
    's-b': { status: 'waiting', unread: true },
    's-c': { status: 'working' },
    's-d': { status: 'error' },
  };
  assert.equal(stepSession(agents, 'a', 1, waitingSessions(agents, sessions)).id, 'b');
  sessions['s-b'].unread = false;
  const waiting = waitingSessions(agents, sessions);
  assert.deepEqual(waiting.map((t) => t.id), ['a', 'd']);
  assert.equal(stepSession(agents, 'b', 1, waiting).id, 'd');
  assert.equal(stepSession(agents, 'd', 1, waiting).id, 'a');
  assert.equal(stepSession(agents, 'c', 1, waitingSessions(agents, {})), undefined);
});

test('browser tab shortcuts, terminal Ctrl+E and composition remain untouched', () => {
  const ctrl = { ctrlKey: true };
  const shift = { ...ctrl, shiftKey: true };
  assert.equal(switchShortcut({ ...ctrl, key: 'Tab' }, false), undefined);
  assert.equal(switchShortcut({ ...ctrl, key: 'Tab' }, true), 'next');
  assert.equal(switchShortcut({ ...shift, key: 'Tab' }, true), 'previous');
  assert.equal(switchShortcut({ ...ctrl, key: 'e' }, true), undefined);
  assert.equal(switchShortcut({ ...shift, key: 'ArrowLeft' }, false), 'previous');
  assert.equal(switchShortcut({ ...shift, key: 'ArrowRight' }, false), 'next');
  assert.equal(switchShortcut({ ...shift, key: 'ArrowDown' }, false), 'waiting');
  assert.equal(switchShortcut({ ...shift, key: ' ' }, false), 'recent');
  assert.equal(switchShortcut({ metaKey: true, key: 'e' }, true), 'recent');
  assert.equal(switchShortcut({ metaKey: true, shiftKey: true, key: 'J' }, true), 'waiting');
  assert.equal(switchShortcut({ ...shift, key: ' ', isComposing: true }, false), undefined);
});

test('Active restores the first matching tab and excludes old or hidden idle sessions', () => {
  const now = Date.now();
  const sessions = {
    's-a': { status: 'unknown', lastActivityAt: new Date(now - 3600000).toISOString() },
    's-b': { status: 'waiting', lastActivityAt: new Date(now - 60000).toISOString() },
    's-c': { status: 'waiting', lastActivityAt: new Date(now).toISOString() },
    's-d': { status: 'working', lastActivityAt: null },
  };
  const hidden = new Set(['c', 'd']);
  assert.deepEqual(activeAgentTabs(agents, sessions, hidden, 15, now), [agents[1], agents[3]]);
  assert.deepEqual(activeAgentTabs(agents, sessions, hidden, 0, now), [agents[3]]);
});
