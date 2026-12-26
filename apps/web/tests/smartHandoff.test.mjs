import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyLimitError } from '@agentvan/shared';
import {
  alternativeAgents,
  chatLimitTrigger,
  handoffChecklist,
  handoffCoverageSummary,
  handoffProvenanceLabel,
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

  // Even when Gemini Chat is enabled, handoff into Gemini remains terminal-only for v1
  const withGeminiChat = alternativeAgents('claude-code', 'chat', {
    chatAgents: ['claude-code', 'codex', 'antigravity', 'gemini'],
    agentStatuses: [
      { kind: 'claude-code', installed: true },
      { kind: 'codex', installed: true },
      { kind: 'antigravity', installed: true },
      { kind: 'gemini', installed: true },
    ],
  });
  assert.deepEqual(withGeminiChat.find(o => o.agent === 'gemini'), {
    agent: 'gemini',
    label: 'Google Gemini (terminal)',
    surface: 'terminal',
  });

  // Handoff out of Gemini Chat offers installed Chat providers
  const fromGemini = alternativeAgents('gemini', 'chat', {
    chatAgents: ['claude-code', 'codex', 'gemini'],
    agentStatuses: [
      { kind: 'claude-code', installed: true },
      { kind: 'codex', installed: true },
      { kind: 'gemini', installed: true },
    ],
  });
  assert.deepEqual(fromGemini, [
    { agent: 'claude-code', label: 'Claude Code', surface: 'chat' },
    { agent: 'codex', label: 'OpenAI Codex', surface: 'chat' },
  ]);
});

test('handoffChecklist, provenance and coverage handle truthful local, stale and legacy packages', () => {
  // Local-only package with unattributed Git change (no invented completed/remaining/attributed files)
  const localPkg = {
    sourceKind: 'chat',
    sourceId: 'c-local',
    sourceAgent: 'claude-code',
    cwd: '/repo',
    aiSummarized: false,
    summarySource: 'local',
    coverage: {
      includedMessages: 3,
      shortenedMessages: 1,
      omittedMessages: 2,
      totalMessages: 5,
      sourceCoverage: 'complete',
    },
    structured: {
      title: 'Plan only',
      goal: 'Produce a plan',
      modifiedFiles: [],
      completedSteps: [],
      remainingWork: [],
      decisions: [],
      fileAttribution: {
        agentEdited: [],
        summaryReported: [],
        workingTree: ['preexisting.ts'],
      },
    },
    sections: {
      summary: true,
      files: false,
      completed: false,
      remaining: false,
      decisions: false,
      workingTree: true,
    },
    prompt: 'Handoff prompt',
  };
  assert.equal(handoffProvenanceLabel(localPkg), 'Local excerpts');
  assert.equal(handoffCoverageSummary(localPkg), '3 messages included · 1 shortened · 2 omitted');
  const rows = handoffChecklist(localPkg);
  assert.equal(rows.find(r => r.key === 'files')?.ready, false);
  assert.equal(rows.find(r => r.key === 'files')?.note, '1 unattributed in Git');
  assert.equal(rows.find(r => r.key === 'completed')?.ready, false);
  assert.equal(rows.find(r => r.key === 'completed')?.note, 'Not summarized');

  // Stale cached summary
  assert.equal(
    handoffProvenanceLabel({ ...localPkg, summarySource: 'stale' }),
    'Outdated cached summary',
  );
  const staleRows = handoffChecklist({ ...localPkg, summarySource: 'stale' });
  assert.equal(staleRows.find(r => r.key === 'completed')?.note, 'Outdated summary');

  // Partial AI summary & unknown source coverage
  assert.equal(
    handoffProvenanceLabel({ ...localPkg, aiSummarized: true, summarySource: 'ai', summaryPartial: true }),
    'AI summary (partial history)',
  );
  assert.equal(
    handoffCoverageSummary({
      ...localPkg,
      coverage: { includedMessages: 4, shortenedMessages: 0, omittedMessages: null, totalMessages: null, sourceCoverage: 'unknown' },
    }),
    '4 messages included · incomplete source history',
  );

  // Old-client compatibility: missing optional fields still produce valid checklist and provenance
  const legacyPkg = {
    sourceKind: 'session',
    sourceId: 's1',
    sourceAgent: 'codex',
    cwd: '/repo',
    aiSummarized: false,
    structured: { title: 'Legacy', goal: 'Legacy goal', modifiedFiles: [], completedSteps: [], remainingWork: [], decisions: [] },
    sections: { summary: true, files: false, completed: false, remaining: false, decisions: false },
    prompt: 'Legacy prompt',
  };
  assert.equal(handoffProvenanceLabel(legacyPkg), 'Local excerpts');
  assert.equal(handoffCoverageSummary(legacyPkg), null);
  assert.equal(handoffChecklist(legacyPkg).length, 5);
});
