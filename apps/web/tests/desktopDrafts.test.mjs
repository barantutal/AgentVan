import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopComposer, guardDrafts, questionDraftsFor, pruneQuestions } from '../src/desktopDrafts.ts';

const open = pane => desktopComposer({ kind: 'chat', id: '', ...pane }, 'codex', '').state;
const file = { name: 'note.txt', bytes: 1, data: 'YQ==' };
function guarded() {
  let blocked = false;
  guardDrafts({ preventDefault: () => { blocked = true; } });
  return blocked;
}

test('upload locks edits and late success cannot clear a newer draft', () => {
  const composer = desktopComposer({ kind: 'chat', id: 'lock-test' }, 'claude-code', '');
  const sent = { text: 'original', files: [] };
  const next = { text: 'updated', files: [] };
  composer.state.setState({ content: sent, uploading: true });
  composer.edit(sent, next);
  assert.equal(composer.state.getState().content, sent);
  composer.state.setState({ uploading: false });
  composer.edit(sent, next);
  assert.equal(composer.finishSend(sent), false);
  assert.equal(composer.state.getState().content, next);
  assert.equal(composer.finishSend(next), true);
  assert.equal(guarded(), false);
});

test('an upload-only draft survives navigation and guards closing until cleared', () => {
  const pane = { draftKey: 'upload-only' };
  const state = open(pane);
  const upload = { name: 'report.csv', bytes: 200000, mime: 'text/csv', file: new File(['data'], 'report.csv') };
  state.setState({ content: { text: '', files: [], uploads: [upload] }, uploading: true });
  assert.equal(open(pane).getState().uploading, true);
  state.setState({ uploading: false });
  assert.equal(open(pane).getState().content.uploads[0], upload);
  assert.equal(guarded(), true);
  state.setState({ content: { text: '', files: [] } });
  assert.equal(guarded(), false);
});

test('independent new chats and session drafts restore edits, attachments and routing', () => {
  const first = { draftKey: 'one', initialPrompt: 'seed' };
  const source = { sourceId: 'one' };
  assert.equal(guarded(), false);
  const draft = open(first);
  draft.setState({ content: { text: 'edited', files: [file] }, cwd: '/project', selected: 'claude-code' });
  open(source).setState({ summary: 'edited AI summary', preferSummary: true });
  assert.equal(open({ draftKey: 'two' }).getState().content.text, '');
  assert.equal(open(first).getState().content.text, 'edited');
  assert.equal(open(first).getState().content.files[0], file);
  assert.equal(open(first).getState().selected, 'claude-code');
  assert.equal(open(first).getState().cwd, '/project');
  draft.setState({ content: { text: '', files: [] } });
  assert.equal(open(source).getState().summary, 'edited AI summary');
  assert.equal(guarded(), true);
  open(source).setState({ summary: undefined });
  assert.equal(guarded(), false);
});

test('navigation while sending shares the lock and preserves the original command until success', () => {
  for (const pane of [{ id: 'chat' }, { draftKey: 'new' }, { sourceId: 'session' }]) {
    const state = open(pane);
    const retry = { action: pane.id ? 'send' : 'create', turnId: 'original', text: 'prompt', attachments: [file] };
    state.setState({ busy: true });
    const returned = open(pane);
    assert.equal(returned.getState().busy, true);
    state.setState({ retry, busy: false });
    assert.equal(returned.getState().retry, retry);
    assert.equal(open(pane).getState().retry, retry);
    assert.equal(guarded(), true);
    returned.setState({ retry: undefined });
    assert.equal(guarded(), false);
  }
});

test('question answers survive remounts only for the same chat, turn and request', () => {
  const answer = { step: 1, answers: [{ id: 'custom', value: 'text', files: [file] }] };
  questionDraftsFor('a', 'one').set('request', answer);
  assert.equal(guarded(), true);
  assert.equal(questionDraftsFor('b', 'one').size, 0);
  assert.equal(questionDraftsFor('a', 'one').get('request'), answer);
  assert.equal(questionDraftsFor('a', 'two').size, 0);
  questionDraftsFor('a', 'two').set('request', answer);
  pruneQuestions('a', 'two', false);
  assert.equal(guarded(), false);
});
