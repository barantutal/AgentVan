import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { filesInProject } from './paths.ts';

test('project edits exclude Git metadata, including nested worktrees and move targets', t => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-paths-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, '.git/hooks'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'nested'));
  fs.writeFileSync(path.join(cwd, 'nested/.git'), 'gitdir: elsewhere');
  const write = (file: string) => filesInProject(cwd, { id: 'w', tool: 'Write', path: file, after: '' });
  assert.equal(write('.gitignore'), true);
  for (const file of ['.git/config', '.git/hooks/pre-commit', 'nested/.git', 'nested/.GIT']) {
    assert.equal(write(file), false);
    assert.equal(write(path.join(cwd, file)), false);
  }
  assert.equal(filesInProject(cwd, { id: 'p', tool: 'Patch',
    changes: [{ kind: 'update', path: 'a', moveTo: '.git/config', diff: '' }] }), false);
});
