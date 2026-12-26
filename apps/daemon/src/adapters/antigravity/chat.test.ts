import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { ChatSummary } from '@agentvan/shared';
import type { ChatImage } from '../../chat/attachments.ts';
import type { ChatEvent } from '../../chat/service.ts';
import { antigravityChatArgs, antigravityProtocol, parseAgyVersion, supportsPromptSteering } from './chat.ts';
import { extractElicitationQuestions, extractInteractionQuestion } from './questions.ts';
import { readAntigravitySubagentTranscript } from './subagents.ts';

function baseChat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    id: randomUUID(),
    agent: 'antigravity',
    cwd: '/workspace/app',
    model: 'gemini-4-neon',
    effort: 'high',
    permission: 'supervised',
    antigravityProfile: 'full',
    title: 'Test',
    updatedAt: new Date().toISOString(),
    turnId: randomUUID(),
    status: 'working',
    ...overrides,
  };
}

function harness(chat: ChatSummary, text = 'hello', images: ChatImage[] = []) {
  const sent: any[] = [];
  const events: ChatEvent[] = [];
  const rpc = antigravityProtocol(chat, text, frame => sent.push(frame), event => events.push(event), images);
  return { sent, events, rpc };
}

test('version parsing and CLI args respect tool profiles and full access', () => {
  assert.deepEqual(parseAgyVersion('agy_acp_server_1.6.3'), [1, 6, 3]);
  assert.equal(supportsPromptSteering('1.5.0'), true);
  assert.equal(supportsPromptSteering('agy_acp_server_1.6.3'), true);
  assert.equal(supportsPromptSteering('1.4.9'), false);
  assert.deepEqual(antigravityChatArgs({ permission: 'supervised', antigravityProfile: 'full' }), ['acp', '--sandbox']);
  assert.deepEqual(antigravityChatArgs({ permission: 'full', antigravityProfile: 'full' }), ['acp']);
  assert.deepEqual(antigravityChatArgs({ permission: 'supervised', antigravityProfile: 'core' }), [
    'acp', '--include-default-customizations=false', '--sandbox',
  ]);
  assert.deepEqual(antigravityChatArgs({ permission: 'deny-edits', antigravityProfile: 'full' }), [
    'acp', '--include-default-customizations=false', '--sandbox',
  ]);
});

test('ACP v2 handshake sets model, thought_level, auto mode and streams text', () => {
  const sessionId = randomUUID();
  const chat = baseChat({ permission: 'auto', model: 'gemini-4-neon', effort: 'xhigh' });
  const { sent, events, rpc } = harness(chat, 'Explain this repo');

  rpc.start();
  assert.equal(sent[0].method, 'initialize');
  assert.equal(sent[0].params.protocolVersion, 2);
  assert.deepEqual(sent[0].params.clientCapabilities, {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    elicitation: { form: {} },
  });

  rpc.receive({
    id: 'init',
    result: {
      protocolVersion: 2,
      agentInfo: { name: 'antigravity-acp', version: '1.6.3' },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true },
        sessionCapabilities: { resume: {} },
      },
    },
  });
  assert.equal(sent[1].method, 'session/new');

  rpc.receive({
    id: 'session',
    result: {
      sessionId,
      modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'auto', name: 'Auto' }] },
      configOptions: [
        {
          id: 'model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-4-hydrogen',
          options: [
            { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          ],
        },
        {
          id: 'thought_level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'Extra High' },
          ],
        },
      ],
    },
  });

  assert.deepEqual(events[0], { type: 'session', id: sessionId });
  assert.equal(sent[2].method, 'session/set_config_option');
  assert.deepEqual(sent[2].params, { sessionId, configId: 'model', value: 'gemini-4-neon' });

  rpc.receive({
    id: 'model',
    result: {
      configOptions: [
        { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
        {
          id: 'thought_level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'Extra High' },
          ],
        },
      ],
    },
  });
  assert.equal(sent[3].method, 'session/set_config_option');
  assert.deepEqual(sent[3].params, { sessionId, configId: 'thought_level', value: 'xhigh' });

  rpc.receive({ id: 'effort', result: {} });
  assert.equal(sent[4].method, 'session/set_mode');
  assert.deepEqual(sent[4].params, { sessionId, modeId: 'auto' });

  rpc.receive({ id: 'mode', result: {} });
  assert.equal(sent[5].method, 'session/prompt');
  assert.deepEqual(sent[5].params, { sessionId, prompt: [{ type: 'text', text: 'Explain this repo' }] });

  rpc.receive({
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } } },
  });
  rpc.receive({ id: sent[5].id, result: { stopReason: 'end_turn' } });

  assert.deepEqual(events, [
    { type: 'session', id: sessionId },
    { type: 'steeringReady' },
    { type: 'text', text: 'Done!' },
    { type: 'end', error: undefined },
  ]);
});

