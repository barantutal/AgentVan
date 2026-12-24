import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptySummary } from './adapters/types.ts';
import { openDb } from './db.ts';
import {
  classifyAgentProcess,
  detectHostApp,
  ExternalProcessMonitor,
  isAgentVanOwned,
  parseLsofCwds,
  parsePsOutput,
  type ProcEntry,
  type ProcessProbe,
} from './external-monitor.ts';
import { SessionService } from './sessions.ts';
import { Store } from './store.ts';

const SID = '11111111-2222-4333-8444-555555555555';
const SID2 = '22222222-3333-4444-8555-666666666666';

test('parsePsOutput and parseLsofCwds parse standard macOS/Linux formats', () => {
  const entries = parsePsOutput([
    '  100     1 /Applications/iTerm.app/Contents/MacOS/iTerm2',
    '  200   100 -zsh',
    `  300   200 /Users/dev/.local/bin/claude --resume ${SID}`,
    'malformed line',
  ].join('\n'));
  assert.equal(entries.length, 3);
  assert.deepEqual(entries[2], { pid: 300, ppid: 200, args: `/Users/dev/.local/bin/claude --resume ${SID}` });

  const cwds = parseLsofCwds(['p300', 'fcwd', 'n/Users/dev/project-a', 'p400', 'fcwd', 'n/Users/dev/project-b'].join('\n'));
  assert.equal(cwds.get(300), '/Users/dev/project-a');
  assert.equal(cwds.get(400), '/Users/dev/project-b');
});

test('classifyAgentProcess identifies interactive agent CLIs and ignores helpers/probes', () => {
  assert.deepEqual(classifyAgentProcess(`/usr/local/bin/claude --resume ${SID}`), {
    agentKind: 'claude-code',
    sessionId: SID,
  });
  assert.deepEqual(classifyAgentProcess('node /opt/homebrew/lib/node_modules/@openai/codex/bin/codex resume ' + SID), {
    agentKind: 'codex',
    sessionId: SID,
  });
  assert.deepEqual(classifyAgentProcess(`gemini --resume=${SID}`), {
    agentKind: 'gemini',
    sessionId: SID,
  });
  assert.deepEqual(classifyAgentProcess(`agy --conversation ${SID}`), {
    agentKind: 'antigravity',
    sessionId: SID,
  });
  assert.deepEqual(classifyAgentProcess('claude'), { agentKind: 'claude-code' });

  // Non-interactive / AgentVan chat / helper commands must be ignored.
  assert.equal(classifyAgentProcess('claude -p --output-format stream-json --session-id ' + SID), null);
  assert.equal(classifyAgentProcess('claude --version'), null);
  assert.equal(classifyAgentProcess('codex app-server --stdio'), null);
  assert.equal(classifyAgentProcess('codex exec "summarize"'), null);
  assert.equal(classifyAgentProcess('agy acp --sandbox'), null);
  assert.equal(classifyAgentProcess('agy models'), null);
  assert.equal(classifyAgentProcess('gemini -p "hello"'), null);
  assert.equal(classifyAgentProcess('/bin/sh /Users/dev/.agentvan/hooks/external-hook.sh claude-code'), null);
});

