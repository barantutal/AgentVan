import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatRequest } from './chat.ts';

test('Claude edit previews include the complete change and replace-all scope', () => {
  const input = { file_path: 'example', old_string: 'before', new_string: 'after', replace_all: true };
  assert.deepEqual(chatRequest('id', 'Edit', input), {
    id: 'id', tool: 'Edit', path: 'example', before: 'before', after: 'after', replaceAll: true,
  });
  assert.deepEqual(chatRequest('id', 'Write', { file_path: 'example', content: '' }), {
    id: 'id', tool: 'Write', path: 'example', after: '',
  });
  assert.equal(chatRequest('id', 'Edit', { ...input, replace_all: 'false' }), undefined);
  assert.equal(chatRequest('id', 'Edit', { ...input, new_string: 'a'.repeat(150001) }), undefined);
  assert.equal(chatRequest('id', 'Bash', { command: 'echo' }), undefined);
});

test('only a single supported Claude question can receive a choice', () => {
  const question = { question: 'Color?', options: [{ label: 'Blue' }, { label: 'Green' }] };
  const request = chatRequest('q', 'AskUserQuestion', { questions: [question] });
  assert.deepEqual(request, { id: 'q', tool: 'AskUserQuestion', question: { text: 'Color?', options: ['Blue', 'Green'] } });
  assert.equal(chatRequest('q', 'AskUserQuestion', { questions: [question, question] }), undefined);
  assert.equal(chatRequest('q', 'AskUserQuestion', { questions: [{ ...question, multiSelect: true }] }), undefined);
});