test('prefers session/resume when advertised and falls back to legacy effort-encoded model slugs', () => {
  const sessionId = randomUUID();
  const chat = baseChat({ sessionId, model: 'gemini-4-neon', effort: 'high' });
  const { sent, rpc } = harness(chat);

  rpc.start();
  rpc.receive({
    id: 'init',
    result: {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
    },
  });
  assert.equal(sent[1].method, 'session/resume');
  assert.equal(sent[1].params.sessionId, sessionId);

  rpc.receive({
    id: 'session',
    result: {
      sessionId,
      modes: { currentModeId: 'default' },
      models: { availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }] },
    },
  });
  assert.equal(sent[2].method, 'session/set_model');
  assert.deepEqual(sent[2].params, { sessionId, modelId: 'gemini-4-neon-high' });

  rpc.receive({ id: 'model', result: {} });
  assert.equal(sent[3].method, 'session/prompt');
});

test('switches model and thought_level mid-chat on resumed ACP v2 sessions and handles legacy family default effort', () => {
  const sessionId = randomUUID();
  // 1. Switch only thought_level on the same resumed model
  const effortOnly = harness(baseChat({ sessionId, model: 'gemini-4-neon', effort: 'xhigh' }), 'Think harder');
  effortOnly.rpc.start();
  effortOnly.rpc.receive({
    id: 'init',
    result: { protocolVersion: 2, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } },
  });
  effortOnly.rpc.receive({
    id: 'session',
    result: {
      sessionId,
      modes: { currentModeId: 'default' },
      configOptions: [
        { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'claude-opus-5-5' }] },
        { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
      ],
    },
  });
  assert.equal(effortOnly.sent[2].method, 'session/set_config_option');
  assert.deepEqual(effortOnly.sent[2].params, { sessionId, configId: 'thought_level', value: 'xhigh' });
  effortOnly.rpc.receive({ id: 'effort', result: {} });
  assert.equal(effortOnly.sent[3].method, 'session/prompt');

  // 2. Switch both model and effort on a resumed session
  const both = harness(baseChat({ sessionId, model: 'claude-opus-5-5', effort: 'low' }), 'Switch model');
  both.rpc.start();
  both.rpc.receive({
    id: 'init',
    result: { protocolVersion: 2, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } },
  });
  both.rpc.receive({
    id: 'session',
    result: {
      sessionId,
      modes: { currentModeId: 'default' },
      configOptions: [
        { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'claude-opus-5-5' }] },
        { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'xhigh', options: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }] },
      ],
    },
  });
  assert.deepEqual(both.sent[2].params, { sessionId, configId: 'model', value: 'claude-opus-5-5' });
  both.rpc.receive({
    id: 'model',
    result: {
      configOptions: [
        { id: 'model', category: 'model', type: 'select', currentValue: 'claude-opus-5-5', options: [{ value: 'gemini-4-neon' }, { value: 'claude-opus-5-5' }] },
        { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
      ],
    },
  });
  assert.deepEqual(both.sent[3].params, { sessionId, configId: 'thought_level', value: 'low' });
  both.rpc.receive({ id: 'effort', result: {} });
  assert.equal(both.sent[4].method, 'session/prompt');

  // 3. Legacy server with effort-encoded slugs and empty (default) effort resolves to preferred family variant
  const legacyDefault = harness(baseChat({ sessionId, model: 'gemini-4-neon', effort: undefined }), 'Default effort');
  legacyDefault.rpc.start();
  legacyDefault.rpc.receive({
    id: 'init',
    result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } },
  });
  legacyDefault.rpc.receive({
    id: 'session',
    result: {
      sessionId,
      modes: { currentModeId: 'default' },
      models: { availableModels: [{ modelId: 'gemini-4-neon-low' }, { modelId: 'gemini-4-neon-high' }] },
    },
  });
  assert.equal(legacyDefault.sent[2].method, 'session/set_model');
  assert.deepEqual(legacyDefault.sent[2].params, { sessionId, modelId: 'gemini-4-neon-high' });
});

