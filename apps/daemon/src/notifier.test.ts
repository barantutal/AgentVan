import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentVanNotification, EventEnvelope, ServerMessage } from '@agentvan/shared';
import { openDb } from './db.ts';
import { decide, Notifier, oneLine } from './notifier.ts';
import { SessionService } from './sessions.ts';
import { Settings } from './settings.ts';
import type { StatusState } from './status.ts';
import { Store } from './store.ts';

const AT = '2026-11-17T09:00:00.000Z';
const SID = 'fad1bfc1-083e-40f0-a635-27b753fbf5e7';
const working: StatusState = { status: 'working', unread: false, attention: null };
const done: StatusState = { status: 'waiting', unread: true, attention: null };
const asking: StatusState = {
  status: 'needs_permission',
  unread: false,
  attention: { reason: 'question', tool: 'AskUserQuestion', message: 'Tea or coffee?', since: AT },
};

test('decide: entering an attention state notifies, staying in it does not', () => {
  assert.deepEqual(decide(working, asking, { kind: 'attention.needed', reason: 'question' }), {
    kind: 'question',
    detail: 'Tea or coffee?',
    repeat: false,
  });
  assert.deepEqual(decide(working, done, { kind: 'turn.ended', lastMessage: 'All tests pass.' }), {
    kind: 'done',
    detail: 'All tests pass.',
    repeat: false,
  });
  assert.equal(decide(done, done, { kind: 'turn.ended' }), null);
  assert.equal(decide(asking, working, { kind: 'tool.finished', tool: 'Bash', ok: true }), null);
});

test('decide: a second permission request right after the first notifies again', () => {
  const second: StatusState = {
    status: 'needs_permission',
    unread: false,
    attention: { reason: 'permission', tool: 'Bash', message: 'rm -rf dist', since: '2026-11-17T09:00:05.000Z' },
  };
  assert.equal(decide(asking, second, { kind: 'attention.needed', reason: 'permission', tool: 'Bash' })?.kind, 'permission');
});

test('decide: the idle reminder repeats only while the session is unanswered', () => {
  const idle = { kind: 'attention.needed', reason: 'idle' } as const;
  assert.deepEqual(decide(done, done, idle), { kind: 'done', detail: undefined, repeat: true });
  assert.equal(decide(done, { ...done, unread: false }, idle), null);
});

test('oneLine strips markdown and clips', () => {
  assert.equal(oneLine('## Done\n\n**All** `tests` pass.'), 'Done All tests pass.');
  assert.equal(oneLine('x'.repeat(300), 10), `${'x'.repeat(9)}…`);
});

function fixture() {
  const db = openDb(':memory:');
  const store = new Store(db);
  const settings = new Settings(db);
  const native: AgentVanNotification[] = [];
  const notifier = new Notifier(store, settings, (n) => native.push(n));
  const sessions = new SessionService(store);
  sessions.onEvent = (prev, row, event) => notifier.sessionEvent(prev, row, event);
  const sent: AgentVanNotification[] = [];
  store.on('change', (m: ServerMessage) => {
    if (m.type === 'notify') sent.push(m.notification);
  });
  const event = (e: EventEnvelope['event']) =>
    sessions.handleEvent({
      session: { agentKind: 'claude-code', agentSessionId: SID },
      terminalId: 't1a2b3c4d',
      cwd: '/Users/me/projects/shop',
      transcriptPath: null,
      at: AT,
      event: e,
      raw: {},
    });
  return { notifier, settings, native, sent, event };
}

test('notifier: panels get the notification; the daemon notifies natively only when no panel can', () => {
  const f = fixture();
  const panel = {};
  f.notifier.panelConnected(panel);

  f.event({ kind: 'turn.started' });
  f.event({ kind: 'attention.needed', reason: 'permission', tool: 'Bash', message: 'npm test' });
  assert.equal(f.sent.length, 1);
  assert.deepEqual(
    { title: f.sent[0]?.title, body: f.sent[0]?.body, terminalId: f.sent[0]?.terminalId },
    { title: 'shop · Needs permission: Bash', body: 'New session\nnpm test', terminalId: 't1a2b3c4d' },
  );
  // The connected panel has no notification permission: the daemon shows it.
  assert.equal(f.native.length, 1);

  f.notifier.panelCapability(panel, true);
  f.event({ kind: 'tool.finished', tool: 'Bash', ok: true });
  f.event({ kind: 'turn.ended', lastMessage: 'Tests pass.' });
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1]?.kind, 'done');
  assert.equal(f.native.length, 1);
});

