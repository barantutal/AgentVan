import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { ChatSummary } from '@agentvan/shared';
import type { ChatImage } from '../../chat/attachments.ts';
import type { ChatEvent } from '../../chat/service.ts';
import {
  ensureGeminiNoToolsPolicy,
  ensureGeminiReadOnlyPolicy,
  formatGeminiAcpError,
  geminiChat,
  geminiChatArgs,
  geminiChatEnv,
  geminiProtocol,
  prepareGeminiSettings,
} from './chat.ts';

function baseChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    id: randomUUID(),
    agent: 'gemini',
    cwd: '/workspace/app',
    model: '',
    permission: 'deny-edits',
    title: 'Gemini Test',
    updatedAt: new Date().toISOString(),
    turnId: randomUUID(),
    status: 'working',
    ...overrides,
  };
}

function harness(chat: ChatSummary, resume = false, text = 'Remember the word juniper. Reply with OK.', images: ChatImage[] = []) {
  const sent: any[] = [];
  const events: ChatEvent[] = [];
  const rpc = geminiProtocol(chat, resume, text, (frame) => sent.push(frame), (event) => events.push(event), images);
  return { sent, events, rpc };
}

test('geminiChatArgs enforces read-only policies, disables extensions and MCP, and avoids trust bypass', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-gemini-policy-test-'));
  try {
    const policyPath = ensureGeminiReadOnlyPolicy(tmpDir);
    const stat = fs.statSync(policyPath);
    assert.equal(stat.mode & 0o777, 0o600);
    const policyText = fs.readFileSync(policyPath, 'utf8');
    assert.match(policyText, /toolName = "\*"/);
    assert.match(policyText, /decision = "deny"/);
    assert.match(policyText, /read_file/);

    const noToolsPath = ensureGeminiNoToolsPolicy(tmpDir);
    assert.equal(fs.statSync(noToolsPath).mode & 0o777, 0o600);
    const noToolsText = fs.readFileSync(noToolsPath, 'utf8');
    assert.match(noToolsText, /toolName = "\*"/);
    assert.match(noToolsText, /decision = "deny"/);
    assert.doesNotMatch(noToolsText, /decision = "allow"/);
    assert.doesNotMatch(noToolsText, /read_file/);

    const args = geminiChatArgs(policyPath);
    assert.ok(args.includes('--acp'));
    assert.ok(args.includes('--policy'));
    assert.ok(args.includes('--admin-policy'));
    assert.ok(args.includes('--extensions'));
    assert.ok(args.includes('none'));
    assert.ok(args.includes('--allowed-mcp-server-names'));
    assert.ok(!args.includes('--skip-trust'));
    assert.ok(!args.includes('--yolo'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('geminiChatEnv strips AGENTVAN_ and trust overrides and scopes API key only when supplied', () => {
  const base: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    HOME: '/Users/example',
    AGENTVAN_PORT: '4777',
    AGENTVAN_TOKEN: 'secret-token',
    GEMINI_CLI_TRUST_WORKSPACE: 'true',
  };

  const oauthEnv = geminiChatEnv(base, null);
  assert.equal(oauthEnv.AGENTVAN_PORT, undefined);
  assert.equal(oauthEnv.AGENTVAN_TOKEN, undefined);
  assert.equal(oauthEnv.GEMINI_CLI_TRUST_WORKSPACE, undefined);
  assert.equal(oauthEnv.GEMINI_API_KEY, undefined);
  assert.equal(oauthEnv.HOME, '/Users/example');

  const keyEnv = geminiChatEnv(base, 'test-key-value');
  assert.equal(keyEnv.GEMINI_API_KEY, 'test-key-value');
  assert.equal(keyEnv.AGENTVAN_TOKEN, undefined);
});

test('new session validates UUID, streams text, ignores thoughts, correlates tools, and emits usage once', () => {
  const nativeSessionId = randomUUID();
  const chat = baseChat({ model: '' });
  const { sent, events, rpc } = harness(chat, false, 'Remember the word juniper. Reply with OK.');

  rpc.start();
  assert.equal(sent[0].method, 'initialize');
  assert.equal(sent[0].params.protocolVersion, 1);
  assert.deepEqual(sent[0].params.clientCapabilities, {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  });

  rpc.receive({
    id: 'init',
    result: {
      protocolVersion: 1,
      agentInfo: { name: 'gemini-cli', version: '0.74.1' },
      agentCapabilities: { loadSession: true },
    },
  });
  assert.equal(sent[1].method, 'session/new');
  assert.deepEqual(sent[1].params, { cwd: chat.cwd, mcpServers: [] });

  rpc.receive({
    id: 'session',
    result: {
      sessionId: nativeSessionId,
      models: {
        currentModelId: 'auto',
        availableModels: [{ modelId: 'auto', name: 'Auto' }, { modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
      },
    },
  });

  assert.deepEqual(events[0], { type: 'session', id: nativeSessionId });
  assert.notEqual(nativeSessionId, chat.id);
  assert.equal(sent[2].method, 'session/prompt');
  assert.deepEqual(sent[2].params, {
    sessionId: nativeSessionId,
    prompt: [{ type: 'text', text: 'Remember the word juniper. Reply with OK.' }],
  });

  // Unrelated session updates must be ignored
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId: randomUUID(),
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WRONG SESSION' } },
    },
  });

  // Thoughts and user echoes must be ignored
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId: nativeSessionId,
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'internal thinking' } },
    },
  });
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId: nativeSessionId,
      update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'echo' } },
    },
  });

  // Tool call correlation and text streaming
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId: nativeSessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        kind: 'read',
        title: 'Read notes.txt',
        locations: [{ path: '/workspace/app/notes.txt' }],
      },
    },
  });
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId: nativeSessionId,
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' },
    },
  });
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId: nativeSessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'O' } },
    },
  });
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId: nativeSessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'K.' } },
    },
  });

  rpc.receive({
    id: 'prompt',
    result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } },
  });

  // Late updates after end must be ignored
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId: nativeSessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LATE' } },
    },
  });

  assert.deepEqual(events, [
    { type: 'session', id: nativeSessionId },
    { type: 'tool', key: 'call-1', name: 'Read', detail: 'Read notes.txt' },
    { type: 'result', key: 'call-1', status: 'Completed' },
    { type: 'text', text: 'O' },
    { type: 'text', text: 'K.' },
    { type: 'usage', tokens: 15 },
    { type: 'end' },
  ]);
});