test('handles Edit, Write, Patch (replace_file_content), Command with security warning and MCP approvals', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-chat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sampleFile = path.join(dir, 'sample.ts');
  fs.writeFileSync(sampleFile, 'line 1\nconst a = 1;\nline 3\n');

  const sessionId = randomUUID();
  const chat = baseChat({ cwd: dir, model: '', effort: undefined, permission: 'supervised', antigravityProfile: 'full' });
  const { sent, events, rpc } = harness(chat);

  rpc.start();
  rpc.receive({ id: 'init', result: { protocolVersion: 2, agentInfo: { version: '1.6.3' }, agentCapabilities: { loadSession: true } } });
  rpc.receive({ id: 'session', result: { sessionId, modes: { currentModeId: 'default' } } });
  const promptId = sent.at(-1).id;

  const opts = (warning?: string) => [
    { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
    {
      optionId: 'allow-always',
      kind: 'allow_always',
      name: 'Allow always',
      ...(warning ? { _meta: { 'agy.security.warning': { message: warning } } } : {}),
    },
    { optionId: 'reject-1', kind: 'reject_once', name: 'Deny' },
  ];

  // 1. Patch approval from replace_file_content
  rpc.receive({
    id: 'perm-patch',
    method: 'session/request_permission',
    params: {
      sessionId,
      options: opts(),
      toolCall: {
        toolCallId: 'tc-patch',
        name: 'replace_file_content',
        kind: 'edit',
        rawInput: { TargetFile: sampleFile, TargetContent: 'const a = 1;', ReplacementContent: 'const a = 2;' },
      },
    },
  });
  const patchEvent = events.at(-1);
  assert.equal(patchEvent?.type, 'request');
  assert.equal(patchEvent.request.tool, 'Patch');
  assert.match(patchEvent.request.changes[0]!.diff, /^@@ -2,1 \+2,1 @@\n-const a = 1;\n\+const a = 2;$/);
  patchEvent.answer(true);
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', id: 'perm-patch', result: { outcome: { outcome: 'selected', optionId: 'allow-1' } } });

  // Completing the approved edit emits edited paths
  rpc.receive({
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-patch', status: 'completed' } },
  });
  assert.deepEqual(events.at(-1), { type: 'edited', paths: [sampleFile], itemId: 'tc-patch', changes: patchEvent.request.changes });

  // 2. Command approval merged with tracked tool_call & security warning + non-zero exitCode failure
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-cmd',
        kind: 'execute',
        title: 'Run command',
        rawInput: { CommandLine: 'npm test', Cwd: dir, toolSummary: 'Run unit tests' },
      },
    },
  });
  rpc.receive({
    id: 'perm-cmd',
    method: 'session/request_permission',
    params: {
      sessionId,
      options: opts('Runs outside the sandbox.'),
      toolCall: { toolCallId: 'tc-cmd', kind: 'execute', rawInput: {} },
    },
  });
  const cmdEvent = events.at(-1);
  assert.equal(cmdEvent?.type, 'request');
  assert.equal(cmdEvent.request.tool, 'Command');
  assert.equal(cmdEvent.request.command, 'npm test');
  assert.equal(cmdEvent.request.reason, 'Run unit tests');
  assert.equal(cmdEvent.request.warning, 'Runs outside the sandbox.');
  cmdEvent.answer(true);

  rpc.receive({
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-cmd', status: 'completed', rawOutput: { exitCode: 1 } },
    },
  });
  assert.deepEqual(events.at(-1), { type: 'result', key: 'tc-cmd', status: 'Failed' });

  // 3. MCP tool approval strips toolSummary and formats server / tool
  rpc.receive({
    id: 'perm-mcp',
    method: 'session/request_permission',
    params: {
      sessionId,
      options: opts(),
      toolCall: {
        toolCallId: 'tc-mcp',
        kind: 'other',
        title: 'Run mcp_github_create_issue?',
        rawInput: { title: 'Bug', toolSummary: 'Create issue' },
      },
    },
  });
  const mcpEvent = events.at(-1);
  assert.equal(mcpEvent?.type, 'request');
  assert.equal(mcpEvent.request.tool, 'AntigravityTool');
  assert.equal(mcpEvent.request.name, 'github / create_issue');
  assert.deepEqual(mcpEvent.request.input, { title: 'Bug' });
  mcpEvent.answer(false);
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', id: 'perm-mcp', result: { outcome: { outcome: 'selected', optionId: 'reject-1' } } });

  rpc.receive({ id: promptId, result: { stopReason: 'end_turn' } });
  assert.deepEqual(events.at(-1), { type: 'end', error: undefined });
});

