import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';
import { isActiveTab } from '@agentvan/shared';
import { emptySummary } from './adapters/types.ts';
import type { AgentAdapter, LaunchOptions } from './adapters/types.ts';
import { LaunchGate } from './launch-gate.ts';
import { openDb } from './db.ts';
import { SessionService } from './sessions.ts';
import { Store, toSessionDTO } from './store.ts';
import { TerminalManager } from './terminals.ts';
import type { Tmux } from './tmux.ts';

const SID = '11111111-2222-3333-4444-555555555555';

/** In-memory stand-in for the daemon's tmux server. `null` sessions: the server is not running. */
class FakeTmux {
  sessions: Set<string> | null = new Set();
  paths = new Map<string, string>();
  started: Array<{ id: string; cwd: string; shellCommand?: string; env: Record<string, string> }> = [];

  failed = new Set<string>();
  async listSessions(failed: Set<string>): Promise<string[] | null> {
    for (const id of this.failed) failed.add(id);
    return this.sessions ? [...this.sessions] : null;
  }

  async listSessionPaths(): Promise<Map<string, string>> {
    return new Map(this.paths);
  }

  async newSession(o: { id: string; cwd: string; shellCommand?: string; env: Record<string, string> }): Promise<void> {
    this.sessions ??= new Set();
    if (this.sessions.has(o.id)) throw new Error(`duplicate session: ${o.id}`);
    this.sessions.add(o.id);
    this.paths.set(o.id, o.cwd);
    this.started.push({ id: o.id, cwd: o.cwd, shellCommand: o.shellCommand, env: { ...o.env } });
  }

  async killSession(id: string): Promise<void> {
    this.sessions?.delete(id);
    this.paths.delete(id);
  }
}

function fixture(gate?: LaunchGate) {
  const store = new Store(openDb(':memory:'));
  const sessions = new SessionService(store);
  const tmux = new FakeTmux();
  const launches: LaunchOptions[] = [];
  const adapter = {
    kind: 'claude-code',
    capabilities: { liveEvents: true, presetSessionId: true, resume: true, contextInjection: true, mcp: true, costReporting: true },
    buildLaunch(o: LaunchOptions) {
      launches.push(o);
      return { command: 'agent', args: o.resume ? ['--resume', o.resume] : ['--session-id', o.sessionId] };
    },
  } as unknown as AgentAdapter;
  const terminals = new TerminalManager(tmux as unknown as Tmux, store, sessions, new Map([['claude-code', adapter]]), gate);
  return { store, sessions, tmux, launches, terminals, adapter };
}

test('locking during server discovery prevents spawn even after unlock, and locked restore skips agents', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const gate = new LaunchGate(db);
  const { terminals, tmux, adapter, store } = fixture(gate);
  let release!: () => void;
  adapter.knownServers = () => new Promise(resolve => { release = () => resolve([]); });
  const pending = terminals.create({ cwd: os.tmpdir(), profile: 'custom',
    load: { servers: ['example'], tools: [], offPlugins: [], otherTools: false, chrome: false } });
  const locked = gate.change(true, gate.snapshot().revision);
  gate.change(false, locked.revision);
  release();
  await assert.rejects(pending, /locked/);
  seedOpen(store, 'taaaaaaaa', SID);
  tmux.sessions = null;
  const next = gate.change(true, gate.snapshot().revision);
  await terminals.reconcile({ restoreAfter: 1 });
  await assert.rejects(terminals.create({ cwd: os.tmpdir() }), /locked/);
  gate.change(false, next.revision);
  await terminals.reconcile({ restoreAfter: 1 });
  assert.equal(tmux.started.length, 0);
});

