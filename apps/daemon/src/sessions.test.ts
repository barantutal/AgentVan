import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentKind, EventEnvelope, ServerMessage } from '@agentvan/shared';
import { foldLine } from './adapters/codex/index.ts';
import { Watchdog } from './watchdog.ts';
import { emptySummary } from './adapters/types.ts';
import { openDb } from './db.ts';
import { SessionService } from './sessions.ts';
import { Store, toSessionDTO } from './store.ts';

const AT = '2026-11-01T10:00:00.000Z';
const PROJECT = '/projects/acme-app';
const CHILD = `${PROJECT}/infra/task-101`;

function event(id: string, cwd: string | null, agentKind: AgentKind = 'claude-code'): EventEnvelope {
  return {
    session: { agentKind, agentSessionId: id }, terminalId: null, cwd,
    transcriptPath: null, at: AT, event: { kind: 'turn.started' }, raw: null,
  };
}

function transcript(sessions: SessionService, id: string, cwd: string | null, agentKind: AgentKind = 'claude-code') {
  sessions.applyTranscript({
    sessionId: id, agentKind, transcriptPath: `/${id}.jsonl`,
    summary: { ...emptySummary(), cwd, messageCount: 1 }, offset: 1, fileModifiedAt: AT,
  });
}

test('History keeps the starting workspace when live events change cwd for every adapter', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);
  const updates: ServerMessage[] = [];
  store.on('change', (message) => updates.push(message));

  for (const kind of ['claude-code', 'codex', 'gemini', 'antigravity']) {
    transcript(sessions, kind, PROJECT, kind);
    sessions.handleEvent(event(kind, CHILD, kind));
    const dto = toSessionDTO(store.getSession(kind)!);
    assert.equal(dto.projectCwd, PROJECT);
    assert.equal(dto.cwd, CHILD);
    const update = updates.at(-1);
    assert.equal(update?.type, 'session');
    if (update?.type === 'session') assert.equal(update.session.projectCwd, PROJECT);
  }
});

test('the first live directory survives later events and resume without a transcript', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);
  sessions.handleEvent(event('live', null));
  sessions.handleEvent(event('live', PROJECT));
  sessions.handleEvent(event('live', CHILD));
  sessions.registerLaunch({ sessionId: 'live', terminalId: 't1', agentKind: 'claude-code', cwd: CHILD, resumed: true });
  const row = store.getSession('live')!;
  assert.equal(row.projectCwd, PROJECT);
  assert.equal(row.cwd, CHILD);
});

test('transcript metadata corrects a session first discovered in a subdirectory', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);
  sessions.handleEvent(event('late', CHILD));
  transcript(sessions, 'late', PROJECT);
  assert.equal(store.getSession('late')?.projectCwd, PROJECT);
  assert.equal(toSessionDTO(store.getSession('late')!).cwd, CHILD);

  // Reindexing without workspace metadata must not discard the known project.
  transcript(sessions, 'late', null);
  assert.equal(toSessionDTO(store.getSession('late')!).projectCwd, PROJECT);
});

test('project history removal follows the stable workspace and protects open sessions', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);
  for (const id of ['past', 'open']) {
    transcript(sessions, id, PROJECT);
    sessions.handleEvent(event(id, CHILD));
  }
  transcript(sessions, 'other-project', CHILD);
  store.saveTerminal({
    id: 't1', agentKind: 'claude-code', cwd: PROJECT, currentSessionId: 'open',
    createdAt: AT, closedAt: null, profile: 'full', load: null,
  });
  assert.deepEqual(store.removeProjectHistory(PROJECT), ['past']);
  assert.deepEqual(store.listRemovedHistory(), ['past']);
  assert.deepEqual(store.removeProjectHistory(CHILD), ['other-project']);
});

