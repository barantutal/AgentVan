import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { emptySummary } from '../types.ts';
import {
  createAntigravityAdapter,
  extractUserRequest,
  foldLine,
  parseModelsOutput,
  writeAntigravityPlugin,
} from './index.ts';

const SID = '8fef86f4-8f67-429f-a771-ff62655ebb7b';

test('Antigravity buildLaunch maps model, effort, permission modes, initial prompt, and resume', () => {
  const adapter = createAntigravityAdapter({ port: 5180 });
  assert.equal(adapter.capabilities.presetSessionId, false);
  assert.equal(adapter.capabilities.liveEvents, true);
  assert.equal(adapter.capabilities.resume, true);
  assert.equal(adapter.capabilities.mcp, true);

  const launch = adapter.buildLaunch({
    cwd: '/project',
    sessionId: '',
    model: 'gemini-4-neon-high',
    effort: 'xhigh',
    permissionMode: 'acceptEdits',
    initialPrompt: 'Explain the repo',
  });
  assert.deepEqual(launch.args, [
    '--model',
    'gemini-4-neon-high',
    '--effort',
    'xhigh',
    '--mode',
    'accept-edits',
    '--prompt-interactive',
    'Explain the repo',
  ]);
  assert.equal(launch.env?.AGENTVAN_PORT, '5180');

  const auto = adapter.buildLaunch({ cwd: '/project', sessionId: '', permissionMode: 'auto' });
  assert.deepEqual(auto.args, ['--mode', 'auto']);

  const plan = adapter.buildLaunch({ cwd: '/project', sessionId: '', permissionMode: 'plan' });
  assert.deepEqual(plan.args, ['--mode', 'plan']);

  const manual = adapter.buildLaunch({ cwd: '/project', sessionId: '', permissionMode: 'manual' });
  assert.deepEqual(manual.args, ['--settings', JSON.stringify({ agentMode: '', toolPermission: 'request-review' })]);

  const resume = adapter.buildLaunch({
    cwd: '/project',
    sessionId: SID,
    resume: SID,
    initialPrompt: 'ignored on resume',
  });
  assert.deepEqual(resume.args, ['--conversation', SID]);
});

