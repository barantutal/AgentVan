import assert from 'node:assert/strict';
import test from 'node:test';
import { launchProjects, menuBarRows, quickLaunchRequest, todayLabel } from '../src/menuBar.ts';

const cwd = '/private/path/project';
const chat = { id: 'c', agent: 'codex', cwd, title: 'secret prompt', status: 'approval' };
const run = { id: 'r', cwd, phase: 'running', goal: 'secret prompt', pendingDecision: { kind: 'approve_plan' } };
const terminal = { id: 't', agentKind: 'claude-code', cwd, currentSessionId: 's' };
const session = { id: 's', status: 'working', title: 'secret prompt' };

test('current turn, approval wait and orchestration wall time have separate clocks', () => {
  const now = Date.now();
  const ago = minutes => new Date(now - minutes * 60_000).toISOString();
  const state = {
    terminals: { t: { ...terminal, createdAt: ago(200) } },
    sessions: { s: { ...session, turnStartedAt: ago(8) } },
    chats: { c: { ...chat, updatedAt: ago(0.2), turnStartedAt: ago(45) } },
    orchestrationRuns: { r: { ...run, pendingDecision: null, createdAt: ago(132) } },
  };
  assert.deepEqual(menuBarRows(state, now).map(row => row.label.split(' · ').at(-1)), ['8m', '<1m', '2h 12m']);
  state.sessions.s = { status: 'needs_permission', attention: { since: ago(2) } };
  assert.match(menuBarRows(state, now)[0].label, / · 2m$/);
});

test('today deduplicates chat and transcript, includes closed sessions, excludes external work and resets at midnight', () => {
  const midnight = new Date(2026, 11, 24).getTime();
  const state = {
    sessions: {
      c: { id: 'c', origin: 'panel', dailyUsage: { midnight, tokens: 1000 } },
      closed: { id: 'closed', origin: 'panel', dailyUsage: { midnight, tokens: 123 } },
      other: { id: 'other', origin: 'external', dailyUsage: { midnight, tokens: 100, costUsd: 50 } },
    },
    chats: { c: { ...chat, dailyUsage: { midnight, tokens: 1000, costUsd: 1.25 } } },
    orchestrationRuns: { r: { dailyUsage: { midnight, tokens: 10, costUsd: 0.25 } } },
  };
  assert.equal(todayLabel(state, midnight), 'Today · 1,133 tokens · $1.50 reported (partial)');
  assert.equal(todayLabel(state, new Date(2026, 11, 25).getTime()), 'Today · No usage reported');
  assert.equal(todayLabel({ ...state, chats: {}, orchestrationRuns: {} }, midnight), 'Today · 1,123 tokens · Cost unavailable');
});

test('project shortcuts deduplicate folders and use agent-specific launch preferences', () => {
  const projects = launchProjects({ terminals: { t: terminal }, chats: { c: chat } });
  assert.equal(projects.length, 1);
  assert.equal(projects[0].label, 'project');
  const settings = { launchModel: 'opus', launchEffort: 'high', launchProfile: 'core',
    launchPermissionMode: 'plan', launchCodexDisplayMode: 'inline' };
  const claude = quickLaunchRequest('claude-code', cwd, settings);
  assert.equal(claude.profile, 'core');
  assert.equal(claude.model, 'opus');
  const codex = quickLaunchRequest('codex', cwd, settings);
  assert.equal(codex.codexDisplayMode, 'inline');
  assert.equal(codex.permissionMode, 'plan');
  assert.equal(codex.model, undefined);
  assert.equal(codex.prompt, undefined);
});

test('only live work and actual requests count, with no prompt or command text', () => {
  const state = {
    sessions: { s: session, old: { status: 'needs_permission' } },
    terminals: { t: terminal, shell: { ...terminal, agentKind: 'shell' }, closed: { ...terminal, closedAt: 'today' } },
    chats: { c: chat, archived: { ...chat, archived: true }, done: { ...chat, status: 'ready' } },
    orchestrationRuns: { r: run, paused: { ...run, phase: 'paused', pendingDecision: null } },
  };
  assert.deepEqual(menuBarRows(state), [
    { kind: 'terminal', id: 't', waiting: false, label: 'Claude Code · project · Terminal' },
    { kind: 'chat', id: 'c', waiting: true, label: 'Codex · project · Chat request' },
    { kind: 'orchestration', id: 'r', waiting: true, label: 'Orchestrator · project · approve plan' },
  ]);
  for (const status of ['waiting', 'ended', 'error', 'unknown']) {
    state.sessions.s = { ...session, status, unread: true };
    assert.equal(menuBarRows(state).length, 2);
  }
  for (const [reason, label] of [['question', 'Question'], ['permission', 'Bash']]) {
    state.sessions.s = { status: 'needs_permission', attention: { reason, tool: 'Bash', message: 'secret command' } };
    assert.deepEqual(menuBarRows(state)[0], { kind: 'terminal', id: 't', waiting: true, label: 'Claude Code · project · ' + label });
  }
});