test('migration repairs existing history from transcript or terminal metadata and persists it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentvan-project-history-'));
  const file = join(dir, 'test.db');
  let db = openDb(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = new Store(db);
  const sessions = new SessionService(store);
  transcript(sessions, 'task-101', PROJECT);
  sessions.handleEvent(event('task-101', CHILD));
  sessions.registerLaunch({ sessionId: 'terminal-only', terminalId: 't1', agentKind: 'codex', cwd: PROJECT, resumed: false });
  store.saveTerminal({
    id: 't1', agentKind: 'codex', cwd: PROJECT, currentSessionId: 'terminal-only',
    createdAt: AT, closedAt: AT, profile: 'full', load: null,
  });
  sessions.handleEvent(event('terminal-only', CHILD, 'codex'));
  sessions.handleEvent(event('cwd-only', CHILD));
  transcript(sessions, 'unknown', null);

  // Recreate schema v11, before project_cwd and the summary index.
  db.exec(`
    DROP TABLE chat_rules;
    DROP TABLE chat_defaults;
    DROP TABLE chat_files;
    DROP TABLE chat_turns;
    DROP TABLE chat_previous_sessions;
    DROP TABLE chats;
    DROP TRIGGER episodes_insert;
    DROP TRIGGER episodes_update;
    DROP TRIGGER episodes_delete;
    DROP TABLE episodes_fts;
    ALTER TABLE sessions DROP COLUMN repo_root;
    ALTER TABLE sessions DROP COLUMN last_error;
    ALTER TABLE sessions DROP COLUMN turn_started_at;
    ALTER TABLE sessions DROP COLUMN project_cwd;
    INSERT INTO episodes (session_id, status, content, created_at, updated_at)
      VALUES ('task-101', 'ready', '{"title":"Önceki sonuç"}', '2026-01-01', '2026-01-01');
  `);
  db.pragma('user_version = 11');
  db.close();
  db = openDb(file);
  assert.ok(db.prepare("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'onceki'").get());
  assert.equal(db.prepare('SELECT COUNT(*) FROM chat_turns').pluck().get(), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM chat_defaults').pluck().get(), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM chat_rules').pluck().get(), 0);
  const migrated = new Store(db);
  assert.equal(migrated.getSession('task-101')?.projectCwd, PROJECT);
  assert.equal(migrated.getSession('terminal-only')?.projectCwd, PROJECT);
  assert.equal(migrated.getSession('cwd-only')?.projectCwd, CHILD);
  assert.equal(migrated.getSession('unknown')?.projectCwd, null);
  assert.equal(toSessionDTO(migrated.getSession('task-101')!).cwd, CHILD);

  db.close();
  db = openDb(file);
  assert.equal(toSessionDTO(new Store(db).getSession('task-101')!).projectCwd, PROJECT);
});

test('both previous schema variants upgrade without losing defaults or tool profiles', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agentvan-schema-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const variant of ['worktree', 'defaults']) {
    const file = join(dir, variant + '.db');
    let db = openDb(file);
    db.exec("INSERT INTO chat_defaults (project, mode, tool_profile) VALUES ('test', 'deny-edits', 'core')");
    if (variant === 'worktree') db.exec('ALTER TABLE chat_defaults DROP COLUMN tool_profile');
    else db.exec('ALTER TABLE sessions DROP COLUMN repo_root');
    db.pragma('user_version = 22');
    db.close();
    db = openDb(file);
    try {
      assert.deepEqual(db.prepare('SELECT * FROM chat_defaults').get(), {
        project: 'test', mode: 'deny-edits', tool_profile: variant === 'worktree' ? null : 'core',
      });
      const store = new Store(db);
      transcript(new SessionService(store), 'test', PROJECT);
      assert.equal(store.getSession('test')?.repoRoot, null);
    } finally { db.close(); }
  }
});

test('a terminal measures the current turn across tool calls and approval waits', t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);
  const start = event('turn', PROJECT);
  const dto = () => toSessionDTO(store.getSession('turn')!);
  sessions.handleEvent(start);
  const since = '2026-11-01T10:03:00.000Z';
  sessions.handleEvent({ ...start, at: since, event: { kind: 'attention.needed', reason: 'permission' } });
  assert.equal(dto().attention?.since, since);
  sessions.handleEvent({ ...start, at: '2026-11-01T10:04:00.000Z', event: { kind: 'tool.finished', tool: 'Edit', ok: true } });
  assert.equal(dto().turnStartedAt, AT);
  sessions.handleEvent({ ...start, at: '2026-11-01T10:05:00.000Z', event: { kind: 'turn.ended' } });
  assert.equal(dto().turnStartedAt, undefined);
  const next = '2026-11-01T11:00:00.000Z';
  sessions.handleEvent({ ...start, at: next });
  assert.equal(dto().turnStartedAt, next);
});

