import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliver, geminiCommand } from './composer.ts';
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

test('Gemini requires the CLI entry point, not just a Node process or a prompt mentioning gemini', () => {
  for (const command of [
    'node /usr/local/bin/gemini --resume abc',
    '/usr/bin/node --max-old-space-size=8192 /opt/lib/node_modules/@google/gemini-cli/bundle/gemini.js',
  ]) assert.ok(geminiCommand(command));
  for (const command of ['node', 'node unrelated.js /bin/gemini', 'node /bin/gemini-test', 'zsh -c gemini']) {
    assert.equal(geminiCommand(command), false);
  }
});

const line = '─'.repeat(80);
function googlePane(agent: string, busy = false) {
  const gemini = agent === 'gemini';
  const target = pane('', gemini ? 3 : 2);
  const { screen } = target;
  screen.lines = gemini
    ? [
        busy ? ' ⠙ Thinking... (esc to cancel, 2s)' : ' ? for shortcuts',
        line,
        ' Shift+Tab to accept edits',
        '▄'.repeat(80),
        ' > \x1b[7m\x1b[39m \x1b[0m Type your message or @path/to/file',
        '▀'.repeat(80),
        ' workspace (/directory)      sandbox        /model',
        ' /repo                       no sandbox     Auto',
      ]
    : ['', line, '>', line, busy ? 'esc to cancel    Gemini' : '? for shortcuts    Gemini'];
  screen.y = gemini ? 4 : 2;
  target.pasteText = async (_, text) => {
    screen.lines[screen.y] = (gemini ? ' > ' : '> ') + text;
    screen.x += text.length;
  };
  return target;
}

for (const agent of ['gemini', 'antigravity']) {
  test(`${agent} only submits a matching draft in the active prompt`, async () => {
    const target = googlePane(agent);
    assert.ok(await deliver(target, id, agent, 'Testleri de yaz.', active, processId));
    assert.deepEqual(target.keys, ['Enter']);
    const changed = googlePane(agent);
    const paste = changed.pasteText;
    changed.pasteText = (id, text) => paste(id, text + ' local edit');
    assert.equal(await deliver(changed, id, agent, 'hello', active, processId), false);
    assert.deepEqual(changed.keys, []);
  });

  test(`${agent} protects drafts, dialogs and busy prompts`, async () => {
    for (const variant of ['draft', 'multiline', 'dialog', 'busy']) {
      const target = googlePane(agent, variant === 'busy');
      const { lines, y } = target.screen;
      if (variant === 'draft') lines[y] = (agent === 'gemini' ? ' > ' : '> ') + 'local draft';
      if (variant === 'multiline') lines[y + 1] = '   more text';
      if (variant === 'dialog') lines[y - 1] = 'Allow this action?';
      target.pasteText = async () => assert.fail('must not paste');
      assert.equal(await deliver(target, id, agent, 'hello', active, processId), false);
      assert.deepEqual(target.keys, []);
    }
  });

  test(`${agent} requires an active cancellation hint and confirms the interrupted turn`, async () => {
    const idle = googlePane(agent);
    idle.screen.lines.unshift('esc to cancel');
    idle.screen.y++;
    assert.equal(await deliver(idle, id, agent, undefined, active, processId), false);
    const target = googlePane(agent, true);
    let interrupted = false;
    target.agentKey = async (_, key) => {
      assert.equal(key, 'Escape');
      target.screen.lines = googlePane(agent).screen.lines;
      if (agent === 'gemini') {
        target.screen.lines.unshift('ℹ Request cancelled.', '');
        target.screen.y += 2;
      } else target.screen.lines[0] = '  ⎿  Interrupted · What next?';
    };
    assert.ok(await deliver(target, id, agent, undefined, active, processId, () => { interrupted = true; }));
    assert.ok(interrupted);
  });
}

test('Antigravity distinguishes a styled mode hint from a local draft with the same text', async () => {
  const target = googlePane('antigravity');
  const hint = 'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)';
  target.screen.lines[2] = '> ' + hint;
  assert.equal(await deliver(target, id, 'antigravity', 'hello', active, processId), false);
  target.screen.lines[2] = '>\x1b[39m \x1b[38;2;131;148;150m' + hint + '\x1b[39m';
  assert.ok(await deliver(target, id, 'antigravity', 'hello', active, processId));
});

test('old Gemini status text and Antigravity selection menus do not authorize Escape', async () => {
  const gemini = googlePane('gemini');
  gemini.screen.lines.unshift(' ⠙ Thinking... (esc to cancel, 2s)');
  gemini.screen.y++;
  const agy = pane('> Switch model');
  agy.screen.lines.push('esc to cancel');
  for (const [agent, target] of [['gemini', gemini], ['antigravity', agy]] as const) {
    assert.equal(await deliver(target, id, agent, undefined, active, processId), false);
    assert.deepEqual(target.keys, []);
  }
});

test('a new turn after Escape prevents a late cancellation from changing its status', async () => {
  const target = googlePane('antigravity', true);
  let current = true;
  target.agentKey = async () => {
    current = false;
    target.screen.lines = ['  ⎿  Interrupted · What next?', line, '>', line, '? for shortcuts'];
  };
  assert.ok(await deliver(target, id, 'antigravity', undefined, () => current, processId, () => assert.fail()));
});
