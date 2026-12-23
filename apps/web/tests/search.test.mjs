import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSearchQuery } from '../../../packages/shared/src/search.ts';

test('parseSearchQuery handles domain aliases, project filters, and plain text', () => {
  assert.deepEqual(parseSearchQuery(''), { raw: '', text: '' });
  assert.deepEqual(parseSearchQuery('in:code verifyToken'), {
    raw: 'in:code verifyToken',
    text: 'verifyToken',
    domain: 'code',
  });
  assert.deepEqual(parseSearchQuery('in:chats project:agentvan sqlite'), {
    raw: 'in:chats project:agentvan sqlite',
    text: 'sqlite',
    domain: 'chat',
    projectFilter: 'agentvan',
  });
  assert.deepEqual(parseSearchQuery('in:files p:demo src/index.ts'), {
    raw: 'in:files p:demo src/index.ts',
    text: 'src/index.ts',
    domain: 'code',
    projectFilter: 'demo',
  });
  assert.deepEqual(parseSearchQuery('in:unknown foo:bar baz'), {
    raw: 'in:unknown foo:bar baz',
    text: 'in:unknown foo:bar baz',
  });
});