test('turn.failed classifies usage limits on SessionDTO and clears on the next turn', t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);
  const base = event('limit-sess', PROJECT);
  const dto = () => toSessionDTO(store.getSession('limit-sess')!);

  sessions.handleEvent(base);
  sessions.handleEvent({
    ...base,
    at: '2026-11-01T10:02:00.000Z',
    event: { kind: 'turn.failed', error: "You've hit your usage limit" },
  });
  assert.equal(dto().status, 'error');
  assert.equal(dto().lastError?.kind, 'usage_limit');

  sessions.handleEvent({
    ...base,
    at: '2026-11-01T10:05:00.000Z',
    event: { kind: 'turn.started', prompt: 'retry' },
  });
  assert.equal(dto().lastError, undefined);
});

test('Codex rollout boundaries recover missed hooks without replaying old completions or interrupts', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);
  const id = 'session';
  const terminalId = 't11111111';
  store.saveTerminal({
    id: terminalId, agentKind: 'codex', currentSessionId: id, cwd: PROJECT,
    createdAt: AT, closedAt: null, profile: 'full', load: null,
  });
  const env = { ...event(id, PROJECT, 'codex'), terminalId };
  const row = () => store.getSession(id)!;
  const time = (n: number) => new Date(Date.parse(AT) + n * 1000).toISOString();
  const summary = emptySummary();
  const record = (n: number, type: string, turnId: string) => {
    const timestamp = time(n);
    foldLine(summary, JSON.stringify({ timestamp, type: 'event_msg', payload: { type, turn_id: turnId } }));
    sessions.applyTranscript({
      sessionId: id, agentKind: 'codex', transcriptPath: '/example.jsonl',
      summary, offset: n, fileModifiedAt: timestamp,
    });
  };
  sessions.handleEvent({ ...env, event: { kind: 'session.started', source: 'new' } });
  record(1, 'task_started', 'a');
  assert.equal(row().status, 'working');
  record(2, 'task_complete', 'a');
  assert.equal(row().status, 'waiting');
  assert.equal(row().unread, true);
  sessions.markSeen(id);
  record(3, 'token_count', 'a');
  assert.equal(row().unread, false);
  sessions.handleEvent({ ...env, at: time(5), turnId: 'b' });
  record(4, 'turn_aborted', 'a');
  assert.equal(row().status, 'working');
  record(6, 'task_complete', 'a');
  assert.equal(row().status, 'working');
  record(7, 'task_started', 'b');
  record(8, 'turn_aborted', 'a');
  assert.equal(row().status, 'working');
  record(9, 'turn_aborted', 'b');
  assert.equal(row().status, 'waiting');
  assert.equal(row().unread, false);
  sessions.handleEvent({ ...env, at: time(10), turnId: 'c', event: {kind: 'tool.finished', tool:'shell', ok:true} });
  assert.equal(row().status, 'working');
  sessions.handleEvent({ ...env, at: time(11), turnId: 'c', event: {kind: 'turn.ended'} });
  sessions.handleEvent({ ...env, at: time(12), turnId: 'c', event: {kind: 'tool.finished', tool:'shell', ok:true} });
  assert.equal(row().status, 'waiting');
  sessions.terminalClosed(terminalId);
  record(13, 'task_started', 'd');
  assert.equal(row().status, 'ended');
});