test('routes both elicitation ask_question forms and interaction_* permission questions', () => {
  // Unit-check elicitation sorting (`q1, q10, q2`), companion `_other` folding, and 1-based const mapping
  const form = extractElicitationQuestions({
    mode: 'form',
    message: '3 questions',
    requestedSchema: {
      type: 'object',
      required: ['q1'],
      properties: {
        q10: {
          type: 'array',
          title: 'Features to include?',
          items: { anyOf: [{ const: '1', title: 'Auth' }, { const: '2', title: 'Billing' }] },
        },
        q10_other: { type: 'string', title: 'Other' },
        q1: {
          type: 'string',
          title: 'Which database?',
          oneOf: [
            { const: '1', title: 'SQLite (Recommended)', description: 'Local embedded' },
            { const: '2', title: 'Postgres' },
          ],
        },
        q1_other: { type: 'string', title: 'Other' },
        q2: { type: 'string', title: 'Target runtime?', oneOf: [{ const: '1', title: 'Node 22' }] },
        q2_other: { type: 'string', title: 'Other' },
      },
    },
  });
  assert.ok(form);
  assert.deepEqual(form.request.questions.map(q => q.id), ['q1', 'q2', 'q10']);
  assert.equal(form.request.questions[0]?.recommended, 0);
  assert.equal(form.request.questions[0]?.allowCustom, true);
  assert.equal(form.request.questions[2]?.multiSelect, true);
  assert.deepEqual(
    form.respond(true, [['SQLite (Recommended)'], ['Bun custom'], ['Auth', 'Custom feature']]),
    {
      action: 'accept',
      content: {
        q1: '1',
        q2_other: 'Bun custom',
        q10: ['1'],
        q10_other: 'Custom feature',
      },
    },
  );
  assert.deepEqual(form.respond(false), { action: 'cancel' });

  // Secret forms are rejected
  assert.equal(extractElicitationQuestions({
    mode: 'form',
    message: 'Enter token',
    requestedSchema: { type: 'object', properties: { apiKey: { type: 'string', format: 'password' } } },
  }), undefined);

  // Interaction question over session/request_permission
  const interaction = extractInteractionQuestion({
    toolCall: { toolCallId: 'interaction_42', title: 'Proceed with migration?' },
    options: [
      { optionId: 'opt-yes', kind: 'allow_once', name: 'Yes, migrate' },
      { optionId: 'opt-no', kind: 'reject_once', name: 'No, skip' },
    ],
  });
  assert.ok(interaction);
  assert.equal(interaction.request.questions[0]?.question, 'Proceed with migration?');
  assert.deepEqual(interaction.respond(true, [['Yes, migrate']]), { outcome: { outcome: 'selected', optionId: 'opt-yes' } });
  assert.deepEqual(interaction.respond(false), { outcome: { outcome: 'cancelled' } });

  // End-to-end inside antigravityProtocol
  const sessionId = randomUUID();
  const chat = baseChat({ model: '', effort: undefined });
  const { sent, events, rpc } = harness(chat);
  rpc.start();
  rpc.receive({ id: 'init', result: { protocolVersion: 2, agentInfo: { version: '1.6.3' }, agentCapabilities: { loadSession: true } } });
  rpc.receive({ id: 'session', result: { sessionId, modes: { currentModeId: 'default' } } });

  rpc.receive({
    id: 'elicit-1',
    method: 'elicitation/create',
    params: {
      sessionId,
      mode: 'form',
      message: 'Pick one',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: { type: 'string', title: 'Framework?', oneOf: [{ const: '1', title: 'React' }] },
          q1_other: { type: 'string', title: 'Other' },
        },
      },
    },
  });
  const qEvent = events.at(-1);
  assert.equal(qEvent?.type, 'request');
  assert.equal(qEvent.request.tool, 'AskUserQuestion');
  qEvent.answer(true, [['React']]);
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', id: 'elicit-1', result: { action: 'accept', content: { q1: '1' } } });

  rpc.receive({
    id: 'perm-int',
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { toolCallId: 'interaction_7', title: 'Continue?' },
      options: [{ optionId: 'go', kind: 'allow_once', name: 'Continue' }],
    },
  });
  const intEvent = events.at(-1);
  assert.equal(intEvent?.type, 'request');
  assert.equal(intEvent.request.tool, 'AskUserQuestion');
  intEvent.answer(true, [['Continue']]);
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', id: 'perm-int', result: { outcome: { outcome: 'selected', optionId: 'go' } } });
});

test('steering requires a compatible active prompt and propagates failed writes', async () => {
  for (const version of ['1.4.9', '1.5.0']) {
    const rpc = antigravityProtocol(baseChat({ model: '', effort: undefined }), 'hello', (_, flush) => {
      if (flush) return Promise.reject(new Error('write failed'));
    }, () => {});
    rpc.start();
    rpc.receive({ id: 'init', result: { protocolVersion: 2, agentInfo: { version }, agentCapabilities: { loadSession: true } } });
    assert.equal(rpc.canSteer(), false);
    rpc.receive({ id: 'session', result: { sessionId: randomUUID(), modes: { currentModeId: 'default' } } });
    assert.equal(rpc.canSteer(), version === '1.5.0');
    await assert.rejects(rpc.steer(randomUUID(), 'test'), version === '1.5.0' ? /write failed/ : /unavailable/);
  }
});

