import assert from 'node:assert/strict';
import test from 'node:test';
import { chatDefaults, chatToolProfile, newChatAgent, sessionChatPane } from '../src/newSession.ts';

const installed = ['claude-code', 'codex'];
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

test('Gemini, absent providers and old daemon snapshots keep the terminal launcher', () => {
  assert.equal(newChatAgent({ ...settings, launchAgent: 'gemini' }, installed), undefined);
  assert.equal(newChatAgent({ ...settings, launchAgent: 'antigravity' }, installed), undefined);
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

test('only a new Claude composer defaults to Full and read-only always limits tools', () => {
  assert.equal(chatToolProfile('claude-code', true, 'ask'), 'full');
  assert.equal(chatToolProfile('claude-code', true, 'ask', 'files'), 'files');
  assert.equal(chatToolProfile('claude-code', true, 'deny-edits', 'full'), 'files');
  assert.equal(chatToolProfile('claude-code', false, 'ask'), 'files');
  assert.equal(chatToolProfile('claude-code', false, 'ask', 'lean'), 'lean');
  assert.equal(chatToolProfile('codex', true, 'supervised'), 'files');
});
