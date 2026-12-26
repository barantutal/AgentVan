import assert from 'node:assert/strict';
import test from 'node:test';
import { antigravityHandoff, chatDefaults, chatToolProfile, handoffPermission, needsNewChat, newChatAgent, resolvedNewChatPermission, resolvedNewChatToolProfile, sessionChatPane, switchedPermission } from '../src/newSession.ts';

test('manual agent changes retain only compatible explicit permissions', () => {
  for (const agent of installed) {
    const change = value => switchedPermission(' /project ', agent, value);
    assert.equal(change(undefined), undefined);
    for (const value of ['ask', 'deny-edits', 'auto', 'accept-edits'])
      assert.deepEqual(change(value), { key: JSON.stringify(['/project', agent]), value });
    assert.equal(change('plan')?.value, agent === 'claude-code' ? 'plan' : undefined);
    for (const value of ['full', 'supervised'])
      assert.equal(change(value)?.value, agent === 'claude-code' ? undefined : value);
  }
});

test('stopping before session creation requires a new chat only after the turn ends', () => {
  for (const status of ['stopped', 'error']) {
    assert.equal(needsNewChat({ status }), true);
    assert.equal(needsNewChat({ status, sessionId: 'existing' }), false);
  }
  for (const status of ['working', 'approval', 'stopping']) assert.equal(needsNewChat({ status }), false);
  assert.equal(needsNewChat(), false);
});

test('Antigravity handoff uses new chat tools with review and respects read only', () => {
  assert.deepEqual(antigravityHandoff('auto'), { antigravityProfile: 'full', permission: 'supervised' });
  assert.deepEqual(antigravityHandoff('ask', 'core'), { antigravityProfile: 'core', permission: 'supervised' });
  assert.deepEqual(antigravityHandoff('full', 'files'), { antigravityProfile: 'files', permission: 'ask' });
  assert.deepEqual(antigravityHandoff('deny-edits', 'full'), { antigravityProfile: 'files', permission: 'deny-edits' });
  assert.deepEqual(antigravityHandoff('deny-edits', 'full', 'auto'), { antigravityProfile: 'full', permission: 'auto' });
  assert.deepEqual(antigravityHandoff('ask', 'full', 'deny-edits'), { antigravityProfile: 'files', permission: 'deny-edits' });
});

test('handoffPermission defaults safely and preserves compatible explicit selections across agents', () => {
  assert.equal(handoffPermission('codex', 'auto'), 'supervised');
  assert.equal(handoffPermission('claude-code', 'auto'), 'ask');
  assert.equal(handoffPermission('codex', 'deny-edits'), 'deny-edits');
  assert.equal(handoffPermission('claude-code', 'deny-edits'), 'deny-edits');
  assert.equal(handoffPermission('codex', 'deny-edits', 'auto'), 'auto');
  assert.equal(handoffPermission('codex', 'ask', 'full'), 'full');
  assert.equal(handoffPermission('claude-code', 'ask', 'full'), 'ask');
  assert.equal(handoffPermission('claude-code', 'ask', 'plan'), 'plan');
  assert.equal(handoffPermission('codex', 'ask', 'plan'), 'supervised');
  assert.equal(handoffPermission('antigravity', 'ask', 'accept-edits', 'core'), 'accept-edits');
});

const installed = ['claude-code', 'codex', 'antigravity'];
const settings = { launchSurface: 'chat', launchAgent: 'claude-code', launchModel: 'sonnet' };

test('new sessions use the selected chat agent and only Claude inherits the saved model', () => {
  for (const launchAgent of installed) {
    const defaults = { ...settings, launchAgent };
    assert.equal(newChatAgent(defaults, installed), launchAgent);
    assert.deepEqual(chatDefaults(defaults, installed), {
      agent: launchAgent, model: launchAgent === 'claude-code' ? 'sonnet' : '',
    });
  }
});

test('Gemini chat defaults are honored only when Gemini Chat is available, and permissions stay read-only', () => {
  const withGemini = [...installed, 'gemini'];
  assert.equal(newChatAgent({ ...settings, launchAgent: 'gemini' }, installed), undefined);
  assert.equal(newChatAgent({ ...settings, launchAgent: 'gemini' }, withGemini), 'gemini');
  assert.deepEqual(chatDefaults({ ...settings, launchAgent: 'gemini' }, withGemini), { agent: 'gemini', model: '' });
  assert.deepEqual(chatDefaults({ ...settings, launchAgent: 'gemini' }, installed), { agent: 'claude-code', model: 'sonnet' });
  assert.deepEqual(switchedPermission(' /project ', 'gemini', 'deny-edits'), {
    key: JSON.stringify(['/project', 'gemini']),
    value: 'deny-edits',
  });
  for (const mode of ['ask', 'supervised', 'plan', 'accept-edits', 'auto', 'full']) {
    assert.equal(switchedPermission(' /project ', 'gemini', mode), undefined);
  }
});

