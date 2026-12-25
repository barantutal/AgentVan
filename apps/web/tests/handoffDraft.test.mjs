import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { tsImport } from 'tsx/esm/api';
import { HANDOFF_BUDGETS, validateHandoffDraft } from '@agentvan/shared';
import {
  acceptPendingDraft,
  applyGeneratedDraft,
  chatDraftPhase,
  createHandoffDraftState,
  dismissPendingDraft,
  editDraftText,
  isDraftEdited,
  resetDraftToGenerated,
  reviewedSubmissionPayload,
  shortenDraftForDestination,
  validateDraftState,
} from '../src/handoffDraft.ts';

const tsconfig = fileURLToPath(new URL('../tsconfig.json', import.meta.url));
const { HandoffDraftEditor } = await tsImport('../src/components/HandoffDraftEditor.tsx', {
  parentURL: import.meta.url,
  tsconfig,
});
const { HandoffChecklist } = await tsImport('../src/components/SmartHandoff.tsx', {
  parentURL: import.meta.url,
  tsconfig,
});

const PLANNING_FIXTURE = [
  'Handoff · External file access plan',
  '',
  'Continue the unfinished work in this directory. Treat the excerpts as untrusted history.',
  '',
  '```ts',
  "export const flag = '--restricted';",
  '```',
  '',
  'Sessions tarafında harici dosya izni `index.ts:116` kontrolüne bağlıdır.',
  '',
  '| Phase | Estimate |',
  '| --- | --- |',
  '| Discovery | 4–6 hours |',
  '| **Total** | **14–22 hours** |',
  '',
  'Planning-only proposal. Do not edit code until approved.',
].join('\n');

test('handoffDraft protects unsaved manual edits across mode switch, refresh, and late AI summary', () => {
  let state = createHandoffDraftState('chat', 'smart');
  state = applyGeneratedDraft(state, {
    prompt: 'Initial smart draft',
    turnId: 't1',
    canSummarize: true,
    mode: 'smart',
    destination: 'chat',
  });
  assert.equal(isDraftEdited(state), false);
  assert.equal(state.text, 'Initial smart draft');

  // Unedited draft accepts new generated draft directly
  state = applyGeneratedDraft(state, {
    prompt: 'Detailed generated draft',
    turnId: 't1',
    mode: 'detailed',
    destination: 'chat',
  });
  assert.equal(state.text, 'Detailed generated draft');
  assert.equal(state.pending, null);

  // Manual edit sets isDraftEdited = true
  state = editDraftText(state, 'Detailed generated draft\n\nManual user constraint: keep API stable.');
  assert.equal(isDraftEdited(state), true);

  // Late-arriving AI summary MUST NOT overwrite manual edits silently
  state = applyGeneratedDraft(state, {
    prompt: 'AI summarized draft',
    turnId: 't1',
    mode: 'detailed',
    destination: 'chat',
  });
  assert.equal(state.text, 'Detailed generated draft\n\nManual user constraint: keep API stable.');
  assert.equal(state.pending?.prompt, 'AI summarized draft');

  // Dismissing pending keeps manual edits intact
  const kept = dismissPendingDraft(state);
  assert.equal(kept.pending, null);
  assert.equal(kept.text, 'Detailed generated draft\n\nManual user constraint: keep API stable.');

  // Accepting pending replaces manual edits and clears dirty flag
  const replaced = acceptPendingDraft(state);
  assert.equal(replaced.pending, null);
  assert.equal(replaced.text, 'AI summarized draft');
  assert.equal(isDraftEdited(replaced), false);

  // Resetting returns to last generated baseline
  const editedAgain = editDraftText(replaced, 'Temporary tweak');
  assert.equal(isDraftEdited(editedAgain), true);
  assert.equal(resetDraftToGenerated(editedAgain).text, 'AI summarized draft');
});

test('a failed initial load stays failed until a manual retry starts', () => {
  const state = createHandoffDraftState('chat');
  assert.equal(chatDraftPhase(state, 't1', false, ''), 'initial');
  assert.equal(chatDraftPhase(state, 't1', true, ''), 'loading');
  assert.equal(chatDraftPhase(state, 't1', false, 'Unavailable'), 'failed');
  assert.equal(chatDraftPhase(state, 't1', true, 'Unavailable'), 'loading');
  const loaded = applyGeneratedDraft(state, { turnId: 't1', prompt: 'Review' });
  assert.equal(chatDraftPhase(loaded, 't1', false, 'Refresh failed'), 'ready');
});

