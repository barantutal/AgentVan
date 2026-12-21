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

test('Claude forms preserve selection rules and reject ambiguous question keys', () => {
  const question = { question: 'Color?', options: [{ label: 'Blue' }, { label: 'Green' }] };
  const request = chatRequest('q', 'AskUserQuestion', { questions: [question] });
  assert.equal(request?.tool, 'AskUserQuestion');
  assert.equal(request.questions[0]?.allowCustom, true);
  assert.equal(chatRequest('q', 'AskUserQuestion', { questions: [question, question] }), undefined);
  const multi = chatRequest('q', 'AskUserQuestion', { questions: [{ ...question, multiSelect: true }, { question: 'Why?' }] });
  assert.equal(multi?.tool, 'AskUserQuestion');
  assert.equal(multi.questions[0]?.multiSelect, true);
  assert.equal(multi.questions.length, 2);
});