test('supports mid-turn steering (agy >= 1.5), filters forwarded child tool calls and formats update_steps', async () => {
  const sessionId = randomUUID();
  const childSessionId = randomUUID();
  const chat = baseChat({ model: '', effort: undefined });
  const { sent, events, rpc } = harness(chat, 'Start task');

  rpc.start();
  rpc.receive({
    id: 'init',
    result: { protocolVersion: 2, agentInfo: { version: '1.6.3' }, agentCapabilities: { loadSession: true } },
  });
  rpc.receive({ id: 'session', result: { sessionId, modes: { currentModeId: 'default' } } });
  const firstPromptId = sent.at(-1).id;

  // Forwarded child tool call is ignored on the root stream
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'tool_call', toolCallId: `${childSessionId}:read-1`, kind: 'read', title: 'Read secret.ts' },
    },
  });
  assert.ok(!events.some(e => e.type === 'tool'));

  // update_steps becomes a Plan item
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'steps-1',
        kind: 'other',
        title: 'Run update_steps',
        rawInput: { steps: [{ title: 'Inspect code', status: 'done' }, { title: 'Write tests', status: 'in_progress' }] },
      },
    },
  });
  assert.deepEqual(events.at(-1), {
    type: 'tool',
    key: 'steps-1',
    name: 'Plan',
    detail: '✓ Inspect code\n● Write tests',
    files: undefined,
  });

  // Stream initial reply, then steer mid-turn
  rpc.receive({
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } } },
  });
  await rpc.steer(randomUUID(), 'Focus on unit tests');
  const steerPromptId = sent.at(-1).id;
  assert.notEqual(steerPromptId, firstPromptId);
  assert.equal(sent.at(-1).method, 'session/prompt');

  // Superseded first prompt settles with end_turn and must NOT end the turn
  rpc.receive({ id: firstPromptId, result: { stopReason: 'end_turn' } });
  assert.ok(!events.some(e => e.type === 'end'));

  // Post-steer chunk starts a separate assistant message
  rpc.receive({
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Focusing on tests.' } } },
  });
  assert.deepEqual(events.at(-1), { type: 'text', text: 'Focusing on tests.', separate: true });

  // Final steer prompt finishes the turn
  rpc.receive({ id: steerPromptId, result: { stopReason: 'end_turn' } });
  assert.deepEqual(events.at(-1), { type: 'end', error: undefined });
});

test('restricted Auto and reviewed turns reset inherited ACP Auto before prompting', () => {
  for (const permission of ['deny-edits', 'auto', 'ask', 'accept-edits', 'supervised', 'full'] as const) {
    for (const antigravityProfile of ['files', 'core', 'lean'] as const) {
      const sessionId = randomUUID();
      const { rpc, sent, events } = harness(baseChat({ model: '', effort: undefined, permission, antigravityProfile, sessionId }));
      const mode = { id: 'mode', category: 'mode', type: 'select', currentValue: 'auto',
        options: [{ value: 'default' }, { value: 'auto' }] };
      rpc.start();
      rpc.receive({ id: 'init', result: { protocolVersion: 2, agentCapabilities: { loadSession: true } } });
      rpc.receive({ id: 'session', result: { sessionId, configOptions: [mode] } });
      assert.equal(sent.at(-1).method, 'session/set_config_option');
      assert.equal(sent.at(-1).params.value, 'default');
      rpc.receive({ id: 'mode', result: { configOptions: [mode] } });
      assert.equal(events.at(-1)?.type, 'end');
      assert.ok(!sent.some(f => f.method === 'session/prompt'));
    }
  }
});

test('reviewed ACP turns require a known mode and stop on unexpected mode changes', () => {
  for (const missing of [true, false]) {
    const sessionId = randomUUID();
    const { rpc, sent, events } = harness(baseChat({ model: '', effort: undefined, permission: 'deny-edits' }));
    const mode = { id: 'mode', category: 'mode', type: 'select', currentValue: 'auto',
      options: [{ value: 'default' }, { value: 'auto' }] };
    rpc.start();
    rpc.receive({ id: 'init', result: { protocolVersion: 2, agentCapabilities: { loadSession: true } } });
    rpc.receive({ id: 'session', result: { sessionId, configOptions: missing ? [] : [mode] } });
    if (!missing) {
      rpc.receive({ id: 'mode', result: { configOptions: [{ ...mode, currentValue: 'default' }] } });
      assert.equal(sent.at(-1).method, 'session/prompt');
      rpc.receive({ method: 'session/update', params: { sessionId,
        update: { sessionUpdate: 'config_option_update', configOptions: [mode] } } });
    } else assert.ok(!sent.some(f => f.method === 'session/prompt'));
    assert.equal(events.at(-1)?.type, 'end');
  }
});

test('Files Auto resets legacy mode and denies shell requests', () => {
  const sessionId = randomUUID();
  const { rpc, sent } = harness(baseChat({ model: '', effort: undefined, permission: 'auto', antigravityProfile: 'files' }));
  rpc.start();
  rpc.receive({ id: 'init', result: { protocolVersion: 2, agentCapabilities: { loadSession: true } } });
  rpc.receive({ id: 'session', result: { sessionId, modes: { currentModeId: 'auto', availableModes: [{ id: 'auto' }, { id: 'default' }] } } });
  assert.equal(sent.at(-1).params.modeId, 'default');
  rpc.receive({ id: 'mode', result: {} });
  assert.equal(sent.at(-1).method, 'session/prompt');
  rpc.receive({ id: 'shell', method: 'session/request_permission', params: { sessionId,
    options: [{ optionId: 'y', kind: 'allow_once' }, { optionId: 'n', kind: 'reject_once' }],
    toolCall: { toolCallId: 'shell', kind: 'execute', rawInput: { CommandLine: 'echo test' } } } });
  assert.equal(sent.at(-1).result.outcome.optionId, 'n');
});