test('emergency stop waits for a tmux launch already in flight before checking its exit', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const gate = new LaunchGate(db, undefined, true);
  const { terminals, tmux, store } = fixture(gate);
  const launch = tmux.newSession.bind(tmux);
  let release!: () => void;
  tmux.newSession = async opts => {
    await new Promise<void>(resolve => { release = resolve; });
    await launch(opts);
  };
  Object.assign(tmux, { stopAgentSession: async (id: string) => {
    assert.ok(tmux.sessions?.has(id));
    await tmux.killSession(id);
    return 'stopped';
  } });
  const creating = terminals.create({ cwd: os.tmpdir() });
  const report = gate.emergencyStop(gate.snapshot().revision).report!;
  assert.equal(report.items[0]?.outcome, 'pending');
  await new Promise(resolve => setImmediate(resolve));
  release();
  const { terminal } = await creating;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(gate.snapshot().report?.items[0]?.outcome, 'stopped');
  assert.ok(store.getTerminal(terminal.id)?.closedAt);
  assert.equal(tmux.sessions?.size, 0);
});

test('slow custom launches are neither closed nor restored while discovering servers', async () => {
  const { store, tmux, terminals, adapter } = fixture();
  let release!: () => void;
  adapter.knownServers = () => new Promise(resolve => { release = () => resolve([]); });
  const creating = terminals.create({ cwd: os.tmpdir(), profile: 'custom',
    load: { servers: ['example'], tools: [], offPlugins: [], otherTools: false, chrome: false } });
  const pending = store.listTerminals({ openOnly: true })[0]!;
  store.saveTerminal({ ...pending, createdAt: new Date(0).toISOString() });
  await terminals.reconcile();
  assert.equal(store.getTerminal(pending.id)?.closedAt, null);
  tmux.sessions = null;
  await terminals.reconcile({ restoreAfter: 1 });
  assert.equal(tmux.started.length, 0);
  tmux.sessions = new Set();
  const listing = terminals.reconcile();
  release();
  const { terminal } = await creating;
  await listing;
  assert.equal(tmux.started.length, 1);
  assert.equal(store.getTerminal(terminal.id)?.closedAt, null);
  await tmux.killSession(terminal.id);
  await terminals.reconcile();
  assert.ok(store.getTerminal(terminal.id)?.closedAt);
});

/** A terminal that was open in the database, created long enough ago to be reconciled. */
function seedOpen(store: Store, id: string, currentSessionId: string | null) {
  store.saveTerminal(
    {
      id,
      agentKind: 'claude-code',
      cwd: os.tmpdir(),
      profile: 'lean',
      load: null,
      currentSessionId,
      createdAt: '2026-01-01T00:00:00.000Z',
      closedAt: null,
    },
    { model: 'opus', permissionMode: 'acceptEdits' },
  );
}

test('after the tmux server is lost, open terminals start again under the same id and resume', async () => {
  const { store, tmux, launches, terminals } = fixture();
  seedOpen(store, 'taaaaaaaa', SID);
  seedOpen(store, 'tbbbbbbbb', null); // never got a session: nothing to resume
  tmux.sessions = null;

  const live = await terminals.reconcile({ restoreAfter: 1 });

  assert.deepEqual([...live], ['taaaaaaaa']);
  assert.equal(tmux.started[0]?.id, 'taaaaaaaa');
  assert.match(tmux.started[0]?.shellCommand ?? '', new RegExp(`--resume ${SID}`));
  assert.equal(launches[0]?.resume, SID);
  assert.equal(launches[0]?.profile, 'lean');
  assert.equal(launches[0]?.model, 'opus');
  assert.equal(launches[0]?.permissionMode, 'acceptEdits');
  assert.equal(store.getTerminal('taaaaaaaa')?.closedAt, null);
  assert.ok(store.getTerminal('tbbbbbbbb')?.closedAt);
  assert.equal(store.getSession(SID)?.status, 'unknown');
  assert.equal(store.getSession(SID)?.lastActivityAt, store.getTerminal('taaaaaaaa')?.createdAt);
});

