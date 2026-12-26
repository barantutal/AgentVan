import assert from 'node:assert/strict';
import test from 'node:test';
import { chatScrollTarget, chatThumbSize, followsLatest } from '../src/chatScroll.ts';

test('the thumb reflects the visible fraction, with room to drag at either extreme', () => {
  assert.equal(chatThumbSize(400, 500, 1000), 200);
  assert.equal(chatThumbSize(400, 500, 100000), 28);
  assert.equal(chatThumbSize(400, 500, 501), 340);
  assert.equal(chatThumbSize(400, 500, 500), 0);
  assert.equal(chatThumbSize(0, 0, 0), 0);
});

test('keyboard navigation jumps, pages with overlap, and clamps at the ends', () => {
  const target = (key, top = 800) => chatScrollTarget(key, top, 600, 2000);
  assert.equal(target('Home'), 0);
  assert.equal(target('End'), 2000);
  assert.equal(target('PageDown'), 1340);
  assert.equal(target('PageUp'), 260);
  assert.equal(target('ArrowUp'), 760);
  assert.equal(target('ArrowDown'), 840);
  assert.equal(target('ArrowUp', 10), 0);
  assert.equal(target('PageDown', 1800), 2000);
  assert.equal(target('Tab'), undefined);
});

test('jumping to the top pauses live follow even when the chat barely overflows', () => {
  assert.equal(followsLatest(0, 0), true);
  assert.equal(followsLatest(0, 32), false);
  assert.equal(followsLatest(720, 800), false);
  assert.equal(followsLatest(744, 800), false);
  assert.equal(followsLatest(745, 800), true);
  assert.equal(followsLatest(800, 800), true);
});
