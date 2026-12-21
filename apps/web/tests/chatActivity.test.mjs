import assert from 'node:assert/strict';
import test from 'node:test';
import { groupActivity, activityLabel, toolTitle } from '../src/chatActivity.ts';

const tool = (name, id) => ({ kind: 'tool', name, id: String(id), summary: 'src/file-' + id, at: null });

test('consecutive searches and reads keep their order and stable ID as the group grows', () => {
  const calls = ['Glob', 'Grep', 'Read', 'Read', 'Grep'].map(tool);
  const rows = groupActivity(calls);
  assert.equal(rows.length, 1);
  assert.equal(activityLabel(rows[0]), '3 searches · 2 file reads');
  assert.deepEqual(rows[0].tools, calls);
  assert.equal(groupActivity(calls.slice(0, 1))[0].id, rows[0].id);
  assert.equal(activityLabel(groupActivity([tool('Read', 2)])[0]), '1 file read');
  assert.equal(activityLabel(groupActivity([tool('Grep', 3)])[0]), '1 search');
});

test('edits, questions, decisions, and messages always separate activity groups', () => {
  for (const boundary of [
    tool('Edit', 2), tool('Write', 2), tool('AskUserQuestion', 2), tool('Denied', 2),
    { kind: 'marker', id: '2', label: 'Allowed once' }, { kind: 'assistant', id: '2', text: 'Found it' },
  ]) {
    const rows = groupActivity([tool('Read', 1), boundary, tool('Glob', 3)]);
    assert.deepEqual(rows.map(r => r.kind), ['activity', boundary.kind, 'activity']);
    assert.equal(rows[1], boundary);
  }
});

test('activity titles keep the command and count every patch file', () => {
  assert.equal(toolTitle({ ...tool('Command', 1), summary: "/bin/zsh -lc 'git switch -c feat/menu'" }), 'git switch -c feat/menu');
  assert.equal(toolTitle({ ...tool('Patch', 2), files: ['src/one.ts', 'src/two.ts'] }), '2 files');
});
