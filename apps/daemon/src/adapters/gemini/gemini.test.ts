import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDb } from '../../db.ts';
import { maskApiKey, Settings } from '../../settings.ts';
import { maskSecrets } from '../../summarizer.ts';
import { emptySummary } from '../types.ts';
import { createGeminiAdapter, foldConversationJson, foldLine, parseGeminiApiModels } from './index.ts';

const SID = '12345678-1234-1234-1234-123456789abc';

test('Gemini buildLaunch maps flags, approval modes, resume, and injects API key env', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-gemini-test-'));
  try {
    const adapter = createGeminiAdapter({
      port: 5180,
      settingsDir: dir,
      getApiKey: () => 'AIzaSyTestKey123456789012345678901234567',
    });

    const launch = adapter.buildLaunch({
      cwd: '/project',
      sessionId: '',
      model: 'gemini-2.5-pro',
      permissionMode: 'acceptEdits',
      initialPrompt: 'Explain the repo',
    });
    assert.equal(adapter.capabilities.presetSessionId, false);
    assert.deepEqual(launch.args, ['--model', 'gemini-2.5-pro', '--approval-mode', 'auto_edit', '--prompt-interactive', 'Explain the repo']);
    assert.equal(launch.env?.GEMINI_API_KEY, 'AIzaSyTestKey123456789012345678901234567');
    assert.equal(launch.env?.GEMINI_CLI_SYSTEM_DEFAULTS_PATH, path.join(dir, 'gemini-settings-apikey.json'));

    const auto = adapter.buildLaunch({ cwd: '/project', sessionId: '', permissionMode: 'auto' });
    assert.deepEqual(auto.args, ['--approval-mode', 'yolo']);

    const plan = adapter.buildLaunch({ cwd: '/project', sessionId: '', permissionMode: 'plan' });
    assert.deepEqual(plan.args, ['--approval-mode', 'plan']);

    const manual = adapter.buildLaunch({ cwd: '/project', sessionId: '', permissionMode: 'manual' });
    assert.deepEqual(manual.args, ['--approval-mode', 'default']);

    const resume = adapter.buildLaunch({ cwd: '/project', sessionId: SID, resume: SID, initialPrompt: 'ignored' });
    assert.deepEqual(resume.args, ['--resume', SID]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gemini buildLaunch uses neutral system defaults when no API key is configured', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-gemini-noauth-'));
  try {
    const adapter = createGeminiAdapter({ port: 5180, settingsDir: dir, getApiKey: () => null });
    const launch = adapter.buildLaunch({ cwd: '/project', sessionId: '' });
    assert.equal(launch.env?.GEMINI_API_KEY, undefined);
    assert.equal(launch.env?.GEMINI_CLI_SYSTEM_DEFAULTS_PATH, path.join(dir, 'gemini-settings.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gemini install writes hooks and MCP memory config in system defaults files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-gemini-install-'));
  try {
    const adapter = createGeminiAdapter({ port: 4777, settingsDir: dir });
    await adapter.install({ port: 4777, pluginDir: dir, mcpConfigPath: path.join(dir, 'mcp.json') });

    const neutral = JSON.parse(fs.readFileSync(path.join(dir, 'gemini-settings.json'), 'utf8'));
    const withKey = JSON.parse(fs.readFileSync(path.join(dir, 'gemini-settings-apikey.json'), 'utf8'));

    const extension = path.join(dir, 'gemini-hooks');
    const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'gemini-extension.json'), 'utf8'));
    const hooks = JSON.parse(fs.readFileSync(path.join(extension, 'hooks', 'hooks.json'), 'utf8'));
    assert.equal(manifest.name, 'agentvan-hooks');
    assert.deepEqual(hooks, { hooks: neutral.hooks });
    assert.match(hooks.hooks.BeforeAgent[0].hooks[0].command, /^if \[ -n "\$\{AGENTVAN_TERMINAL_ID:-\}"/);
    const review = hooks.hooks.BeforeTool[0];
    assert.match('run_shell_command', new RegExp(review.matcher));
    assert.match('ask_user', new RegExp(review.matcher));
    assert.doesNotMatch('mcp_server_ask_user', new RegExp(review.matcher));
    assert.match(review.hooks[0].command, /X-AgentVan-Decision: google/);
    assert.equal(review.hooks[0].timeout, 130000);
    assert.equal(neutral.selectedAuthType, undefined);
    assert.equal(withKey.selectedAuthType, 'gemini-api-key');
    assert.equal(withKey.security.auth.selectedType, 'gemini-api-key');
    assert.equal(withKey.hooksConfig.enabled, true);
    assert.ok(withKey.hooks.SessionStart[0].hooks[0].command.includes('http://127.0.0.1:4777/hooks/gemini'));
    assert.ok(withKey.hooks.SessionStart[0].hooks[0].command.includes("printf '{}'"));
    assert.equal(withKey.mcpServers['agentvan-memory'].httpUrl, 'http://127.0.0.1:4777/mcp');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gemini parseEvent maps lifecycle hooks to common events', () => {
  const adapter = createGeminiAdapter({ port: 4777, settingsDir: '/tmp' });
  const headers = { 'x-agentvan-terminal': 't12345678' };

  assert.equal(adapter.parseEvent({ session_id: SID, hook_event_name: 'SessionStart' }, {}).length, 0);

  const [started] = adapter.parseEvent(
    { session_id: SID, hook_event_name: 'SessionStart', source: 'startup', cwd: '/repo', transcript_path: '/tmp/s.json' },
    headers,
  );
  assert.equal(started?.session.agentKind, 'gemini');
  assert.equal(started?.session.agentSessionId, SID);
  assert.equal(started?.event.kind, 'session.started');
  assert.equal(started?.transcriptPath, '/tmp/s.json');

  const [before] = adapter.parseEvent({ session_id: SID, hook_event_name: 'BeforeAgent', prompt: 'hi' }, headers);
  assert.equal(before?.event.kind, 'turn.started');

  const [tool] = adapter.parseEvent({ session_id: SID, hook_event_name: 'AfterTool', tool_name: 'read_file' }, headers);
  assert.deepEqual(tool?.event, { kind: 'tool.finished', tool: 'read_file', ok: true });

  const [notif] = adapter.parseEvent(
    {
      session_id: SID,
      hook_event_name: 'Notification',
      notification_type: 'ToolPermission',
      message: 'Allow shell command?',
      details: { tool_name: 'run_shell_command' },
    },
    headers,
  );
  assert.deepEqual(notif?.event, {
    kind: 'attention.needed',
    reason: 'permission',
    tool: 'run_shell_command',
    message: 'Allow shell command?',
  });

  const [after] = adapter.parseEvent({ session_id: SID, hook_event_name: 'AfterAgent', prompt_response: 'Done' }, headers);
  assert.deepEqual(after?.event, { kind: 'turn.ended', lastMessage: 'Done' });

  const [ended] = adapter.parseEvent({ session_id: SID, hook_event_name: 'SessionEnd', reason: 'exit' }, headers);
  assert.deepEqual(ended?.event, { kind: 'session.ended', reason: 'exit' });
});