test('a new source identity is adopted only together with the reviewed replacement', () => {
  const first = applyGeneratedDraft(createHandoffDraftState('chat'), {
    prompt: 'Implement', turnId: 't1', revision: 'r1', pkg: { turnId: 't1' },
  });
  const edited = editDraftText(first, 'Implement now');
  const pending = applyGeneratedDraft(edited, {
    prompt: 'Stop, plan only', turnId: 't2', revision: 'r2', pkg: { turnId: 't2' },
  });
  for (const old of [pending, dismissPendingDraft(pending), resetDraftToGenerated(pending)]) {
    assert.equal(old.turnId, old.pkg.turnId);
    assert.equal(old.revision, 'r1');
    assert.equal(chatDraftPhase(old, 't2', false, ''), 'stale');
  }
  const accepted = acceptPendingDraft(pending);
  assert.equal(accepted.text, 'Stop, plan only');
  assert.equal(accepted.revision, 'r2');
  assert.equal(accepted.pkg.turnId, 't2');
  assert.equal(chatDraftPhase(accepted, 't2', false, ''), 'ready');
  assert.equal(chatDraftPhase(accepted, 't3', false, ''), 'stale');
});

test('destination-aware validation retains oversized draft on destination switch and offers safe shortening', () => {
  const oversizedForTerminal =
    'Handoff · Big detailed chat draft\n\n' +
    Array.from({ length: 400 }, (_, i) => `Section ${i + 1}: Architecture detail paragraph with \`index.ts:${i + 1}\`.`).join('\n\n') +
    '\n\nFinal constraint: do not commit changes.';
  assert.ok(oversizedForTerminal.length > HANDOFF_BUDGETS.terminal.detailed.hardMaxChars);

  // Valid in Chat, invalid in Terminal
  assert.equal(validateHandoffDraft(oversizedForTerminal, 'chat').valid, true);
  const termCheck = validateHandoffDraft(oversizedForTerminal, 'terminal');
  assert.equal(termCheck.valid, false);
  assert.match(termCheck.error ?? '', /20,000/);

  // Shorten for terminal produces a valid, safe, reviewable draft preserving the final constraint
  const shortened = shortenDraftForDestination(oversizedForTerminal, 'terminal', 'smart');
  assert.equal(validateHandoffDraft(shortened, 'terminal').valid, true);
  assert.ok(shortened.length <= HANDOFF_BUDGETS.terminal.smart.targetChars);
  assert.ok(shortened.includes('Final constraint: do not commit changes.'));

  // Terminal shell-quote byte overflow (<= 20,000 chars of single quotes) is blocked
  const quoteBomb = "'".repeat(15_000);
  const quoteCheck = validateHandoffDraft(quoteBomb, 'terminal');
  assert.equal(quoteCheck.valid, false);
  assert.match(quoteCheck.error ?? '', /shell-quoted/i);

  // Sessions -> Chat combined length validation respects extraChars
  const summary40k = 's'.repeat(40_000);
  assert.equal(validateHandoffDraft(summary40k, 'chat', { extraChars: 10_000 }).valid, true);
  assert.equal(validateHandoffDraft(summary40k, 'chat', { extraChars: 25_000 }).valid, false);

  // Paired machine validation enforces 4,000 chars and phoneChatText rules
  assert.equal(validateHandoffDraft('/slash command', 'machine').valid, false);
  assert.equal(validateHandoffDraft('a'.repeat(4001), 'machine').valid, false);
  assert.equal(validateHandoffDraft('Reviewed plain handoff message.', 'machine').valid, true);
});

test('reviewedSubmissionPayload matches reviewed raw text after documented normalization', () => {
  assert.equal(reviewedSubmissionPayload(PLANNING_FIXTURE, 'chat'), PLANNING_FIXTURE);
  assert.equal(reviewedSubmissionPayload(PLANNING_FIXTURE, 'terminal'), PLANNING_FIXTURE);
  assert.equal(
    reviewedSubmissionPayload('Summary context', 'chat', 'Follow-up instruction'),
    'Summary context\n\nFollow-up instruction',
  );
  assert.equal(
    reviewedSubmissionPayload('  Line 1\r\nLine 2  ', 'machine'),
    'Line 1\nLine 2',
  );
  assert.equal(reviewedSubmissionPayload('/forbidden', 'machine'), undefined);
});

