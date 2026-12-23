import assert from 'node:assert/strict';
import test from 'node:test';
import { phoneChatText } from '@agentvan/shared';
import { readTemplates, starters, templateError } from '../src/promptTemplates.ts';

const custom = { name: 'Check docs', prompt: 'Compare the docs with the code.\nReport mismatches.' };

test('starter prompts are distinct, valid and reserved', () => {
  assert.equal(new Set(starters.map(item => item.name)).size, starters.length);
  for (const item of starters) {
    assert.equal(phoneChatText(item.prompt), item.prompt);
    assert.equal(templateError({ name: custom.name, prompt: item.prompt }, []), undefined);
    assert.ok(templateError({ ...item, name: item.name.toUpperCase() }, []));
  }
});

test('custom templates preserve multiline text but never restore launch settings or attachments', () => {
  const data = [{ ...custom, agent: 'codex', permission: 'full', files: ['private'], project: 'original' }];
  assert.deepEqual(readTemplates(JSON.stringify(data)), [custom]);
  assert.equal(templateError(custom, []), undefined);
  assert.ok(templateError({ ...custom, name: ' check DOCS ' }, [custom]));
});

test('invalid storage and unsafe entries cannot become launch buttons', () => {
  for (const raw of [null, 'broken', '{}', 'null']) assert.deepEqual(readTemplates(raw), []);
  const invalid = ['', '  ', '/clear', '！command', '－flag', 'a\tb', 'a\rb', 'a\\', 'a\u202eb', 'a'.repeat(4001)];
  const items = [null, 1, {}, { name: 'x', prompt: false }, { ...custom, name: ' ' },
    { ...custom, name: 'x'.repeat(41) }, ...invalid.map(prompt => ({ ...custom, prompt })), custom, custom];
  assert.deepEqual(readTemplates(JSON.stringify(items)), [custom]);
  assert.equal(templateError({ name: 'x'.repeat(40), prompt: 'a'.repeat(4000) }, []), undefined);
});