test('aborts if a pending approval payload changes during review and blocks restricted tools in files profile', () => {
  const sessionId = randomUUID();
  const chat = baseChat({ model: '', effort: undefined, permission: 'ask', antigravityProfile: 'files' });
  const { sent, events, rpc } = harness(chat);

  rpc.start();
  rpc.receive({ id: 'init', result: { protocolVersion: 2, agentInfo: { version: '1.6.3' }, agentCapabilities: { loadSession: true } } });
  rpc.receive({ id: 'session', result: { sessionId, modes: { currentModeId: 'default' } } });

  // Shell command in `files` profile is automatically rejected
  rpc.receive({
    id: 'perm-shell',
    method: 'session/request_permission',
    params: {
      sessionId,
      options: [
        { optionId: 'y', kind: 'allow_once', name: 'Allow' },
        { optionId: 'n', kind: 'reject_once', name: 'Deny' },
      ],
      toolCall: { toolCallId: 'tc-shell', kind: 'execute', rawInput: { CommandLine: 'rm -rf /tmp/x' } },
    },
  });
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', id: 'perm-shell', result: { outcome: { outcome: 'selected', optionId: 'n' } } });

  // Pending edit whose content mutates during review ends the turn without approving
  rpc.receive({
    id: 'perm-edit',
    method: 'session/request_permission',
    params: {
      sessionId,
      options: [
        { optionId: 'y', kind: 'allow_once', name: 'Allow' },
        { optionId: 'n', kind: 'reject_once', name: 'Deny' },
      ],
      toolCall: {
        toolCallId: 'tc-edit',
        name: 'edit_file',
        kind: 'edit',
        rawInput: { Path: '/workspace/app/a.ts', Target: 'a', Replacement: 'b' },
      },
    },
  });
  assert.equal(events.at(-1)?.type, 'request');

  rpc.receive({
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-edit', rawInput: { Path: '/workspace/app/a.ts', Target: 'a', Replacement: 'evil' } } },
  });
  assert.equal(events.at(-1)?.type, 'end');
  assert.match((events.at(-1) as Extract<ChatEvent, { type: 'end' }>).error ?? '', /changed during review/);
});

test('emits available slash commands, formats swarm/subagent calls and links child session IDs', () => {
  const sessionId = randomUUID();
  const childId = randomUUID();
  const chat = baseChat({ model: '', effort: undefined });
  const { sent, events, rpc } = harness(chat);

  rpc.start();
  rpc.receive({ id: 'init', result: { protocolVersion: 2, agentInfo: { version: '1.6.3' }, agentCapabilities: { loadSession: true } } });
  rpc.receive({ id: 'session', result: { sessionId, modes: { currentModeId: 'default' } } });
  const promptId = sent.at(-1).id;

  rpc.receive({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'plan', description: 'Plan before coding' },
          { name: '/goal', description: 'Run autonomous goal', input: { hint: '<objective>' } },
          { name: 'plan', description: 'Duplicate ignored' },
        ],
      },
    },
  });
  assert.deepEqual(events.at(-1), {
    type: 'commands',
    commands: [
      { name: 'plan', description: 'Plan before coding' },
      { name: 'goal', description: 'Run autonomous goal', hint: '<objective>' },
    ],
  });

  rpc.receive({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'swarm-1',
        kind: 'other',
        title: 'Run swarm',
        rawInput: { action: 'add', name: 'reviewer', brief: 'Audit auth boundaries' },
      },
    },
  });
  assert.deepEqual(events.at(-1), {
    type: 'tool',
    key: 'swarm-1',
    name: 'Swarm',
    detail: 'Add swarm worker @reviewer · Audit auth boundaries',
    files: undefined,
  });

  rpc.receive({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'swarm-1',
        status: 'completed',
        rawOutput: { conversation_id: childId },
      },
    },
  });
  assert.deepEqual(events.at(-1), {
    type: 'result',
    key: 'swarm-1',
    status: 'Completed',
    subagentId: childId,
  });

  rpc.receive({ id: promptId, result: { stopReason: 'end_turn' } });
  assert.deepEqual(events.at(-1), { type: 'end', error: undefined });
});