test('Gemini, absent providers and old daemon snapshots keep the terminal launcher', () => {
  assert.equal(newChatAgent({ ...settings, launchAgent: 'gemini' }, installed), undefined);
  assert.equal(newChatAgent({ ...settings, launchAgent: 'antigravity' }, ['claude-code', 'codex']), undefined);
  assert.equal(newChatAgent(settings, ['codex']), undefined);
  assert.equal(newChatAgent(null, installed), undefined);
  assert.equal(newChatAgent({ launchAgent: 'codex' }, installed), undefined);
  assert.equal(newChatAgent(settings), undefined);
});

test('a terminal default only affects generic launches and keeps explicit chat available', () => {
  const terminal = { ...settings, launchSurface: 'terminal' };
  assert.equal(newChatAgent(terminal, installed), undefined);
  assert.equal(chatDefaults(terminal, installed).agent, 'claude-code');
  assert.deepEqual(chatDefaults(terminal, ['codex']), { agent: 'codex', model: '' });
});

test('Continue in chat opens the existing writer or previews a selected CLI session', () => {
  const session = { id: 'native', cwd: '/project' };
  assert.deepEqual(sessionChatPane(session, { local: { id: 'local', sessionId: 'native' } }), { kind: 'chat', id: 'local' });
  assert.deepEqual(sessionChatPane(session, { native: { id: 'native' } }), { kind: 'chat', id: 'native' });
  assert.deepEqual(sessionChatPane(session, {}), { kind: 'chat', id: '', sourceId: 'native' });
  assert.equal(sessionChatPane(null, {}).sourceId, undefined);
});

test('new Claude and Codex composers default to Full and respect explicit choices and read-only mode', () => {
  for (const permission of ['ask', 'supervised']) {
    assert.equal(chatToolProfile(true, permission), 'full');
    assert.equal(chatToolProfile(true, permission, 'files'), 'files');
    assert.equal(chatToolProfile(false, permission), 'files');
    assert.equal(chatToolProfile(false, permission, 'lean'), 'lean');
  }
  assert.equal(chatToolProfile(true, 'deny-edits', 'full'), 'files');
});

test('new chat permissions and tools resolve from manual override -> project default -> global default -> built-in default', () => {
  // Built-in fallbacks when settings and project preferences are absent
  assert.equal(resolvedNewChatPermission('claude-code'), 'ask');
  assert.equal(resolvedNewChatPermission('codex'), 'supervised');
  assert.equal(resolvedNewChatPermission('antigravity'), 'supervised');
  assert.equal(resolvedNewChatPermission('gemini'), 'deny-edits');
  assert.equal(resolvedNewChatToolProfile('claude-code', 'ask'), 'full');
  assert.equal(resolvedNewChatToolProfile('gemini', 'deny-edits'), 'files');

  const globalSettings = {
    chatDefaults: {
      'claude-code': { mode: 'auto', toolProfile: 'full' },
      codex: { mode: 'accept-edits', toolProfile: 'core' },
      antigravity: { mode: 'deny-edits', toolProfile: 'lean' },
    },
  };

  // Global defaults apply when no project or manual override is set
  assert.equal(resolvedNewChatPermission('claude-code', globalSettings), 'auto');
  assert.equal(resolvedNewChatToolProfile('claude-code', 'auto', globalSettings), 'full');
  assert.equal(resolvedNewChatPermission('codex', globalSettings), 'accept-edits');
  assert.equal(resolvedNewChatToolProfile('codex', 'accept-edits', globalSettings), 'core');
  assert.equal(resolvedNewChatPermission('antigravity', globalSettings), 'deny-edits');
  assert.equal(resolvedNewChatToolProfile('antigravity', 'deny-edits', globalSettings), 'files');
  // Switching off a global read-only mode restores the configured global tool profile
  assert.equal(resolvedNewChatToolProfile('antigravity', 'supervised', globalSettings), 'lean');

  // Project overrides win over global defaults independently for mode and toolProfile
  assert.equal(resolvedNewChatPermission('claude-code', globalSettings, { mode: 'plan' }), 'plan');
  assert.equal(resolvedNewChatToolProfile('claude-code', 'plan', globalSettings, { mode: 'plan' }), 'full');
  assert.equal(resolvedNewChatPermission('claude-code', globalSettings, { toolProfile: 'lean' }), 'auto');
  assert.equal(resolvedNewChatToolProfile('claude-code', 'auto', globalSettings, { toolProfile: 'lean' }), 'lean');

  // Manual overrides win over both project and global defaults
  assert.equal(resolvedNewChatPermission('claude-code', globalSettings, { mode: 'plan' }, 'ask'), 'ask');
  assert.equal(resolvedNewChatToolProfile('claude-code', 'ask', globalSettings, { toolProfile: 'lean' }, 'core'), 'core');

  // Read-only always forces files tool profile regardless of global/project/manual tool profile
  assert.equal(resolvedNewChatToolProfile('claude-code', 'deny-edits', globalSettings, { toolProfile: 'full' }, 'full'), 'files');
  // Gemini always stays read-only + files
  assert.equal(resolvedNewChatPermission('gemini', globalSettings, { mode: 'auto' }, 'auto'), 'deny-edits');
  assert.equal(resolvedNewChatToolProfile('gemini', 'deny-edits', globalSettings, { toolProfile: 'full' }, 'full'), 'files');
});