test('watchdog cannot apply idle observations to a later prompt or a pending permission', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);
  const id = 'session';
  const terminalId = 't11111111';
  store.saveTerminal({
    id: terminalId, agentKind: 'claude-code', currentSessionId: id, cwd: PROJECT,
    createdAt: AT, closedAt: null, profile: 'full', load: null,
  });
  const env = { ...event(id, PROJECT), terminalId };
  let screen = 'busy';
  let onCapture = () => {};
  const adapter = { inferBusy: (tail: string) => tail === 'busy' };
  const watchdog = new Watchdog({ async capturePane() { onCapture(); return screen; } },
    store, sessions, new Map([['claude-code', adapter]]));
  sessions.handleEvent({ ...env, event: { kind: 'turn.delegated' } });
  await watchdog.tick();
  screen = 'idle';
  await watchdog.tick();
  await watchdog.tick();
  assert.equal(store.getSession(id)?.status, 'working');
  screen = 'busy';
  sessions.handleEvent(env);
  await watchdog.tick();
  screen = 'idle';
  await watchdog.tick();
  sessions.handleEvent({ ...env, at: '2026-11-01T10:00:01.000Z', event: {kind: 'turn.ended'} });
  sessions.handleEvent({ ...env, at: '2026-11-01T10:00:02.000Z' });
  await watchdog.tick();
  assert.equal(store.getSession(id)?.status, 'working');
  screen = 'busy';
  await watchdog.tick();
  screen = 'idle';
  await watchdog.tick();
  onCapture = () => sessions.handleEvent({
    ...env, at: '2026-11-01T10:00:03.000Z', event: {kind: 'attention.needed', reason: 'permission'},
  });
  await watchdog.tick();
  assert.equal(store.getSession(id)?.status, 'needs_permission');
  onCapture = () => {};
  sessions.userAnswered(terminalId);
  screen = 'busy';
  await watchdog.tick();
  screen = 'idle';
  await watchdog.tick();
  await watchdog.tick();
  assert.equal(store.getSession(id)?.status, 'waiting');
});

test('Claude Code tabs resist stray startup hooks and reclaim on real turns', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);
  const terminalId = 't11111111';
  const time = (n: number) => new Date(Date.parse(AT) + n * 1000).toISOString();
  const send = (id: string, n: number, ev: EventEnvelope['event']) => {
    sessions.handleEvent({
      session: { agentKind: 'claude-code', agentSessionId: id },
      terminalId,
      cwd: PROJECT,
      transcriptPath: null,
      at: time(n),
      event: ev,
      raw: null,
    });
  };

  store.saveTerminal({
    id: terminalId, agentKind: 'claude-code', currentSessionId: 'initial', cwd: PROJECT,
    createdAt: AT, closedAt: null, profile: 'full', load: null,
  });
  sessions.registerLaunch({ sessionId: 'initial', terminalId, agentKind: 'claude-code', cwd: PROJECT, resumed: false });

  // Before the initial session has sent any hook, a different startup ID can bind the tab.
  send('main', 1, { kind: 'session.started', source: 'new' });
  assert.equal(store.getTerminal(terminalId)?.currentSessionId, 'main');
  send('main', 2, { kind: 'turn.started' });

  // A fork switches the tab immediately, even before its first prompt.
  send('forked', 3, { kind: 'session.started', source: 'fork' });
  assert.equal(store.getTerminal(terminalId)?.currentSessionId, 'forked');

  // A ghost `startup` (`new`) hook right after the fork must not hijack the tab.
  send('ghost', 4, { kind: 'session.started', source: 'new' });
  assert.equal(store.getTerminal(terminalId)?.currentSessionId, 'forked');
  assert.equal(store.getSession('ghost')?.status, 'waiting');

  // Same while the forked session is actively working.
  send('forked', 5, { kind: 'turn.started' });
  send('ghost-2', 6, { kind: 'session.started', source: 'new' });
  assert.equal(store.getTerminal(terminalId)?.currentSessionId, 'forked');

  // If a tab had already drifted onto a ghost session (e.g. persisted before this fix),
  // a real `turn.started` from the live session reclaims it, while a bare `tool.finished` does not.
  store.saveTerminal({ ...store.getTerminal(terminalId)!, currentSessionId: 'ghost' });
  send('forked', 7, { kind: 'tool.finished', tool: 'Bash', ok: true });
  assert.equal(store.getTerminal(terminalId)?.currentSessionId, 'ghost');
  send('forked', 8, { kind: 'turn.started' });
  assert.equal(store.getTerminal(terminalId)?.currentSessionId, 'forked');
  assert.equal(store.getSession('forked')?.status, 'working');

  // Explicit `/clear` switches the tab, and a late `turn.started` from the ended session cannot steal it back.
  send('forked', 9, { kind: 'session.ended', reason: 'clear' });
  send('cleared', 10, { kind: 'session.started', source: 'clear' });
  assert.equal(store.getTerminal(terminalId)?.currentSessionId, 'cleared');
  send('forked', 11, { kind: 'turn.started' });
  assert.equal(store.getTerminal(terminalId)?.currentSessionId, 'cleared');

  // Explicit `/resume` switches the tab, and after `session.ended` a fresh `new` session can bind.
  send('resumed', 12, { kind: 'session.started', source: 'resume' });
  assert.equal(store.getTerminal(terminalId)?.currentSessionId, 'resumed');
  send('resumed', 13, { kind: 'session.ended', reason: 'exit' });
  send('restarted', 14, { kind: 'session.started', source: 'new' });
  assert.equal(store.getTerminal(terminalId)?.currentSessionId, 'restarted');
});

