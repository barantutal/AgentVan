import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliver } from './composer.ts';
import { promptText } from './continue.ts';

const id = 't12345678';
function pane(line: string, x = 2) {
  const keys: string[] = [];
  let draft = '';
  const screen = { id: '%0', pid: 123, x, y: 0, lines: [line, '', '? for shortcuts'] };
  return {
    screen,
    keys,
    get draft() {
      return draft;
    },
    async inspectPane() {
      return screen;
    },
    async pasteText(_id: string, text: string) {
      draft = text;
      screen.lines[0] = '› ' + text;
      screen.x = 2 + text.length;
    },
    async agentKey(_id: string, key: string) {
      keys.push(key);
    },
  };
}
const active = () => true;
const processId = async () => 1234;

test('plain prompts reject command modes, control sequences and extra submissions', () => {
  for (const raw of [
    null,
    '',
    '  !test',
    ' /help',
    '／exit',
    '?',
    '\\',
    'hi\r',
    'hi\nthere',
    '\x1b[31m',
    'a\x7fb',
    'a\tb',
    'a\u2028b',
    'hello\\',
    'x'.repeat(1001),
  ]) {
    assert.equal(promptText(raw), undefined);
  }
  assert.equal(promptText('  Testleri de yaz.  '), 'Testleri de yaz.');
});

test('only a matching visible draft receives Enter', async () => {
  const target = pane('\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m');
  const text = 'Testleri de yaz.';
  assert.equal(await deliver(target, id, 'codex', text, active, processId), true);
  assert.equal(target.draft, text);
  assert.deepEqual(target.keys, ['Enter']);
});

test('preserves a local draft and ignores dialogs, shells and missing agents', async () => {
  for (const target of [
    pane('› Local draft', 13),
    pane('› Local draft'),
    pane('  ❯ Yes'),
    pane('$ '),
    pane('›  ', 3),
  ]) {
    assert.equal(await deliver(target, id, 'codex', 'Continue', active, processId), false);
    assert.equal(target.draft, '');
    assert.deepEqual(target.keys, []);
  }
  assert.equal(await deliver(pane('› '), id, 'shell', 'hello', active, processId), false);
  assert.equal(await deliver(pane('› '), id, 'codex', 'hello', active, async () => undefined), false);
});

test('a session change or revocation after pasting never submits the draft', async () => {
  const target = pane('› ');
  assert.equal(await deliver(target, id, 'codex', 'hello', () => !target.draft, processId), false);
  assert.deepEqual(target.keys, []);
});

test('only an active interrupt indicator permits Escape', async () => {
  const target = pane('❯ \x1b[7m \x1b[0m');
  assert.equal(await deliver(target, id, 'claude-code', undefined, active, processId), false);
  target.screen.lines.push('esc to interrupt');
  assert.equal(await deliver(target, id, 'claude-code', undefined, active, processId), true);
  assert.deepEqual(target.keys, ['Escape']);
});
