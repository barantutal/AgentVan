import assert from 'node:assert/strict';
import test from 'node:test';
import { memorySlug } from '@agentvan/shared';

test('memory titles and existing names use the same normalized file name', () => {
  assert.equal(memorySlug('  İŞ Akışı / Çağrı   Ölçümü! '), 'is-akisi-cagri-olcumu');
  assert.equal(memorySlug('project-123'), 'project-123');
  assert.equal(memorySlug('---'), '');
});

test('a long memory title never leaves a separator at the length limit', () => {
  const prefix = 'a'.repeat(63);
  assert.equal(memorySlug(prefix + ' next'), prefix);
  assert.equal(memorySlug(prefix + 'bc'), prefix + 'b');
});