test('watchdog recovers a live working session from unknown after daemon restart', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);
  const id = 'session';
  const terminalId = 't11111111';
  store.saveTerminal({
    id: terminalId, agentKind: 'claude-code', currentSessionId: id, cwd: PROJECT,
    createdAt: AT, closedAt: null, profile: 'full', load: null,
  });
  const env = { ...event(id, PROJECT), terminalId };
  let screen = 'idle';
  let onCapture = () => {};
  const adapter = { inferBusy: (tail: string) => tail === 'busy' };
  const watchdog = new Watchdog(
    { async capturePane() { onCapture(); return screen; } },
    store,
    sessions,
    new Map([['claude-code', adapter]]),
  );

  sessions.handleEvent(env);
  assert.equal(store.getSession(id)?.status, 'working');
  sessions.markStaleAfterRestart(new Set([terminalId]));
  assert.equal(store.getSession(id)?.status, 'unknown');

  // An idle pane leaves `unknown` untouched instead of guessing `waiting`.
  await watchdog.tick();
  await watchdog.tick();
  assert.equal(store.getSession(id)?.status, 'unknown');

  // If a hook arrives while capturePane is in flight, the watchdog must not overwrite it.
  screen = 'busy';
  onCapture = () => sessions.handleEvent({
    ...env, at: '2026-11-01T10:00:05.000Z', event: { kind: 'turn.ended' },
  });
  await watchdog.tick();
  assert.equal(store.getSession(id)?.status, 'waiting');

  // Start another turn, simulate restart, then recover from a busy pane and detect a later Esc interrupt.
  onCapture = () => {};
  sessions.handleEvent({ ...env, at: '2026-11-01T10:00:10.000Z' });
  sessions.markStaleAfterRestart(new Set([terminalId]));
  assert.equal(store.getSession(id)?.status, 'unknown');

  await watchdog.tick();
  assert.equal(store.getSession(id)?.status, 'working');
  assert.equal(store.getSession(id)?.turnStartedAt, '2026-11-01T10:00:10.000Z');

  screen = 'idle';
  await watchdog.tick();
  await watchdog.tick();
  assert.equal(store.getSession(id)?.status, 'waiting');
});