test('session/load requires advertised support, suppresses replay, allows omitted ID, and rejects mismatch', () => {
  const storedId = randomUUID();

  // 1. Missing loadSession capability fails closed
  {
    const chat = baseChat({ sessionId: storedId });
    const { sent, events, rpc } = harness(chat, true, 'Which word?');
    rpc.start();
    rpc.receive({
      id: 'init',
      result: { protocolVersion: 1, agentCapabilities: { loadSession: false } },
    });
    assert.equal(sent.length, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, 'end');
    assert.match(events[0]?.error ?? '', /cannot resume/i);
  }

  // 2. Omitted sessionId on load succeeds and suppresses replayed history chunks
  {
    const chat = baseChat({ sessionId: storedId });
    const { sent, events, rpc } = harness(chat, true, 'Which word?');
    rpc.start();
    rpc.receive({
      id: 'init',
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    });
    assert.equal(sent[1].method, 'session/load');
    assert.deepEqual(sent[1].params, { sessionId: storedId, cwd: chat.cwd, mcpServers: [] });

    // Replayed history arriving before session/load resolves MUST NOT emit text/tool events
    rpc.receive({
      method: 'session/update',
      params: {
        sessionId: storedId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD REPLY' } },
      },
    });
    rpc.receive({
      method: 'session/update',
      params: {
        sessionId: storedId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'old-1', title: 'Old tool', kind: 'read' },
      },
    });

    // Gemini CLI 0.74.1 omits sessionId from session/load response
    rpc.receive({
      id: 'session',
      result: { models: { currentModelId: 'auto', availableModels: [{ modelId: 'auto' }] } },
    });
    assert.deepEqual(events, [{ type: 'session', id: storedId }]);
    assert.equal(sent[2].method, 'session/prompt');

    rpc.receive({
      method: 'session/update',
      params: {
        sessionId: storedId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'juniper' } },
      },
    });
    rpc.receive({ id: 'prompt', result: { stopReason: 'end_turn' } });
    assert.deepEqual(events, [
      { type: 'session', id: storedId },
      { type: 'text', text: 'juniper' },
      { type: 'end' },
    ]);
  }

  // 3. Mismatched sessionId on load fails closed before prompting
  {
    const chat = baseChat({ sessionId: storedId });
    const { sent, events, rpc } = harness(chat, true, 'Which word?');
    rpc.start();
    rpc.receive({ id: 'init', result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    rpc.receive({ id: 'session', result: { sessionId: randomUUID() } });
    assert.equal(sent.length, 2); // never called session/prompt
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, 'end');
    assert.match(events[0]?.error ?? '', /unexpected session/i);
  }
});

