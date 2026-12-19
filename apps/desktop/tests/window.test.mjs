import assert from 'node:assert/strict';
import test from 'node:test';
import { createWindowController } from '../src/window.js';

const setup = 'file:///app/setup.html';
const panel = 'http://127.0.0.1:4777';

function fakeWindow() {
  return {
    destroyed: false,
    calls: [],
    isDestroyed() { return this.destroyed; },
    isMinimized() { return true; },
    loadURL(url) { this.calls.push(['load', url]); },
    restore() { this.calls.push('restore'); },
    show() { this.calls.push('show'); },
    focus() { this.calls.push('focus'); },
  };
}

test('activation during startup or a failed daemon launch waits for a page', () => {
  const controller = createWindowController(() => assert.fail('opened a window before startup was ready'));
  controller.show();
  controller.show();
  assert.equal(controller.current(), null);
});

test('activation restores a minimized window without reloading the panel', () => {
  const controller = createWindowController(fakeWindow);
  controller.load(panel);
  const win = controller.current();
  controller.show();
  assert.equal(controller.current(), win);
  assert.deepEqual(win.calls, [['load', panel], 'restore', 'show', 'focus']);
});

test('reopening uses setup until the authenticated panel replaces it', () => {
  const controller = createWindowController(fakeWindow);
  controller.load(setup);
  controller.current().destroyed = true;
  controller.show();
  const win = controller.current();
  assert.deepEqual(win.calls, [['load', setup]]);
  controller.load(panel);
  assert.deepEqual(win.calls, [['load', setup], ['load', panel]]);
  win.destroyed = true;
  controller.show();
  assert.deepEqual(controller.current().calls, [['load', panel]]);
});
