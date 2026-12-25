import assert from 'node:assert/strict';
import test from 'node:test';

function storage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
}

// Run the same initial snapshot and navigation paths as the web panel, without a daemon.
let socket;
Object.defineProperties(globalThis, {
  localStorage: { value: storage() },
  sessionStorage: { value: storage() },
  location: { value: new URL('http://localhost') },
  WebSocket: { value: class { constructor() { socket = this; } } },
});

const { connect, newChatPane, useStore } = await import('../src/store.ts');
connect();
const { activate, showSidebar } = useStore.getState();
const active = () => useStore.getState().active;
const first = { id: 'first' };
const second = { id: 'second' };
function snapshot(chats) {
  socket.onmessage({ data: JSON.stringify({ type: 'snapshot', chats, sessions: [], terminals: [], episodes: [],
    settings: { launchSurface: 'chat', launchAgent: 'codex' }, chatAgents: ['codex'] }) });
}

test('Chats remembers the last selection across views and explicit New chat opens a draft', () => {
  snapshot([first, second]);
  assert.equal(active().id, '');
  activate({ kind: 'chat', id: second.id });
  activate({ kind: 'chat', id: first.id });
  showSidebar('sessions');
  assert.equal(sessionStorage.getItem('agentvan.chat'), null);
  assert.equal(localStorage.getItem('agentvan.lastChat'), first.id);
  showSidebar('chat');
  assert.deepEqual(active(), { kind: 'chat', id: first.id });
  activate(newChatPane());
  assert.equal(active().id, '');
});

test('returning from Memory restores the exact unsent pane', () => {
  const draft = newChatPane('/project', 'seed');
  activate(draft);
  showSidebar('memory');
  showSidebar('chat');
  assert.equal(active(), draft);
});

test('archived and missing chats open a fresh composer on return and reload', () => {
  for (const chats of [[{ ...first, archived: true }, second], [second]]) {
    snapshot([first, second]);
    activate({ kind: 'chat', id: first.id });
    showSidebar('sessions');
    snapshot(chats);
    showSidebar('chat');
    assert.equal(active().kind, 'chat');
    assert.equal(active().id, '');

    useStore.setState({ active: null, receivedSnapshot: false });
    sessionStorage.setItem('agentvan.chat', first.id);
    snapshot(chats);
    assert.equal(active().kind, 'chat');
    assert.equal(active().id, '');
  }
});