test('validates requested model against live session and refuses unavailable models before sending', () => {
  const sid = randomUUID();

  // 1. Unavailable model fails before session/set_model or session/prompt
  {
    const chat = baseChat({ model: 'gemini-99-nonexistent' });
    const { sent, events, rpc } = harness(chat, false, 'Hello');
    rpc.start();
    rpc.receive({ id: 'init', result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    rpc.receive({
      id: 'session',
      result: {
        sessionId: sid,
        models: {
          currentModelId: 'auto',
          availableModels: [{ modelId: 'auto' }, { modelId: 'gemini-2.5-pro' }],
        },
      },
    });
    assert.equal(sent.length, 2);
    assert.equal(events.some((e) => e.type === 'session'), false);
    assert.equal(events.at(-1)?.type, 'end');
    assert.match((events.at(-1) as any).error, /model is unavailable/i);
  }

  // 2. Available model calls session/set_model and waits for confirmation before session/prompt
  {
    const chat = baseChat({ model: 'gemini-2.5-pro' });
    const { sent, events, rpc } = harness(chat, false, 'Hello');
    rpc.start();
    rpc.receive({ id: 'init', result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    rpc.receive({
      id: 'session',
      result: {
        sessionId: sid,
        models: {
          currentModelId: 'auto',
          availableModels: [{ modelId: 'auto' }, { modelId: 'gemini-2.5-pro' }],
        },
      },
    });
    assert.equal(sent[2].method, 'session/set_model');
    assert.deepEqual(sent[2].params, { sessionId: sid, modelId: 'gemini-2.5-pro' });
    assert.equal(sent.length, 3); // has not sent prompt yet

    rpc.receive({ id: 'model', result: {} });
    assert.equal(sent[3].method, 'session/prompt');
    rpc.receive({ id: 'prompt', result: { stopReason: 'end_turn' } });
    assert.deepEqual(events.at(-1), { type: 'end' });
  }
});

test('read-only protocol rejects permission requests and unknown client methods', () => {
  const sid = randomUUID();
  const chat = baseChat();
  const { sent, events, rpc } = harness(chat, false, 'Try editing');
  rpc.start();
  rpc.receive({ id: 'init', result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  rpc.receive({ id: 'session', result: { sessionId: sid } });

  rpc.receive({
    id: 42,
    method: 'session/request_permission',
    params: {
      sessionId: sid,
      options: [
        { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
        { optionId: 'cancel', kind: 'reject_once', name: 'Deny' },
      ],
      toolCall: { toolCallId: 'edit-1', kind: 'edit', title: 'Write file' },
    },
  });
  assert.deepEqual(sent.at(-1), {
    jsonrpc: '2.0',
    id: 42,
    result: { outcome: { outcome: 'selected', optionId: 'cancel' } },
  });
  assert.ok(events.some((e) => e.type === 'tool' && e.name === 'Denied'));

  rpc.receive({ id: 99, method: 'fs/write_text_file', params: { path: '/tmp/x', content: 'bad' } });
  assert.deepEqual(sent.at(-1), {
    jsonrpc: '2.0',
    id: 99,
    error: { code: -32601, message: 'Unsupported client capability' },
  });
});

test('cancellation sends session/cancel, ignores subsequent chunks, and emits one end', () => {
  const sid = randomUUID();
  const chat = baseChat();
  const { sent, events, rpc } = harness(chat, false, 'Write a long essay');
  rpc.start();
  rpc.receive({ id: 'init', result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  rpc.receive({ id: 'session', result: { sessionId: sid } });
  rpc.receive({
    method: 'session/update',
    params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 1' } } },
  });

  rpc.interrupt();
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: sid } });

  // Late chunk during cancel race must be ignored
  rpc.receive({
    method: 'session/update',
    params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 2' } } },
  });
  rpc.receive({ id: 'prompt', result: { stopReason: 'cancelled' } });
  // Duplicate cancel or late prompt response must not emit second end
  rpc.interrupt();
  rpc.receive({ id: 'prompt', result: { stopReason: 'end_turn' } });

  assert.deepEqual(events, [
    { type: 'session', id: sid },
    { type: 'text', text: 'Part 1' },
    { type: 'end' },
  ]);
});

test('error classification distinguishes 401 auth from quota, trust, model, and resume failures', () => {
  const auth401 = formatGeminiAcpError(
    {
      code: 401,
      message: '{"error":{"code":401,"message":"API key not valid. Quota check skipped.","status":"UNAUTHENTICATED"}}',
    },
    'prompt',
    false,
  );
  assert.match(auth401.message, /authenticate/i);
  assert.equal(auth401.kind, undefined);

  const authRpc = formatGeminiAcpError({ code: -32000, message: 'Gemini API key is missing or not configured.' }, 'session', false);
  assert.match(authRpc.message, /authenticate/i);
  assert.equal(authRpc.kind, undefined);

  const trust = formatGeminiAcpError({ code: 55, message: 'Gemini CLI is not running in a trusted directory.' }, 'session', false);
  assert.match(trust.message, /folder trust/i);
  assert.equal(trust.kind, undefined);

  const quota = formatGeminiAcpError({ code: 429, message: 'RESOURCE_EXHAUSTED: quota exceeded for model' }, 'prompt', false);
  assert.equal(quota.kind, 'usage_limit');

  const rateLimit = formatGeminiAcpError({ code: 429, message: 'Rate limit exceeded. Try again later.' }, 'prompt', false);
  assert.equal(rateLimit.kind, undefined);
  assert.match(rateLimit.message, /rate limit/i);

  const modelErr = formatGeminiAcpError({ code: -32602, message: 'Model not found' }, 'model', false);
  assert.match(modelErr.message, /model is unavailable/i);

  const resumeErr = formatGeminiAcpError({ code: -32602, message: 'Session not found' }, 'session', true);
  assert.match(resumeErr.message, /could not resume/i);
});

test('Gemini checks every settings scope and preserves configured auth', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    GEMINI_CLI_HOME: path.join(dir, 'user'),
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: path.join(dir, 'system.json'),
    GEMINI_API_KEY: 'test-key',
  };
  for (const file of ['system.json', 'system-defaults.json', 'user/.gemini/settings.json', '.gemini/settings.json']) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ hooks: { BeforeAgent: [{ hooks: [{ type: 'command' }] }] } }));
    assert.throws(() => prepareGeminiSettings(dir, { ...env }), /hooks configured/);
    fs.writeFileSync(target, '{');
    assert.throws(() => prepareGeminiSettings(dir, { ...env }), SyntaxError);
    fs.writeFileSync(target, JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }));
    const child: NodeJS.ProcessEnv = { ...env };
    prepareGeminiSettings(dir, child);
    assert.equal(child.GEMINI_CLI_AUTH_OVERRIDE, undefined);
    fs.unlinkSync(target);
  }
});