test('live external sessions appear in the menu bar without leaking prompts or duplicating chats', () => {
  const now = Date.now();
  const ago = minutes => new Date(now - minutes * 60_000).toISOString();
  const state = {
    terminals: {},
    chats: { c: { ...chat, sessionId: 'chat-sess', status: 'ready' } },
    orchestrationRuns: {},
    sessions: {
      'chat-sess': { id: 'chat-sess', origin: 'external', terminalId: null, agentKind: 'codex', cwd, status: 'working' },
      ext1: {
        id: 'ext1', origin: 'external', terminalId: null, agentKind: 'claude-code', cwd,
        status: 'working', title: 'secret prompt', externalHost: 'iTerm2', turnStartedAt: ago(4),
      },
      ext2: {
        id: 'ext2', origin: 'external', terminalId: null, agentKind: 'codex', cwd,
        status: 'needs_permission', attention: { reason: 'permission', tool: 'Bash', message: 'rm -rf /', since: ago(1) },
      },
      extEnded: { id: 'extEnded', origin: 'external', terminalId: null, agentKind: 'claude-code', cwd, status: 'ended' },
    },
  };
  assert.deepEqual(menuBarRows(state, now), [
    { kind: 'session', id: 'ext1', waiting: false, label: 'Claude Code · project · iTerm2 · 4m' },
    { kind: 'session', id: 'ext2', waiting: true, label: 'Codex · project · Bash · External · 1m' },
  ]);
});

test('the live panel publishes changes, routes clicks and clears the menu on disconnect', async t => {
  let socket, open;
  const updates = [], launches = [];
  globalThis.window = { agentvanDesktop: { menuBar: {
    update: rows => updates.push(rows),
    onOpen(listener) { open = listener; return () => { open = null; }; },
  } } };
  globalThis.location = new URL('http://localhost');
  globalThis.WebSocket = class { constructor() { socket = this; } };
  globalThis.fetch = async () => new Response('{}', { status: 401 });
  const { connect, useStore } = await import('../src/store.ts');
  t.after(() => { if (open) socket.onclose(); });
  connect();
  const send = message => socket.onmessage({ data: JSON.stringify(message) });
  send({ type: 'snapshot', chats: [chat], terminals: [terminal], sessions: [session],
    orchestrationRuns: [run], settings: {}, episodes: [] });
  assert.equal(updates[0].length, 3);
  send({ type: 'session', session: { ...session, lastAssistantText: 'streamed output' } });
  assert.equal(updates.length, 1);
  for (const { kind, id } of updates[0]) {
    open({ kind, id });
    assert.equal(useStore.getState().active.kind, kind);
    assert.equal(useStore.getState().active.id, id);
  }
  send({ type: 'chat', chat: { ...chat, status: 'ready' } });
  assert.equal(updates.at(-1).length, 2);
  open({ kind: 'chat', id: chat.id });
  assert.equal(useStore.getState().active.kind, 'orchestration');
  useStore.setState({ tabFilter: 'active', mode: 'grid', hiddenTabs: ['t'] });
  open({ kind: 'terminal', id: 't' });
  assert.equal(useStore.getState().tabFilter, 'active');
  assert.equal(useStore.getState().mode, 'tabs');
  send({ type: 'session', session: { ...session, status: 'needs_permission' } });
  open({ kind: 'terminal', id: 't' });
  assert.equal(useStore.getState().tabFilter, 'hidden');
  useStore.setState({ openAgentTerminal: async request => { launches.push(request); return terminal; } });
  open({ kind: 'launch', agent: 'codex', project: 'terminal:t' });
  open({ kind: 'launch', agent: 'codex', project: 'terminal:t' });
  await Promise.resolve();
  assert.deepEqual(launches.map(req => req.cwd), [cwd]);
  open({ kind: 'launch', agent: 'shell', project: 'terminal:t' });
  open({ kind: 'launch', agent: 'codex', project: '/untrusted' });
  assert.equal(launches.length, 1);
  assert.equal(useStore.getState().launcher.agent, 'codex');
  socket.onclose();
  assert.equal(updates.at(-1), null);
  assert.equal(open, null);
});