test('external sessions derive live status from transcripts across adapters and respect toggles and chat ownership', async (t) => {
  const { foldLine: foldClaude } = await import('./adapters/claude-code/transcript.ts');
  const { foldLine: foldAntigravity, createAntigravityAdapter } = await import('./adapters/antigravity/index.ts');
  const { foldMessage: foldGemini, createGeminiAdapter } = await import('./adapters/gemini/index.ts');
  const { createCodexAdapter } = await import('./adapters/codex/index.ts');

  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  let monitoring = true;
  let aliveId: string | null = null;
  const sessions = new SessionService(store, {
    externalMonitoringEnabled: () => monitoring,
    isExternalProcessAlive: (id) => id === aliveId,
    internalDataDir: '/tmp/agentvan-home',
  });
  const now = new Date().toISOString();
  const later = new Date(Date.now() + 2000).toISOString();
  const evenLater = new Date(Date.now() + 4000).toISOString();

  // 1. Claude Code zero-config transcript lifecycle: working -> needs_permission (question) -> waiting (unread)
  const claudeSummary = emptySummary();
  foldClaude(claudeSummary, JSON.stringify({ type: 'user', timestamp: now, cwd: PROJECT, message: { content: 'Fix tests' } }));
  sessions.applyTranscript({
    sessionId: 'ext-claude',
    agentKind: 'claude-code',
    transcriptPath: '/ext-claude.jsonl',
    summary: { ...claudeSummary },
    offset: 1,
    fileModifiedAt: now,
  });
  assert.equal(store.getSession('ext-claude')?.status, 'working');
  assert.equal(store.toDTO(store.getSession('ext-claude')!).liveSource, 'transcript');

  foldClaude(
    claudeSummary,
    JSON.stringify({
      type: 'assistant',
      timestamp: later,
      message: {
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'tu1', name: 'AskUserQuestion', input: { question: 'Proceed?' } }],
      },
    }),
  );
  sessions.applyTranscript({
    sessionId: 'ext-claude',
    agentKind: 'claude-code',
    transcriptPath: '/ext-claude.jsonl',
    summary: { ...claudeSummary },
    offset: 2,
    fileModifiedAt: later,
  });
  assert.equal(store.getSession('ext-claude')?.status, 'needs_permission');
  assert.equal(store.getSession('ext-claude')?.attention?.reason, 'question');

  foldClaude(
    claudeSummary,
    JSON.stringify({
      type: 'assistant',
      timestamp: evenLater,
      message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'All tests pass.' }] },
    }),
  );
  sessions.applyTranscript({
    sessionId: 'ext-claude',
    agentKind: 'claude-code',
    transcriptPath: '/ext-claude.jsonl',
    summary: { ...claudeSummary },
    offset: 3,
    fileModifiedAt: evenLater,
  });
  assert.equal(store.getSession('ext-claude')?.status, 'waiting');
  assert.equal(store.getSession('ext-claude')?.unread, true);

  // 2. Antigravity & Gemini transcript turn inference
  const agySummary = emptySummary();
  foldAntigravity(agySummary, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: now, content: 'Plan it' }));
  assert.equal(agySummary.turn?.state, 'started');
  foldAntigravity(agySummary, JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: later, content: 'Here is the plan.' }));
  assert.equal(agySummary.turn?.state, 'completed');

  const gemSummary = emptySummary();
  foldGemini(gemSummary, { type: 'user', timestamp: now, content: 'Check build' });
  assert.equal(gemSummary.turn?.state, 'started');
  foldGemini(gemSummary, { type: 'gemini', timestamp: later, content: 'Build is green.' });
  assert.equal(gemSummary.turn?.state, 'completed');

  // 3. Adapters accept X-AgentVan-External: 1 with terminalId: null
  const uuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  assert.equal(
    createCodexAdapter({ port: 4777 }).parseEvent(
      { session_id: uuid, hook_event_name: 'UserPromptSubmit', cwd: PROJECT },
      { 'x-agentvan-external': '1' },
    )[0]?.terminalId,
    null,
  );
  assert.equal(
    createGeminiAdapter({ port: 4777, settingsDir: '/tmp' }).parseEvent(
      { session_id: uuid, hook_event_name: 'BeforeAgent', cwd: PROJECT },
      { 'x-agentvan-external': '1' },
    )[0]?.terminalId,
    null,
  );
  assert.equal(
    createAntigravityAdapter({ port: 4777 }).parseEvent(
      { conversationId: uuid, hookEventName: 'PreInvocation', cwd: PROJECT },
      { 'x-agentvan-external': '1' },
    )[0]?.terminalId,
    null,
  );

  // 4. Internal summarizer cwd and chat-owned transcripts stay ended (never promoted to external live)
  sessions.applyTranscript({
    sessionId: 'internal-sum',
    agentKind: 'claude-code',
    transcriptPath: '/sum.jsonl',
    summary: { ...emptySummary(), cwd: '/tmp/agentvan-home/tmp/summarizer', messageCount: 1, lastActivityAt: now, turn: { at: now, state: 'started' } },
    offset: 1,
    fileModifiedAt: now,
  });
  assert.equal(store.getSession('internal-sum')?.status, 'ended');

  // 5. sweepExternal preserves sessions confirmed alive by process monitor
  aliveId = 'ext-claude';
  const old = new Date(Date.now() - 30 * 60_000).toISOString();
  const row = store.getSession('ext-claude')!;
  row.lastActivityAt = old;
  row.summary!.lastActivityAt = old;
  store.saveSession(row);
  sessions.sweepExternal();
  assert.equal(store.getSession('ext-claude')?.status, 'waiting');

  // Turning off external monitoring immediately ends live external sessions.
  monitoring = false;
  sessions.setExternalMonitoringEnabled(false);
  assert.equal(store.getSession('ext-claude')?.status, 'ended');
});