test('restoring idle tabs preserves activity through resume hooks and metadata until the next turn', async () => {
  const { store, sessions, tmux, terminals } = fixture();
  const terminalId = 'taaaaaaaa';
  seedOpen(store, terminalId, SID);
  const before = new Date(Date.now() - 60 * 60_000).toISOString();
  const env = {
    session: { agentKind: 'claude-code', agentSessionId: SID }, terminalId, cwd: os.tmpdir(),
    transcriptPath: null, raw: null,
  };
  sessions.handleEvent({ ...env, at: before, event: { kind: 'turn.ended' } });
  const transcript = { sessionId: SID, agentKind: 'claude-code', transcriptPath: '/test', offset: 1, fileModifiedAt: before };
  const summary = { ...emptySummary(), messageCount: 2, lastActivityAt: before };
  sessions.applyTranscript({ ...transcript, summary });
  tmux.sessions = null;
  const live = await terminals.reconcile({ restoreAfter: 1 });
  const session = () => toSessionDTO(store.getSession(SID)!);
  assert.equal(isActiveTab(session(), 15), false);
  sessions.markStaleAfterRestart(live);
  const at = new Date().toISOString();
  sessions.handleEvent({ ...env, at, event: { kind: 'session.started', source: 'resume' } });
  sessions.handleEvent({ ...env, at, event: { kind: 'attention.needed', reason: 'idle' } });
  sessions.applyTranscript({ ...transcript, offset: 2, summary: { ...summary, lastActivityAt: at } });
  assert.equal(session().lastActivityAt, before);
  assert.equal(isActiveTab(session(), 15), false);
  assert.equal(isActiveTab(session(), 120), true);
  sessions.handleEvent({ ...env, at, event: { kind: 'turn.started' } });
  assert.equal(isActiveTab(session(), 0), true);
  sessions.handleEvent({ ...env, at, event: { kind: 'turn.ended' } });
  assert.equal(session().lastActivityAt, at);
  assert.equal(isActiveTab(session(), 15), true);
});

test('a missing session while the server runs means the terminal closed; it is not restored', async () => {
  const { store, tmux, terminals } = fixture();
  seedOpen(store, 'taaaaaaaa', SID);

  await terminals.reconcile({ restoreAfter: 1 });

  assert.equal(tmux.started.length, 0);
  assert.ok(store.getTerminal('taaaaaaaa')?.closedAt);
});

test('while running, the server must be missing on consecutive listings before restoring', async () => {
  const { store, tmux, terminals } = fixture();
  seedOpen(store, 'taaaaaaaa', SID);
  tmux.sessions = null;

  await terminals.reconcile();
  assert.equal(tmux.started.length, 0);
  assert.equal(store.getTerminal('taaaaaaaa')?.closedAt, null);

  await terminals.reconcile();
  assert.deepEqual(
    tmux.started.map((s) => s.id),
    ['taaaaaaaa'],
  );
});

test('overlapping reconciles share one run instead of restoring twice', async () => {
  const { store, tmux, terminals } = fixture();
  seedOpen(store, 'taaaaaaaa', SID);
  tmux.sessions = null;

  await Promise.all([terminals.reconcile({ restoreAfter: 1 }), terminals.reconcile({ restoreAfter: 1 })]);

  assert.equal(tmux.started.length, 1);
  assert.equal(store.getTerminal('taaaaaaaa')?.closedAt, null);
});

test('plain shell terminals can be opened multiple times without agent env and default to home dir', async () => {
  const { store, tmux, terminals } = fixture();

  const first = await terminals.create({ agentKind: 'shell' });
  const second = await terminals.create({ agentKind: 'shell', cwd: os.tmpdir() });

  assert.equal(first.sessionId, null);
  assert.equal(second.sessionId, null);
  assert.notEqual(first.terminal.id, second.terminal.id);
  assert.equal(first.terminal.agentKind, 'shell');
  assert.equal(first.terminal.cwd, os.homedir());
  assert.equal(second.terminal.cwd, os.tmpdir());
  assert.equal(tmux.started.length, 2);
  assert.equal(tmux.started[0]?.shellCommand, undefined);
  assert.equal(tmux.started[0]?.env.AGENTVAN_TERMINAL_ID, undefined);
  assert.equal(store.listSessions().length, 0);
  assert.equal(store.listTerminals({ openOnly: true }).length, 2);
});

