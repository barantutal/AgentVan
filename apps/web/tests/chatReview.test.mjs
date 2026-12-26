import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  appendFindingsToDraft,
  expireReviewExcerpts,
  findingLocation,
  hasActiveReviews,
  REVIEW_CLEAN_LABEL,
  projectDisclosure,
  scopeName,
  reviewDisclosure,
  REVIEW_SCOPE_NOTE,
  reviewHeaderSummary,
  reviewModeBadge,
} from '../src/chatReview.ts';

const uploadFinding = {
  id: 'f1',
  patchId: 'p1',
  patchOrdinal: 1,
  lineId: 'L6',
  lineNumber: 42,
  path: 'src/upload.ts',
  severity: 'high',
  title: 'A cancelled upload can restart',
  impact: 'The catch block retries every error, including cancellation.',
  suggestion: 'Return early on cancellation and test that no second request is sent.',
  dismissed: false,
};

test('review copy, location and header summaries match specification', () => {
  assert.match(reviewDisclosure('codex'), /applied patches.*context lines.*relative file names/i);
  assert.match(reviewDisclosure('codex'), /no chat history.*cannot edit/i);
  assert.match(REVIEW_SCOPE_NOTE, /Shell edits|external tools/i);
  assert.equal(REVIEW_CLEAN_LABEL, 'No issues found in the reviewed patches');

  assert.equal(findingLocation(uploadFinding), 'src/upload.ts · patch 1 · line 42');
  assert.equal(
    findingLocation({ ...uploadFinding, lineNumber: undefined }),
    'src/upload.ts · patch 1 · L6',
  );

  assert.equal(reviewModeBadge('off'), 'Second opinion · Off');
  assert.equal(reviewModeBadge('next-turn', 'Sonnet'), 'Second opinion · Next turn (Sonnet)');
  assert.equal(reviewModeBadge('auto', 'Sonnet'), 'Second opinion · Auto (Sonnet)');

  const base = {
    id: 'r1',
    chatId: 'c1',
    turnId: 't1',
    reviewer: 'claude-code',
    model: 'sonnet',
    status: 'running',
    fileCount: 2,
    patchCount: 2,
    findings: [],
    createdAt: '',
    updatedAt: '',
  };
  assert.match(reviewDisclosure('antigravity'), /Antigravity.*may save/);
  assert.equal(reviewHeaderSummary({ ...base, reviewer: 'codex' }), 'Codex is reviewing 2 files');
  assert.equal(reviewHeaderSummary({ ...base, reviewer: 'gemini', status: 'completed' }), 'Gemini · 2 files reviewed');
  assert.equal(reviewHeaderSummary(base), 'Claude is reviewing 2 files');
  assert.equal(
    reviewHeaderSummary({ ...base, status: 'completed', findings: [uploadFinding] }),
    'Claude Code · 1 finding · 2 files reviewed',
  );
  assert.equal(
    reviewHeaderSummary({ ...base, status: 'completed', findings: [] }),
    'Claude Code · 2 files reviewed',
  );
});

test('scope labels distinguish broader access and explain what each comparison shares', () => {
  assert.equal(scopeName({}), 'This turn');
  assert.equal(scopeName({ scope: 'working-tree', fallback: true }), 'Auto → Working tree');
  assert.equal(scopeName({ scope: 'working-tree' }), 'Working tree');
  assert.equal(scopeName({ scope: 'branch', target: 'origin/main' }), 'Branch vs origin/main');
  assert.equal(scopeName({ scope: 'pr', target: '12' }), 'Pull request #12');
  assert.match(projectDisclosure('codex', 'working-tree'), /other work.*untracked files.*Codex.*tracked source/);
  assert.match(projectDisclosure('gemini', 'branch'), /common ancestor.*Gemini.*multiple calls/);
  assert.match(projectDisclosure('claude-code', 'pr'), /PR diff via gh.*Claude Code/);
  assert.doesNotMatch(projectDisclosure('claude-code', 'pr'), /tracked source/);
  assert.match(reviewHeaderSummary({ reviewer: 'codex', status: 'running', fileCount: 0 }), /Preparing comparison/);
});

test('appendFindingsToDraft preserves existing text, quotes feedback and enforces draft length', () => {
  const fresh = appendFindingsToDraft('', [uploadFinding]);
  assert.equal(fresh.ok, true);
  assert.match(fresh.text, /verify this second-opinion feedback/i);
  assert.match(fresh.text, /> \[High\] A cancelled upload can restart/);
  assert.match(fresh.text, /> src\/upload\.ts · patch 1 · line 42/);

  const preserved = appendFindingsToDraft('Also keep retry backoff at 2s.', [uploadFinding]);
  assert.equal(preserved.ok, true);
  assert.ok(preserved.text.startsWith('Also keep retry backoff at 2s.\n\n'));
  assert.match(preserved.text, /> \[High\] A cancelled upload can restart/);

  const tooLong = appendFindingsToDraft('a'.repeat(63_950), [uploadFinding], 64_000);
  assert.equal(tooLong.ok, false);
});

test('an idle review card drops expired code while preserving the finding and newer excerpts', () => {
  const older = { ...uploadFinding, excerpt: '+old', highlightLine: 1, excerptExpiresAt: 100 };
  const newer = { ...uploadFinding, excerpt: '+new', highlightLine: 1, excerptExpiresAt: 101 };
  const [review] = expireReviewExcerpts([{ findings: [older, newer] }], 100);
  assert.deepEqual(review.findings, [{ ...uploadFinding, excerptExpired: true }, newer]);
});

test('hasActiveReviews returns true only while jobs are queued or running', () => {
  const mk = (status) => ({
    id: status,
    chatId: 'c1',
    turnId: 't1',
    reviewer: 'claude-code',
    model: 'sonnet',
    status,
    fileCount: 1,
    patchCount: 1,
    findings: [],
    createdAt: '',
    updatedAt: '',
  });
  assert.equal(hasActiveReviews([]), false);
  assert.equal(hasActiveReviews([mk('completed'), mk('failed'), mk('skipped'), mk('cancelled')]), false);
  assert.equal(hasActiveReviews([mk('completed'), mk('queued')]), true);
  assert.equal(hasActiveReviews([mk('running')]), true);
});
