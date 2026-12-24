import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyLimitError } from '@agentvan/shared';
import {
  alternativeAgents,
  chatLimitTrigger,
  handoffChecklist,
  handoffTriggerHeading,
  sessionLimitTrigger,
} from '../src/smartHandoff.ts';

test('classifyLimitError triggers only on usage_limit and credits_depleted', () => {
  assert.equal(classifyLimitError("You've hit your limit · resets 5pm"), 'usage_limit');
  assert.equal(classifyLimitError('Claude Code usage limit reached'), 'usage_limit');
  assert.equal(classifyLimitError('5-hour limit exceeded'), 'usage_limit');
  assert.equal(classifyLimitError('Your workspace is out of credits'), 'credits_depleted');
  assert.equal(classifyLimitError('Out of extra usage'), 'credits_depleted');
  // Context window limits and temporary burst rate limits must not trigger proactive handoff.
  assert.equal(classifyLimitError('This chat exceeds the Codex context window.'), undefined);
  assert.equal(classifyLimitError('Prompt is too long'), undefined);
  assert.equal(classifyLimitError('Codex reached a temporary rate limit. Wait a moment and try again.'), undefined);
});

test('chatLimitTrigger and sessionLimitTrigger gate on error state and trigger kind', () => {
  assert.deepEqual(
    chatLimitTrigger(
      { status: 'error', archived: false },
      [{ id: 't1' }, { id: 't2', errorKind: 'usage_limit' }],
    ),
    { turnId: 't2', kind: 'usage_limit' },
  );
  assert.equal(
    chatLimitTrigger(
      { status: 'ready', archived: false },
      [{ id: 't2', errorKind: 'usage_limit' }],
    ),
    null,
  );
  assert.equal(
    chatLimitTrigger(
      { status: 'error', archived: true },
      [{ id: 't2', errorKind: 'credits_depleted' }],
    ),
    null,
  );

  assert.deepEqual(
    sessionLimitTrigger({
      status: 'error',
      lastError: { kind: 'credits_depleted', message: 'out of credits', at: '2026-12-24T12:00:00Z' },
    }),
    { at: '2026-12-24T12:00:00Z', kind: 'credits_depleted' },
  );
  assert.equal(
    sessionLimitTrigger({
      status: 'error',
      lastError: { kind: 'other', message: 'context window', at: '2026-12-24T12:00:00Z' },
    }),
    null,
  );
});

test('handoffTriggerHeading and handoffChecklist reflect the 5 structured sections', () => {
  assert.equal(handoffTriggerHeading('claude-code', 'usage_limit'), 'Claude Code usage limit reached');
  assert.equal(handoffTriggerHeading('codex', 'credits_depleted'), 'OpenAI Codex credits depleted');

  const rows = handoffChecklist({
    sourceKind: 'chat',
    sourceId: 'c1',
    sourceAgent: 'claude-code',
    cwd: '/repo',
    aiSummarized: true,
    structured: {
      title: 'Handoff',
      goal: 'Implement smart handoff',
      modifiedFiles: ['a.ts', 'b.ts'],
      completedSteps: ['Step 1'],
      remainingWork: ['Step 2'],
      decisions: ['Use Choose agent'],
    },
    sections: {
      summary: true,
      files: true,
      completed: true,
      remaining: true,
      decisions: true,
    },
    prompt: 'Handoff prompt',
  });
  assert.deepEqual(
    rows.map(r => [r.label, r.ready, r.count]),
    [
      ['Current task summary', true, undefined],
      ['Modified files', true, 2],
      ['Completed steps', true, 1],
      ['Remaining work', true, 1],
      ['Important decisions', true, 1],
    ],
  );
});

test('alternativeAgents excludes the source agent and respects surface capabilities', () => {
  const chatOptions = alternativeAgents('claude-code', 'chat', {
    chatAgents: ['claude-code', 'codex', 'antigravity'],
    agentStatuses: [
      { kind: 'claude-code', installed: true },
      { kind: 'codex', installed: true },
      { kind: 'antigravity', installed: true },
      { kind: 'gemini', installed: true },
    ],
  });
  assert.deepEqual(chatOptions, [
    { agent: 'codex', label: 'OpenAI Codex', surface: 'chat' },
    { agent: 'antigravity', label: 'Antigravity', surface: 'chat' },
    { agent: 'gemini', label: 'Google Gemini (terminal)', surface: 'terminal' },
  ]);

  const terminalOptions = alternativeAgents('codex', 'terminal', {
    agentStatuses: [
      { kind: 'claude-code', installed: true },
      { kind: 'codex', installed: true },
      { kind: 'antigravity', installed: false },
      { kind: 'gemini', installed: true },
    ],
  });
  assert.deepEqual(terminalOptions, [
    { agent: 'claude-code', label: 'Claude Code', surface: 'terminal' },
    { agent: 'gemini', label: 'Google Gemini', surface: 'terminal' },
  ]);
});
