import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chatEffort,
  defaultModelChoice,
  effortChoices,
  effortLabel,
  findModelChoice,
  modelMatchesQuery,
  splitModelChoices,
} from '../src/chatModels.ts';

const CLAUDE_MODELS = [
  { value: 'opus', label: 'Opus 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], resolvedModel: 'claude-opus-5-6', isDefault: true },
  { value: 'claude-fable-5-2', label: 'Fable 5.2', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], resolvedModel: 'claude-fable-5-2' },
  { value: 'sonnet', label: 'Sonnet 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], resolvedModel: 'claude-sonnet-5-6' },
  { value: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], legacy: true, resolvedModel: 'claude-opus-5-5' },
  { value: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5', efforts: [], legacy: true, resolvedModel: 'claude-haiku-4-5-20251001' },
  { value: 'claude-opus-4-6', label: 'Opus 4.6', efforts: ['low', 'medium', 'high', 'max'], legacy: true, resolvedModel: 'claude-opus-4-6' },
];

test('splitModelChoices separates primary latest models from older legacy versions', () => {
  const { primary, legacy } = splitModelChoices(CLAUDE_MODELS);
  assert.deepEqual(primary.map(m => m.label), ['Opus 5.6', 'Fable 5.2', 'Sonnet 5.6']);
  assert.deepEqual(legacy.map(m => m.label), ['Opus 5.5', 'Haiku 4.5', 'Opus 4.6']);
});

test('findModelChoice matches exact values and legacy Claude aliases like fable', () => {
  assert.equal(findModelChoice(CLAUDE_MODELS, 'opus')?.label, 'Opus 5.6');
  assert.equal(findModelChoice(CLAUDE_MODELS, 'claude-opus-5-5')?.label, 'Opus 5.5');
  assert.equal(findModelChoice(CLAUDE_MODELS, 'fable')?.label, 'Fable 5.2');
  assert.equal(findModelChoice(CLAUDE_MODELS, ''), undefined);
});

test('defaultModelChoice and effortChoices reflect per-version and default effort support', () => {
  assert.equal(defaultModelChoice(CLAUDE_MODELS)?.label, 'Opus 5.6');
  assert.deepEqual(effortChoices('claude-code', CLAUDE_MODELS, ''), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(effortChoices('claude-code', CLAUDE_MODELS, 'claude-haiku-4-5-20251001'), []);
  assert.deepEqual(effortChoices('claude-code', CLAUDE_MODELS, 'claude-opus-4-6'), ['low', 'medium', 'high', 'max']);
  assert.deepEqual(effortChoices('claude-code', CLAUDE_MODELS, 'fable'), ['low', 'medium', 'high', 'xhigh', 'max']);
});

test('modelMatchesQuery finds older versions by label, value, or resolvedModel', () => {
  const matches = CLAUDE_MODELS.filter(m => modelMatchesQuery(m, '5.5'));
  assert.deepEqual(matches.map(m => m.label), ['Opus 5.5']);
  const byResolved = CLAUDE_MODELS.filter(m => modelMatchesQuery(m, 'claude-opus-5-6'));
  assert.deepEqual(byResolved.map(m => m.label), ['Opus 5.6']);
});

test('chatEffort keeps supported effort across model changes and clears unsupported ones', () => {
  assert.equal(chatEffort(effortChoices('claude-code', CLAUDE_MODELS, 'sonnet'), 'xhigh'), 'xhigh');
  assert.equal(chatEffort(effortChoices('claude-code', CLAUDE_MODELS, 'claude-opus-4-6'), 'xhigh'), '');
  assert.equal(chatEffort(effortChoices('claude-code', CLAUDE_MODELS, 'claude-opus-4-6'), 'high'), 'high');
  assert.equal(chatEffort(effortChoices('claude-code', CLAUDE_MODELS, 'claude-haiku-4-5-20251001'), 'high'), '');
  assert.equal(effortLabel('xhigh'), 'Extra high');
  assert.equal(effortLabel('minimal'), 'Minimal');
});

test('Gemini offers no reasoning effort choices regardless of model catalog', () => {
  const geminiModels = [{ value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', efforts: ['high'] }];
  assert.deepEqual(effortChoices('gemini', geminiModels, ''), []);
  assert.deepEqual(effortChoices('gemini', geminiModels, 'gemini-2.5-pro'), []);
});