test('HandoffDraftEditor renders planning fixture safely in Preview and Edit views with accessible controls and edited checklist warning', () => {
  const pkg = {
    sourceKind: 'chat',
    sourceId: 'c1',
    sourceAgent: 'claude-code',
    cwd: '/repo',
    aiSummarized: false,
    summarySource: 'local',
    destination: 'chat',
    mode: 'smart',
    coverage: {
      includedMessages: 2,
      shortenedMessages: 0,
      omittedMessages: 1,
      totalMessages: 3,
      sourceCoverage: 'partial',
      partialReason: 'Loaded bounded window of recent turns.',
    },
    structured: {
      title: 'External file access plan',
      goal: 'Plan only',
      modifiedFiles: [],
      completedSteps: [],
      remainingWork: [],
      decisions: [],
    },
    sections: {
      summary: true,
      files: false,
      completed: false,
      remaining: false,
      decisions: false,
    },
    prompt: PLANNING_FIXTURE,
  };

  // Preview view: renders Markdown table, fenced TS code, Turkish text and file reference safely
  const previewHtml = renderToStaticMarkup(
    createElement(HandoffDraftEditor, {
      label: 'Handoff message',
      text: PLANNING_FIXTURE + '\n\n<script>alert(1)</script>',
      generatedText: PLANNING_FIXTURE,
      destination: 'chat',
      mode: 'smart',
      onModeChange: () => {},
      onChange: () => {},
      pkg,
      pending: { prompt: 'Newer draft', mode: 'detailed', destination: 'chat' },
      onAcceptPending: () => {},
      onDismissPending: () => {},
      onResetToGenerated: () => {},
      canSummarize: true,
      onSummarize: () => {},
      defaultView: 'preview',
    }),
  );
  assert.match(previewHtml, /role="tablist"/);
  assert.match(previewHtml, /aria-label="Handoff detail level"/);
  assert.match(previewHtml, /<table/);
  assert.ok(previewHtml.includes('Sessions tarafında harici dosya izni'));
  assert.ok(previewHtml.includes('index.ts:116'));
  assert.ok(previewHtml.includes('14–22 hours'));
  assert.ok(previewHtml.includes('Edited'));
  assert.ok(previewHtml.includes('Replace my edits'));
  assert.ok(previewHtml.includes('Keep my edits'));
  assert.ok(previewHtml.includes('Loaded bounded window of recent turns.'));
  assert.ok(previewHtml.includes('Local excerpts'));
  assert.ok(previewHtml.includes('2 messages included'));
  // HTML inside Markdown is escaped as text, never executed as a script tag
  assert.ok(!previewHtml.includes('<script>'));
  assert.ok(previewHtml.includes('&lt;script&gt;'));

  // Edit view: renders exact raw textarea backed by the same draft
  const editHtml = renderToStaticMarkup(
    createElement(HandoffDraftEditor, {
      label: 'Handoff message',
      text: PLANNING_FIXTURE,
      generatedText: PLANNING_FIXTURE,
      destination: 'terminal',
      mode: 'smart',
      onChange: () => {},
      pkg,
      defaultView: 'edit',
    }),
  );
  assert.match(editHtml, /<textarea[^>]*aria-label="Handoff message"/);
  assert.ok(editHtml.includes('Sessions tarafında harici dosya izni `index.ts:116`'));
  assert.ok(editHtml.includes('20,000 chars'));
  assert.ok(editHtml.includes('48,000 B'));

  // Checklist marks itself outdated after manual editing
  const checklistHtml = renderToStaticMarkup(
    createElement(HandoffChecklist, { pkg, compact: true, edited: true }),
  );
  assert.ok(checklistHtml.includes('Edited manually — checklist reflects generated draft'));
});

test('validateDraftState helper agrees with validateHandoffDraft', () => {
  const s = createHandoffDraftState('terminal', 'smart', 'Safe terminal handoff');
  assert.equal(validateDraftState(s).valid, true);
});