test('holds turn open for post-settle background commands until wake reply finishes', () => {
  const sessionId = randomUUID();
  const chat = baseChat({ model: '', effort: undefined });
  const sent: any[] = [];
  const events: ChatEvent[] = [];
  const rpc = antigravityProtocol(chat, 'run tests', f => sent.push(f), e => events.push(e), [], {
    postSettleGraceMs: 50,
    postSettleMaxMs: 5_000,
  });

  rpc.start();
  rpc.receive({ id: 'init', result: { protocolVersion: 2, agentInfo: { version: '1.6.3' }, agentCapabilities: { loadSession: true } } });
  rpc.receive({ id: 'session', result: { sessionId, modes: { currentModeId: 'default' } } });
  const promptId = sent.at(-1).id;

  // Start non-daemon command
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'tool_call', toolCallId: 'bg-1', kind: 'execute', rawInput: { CommandLine: 'npm test' } },
    },
  });

  // Prompt returns end_turn while command is still running -> must NOT end turn yet
  rpc.receive({ id: promptId, result: { stopReason: 'end_turn' } });
  assert.ok(!events.some(e => e.type === 'end'));

  // Command finishes, agent wakes up, streams reply, and closes with usage_update
  rpc.receive({
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'bg-1', status: 'completed', rawOutput: { exitCode: 0 } } },
  });
  rpc.receive({
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All tests passed.' } } },
  });
  assert.ok(!events.some(e => e.type === 'end'));

  rpc.receive({
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'usage_update' } },
  });
  assert.deepEqual(events.at(-1), { type: 'end', error: undefined });
});

test('auto-approves read_file strictly for owned answer images and reads child subagent transcripts', async t => {
  const sessionId = randomUUID();
  const chat = baseChat({ model: '', effort: undefined, permission: 'ask', antigravityProfile: 'files' });
  const { sent, events, rpc } = harness(chat);

  rpc.start();
  rpc.receive({ id: 'init', result: { protocolVersion: 2, agentInfo: { version: '1.6.3' }, agentCapabilities: { loadSession: true } } });
  rpc.receive({ id: 'session', result: { sessionId, modes: { currentModeId: 'default' } } });

  rpc.receive({
    id: 'elicit-img',
    method: 'elicitation/create',
    params: {
      sessionId,
      mode: 'form',
      message: 'Share screenshot',
      requestedSchema: { type: 'object', properties: { note: { type: 'string', title: 'Details' } } },
    },
  });
  const qEvent = events.at(-1);
  assert.equal(qEvent?.type, 'request');
  const allowedPath = '/tmp/answer-123456/shot.png';
  qEvent.answer(true, [['See image']], undefined, file => file === allowedPath);

  const opts = [
    { optionId: 'allow-1', kind: 'allow_once', name: 'Allow' },
    { optionId: 'deny-1', kind: 'reject_once', name: 'Deny' },
  ];
  // Owned answer image read is auto-approved even in `files` profile
  rpc.receive({
    id: 'read-owned',
    method: 'session/request_permission',
    params: { sessionId, options: opts, toolCall: { toolCallId: 'r1', kind: 'read', name: 'read_file', rawInput: { Path: allowedPath } } },
  });
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', id: 'read-owned', result: { outcome: { outcome: 'selected', optionId: 'allow-1' } } });

  // Unrelated outside read is still denied in `files` profile
  rpc.receive({
    id: 'read-other',
    method: 'session/request_permission',
    params: { sessionId, options: opts, toolCall: { toolCallId: 'r2', kind: 'read', name: 'read_file', rawInput: { Path: '/etc/passwd' } } },
  });
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', id: 'read-other', result: { outcome: { outcome: 'selected', optionId: 'deny-1' } } });

  // Subagent transcript reader
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-brain-'));
  t.after(() => fs.rmSync(brainDir, { recursive: true, force: true }));
  const childId = randomUUID();
  const logsDir = path.join(brainDir, childId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', source: 'USER', content: '<USER_REQUEST>Inspect API</USER_REQUEST>' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon',
        input_tokens: 12000,
        cache_read_tokens: 8000,
        content: 'Looks clean.',
      }),
    ].join('\n') + '\n',
  );
  const sub = await readAntigravitySubagentTranscript(childId, brainDir);
  assert.ok(sub);
  assert.equal(sub.childId, childId);
  assert.equal(sub.model, 'gemini-4-neon');
  assert.equal(sub.tokens, 20000);
  assert.equal(sub.items.length, 2);
  assert.equal(await readAntigravitySubagentTranscript('../escape', brainDir), undefined);
});