test('plain shell terminals survive tmux server loss and restore in their latest cwd', async () => {
  const { store, tmux, terminals } = fixture();
  store.saveTerminal(
    {
      id: 'tshell001',
      agentKind: 'shell',
      cwd: os.tmpdir(),
      profile: 'full',
      load: null,
      currentSessionId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      closedAt: null,
    },
    {},
  );
  store.saveTerminal(
    {
      id: 'tshell002',
      agentKind: 'shell',
      cwd: '/nonexistent-dir-for-agentvan-shell-restore-test',
      profile: 'full',
      load: null,
      currentSessionId: null,
      createdAt: '2026-01-01T00:00:01.000Z',
      closedAt: null,
    },
    {},
  );
  tmux.sessions = null;

  const live = await terminals.reconcile({ restoreAfter: 1 });

  assert.deepEqual([...live].sort(), ['tshell001', 'tshell002']);
  assert.equal(tmux.started.length, 2);
  assert.equal(tmux.started[0]?.id, 'tshell001');
  assert.equal(tmux.started[0]?.cwd, os.tmpdir());
  assert.equal(tmux.started[1]?.id, 'tshell002');
  assert.equal(tmux.started[1]?.cwd, os.homedir());
  assert.equal(store.getTerminal('tshell002')?.cwd, os.homedir());
  assert.equal(store.getTerminal('tshell001')?.closedAt, null);
  assert.equal(store.getTerminal('tshell002')?.closedAt, null);
});

test('reconcile updates live shell terminal cwd from tmux and closes it when exited', async () => {
  const { store, tmux, terminals } = fixture();
  store.saveTerminal(
    {
      id: 'tshell003',
      agentKind: 'shell',
      cwd: os.homedir(),
      profile: 'full',
      load: null,
      currentSessionId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      closedAt: null,
    },
    {},
  );
  tmux.sessions = new Set(['tshell003']);
  tmux.paths.set('tshell003', os.tmpdir());

  await terminals.reconcile({ restoreAfter: 1 });
  assert.equal(store.getTerminal('tshell003')?.cwd, os.tmpdir());
  assert.equal(store.getTerminal('tshell003')?.closedAt, null);

  tmux.sessions.delete('tshell003');
  await terminals.reconcile({ restoreAfter: 1 });
  assert.ok(store.getTerminal('tshell003')?.closedAt);
});

test('agent hook events cannot bind a session onto a plain shell terminal', async () => {
  const { store, sessions, terminals } = fixture();
  const { terminal } = await terminals.create({ agentKind: 'shell', cwd: os.tmpdir() });

  sessions.handleEvent({
    session: { agentKind: 'claude-code', agentSessionId: SID },
    terminalId: terminal.id,
    cwd: os.tmpdir(),
    transcriptPath: null,
    at: '2026-01-01T00:00:05.000Z',
    event: { kind: 'session.started', source: 'new' },
    raw: {},
  });

  assert.equal(store.getTerminal(terminal.id)?.currentSessionId, null);
  assert.equal(store.getSession(SID)?.terminalId, null);
});

test('a crashed CLI or missing active tab reports once, while closing from the panel stays quiet', async () => {
  for (const reason of ['crash', 'missing', 'close']) {
    const { store, tmux, sessions, terminals } = fixture();
    const id = 'taaaaaaaa';
    seedOpen(store, id, SID);
    tmux.sessions!.add(id);
    const results: string[] = [];
    sessions.onTurnResult = (_, __, result) => results.push(result);
    sessions.handleEvent({
      terminalId: id,
      session: { agentKind: 'claude-code', agentSessionId: SID },
      at: new Date().toISOString(), cwd: os.tmpdir(), raw: null, transcriptPath: null,
      event: { kind: 'turn.started' },
    });
    if (reason === 'crash') tmux.failed.add(id);
    if (reason === 'missing') tmux.sessions!.delete(id);
    if (reason === 'close') await terminals.kill(id);
    await terminals.reconcile();
    await terminals.reconcile();
    assert.deepEqual(results, reason === 'close' ? [] : [reason === 'missing' ? 'stopped' : 'failed']);
    assert.equal(store.getSession(SID)?.status, reason === 'crash' ? 'error' : 'ended');
  }
});
