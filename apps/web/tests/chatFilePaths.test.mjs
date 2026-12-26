import assert from 'node:assert/strict';
import test from 'node:test';
import { nativeChatCommand } from '@agentvan/shared';
import { detectExternalPathHint, prepareComposerFiles, validateAndPartitionChatFiles } from '../src/chatExternalFiles.ts';
import { desktopComposer } from '../src/desktopDrafts.ts';
import { chatDrop } from '../src/chatTools.ts';

const empty = { text: '', files: [] };
const desktop = { agent: 'codex', allowLargeText: false, pathForFile: file => '/Docs/' + file.name };
const transfer = (...files) => ({ files, items: files.map(() => ({ kind: 'file' })) });
function unreadable(name, type = '') {
  const file = new File([], name, { type });
  Object.defineProperty(file, 'size', { value: 100 * 1024 * 1024 });
  file.arrayBuffer = () => assert.fail('Path insertion must not read file bytes');
  return file;
}

test('PDF paths are plain editable text for every local Chat agent, including Gemini', async () => {
  const pdf = unreadable('Özet "Mayıs".PDF');
  const mimeOnly = unreadable('report.bin', 'application/pdf');
  for (const agent of ['claude-code', 'codex', 'antigravity', 'gemini']) {
    const { next, caret } = await prepareComposerFiles(empty, transfer(pdf, mimeOnly), { ...desktop, agent });
    assert.equal(next.text, '"/Docs/Özet \\"Mayıs\\".PDF" "/Docs/report.bin" ');
    assert.equal(caret, next.text.length);
    assert.deepEqual(next.files, []);
    assert.equal(next.uploads, undefined);
    assert.equal(nativeChatCommand(agent, next.text), undefined);
    assert.doesNotMatch(next.text, /^\s*[/$@]/);
    assert.equal(detectExternalPathHint(next.text, '/project', next.pathTokens), null);
  }
});

test('picker, drop and clipboard preserve the selection boundaries and existing attachments at the limit', async () => {
  const pdf = unreadable('book.pdf');
  const draft = { text: 'See OLD here', files: Array(4).fill({ name: 'note.txt', bytes: 1 }) };
  for (const source of [[pdf], transfer(pdf)]) {
    const { next, caret } = await prepareComposerFiles(draft, source, { ...desktop, selectionStart: 4, selectionEnd: 7 });
    assert.equal(next.text, 'See "/Docs/book.pdf" here');
    assert.equal(next.text.slice(caret), ' here');
    assert.equal(next.files, draft.files);
    assert.equal(draft.text, 'See OLD here');
  }
  const result = await prepareComposerFiles({ ...empty, text: 'AB' }, [pdf], { ...desktop, selectionStart: 1 });
  assert.equal(result.next.text, 'A "/Docs/book.pdf" B');
  await assert.rejects(prepareComposerFiles({ ...empty, text: 'a'.repeat(63999) }, [pdf], desktop), /Shorten/);
});

test('explicit path insertion skips the Claude picker hint but preserves other external text hints', async () => {
  const file = unreadable('private notes.txt');
  const path = 'C:\\Users\\demo\\private notes.txt';
  const { next } = await prepareComposerFiles(empty, [file], { ...desktop, pathsOnly: true, pathForFile: () => path });
  assert.equal(JSON.parse(next.text), path);
  const text = next.text + 'and "/Docs/other.txt"';
  const hint = detectExternalPathHint(text, '/project', next.pathTokens);
  assert.equal(hint.expectedName, 'other.txt');
  assert.equal(text.slice(hint.start, hint.end), '"/Docs/other.txt"');
  assert.equal(detectExternalPathHint('See "/Docs/book.PDF"', '/project'), null);
  assert.equal(detectExternalPathHint('/Docs/book.pdf', '/project'), null);
  await assert.rejects(validateAndPartitionChatFiles([], [], [unreadable('book.pdf')], { allowLargeText: true }), /PDFs/);
});

test('missing or unstable paths fail before reading attachments and never substitute a filename', async () => {
  const source = transfer(unreadable('note.txt'), unreadable('report.pdf'));
  for (const path of ['', undefined, 'report.pdf', 'file:///Docs/report.pdf', 'https://example.com/report.pdf',
    '//host/share/report.pdf', '/private/var/folders/x/report.pdf', '/var/folders/x/report.pdf',
    '/Docs/TemporaryItems/report.pdf', 'C:\\fakepath\\report.pdf', '/Docs/unsafe\nreport.pdf']) {
    await assert.rejects(prepareComposerFiles(empty, source, { ...desktop, pathForFile: () => path }), /paste its full path/);
  }
  await assert.rejects(prepareComposerFiles(empty, source, { agent: 'codex' }), /report.pdf/);
  await assert.rejects(prepareComposerFiles(empty, source, { ...desktop, pathForFile() { throw Error('IPC'); } }), /report.pdf/);
});

test('mixed drops respect directory metadata, file order and the existing attachment rules', async () => {
  const folder = new File([], 'Folder.pdf');
  const png = new File([new Uint8Array([137,80,78,71,13,10,26,10])], 'page.png', { type: 'image/png' });
  const source = transfer(unreadable('one.pdf'), png, folder, unreadable('two.pdf'));
  source.items[2].webkitGetAsEntry = () => ({ isDirectory: true });
  const { next } = await prepareComposerFiles(empty, source, desktop);
  assert.equal(next.text, '"/Docs/one.pdf" @/Docs/Folder.pdf "/Docs/two.pdf" ');
  assert.deepEqual(next.files.map(f => f.name), ['page.png']);
  await assert.rejects(prepareComposerFiles(empty, source, { ...desktop, agent: 'gemini' }), /cannot attach page.png/);
  await assert.rejects(prepareComposerFiles(empty, transfer(unreadable('one.pdf'), new File([], 'empty.txt')), desktop), /Empty/);
  assert.deepEqual(empty, { text: '', files: [] });
  // Attachment-only inputs never turn a PDF into local path text.
  const pdf = unreadable('private.pdf');
  assert.deepEqual(chatDrop(transfer(pdf), ''), { files: [pdf], text: '' });
});

test('path choices survive desktop navigation, disappear on deletion, and late reads cannot restore them', async () => {
  const pane = { kind: 'chat', id: 'path-test' };
  const composer = desktopComposer(pane, 'claude-code', '');
  const original = composer.state.getState().content;
  const { next } = await prepareComposerFiles(original, [unreadable('one.pdf')], desktop);
  composer.edit(original, next);
  const restored = desktopComposer(pane, 'claude-code', '').state.getState().content;
  assert.deepEqual(restored.pathTokens, ['"/Docs/one.pdf"']);
  composer.edit(restored, { ...restored, text: 'Revised' });
  composer.edit(restored, next);
  const current = composer.state.getState().content;
  assert.equal(current.text, 'Revised');
  assert.deepEqual(current.pathTokens, []);
  composer.finishSend(current);
});
