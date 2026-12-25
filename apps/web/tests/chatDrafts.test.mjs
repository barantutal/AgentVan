import assert from 'node:assert/strict';
import test from 'node:test';
import { countUnsavedDrafts, registerUnsavedForm, phoneAnswers, phoneDraftKey, phoneQuestionKey, retainPhoneDrafts } from '../src/chatDrafts.ts';

test('dirty mobile forms protect navigation until cleared or unmounted', () => {
  const task = registerUnsavedForm();
  const chat = registerUnsavedForm();
  task();
  task();
  assert.equal(countUnsavedDrafts(), 1);
  chat();
  assert.equal(countUnsavedDrafts(), 0);
});
import { phoneChatText, phoneChatRestriction } from '@agentvan/shared';

test('follow-up drafts span turns, answers are scoped to the pending turn and folder grant', () => {
  const chat = { grant: 'folder', id: 'chat', turnId: 'one', action: 'decide' };
  const next = { ...chat, turnId: 'two' };
  assert.equal(phoneDraftKey(chat), phoneDraftKey(next));
  assert.notEqual(phoneDraftKey(chat), phoneDraftKey({ ...chat, grant: 'other' }));
  for (const changed of [next, { ...chat, action: 'send' }, { ...chat, grant: 'replacement' }, undefined]) {
    phoneAnswers.set(phoneQuestionKey(chat), new Map([['request', { answers: ['draft'], files: {} }]]));
    retainPhoneDrafts([chat]);
    assert.equal(phoneAnswers.size, 1);
    retainPhoneDrafts(changed ? [changed] : []);
    assert.equal(phoneAnswers.size, 0);
  }
});

test('phone compatibility distinguishes tool restrictions from permission restrictions', () => {
  assert.equal(phoneChatRestriction('files', 'supervised'), undefined);
  assert.equal(phoneChatRestriction('core', 'ask'), 'tools');
  assert.equal(phoneChatRestriction(undefined, 'accept-edits'), 'permissions');
  assert.equal(phoneChatText('- A\r\n- B'), '- A\n- B');
  assert.equal(phoneChatText('／clear'), undefined);
  assert.equal(phoneChatText('a'.repeat(4000))?.length, 4000);
  assert.equal(phoneChatText('a'.repeat(4001)), undefined);
});