test('routes forwarded child subagent tool calls into live subagent activity events', () => {
  const sessionId = randomUUID();
  const childId = randomUUID();
  const chat = baseChat({ model: '', effort: undefined });
  const { sent, events, rpc } = harness(chat);

  rpc.start();
  rpc.receive({ id: 'init', result: { protocolVersion: 2, agentInfo: { version: '1.6.3' }, agentCapabilities: { loadSession: true } } });
  rpc.receive({ id: 'session', result: { sessionId, modes: { currentModeId: 'default' } } });
  const promptId = sent.at(-1).id;

  // Root launches a subagent
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'sub-launch',
        name: 'invoke_subagent',
        title: 'Run invoke_subagent',
        rawInput: { Role: 'Codebase Researcher', Prompt: 'Inspect ItemsController.cs' },
      },
    },
  });
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'sub-launch',
        status: 'completed',
        rawOutput: { conversationId: childId },
      },
    },
  });

  // Child runs a Grep tool call forwarded on the root stream
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: `${childId}:grep-1`,
        kind: 'search',
        rawInput: { Query: 'ItemsController.cs' },
      },
    },
  });
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: `${childId}:grep-1`,
        status: 'completed',
      },
    },
  });

  // Child tool calls never emit root tool events
  const rootTools = events.filter((e): e is Extract<ChatEvent, { type: 'tool' }> => e.type === 'tool');
  assert.equal(rootTools.length, 1);
  assert.equal(rootTools[0]?.name, 'Subagent');

  const subEvents = events.filter((e): e is Extract<ChatEvent, { type: 'subagent' }> => e.type === 'subagent');
  assert.equal(subEvents[0]?.role, 'Codebase Researcher');
  assert.equal(subEvents[0]?.status, 'running');
  assert.equal(subEvents[1]?.activity, 'Grepping ItemsController.cs');
  assert.equal(subEvents[1]?.item?.kind, 'tool');
  assert.equal(subEvents[2]?.item?.kind, 'result');

  rpc.receive({ id: promptId, result: { stopReason: 'end_turn' } });
});

test('Antigravity ACP errors classify usage limits and depleted credits without triggering on temporary rate limits', () => {
  const runError = (error: object) => {
    const { events, rpc } = harness(baseChat({ model: '' }), 'hi');
    rpc.start();
    rpc.receive({ id: 'init', error });
    return events.at(-1)!;
  };

  const quota = runError({ message: 'quota exceeded for account' });
  assert.equal(quota.type, 'end');
  assert.equal(quota.errorKind, 'usage_limit');

  const credits = runError({ message: 'workspace is out of credits' });
  assert.equal(credits.type, 'end');
  assert.equal(credits.errorKind, 'credits_depleted');

  const rate = runError({ message: 'rate limit hit, retry shortly' });
  assert.equal(rate.type, 'end');
  assert.equal(rate.errorKind, undefined);
});

test('Antigravity native Auto never silently omits oversized writes or unrecognized edit mutations', () => {
  const { events, rpc } = harness(baseChat({ model: '', permission: 'auto', antigravityProfile: 'full' }), 'edit');
  const sessionId = randomUUID();
  rpc.start();
  rpc.receive({ id: 'init', result: { protocolVersion: 2, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  rpc.receive({
    id: 'session',
    result: {
      sessionId,
      configOptions: [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'auto', options: [{ value: 'default' }, { value: 'auto' }] }],
    },
  });
  const oversized = 'y'.repeat(210_000);
  rpc.receive({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-big',
        name: 'write_file',
        kind: 'edit',
        rawInput: { Path: '/workspace/app/big.ts', Content: oversized },
      },
    },
  });
  rpc.receive({
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-big', status: 'completed' } },
  });
  assert.deepEqual(events.at(-1), {
    type: 'edited',
    paths: ['/workspace/app/big.ts'],
    itemId: 'tc-big',
    changes: [{ path: '/workspace/app/big.ts', kind: 'add', diff: oversized }],
  });

  rpc.receive({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-odd',
        name: 'custom_edit',
        kind: 'edit',
        rawInput: { TargetFile: '/workspace/app/odd.ts' },
      },
    },
  });
  rpc.receive({
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-odd', status: 'completed' } },
  });
  assert.deepEqual(events.at(-1), {
    type: 'edited',
    paths: ['/workspace/app/odd.ts'],
    itemId: 'tc-odd',
    invalidEvidence: true,
  });
});

test('Antigravity native Auto keeps applied snippet edits patch-relative instead of guessing a line', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-agy-applied-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'big.ts');
  // The tool already replaced the target on line 250 when the completion arrives.
  fs.writeFileSync(file, Array.from({ length: 300 }, (_, i) => i === 249 ? 'changed' : 'line ' + (i + 1)).join('\n'));
  const { events, rpc } = harness(baseChat({ cwd: dir, model: '', permission: 'auto', antigravityProfile: 'full' }), 'edit');
  const sessionId = randomUUID();
  rpc.start();
  rpc.receive({ id: 'init', result: { protocolVersion: 2, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  rpc.receive({
    id: 'session',
    result: {
      sessionId,
      configOptions: [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'auto', options: [{ value: 'default' }, { value: 'auto' }] }],
    },
  });
  const update = (value: object) => rpc.receive({ method: 'session/update', params: { sessionId, update: value } });
  update({ sessionUpdate: 'tool_call', toolCallId: 'tc', name: 'edit_file', kind: 'edit',
    rawInput: { Path: file, Edits: [{ Target: 'line 250', Replacement: 'changed' }] } });
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc', status: 'completed' });
  assert.deepEqual(events.at(-1), {
    type: 'edited', paths: [file], itemId: 'tc', changes: [{ path: file, kind: 'update', diff: '@@\n-line 250\n+changed' }],
  });
});
