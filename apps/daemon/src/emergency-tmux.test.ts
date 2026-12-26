import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AgentAdapter } from './adapters/types.ts';
import { openDb } from './db.ts';
import { LaunchGate } from './launch-gate.ts';
import { SessionService } from './sessions.ts';
import { Store } from './store.ts';
import { TerminalManager } from './terminals.ts';
import { isNoServer, Tmux } from './tmux.ts';
import { findBin } from './util.ts';

const bin = findBin('tmux');
test('socket permission errors cannot prove a tmux session has stopped', () => {
  assert.equal(isNoServer({ stderr: 'error connecting to /tmp/private (Permission denied)' }), false);
  assert.equal(isNoServer({ stderr: 'error connecting to /tmp/private (No such file or directory)' }), true);
});

test('private tmux server closes only marked agent sessions and never restores them while locked',
  { skip: !bin && 'tmux is required for release verification' }, async t => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'av-stop-'));
    const socket = 'av-test-' + randomUUID();
    const dbPath = path.join(home, 'state.db');
    let db = openDb(dbPath);
    t.after(() => {
      if (db.open) db.close();
      try { execFileSync(bin!, ['-L', socket, 'kill-server'], { stdio: 'ignore' }); }
      catch { /* Test server already gone. */ }
      rmSync(home, { recursive: true, force: true });
    });
    process.env.AGENTVAN_HOME = home;
    process.env.AGENTVAN_TMUX_SOCKET = socket;
    const tmux = new Tmux(bin!, socket, path.join(home, 'tmux.conf'));
    const gate = new LaunchGate(db, undefined, true);
    const store = new Store(db);
    const adapters = new Map([['claude-code', {
      kind: 'claude-code', capabilities: { presetSessionId: true, resume: true },
      buildLaunch: () => ({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] }),
    } as unknown as AgentAdapter]]);
    const manager = new TerminalManager(tmux, store, new SessionService(store), adapters, gate);
    const { terminal } = await manager.create({ cwd: home });
    const shell = 'taaaabbbb';
    const unmanaged = 'tccccdddd';
    for (const id of [shell, unmanaged]) {
      await tmux.newSession({ id, cwd: home, shellCommand: 'sleep 120', env: {} });
      store.saveTerminal({ ...terminal, id, currentSessionId: null, agentKind: id === shell ? 'shell' : 'codex' });
    }
    const before = gate.snapshot().revision;
    assert.ok((await tmux.listSessions(new Set()))?.includes(terminal.id));
    assert.ok((await tmux.listSessionPaths()).has(terminal.id));
    const first = gate.emergencyStop(before);
    assert.equal(gate.emergencyStop(before).report?.id, first.report?.id);
    for (let i = 0; i < 200 && gate.snapshot().report?.stopping; i++) await sleep(25);
    const report = gate.snapshot().report!;
    assert.equal(report.stopping, false);
    assert.equal(report.items.find(i => i.id === 'terminal:' + terminal.id)?.outcome, 'stopped');
    assert.deepEqual((await tmux.listSessions())?.sort(), [shell, unmanaged]);
    assert.equal(await tmux.hasSession(terminal.id), false);
    assert.ok(await tmux.hasSession(unmanaged));
    assert.ok(await tmux.hasSession(shell));
    assert.equal(report.items.filter(i => i.outcome === 'unsupported').length, 2);
    assert.ok(store.getTerminal(terminal.id)?.closedAt);
    // Simulate loss of the private server with a stale open record in SQLite.
    store.saveTerminal({ ...terminal, id: 't12345678', closedAt: null });
    db.close();
    execFileSync(bin!, ['-L', socket, 'kill-server']);
    db = openDb(dbPath);
    const next = new LaunchGate(db);
    assert.equal(next.snapshot().report?.id, report.id);
    assert.ok(next.blocked);
    const restored = new Store(db);
    // Avoid launching a real login shell during recovery.
    new SessionService(restored).terminalClosed(shell);
    const restarted = new TerminalManager(tmux, restored, new SessionService(restored), adapters, next);
    await restarted.reconcile({ restoreAfter: 1 });
    assert.ok(!(await tmux.listSessions())?.length);
    await assert.rejects(restarted.create({ cwd: home }), /locked/);
  });
