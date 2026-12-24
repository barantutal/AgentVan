import assert from 'node:assert/strict';
import test from 'node:test';
import { matchRanges } from '../../../packages/shared/src/index.ts';
import {
  clampMatchIndex,
  findQueryToTerms,
  findStepShortcut,
  isFindShortcut,
  selectionToFindQuery,
  stepMatchIndex,
} from '../src/conversationFind.ts';

const key = (overrides) => ({
  key: 'f',
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...overrides,
});

test('isFindShortcut matches Cmd+F on macOS and Ctrl+F elsewhere without hijacking Shift or Alt', () => {
  assert.equal(isFindShortcut(key({ metaKey: true }), true), true);
  assert.equal(isFindShortcut(key({ metaKey: true, key: 'F' }), true), true);
  // Leave Ctrl+F free on macOS (readline/tmux cursor movement).
  assert.equal(isFindShortcut(key({ ctrlKey: true }), true), false);
  // Leave Cmd+Shift+F free for cross-project code search.
  assert.equal(isFindShortcut(key({ metaKey: true, shiftKey: true }), true), false);
  assert.equal(isFindShortcut(key({ metaKey: true, altKey: true }), true), false);

  assert.equal(isFindShortcut(key({ ctrlKey: true }), false), true);
  assert.equal(isFindShortcut(key({ metaKey: true }), false), false);
  assert.equal(isFindShortcut(key({ ctrlKey: true, shiftKey: true }), false), false);
});

test('findStepShortcut matches Cmd/Ctrl+G and Shift variants for stepping matches', () => {
  assert.equal(findStepShortcut(key({ key: 'g', metaKey: true }), true), 1);
  assert.equal(findStepShortcut(key({ key: 'G', metaKey: true, shiftKey: true }), true), -1);
  assert.equal(findStepShortcut(key({ key: 'g', ctrlKey: true }), true), null);

  assert.equal(findStepShortcut(key({ key: 'g', ctrlKey: true }), false), 1);
  assert.equal(findStepShortcut(key({ key: 'g', ctrlKey: true, shiftKey: true }), false), -1);
  assert.equal(findStepShortcut(key({ key: 'g', ctrlKey: true, altKey: true }), false), null);
});

test('findQueryToTerms preserves phrases and folds case and Turkish characters', () => {
  assert.deepEqual(findQueryToTerms(''), []);
  assert.deepEqual(findQueryToTerms('   '), []);
  const terms = findQueryToTerms('Kısa Arama');
  assert.deepEqual(terms, ['kisa arama']);
  assert.deepEqual(matchRanges('Bu bir KISA arama örneğidir.', terms), [[7, 17]]);
  // Multi-word queries must not match individual words separately.
  assert.deepEqual(matchRanges('Kısa bir metin ve başka arama.', terms), []);
});

test('stepMatchIndex and clampMatchIndex wrap and bound match indices safely', () => {
  assert.equal(stepMatchIndex(0, 0, 1), -1);
  assert.equal(stepMatchIndex(-1, 3, 1), 0);
  assert.equal(stepMatchIndex(-1, 3, -1), 2);
  assert.equal(stepMatchIndex(2, 3, 1), 0);
  assert.equal(stepMatchIndex(0, 3, -1), 2);
  assert.equal(stepMatchIndex(0, 1, 1), 0);

  assert.equal(clampMatchIndex(0, 0), -1);
  assert.equal(clampMatchIndex(-1, 4), 0);
  assert.equal(clampMatchIndex(5, 4), 3);
  assert.equal(clampMatchIndex(2, 4), 2);
});

test('selectionToFindQuery accepts short single-line selections and ignores multiline or long text', () => {
  assert.equal(selectionToFindQuery('  verifyToken  '), 'verifyToken');
  assert.equal(selectionToFindQuery('   '), '');
  assert.equal(selectionToFindQuery('line one\nline two'), '');
  assert.equal(selectionToFindQuery('a'.repeat(121)), '');
  assert.equal(selectionToFindQuery('a'.repeat(120)), 'a'.repeat(120));
});