test('Antigravity install writes plugin manifest, guarded hooks, and executable MCP bridge', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-agy-plugin-'));
  try {
    const adapter = createAntigravityAdapter({ port: 4777, pluginDir: dir });
    await adapter.install({ port: 4777, pluginDir: '/unused', mcpConfigPath: '/unused/mcp.json' });

    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
    assert.equal(manifest.name, 'agentvan');

    const hooks = JSON.parse(fs.readFileSync(path.join(dir, 'hooks.json'), 'utf8'));
    const sessionStartCmd: string = hooks.agentvan.SessionStart[0].command;
    assert.ok(sessionStartCmd.includes('AGENTVAN_TERMINAL_ID'));
    assert.ok(sessionStartCmd.includes('/hooks/antigravity'));
    assert.ok(sessionStartCmd.includes("printf '{}'"));
    const review = hooks.agentvan.PreToolUse[0];
    assert.match('run_command', new RegExp(review.matcher));
    assert.match('ask_question', new RegExp(review.matcher));
    assert.doesNotMatch('read_file', new RegExp(review.matcher));
    assert.match(review.hooks[0].command, /X-AgentVan-Decision: google/);
    assert.match(review.hooks[0].command, /AGENTVAN_TERMINAL_ID/);
    assert.equal(review.hooks[0].timeout, 130);
    assert.equal(hooks.agentvan.PostToolUse[0].matcher, '*');
    assert.equal(hooks.agentvan.PreInvocation.length, 1);
    assert.equal(hooks.agentvan.Stop.length, 1);

    const mcp = JSON.parse(fs.readFileSync(path.join(dir, 'mcp_config.json'), 'utf8'));
    const bridgePath = path.join(dir, 'scripts', 'mcp-bridge.sh');
    assert.equal(mcp.mcpServers['agentvan-memory'].command, bridgePath);
    assert.deepEqual(mcp.mcpServers['agentvan-memory'].args, ['4777']);

    const bridgeStat = fs.statSync(bridgePath);
    assert.ok((bridgeStat.mode & 0o111) !== 0, 'mcp-bridge.sh should be executable');
    const bridgeBody = fs.readFileSync(bridgePath, 'utf8');
    assert.ok(bridgeBody.includes('X-AgentVan-Terminal'));
    assert.ok(bridgeBody.includes('/mcp'));

    // Re-writing with a new port updates config cleanly without error.
    writeAntigravityPlugin(dir, 4888);
    const updatedMcp = JSON.parse(fs.readFileSync(path.join(dir, 'mcp_config.json'), 'utf8'));
    assert.deepEqual(updatedMcp.mcpServers['agentvan-memory'].args, ['4888']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Antigravity parseEvent maps camelCase lifecycle hooks to common events', () => {
  const adapter = createAntigravityAdapter({ port: 4777 });
  const headers = { 'x-agentvan-terminal': 't12345678' };

  // Missing terminal header or invalid conversationId are ignored.
  assert.equal(adapter.parseEvent({ conversationId: SID, hookEventName: 'SessionStart' }, {}).length, 0);
  assert.equal(adapter.parseEvent({ conversationId: 'not-a-uuid', hookEventName: 'SessionStart' }, headers).length, 0);

  const [started] = adapter.parseEvent(
    {
      conversationId: SID,
      hookEventName: 'SessionStart',
      cwd: '/repo',
      workspacePaths: ['/repo'],
      transcriptPath: `/home/.gemini/antigravity-cli/brain/${SID}/.system_generated/logs/transcript_full.jsonl`,
    },
    headers,
  );
  assert.equal(started?.session.agentKind, 'antigravity');
  assert.equal(started?.session.agentSessionId, SID);
  assert.equal(started?.cwd, '/repo');
  assert.equal(started?.event.kind, 'session.started');

  const [pre] = adapter.parseEvent(
    { conversationId: SID, hookEventName: 'PreInvocation', lastUserInput: 'Run unit tests', workspacePaths: ['/repo2'] },
    headers,
  );
  assert.equal(pre?.cwd, '/repo2');
  assert.deepEqual(pre?.event, { kind: 'turn.started', prompt: 'Run unit tests' });

  const [toolOk] = adapter.parseEvent(
    { conversationId: SID, hookEventName: 'PostToolUse', toolCall: { name: 'run_command' } },
    headers,
  );
  assert.deepEqual(toolOk?.event, { kind: 'tool.finished', tool: 'run_command', ok: true });

  const [toolErr] = adapter.parseEvent(
    { conversationId: SID, hookEventName: 'PostToolUse', toolCall: { name: 'edit_file' }, error: 'target not found' },
    headers,
  );
  assert.deepEqual(toolErr?.event, { kind: 'tool.finished', tool: 'edit_file', ok: false });

  const [stopOk] = adapter.parseEvent(
    { conversationId: SID, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', error: '' },
    headers,
  );
  assert.deepEqual(stopOk?.event, { kind: 'turn.ended' });

  const [stopErr] = adapter.parseEvent(
    { conversationId: SID, hookEventName: 'Stop', terminationReason: 'ERROR', error: 'quota exceeded' },
    headers,
  );
  assert.deepEqual(stopErr?.event, { kind: 'turn.failed', error: 'quota exceeded' });
});

test('parseModelsOutput groups multi-effort variants by family and preserves standalone models', () => {
  const raw = [
    '\r⠋ Fetching available models...\r\x1b[0Kgemini-4-neon-high              Gemini 4 Neon (High)',
    'gemini-4-neon-xhigh             Gemini 4 Neon (XHigh)',
    'gemini-4-neon-medium            Gemini 4 Neon (Medium)',
    'gemini-4-neon-low               Gemini 4 Neon (Low)',
    'gemini-pro-orchestrator-neon    Orchestrator (Neon)',
    'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
    'claude-opus-5-5-high            Claude Opus 5.5 (High)',
    'gpt-oss-120b-medium             GPT-OSS 120B (Medium)',
    'gemini-4-neon-high              Duplicate Ignored',
    'not-a-model-line',
  ].join('\n');

  assert.deepEqual(parseModelsOutput(raw), [
    { value: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { value: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', efforts: [] },
    { value: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['low', 'high'] },
    { value: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)', efforts: [] },
  ]);
});

test('extractUserRequest unwraps USER_REQUEST tags and strips metadata', () => {
  const wrapped =
    '<USER_REQUEST>\nFix the failing test\nin auth.ts\n</USER_REQUEST>\n' +
    '<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-23T09:00:00Z\n</ADDITIONAL_METADATA>';
  assert.equal(extractUserRequest(wrapped), 'Fix the failing test\nin auth.ts');
  assert.equal(extractUserRequest('Plain prompt'), 'Plain prompt');
});

test('Antigravity transcript parsing folds turns, tool calls, context tokens, checkpoints, and DB metadata', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-agy-brain-'));
  try {
    const brainDir = path.join(tmpDir, 'brain');
    const logsDir = path.join(brainDir, SID, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    const projectPath = '/Users/example/work/my-app';
    const dbPath = path.join(tmpDir, 'conversation_summaries.db');
    const db = new Database(dbPath);
    db.exec(
      'CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT)',
    );
    db.prepare('INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)').run(
      SID,
      'Fix auth tests',
      JSON.stringify([pathToFileURL(projectPath).href]),
    );
    db.close();

    const transcriptPath = path.join(logsDir, 'transcript_full.jsonl');
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-23T06:00:00Z',
        content: '<USER_REQUEST>\nRun the test suite\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-23T06:00:02Z',
        model: 'gemini-4-neon-high',
        input_tokens: 4500,
        cache_read_tokens: 12000,
        output_tokens: 120,
        content: 'Running the tests now.',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', WaitMsBeforeAsync: 5000 } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-23T06:00:05Z',
        content: 'tool stdout should not be indexed',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-11-23T06:00:06Z',
        content: 'compacted',
      }),
    ];
    fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`);

    const adapter = createAntigravityAdapter({ port: 4777, brainDir, summariesDbPath: dbPath });
    const listed = await adapter.listTranscripts();
    assert.deepEqual(listed, [transcriptPath]);
    assert.equal(adapter.isSessionTranscript(`${SID}/.system_generated/logs/transcript_full.jsonl`), true);
    assert.equal(adapter.isSessionTranscript(`${SID}/.system_generated/logs/transcript.jsonl`), false);
    assert.equal(adapter.sessionIdFromTranscript(transcriptPath), SID);

    const summary = emptySummary();
    const read = await adapter.readTranscript!(transcriptPath, summary, 0);
    assert.equal(read.items.length, 4);
    assert.deepEqual(
      read.items.map((i) => i.kind),
      ['user', 'assistant', 'tool', 'marker'],
    );
    assert.equal(read.items[0]?.kind === 'user' && read.items[0].text, 'Run the test suite');
    assert.equal(read.items[2]?.kind === 'tool' && read.items[2].summary, 'npm test');
    assert.equal(summary.cwd, projectPath);
    assert.equal(summary.title, 'Fix auth tests');
    assert.equal(summary.model, 'gemini-4-neon-high');
    assert.equal(summary.contextTokens, 16500);
    assert.equal(summary.firstPrompt, 'Run the test suite');
    assert.equal(summary.lastAssistantText, 'Running the tests now.');
    assert.equal(summary.messageCount, 2);

    const view = await adapter.readItems(transcriptPath, { limit: 2 });
    assert.equal(view.items.length, 2);
    assert.equal(view.hasBefore, true);
    assert.equal(view.hasAfter, false);

    // Direct foldLine skips invalid JSON and non-explicit user messages cleanly.
    assert.deepEqual(foldLine(emptySummary(), '{bad json'), []);
    assert.deepEqual(
      foldLine(emptySummary(), JSON.stringify({ step_index: 9, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'hidden' })),
      [],
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Antigravity listModels returns disk-cached models immediately on startup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-agy-cache-'));
  try {
    const cacheFile = path.join(dir, 'models.json');
    const seeded = [{ value: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }];
    fs.writeFileSync(cacheFile, JSON.stringify(seeded));
    const adapter = createAntigravityAdapter({ port: 4777, modelsCachePath: cacheFile });
    const start = Date.now();
    const models = await adapter.listModels!();
    assert.deepEqual(models, seeded);
    assert.ok(Date.now() - start < 1000, 'Expected disk-cached models to return immediately');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
