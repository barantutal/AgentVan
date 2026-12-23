import test from 'node:test';
import assert from 'node:assert/strict';
import { quoteText, matchesChat, mergeChatPage, fileMention, slashMention, messageKeys } from '../src/chatTools.ts';

test('reply and activity identity survives prepending older turns and streaming edits', () => {
  const items = [{ turnKey: 'a' }, { text: 'first' }, { text: 'second' }, { turnKey: 'b' }, { text: 'live' }];
  const keys = messageKeys(items);
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(messageKeys([{ turnKey: 'older' }, {}, ...items]).slice(2), keys);
  assert.deepEqual(messageKeys([...items.slice(0, -1), { text: 'updated' }]), keys);
});

test('chat search combines terms across project, title and agent', () => {
  assert.ok(matchesChat(' CODEX   fix ', 'Fix login', 'app', 'Codex'));
  assert.ok(matchesChat('izin', 'İzinler'));
  assert.ok(!matchesChat('fix api', 'Fix login', 'app', 'Codex'));
});

test('quotes preserve drafts and line breaks without silently truncating', () => {
  assert.equal(quoteText('draft', 'one\ntwo', 100), 'draft\n\n> one\n> two\n\n');
  assert.equal(quoteText('draft', 'long', 10), undefined);
});

test('file mentions honor the caret and ignore email addresses', () => {
  assert.deepEqual(fileMention('edit @src later', 9), { start: 5, end: 9, query: 'src' });
  assert.equal(fileMention('user@host', 9), undefined);
  assert.equal(fileMention('\n@', 2).query, '');
});

test('slash mentions match only leading slash commands at the caret', () => {
  assert.deepEqual(slashMention('/pl', 3), { start: 0, end: 3, query: 'pl' });
  assert.deepEqual(slashMention('/', 1), { start: 0, end: 1, query: '' });
  assert.equal(slashMention('/plan something', 15), undefined);
  assert.equal(slashMention('hello /plan', 11), undefined);
});

test('phone refresh replaces the overlapping tail without losing loaded history', () => {
  const previous = { before: 4, turnId: 'b', messages: [{ turnKey: 'a' }, { text: 'answer' }, { turnKey: 'b' }] };
  const next = { before: 8, turnId: 'c', messages: [{ turnKey: 'b' }, { text: 'updated' }, { turnKey: 'c' }] };
  const merged = mergeChatPage(previous, next);
  assert.equal(merged.before, 4);
  assert.deepEqual(merged.messages, [...previous.messages.slice(0, 2), ...next.messages]);
  assert.deepEqual(mergeChatPage(merged, next), merged);
  const other = { turnId: 'd', messages: [{ turnKey: 'd' }] };
  assert.equal(mergeChatPage(merged, other), other);
});