test('detectHostApp and isAgentVanOwned walk the process tree accurately', () => {
  const byPid = new Map<number, ProcEntry>([
    [10, { pid: 10, ppid: 1, args: '/Applications/Cursor.app/Contents/MacOS/Cursor' }],
    [11, { pid: 11, ppid: 10, args: '/bin/zsh' }],
    [12, { pid: 12, ppid: 11, args: 'claude' }],
    [20, { pid: 20, ppid: 1, args: 'tmux -L agentvan new-session -d -s t12345678' }],
    [21, { pid: 21, ppid: 20, args: 'claude --session-id ' + SID }],
    [30, { pid: 30, ppid: 1, args: 'tmux new-session -s work' }],
    [31, { pid: 31, ppid: 30, args: 'codex' }],
    [40, { pid: 40, ppid: 1, args: 'node apps/daemon/src/main.ts' }],
    [41, { pid: 41, ppid: 40, args: 'claude' }],
  ]);

  assert.equal(detectHostApp(12, byPid), 'Cursor');
  assert.equal(detectHostApp(31, byPid), 'tmux');
  assert.equal(isAgentVanOwned(12, byPid, { selfPid: 40, tmuxSocket: 'agentvan' }), false);
  assert.equal(isAgentVanOwned(21, byPid, { selfPid: 40, tmuxSocket: 'agentvan' }), true);
  assert.equal(isAgentVanOwned(31, byPid, { selfPid: 40, tmuxSocket: 'agentvan' }), false);
  assert.equal(isAgentVanOwned(41, byPid, { selfPid: 40, tmuxSocket: 'agentvan' }), true);
});

test('ExternalProcessMonitor tracks liveness, sets externalHost, and ends exited sessions after confirmation', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);

  const nowIso = new Date().toISOString();
  sessions.applyTranscript({
    sessionId: SID,
    agentKind: 'claude-code',
    transcriptPath: `/${SID}.jsonl`,
    summary: {
      ...emptySummary(),
      cwd: '/tmp/proj-a',
      messageCount: 2,
      lastActivityAt: nowIso,
      turn: { at: nowIso, state: 'completed' },
    },
    offset: 10,
    fileModifiedAt: nowIso,
  });

  // Also seed a chat-owned session in the same cwd to verify it is ignored.
  db.prepare('INSERT INTO chats (id, summary) VALUES (?, ?)').run(
    SID2,
    JSON.stringify({ id: SID2, sessionId: SID2, agent: 'claude-code', cwd: '/tmp/proj-a', title: 'Chat', status: 'ready' }),
  );
  sessions.applyTranscript({
    sessionId: SID2,
    agentKind: 'claude-code',
    transcriptPath: `/${SID2}.jsonl`,
    summary: { ...emptySummary(), cwd: '/tmp/proj-a', messageCount: 1, lastActivityAt: nowIso },
    offset: 10,
    fileModifiedAt: nowIso,
  });

  let processes: ProcEntry[] = [
    { pid: 100, ppid: 1, args: '/Applications/iTerm.app/Contents/MacOS/iTerm2' },
    { pid: 101, ppid: 100, args: '/bin/zsh' },
    { pid: 102, ppid: 101, args: '/Users/dev/.local/bin/claude' },
  ];
  let cwds = new Map<number, string>([[102, '/tmp/proj-a']]);

  const probe: ProcessProbe = {
    async listProcesses() {
      return processes;
    },
    async resolveCwds() {
      return cwds;
    },
  };

  const monitor = new ExternalProcessMonitor(store, sessions, {
    tmuxSocket: 'agentvan',
    enabled: () => true,
    probe,
    selfPid: 9999,
  });
  sessions.setExternalProcessChecker((id) => monitor.isAlive(id));

  await monitor.tick();
  assert.equal(monitor.isAlive(SID), true);
  assert.equal(monitor.isAlive(SID2), false);
  const liveDto = store.toDTO(store.getSession(SID)!);
  assert.equal(liveDto.status, 'waiting');
  assert.equal(liveDto.externalHost, 'iTerm2');
  assert.equal(liveDto.liveSource, 'transcript');

  // If lsof fails to resolve cwd while claude is still running, do not falsely end the session.
  cwds = new Map();
  await monitor.tick();
  await monitor.tick();
  assert.equal(store.getSession(SID)?.status, 'waiting');

  // Once the external process actually exits, two ticks confirm and mark it ended.
  processes = [];
  await monitor.tick();
  assert.equal(store.getSession(SID)?.status, 'waiting');
  await monitor.tick();
  assert.equal(store.getSession(SID)?.status, 'ended');
  assert.equal(store.toDTO(store.getSession(SID)!).externalHost, undefined);
});