test('notifier: settings turn kinds off', () => {
  const f = fixture();
  f.settings.update({ notifyDone: false });
  f.event({ kind: 'turn.started' });
  f.event({ kind: 'turn.ended' });
  assert.equal(f.sent.length, 0);
  f.event({ kind: 'turn.started' });
  f.event({ kind: 'attention.needed', reason: 'question', tool: 'AskUserQuestion' });
  assert.equal(f.sent.length, 1);
  assert.throws(() => f.settings.update({ notifyAttention: 'yes' }));
});

test('chat approval and question notifications route to the local chat and respect preferences', () => {
  const { native, sent, notifier, settings } = fixture();
  const chat = { id: 'local', sessionId: SID, agent: 'codex', title: 'Review', cwd: '/example/shop', model: '',
    turnId: 'turn', status: 'approval', updatedAt: AT } as const;
  notifier.chatRequest(chat, { id: 'edit', tool: 'Patch', changes: [{ kind: 'add', path: 'file', diff: 'private-data' }] });
  assert.equal(native.length, 1);
  assert.equal(sent[0]!.chatId, 'local');
  assert.equal(sent[0]!.kind, 'permission');
  assert.doesNotMatch(sent[0]!.body, /private-data/);
  const panel = {};
  notifier.panelConnected(panel);
  notifier.panelCapability(panel, true);
  const question = { id: 'q', tool: 'AskUserQuestion' as const, questions: [{ id: 'q', question: 'Pick', options: ['Blue'].map(label => ({ label })), multiSelect: false, allowCustom: false }] };
  notifier.chatRequest(chat, question);
  assert.equal(sent[1]!.kind, 'question');
  assert.equal(native.length, 1);
  settings.update({ notifyAttention: false });
  notifier.chatRequest(chat, question);
  assert.equal(sent.length, 2);
});

test('external session notifications include host tag, respect notifyExternal, and work on live transcript transitions', () => {
  const db = openDb(':memory:');
  const store = new Store(db);
  const settings = new Settings(db);
  const native: AgentVanNotification[] = [];
  const sent: AgentVanNotification[] = [];
  const notifier = new Notifier(store, settings, (n) => native.push(n));
  const sessions = new SessionService(store, {
    externalMonitoringEnabled: () => settings.get().monitorExternalSessions,
  });
  sessions.onEvent = (prev, row, event) => notifier.sessionEvent(prev, row, event);
  store.on('change', (m: ServerMessage) => {
    if (m.type === 'notify') sent.push(m.notification);
  });

  const now = new Date().toISOString();
  const later = new Date(Date.now() + 2000).toISOString();
  const extId = 'ext-notify-session';

  // Live external hook event with host label.
  sessions.handleEvent({
    session: { agentKind: 'claude-code', agentSessionId: extId },
    terminalId: null,
    cwd: '/Users/me/projects/shop',
    transcriptPath: null,
    at: now,
    event: { kind: 'turn.started' },
    raw: {},
  });
  store.setExternalHost(extId, 'iTerm2');
  sessions.handleEvent({
    session: { agentKind: 'claude-code', agentSessionId: extId },
    terminalId: null,
    cwd: '/Users/me/projects/shop',
    transcriptPath: null,
    at: later,
    event: { kind: 'attention.needed', reason: 'permission', tool: 'Bash', message: 'npm test' },
    raw: {},
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.title, 'shop (iTerm2) · Needs permission: Bash');
  assert.equal(sent[0]?.terminalId, null);

  // Turning off notifyExternal suppresses external notifications.
  settings.update({ notifyExternal: false });
  sessions.handleEvent({
    session: { agentKind: 'claude-code', agentSessionId: extId },
    terminalId: null,
    cwd: '/Users/me/projects/shop',
    transcriptPath: null,
    at: new Date(Date.now() + 4000).toISOString(),
    event: { kind: 'turn.ended', lastMessage: 'Done' },
    raw: {},
  });
  assert.equal(sent.length, 1);
  db.close();
});