test('Gemini transcript parsing handles monolithic JSON, JSONL, tool calls, tokens and projectHash resolution', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-gemini-chats-'));
  try {
    const projectPath = '/Users/dev/my-app';
    const hash = crypto.createHash('sha256').update(projectPath).digest('hex');
    const chatsDir = path.join(tmpDir, hash, 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });

    const jsonFile = path.join(chatsDir, 'session-2026-11-23T08-00-00-12345678.json');
    const sessionDoc = {
      sessionId: SID,
      projectHash: hash,
      startTime: '2026-11-23T08:00:00.000Z',
      lastUpdated: '2026-11-23T08:01:00.000Z',
      messages: [
        { id: 'm1', timestamp: '2026-11-23T08:00:05.000Z', type: 'user', content: 'Inspect package.json' },
        {
          id: 'm2',
          timestamp: '2026-11-23T08:00:10.000Z',
          type: 'gemini',
          model: 'gemini-2.5-pro',
          content: 'Checking package.json now.',
          tokens: { input: 4200, output: 120, cached: 1000 },
          toolCalls: [{ id: 'tc1', name: 'read_file', args: { path: 'package.json' } }],
        },
      ],
    };
    fs.writeFileSync(jsonFile, JSON.stringify(sessionDoc, null, 2));

    const adapter = createGeminiAdapter({
      port: 4777,
      settingsDir: tmpDir,
      tmpDir,
      knownProjects: () => [projectPath],
    });

    assert.equal(adapter.isSessionTranscript(`${hash}/chats/session-2026-11-23T08-00-00-12345678.json`), true);
    assert.equal(adapter.sessionIdFromTranscript(jsonFile), SID);
    assert.deepEqual(await adapter.listTranscripts(), [jsonFile]);

    const summary = emptySummary();
    const read = await adapter.readTranscript!(jsonFile, summary, 0);
    assert.equal(read.reset, true);
    assert.equal(read.items.length, 3);
    assert.equal(read.items[0]?.kind, 'user');
    assert.equal(read.items[1]?.kind, 'assistant');
    assert.equal(read.items[2]?.kind, 'tool');
    assert.equal(summary.cwd, projectPath);
    assert.equal(summary.model, 'gemini-2.5-pro');
    assert.equal(summary.contextTokens, 4200);
    assert.equal(summary.messageCount, 2);
    assert.equal(summary.firstPrompt, 'Inspect package.json');

    // Also test JSONL line folding.
    const jsonlSummary = emptySummary();
    foldLine(jsonlSummary, JSON.stringify({ sessionId: SID, startTime: '2026-11-23T09:00:00Z', summary: 'Fix tests' }));
    const u = foldLine(jsonlSummary, JSON.stringify({ id: 'u1', type: 'user', content: [{ text: 'Run tests' }], timestamp: '2026-11-23T09:00:01Z' }));
    const a = foldLine(jsonlSummary, JSON.stringify({ id: 'a1', type: 'gemini', content: 'All passed.', model: 'gemini-2.5-flash', timestamp: '2026-11-23T09:00:05Z' }));
    assert.equal(u[0]?.kind, 'user');
    assert.equal(a[0]?.kind, 'assistant');
    assert.equal(jsonlSummary.title, 'Fix tests');
    assert.equal(jsonlSummary.model, 'gemini-2.5-flash');
    assert.equal(jsonlSummary.messageCount, 2);

    // Direct foldConversationJson check.
    const directSummary = emptySummary();
    const directItems = foldConversationJson(directSummary, JSON.stringify(sessionDoc));
    assert.equal(directItems.length, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Settings resolves and masks Gemini API key across settings, env, and .gemini/.env', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-settings-home-'));
  const db = openDb(':memory:');
  try {
    fs.mkdirSync(path.join(tmpHome, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.gemini', '.env'), 'GEMINI_API_KEY="AIzaSyDotEnvKey1234567890123456789012345"\n');

    const s1 = new Settings(db, {}, tmpHome);
    assert.equal(s1.resolveGeminiApiKey().source, 'dotenv');
    assert.equal(s1.get().geminiApiKeyMasked, maskApiKey('AIzaSyDotEnvKey1234567890123456789012345'));

    const s2 = new Settings(db, { GEMINI_API_KEY: 'AIzaSyEnvVarKey1234567890123456789012345' }, tmpHome);
    assert.equal(s2.resolveGeminiApiKey().source, 'env');
    assert.equal(s2.get().geminiApiKeySource, 'env');

    const updated = s2.update({ geminiApiKey: 'AIzaSySavedKey12345678901234567890123456' });
    assert.equal(updated.geminiApiKeySource, 'settings');
    assert.equal(updated.geminiApiKeyMasked, 'AIza…3456');
    assert.equal(s2.resolveGeminiApiKey().key, 'AIzaSySavedKey12345678901234567890123456');

    // Clearing the saved key falls back to env.
    const cleared = s2.update({ geminiApiKey: '' });
    assert.equal(cleared.geminiApiKeySource, 'env');

    // Secret masking catches Google AIza keys in transcripts.
    const masked = maskSecrets('My key is AIzaSySavedKey1234567890123456789012345 here.');
    assert.equal(masked.count, 1);
    assert.equal(masked.text, 'My key is [redacted] here.');
  } finally {
    db.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Gemini listModels fetches live models via API key, filters non-chat models, sorts newest first, and falls back cleanly', async () => {
  const parsed = parseGeminiApiModels([
    { name: 'models/gemini-2.0-flash-001', displayName: 'Gemini 2.0 Flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.0-flash', displayName: 'Gemini 2.0 Flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3.1-pro-preview', displayName: 'Gemini 3.1 Pro Preview', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-flash-preview-tts', displayName: 'Gemini 2.5 Flash TTS', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-flash-image', displayName: 'Gemini 2.5 Flash Image', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-embedding-001', displayName: 'Gemini Embedding', supportedGenerationMethods: ['embedContent'] },
    { name: 'models/imagen-3.0-generate-002', displayName: 'Imagen 3', supportedGenerationMethods: ['generateContent'] },
  ]);

  assert.deepEqual(
    parsed.map((m) => [m.value, m.label]),
    [
      ['gemini-3.1-pro-preview', 'Gemini 3.1 Pro Preview'],
      ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
      ['gemini-2.5-flash', 'Gemini 2.5 Flash'],
      ['gemini-2.0-flash', 'Gemini 2.0 Flash (gemini-2.0-flash)'],
      ['gemini-2.0-flash-001', 'Gemini 2.0 Flash (gemini-2.0-flash-001)'],
    ],
  );

  let activeKey: string | null = null;
  let calls = 0;
  let seenHeader: string | null = null;
  const mockFetch = (async (_input: unknown, init?: RequestInit) => {
    calls += 1;
    const headers = init?.headers as Record<string, string> | undefined;
    seenHeader = headers?.['x-goog-api-key'] ?? null;
    if (seenHeader === 'bad-key') return new Response('unauthorized', { status: 401 });
    return new Response(
      JSON.stringify({
        models: [
          { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-3.1-pro-preview', displayName: 'Gemini 3.1 Pro Preview', supportedGenerationMethods: ['generateContent'] },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  const adapter = createGeminiAdapter({
    port: 4777,
    settingsDir: '/tmp',
    getApiKey: () => activeKey,
    fetchFn: mockFetch,
  });

  // Without an API key, returns built-in defaults without hitting the network.
  const fallback = await adapter.listModels!();
  assert.equal(calls, 0);
  assert.ok(fallback.some((m) => m.value === 'gemini-2.5-pro'));

  // With a valid API key, fetches live models and caches them for that key.
  activeKey = 'AIzaSyLiveKey12345678901234567890123456';
  const live1 = await adapter.listModels!();
  const live2 = await adapter.listModels!();
  assert.equal(calls, 1);
  assert.equal(seenHeader, activeKey);
  assert.deepEqual(
    live1.map((m) => m.value),
    ['gemini-3.1-pro-preview', 'gemini-2.5-pro'],
  );
  assert.deepEqual(live2, live1);

  // Changing the key invalidates the cache and falls back cleanly on HTTP error.
  activeKey = 'bad-key';
  const onError = await adapter.listModels!();
  assert.equal(calls, 2);
  assert.ok(onError.some((m) => m.value === 'gemini-2.5-pro'));
});