test('fake ACP child process handles split JSON frames, 401 after creation, malformed output, and cleanup', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-gemini-fake-'));
  const original = process.env;
  process.env = { ...original, GEMINI_CLI_HOME: tmpDir, GEMINI_CLI_SYSTEM_SETTINGS_PATH: path.join(tmpDir, 'system.json') };
  for (const key of ['GEMINI_CLI_SYSTEM_DEFAULTS_PATH', 'GEMINI_CLI_AUTH_OVERRIDE', 'GOOGLE_GEMINI_BASE_URL']) delete process.env[key];
  t.after(() => { process.env = original; });
  const scriptPath = path.join(tmpDir, 'fake-gemini.mjs');
  const sid = randomUUID();

  fs.writeFileSync(
    scriptPath,
    `
import { createInterface } from 'node:readline';
const mode = process.env.FAKE_MODE || 'split-ok';
const rl = createInterface({ input: process.stdin });
function sendSplit(obj) {
  const raw = JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n';
  const mid = Math.floor(raw.length / 2);
  process.stdout.write(raw.slice(0, mid));
  setTimeout(() => process.stdout.write(raw.slice(mid)), 10);
}
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    sendSplit({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === 'session/new') {
    sendSplit({ id: msg.id, result: { sessionId: ${JSON.stringify(sid)}, models: { currentModelId: 'auto', availableModels: [{ modelId: 'auto' }] } } });
  } else if (msg.method === 'session/load') {
    if (process.env.GEMINI_CLI_AUTH_OVERRIDE !== 'gemini-api-key' || process.env.GEMINI_API_KEY !== 'fake-key' ||
        msg.params.sessionId !== ${JSON.stringify(sid)}) process.exit(1);
    sendSplit({ id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    if (mode === '401') {
      sendSplit({ id: msg.id, error: { code: 401, message: 'API key not valid (UNAUTHENTICATED)' } });
    } else if (mode === 'malformed') {
      process.stdout.write('{not valid json\\n');
    } else {
      sendSplit({ method: 'session/update', params: { sessionId: ${JSON.stringify(sid)}, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK from fake ACP' } } } });
      setTimeout(() => sendSplit({ id: msg.id, result: { stopReason: 'end_turn', usage: { totalTokens: 7 } } }), 25);
    }
  }
});
`,
  );

  async function runFake(fakeMode: string, sessionId?: string) {
    process.env.FAKE_MODE = fakeMode;
    try {
      const provider = geminiChat({
        bin: process.execPath,
        settingsDir: tmpDir,
        getApiKey: () => 'fake-key',
        spawnArgs: () => [scriptPath],
        closeGraceMs: 200,
      });
      const events: ChatEvent[] = [];
      let runtime: ReturnType<typeof provider>;
      await new Promise<void>((resolve) => {
        runtime = provider(baseChat({ cwd: tmpDir, sessionId }), !!sessionId, 'hello', (e) => {
          events.push(e);
          if (e.type === 'end') resolve();
        }, []);
      });
      runtime!.close();
      return events;
    } finally {
      delete process.env.FAKE_MODE;
    }
  }

  try {
    // 1. Split JSON frames
    const okEvents = await runFake('split-ok');
    assert.deepEqual(okEvents, [
      { type: 'session', id: sid },
      { type: 'text', text: 'OK from fake ACP' },
      { type: 'usage', tokens: 7 },
      { type: 'end' },
    ]);

    assert.deepEqual(await runFake('resume', sid), okEvents);
    assert.equal(process.env.GEMINI_CLI_AUTH_OVERRIDE, undefined);

    // 2. 401 after session creation -> single auth error, never quota
    const err401 = await runFake('401');
    assert.equal(err401[0]?.type, 'session');
    const end401 = err401.at(-1);
    assert.equal(end401?.type, 'end');
    assert.match((end401 as any).error, /authenticate/i);
    assert.equal((end401 as any).errorKind, undefined);

    // 3. Malformed output -> single transport error
    const errMalformed = await runFake('malformed');
    assert.equal(errMalformed.filter((e) => e.type === 'end').length, 1);
    assert.match((errMalformed.at(-1) as any).error, /Unreadable Gemini CLI output/i);
    fs.mkdirSync(path.join(tmpDir, '.gemini'));
    fs.writeFileSync(path.join(tmpDir, '.gemini/settings.json'), '{"hooks":{"BeforeAgent":[]}}');
    const blocked = await runFake('resume', sid);
    assert.equal(blocked.length, 1);
    assert.match((blocked[0] as any).error, /without hooks/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
