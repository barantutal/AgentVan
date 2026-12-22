import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { openDb } from '../db.ts';
import { git } from '../orchestration/workspace.ts';
import { chatCheckouts, chatFiles, checkout, fileDiff, ReviewError } from './changes.ts';
import { ChatService, type ChatEvent } from './service.ts';

async function fixture(t: TestContext) {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chat-tree-')));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'source');
  await fs.mkdir(root);
  await git(root, ['init', '-b', 'main']);
  await fs.writeFile(path.join(root, 'sample'), 'base\n');
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'initial']);
  return { temp, root };
}

test('file mentions stay relative to the chat folder and skip ignored files and directory links', async t => {
  const { temp, root } = await fixture(t);
  const sub = path.join(root, 'src');
  await fs.mkdir(sub);
  await fs.writeFile(path.join(root, '.gitignore'), '*.log');
  await fs.writeFile(path.join(sub, 'new file.ts'), 'content');
  await fs.writeFile(path.join(sub, 'debug.log'), 'ignored');
  assert.deepEqual(await chatFiles(sub), ['new file.ts']);
  assert.ok((await chatFiles(root)).includes('sample'));
  const plain = path.join(temp, 'plain');
  await fs.mkdir(plain);
  await fs.symlink(root, path.join(plain, 'external'));
  await fs.writeFile(path.join(plain, 'readme'), '');
  await fs.writeFile(path.join(plain, '.env'), '');
  assert.deepEqual(await chatFiles(plain), ['readme']);
});

test('chat review uses the selected worktree, separates index and disk, and retains file history', async t => {
  const { temp, root } = await fixture(t);
  const cwd = path.join(temp, 'checkout');
  await git(root, ['worktree', 'add', '--detach', cwd, 'HEAD']);
  await fs.writeFile(path.join(root, 'unrelated'), 'different worktree');
  await fs.writeFile(path.join(cwd, 'sample'), 'staged\n');
  await git(cwd, ['add', 'sample']);
  const db = openDb(':memory:');
  t.after(() => db.close());
  let send!: (event: ChatEvent) => void;
  const service = new ChatService(db, { 'claude-code': (_c, _r, _t, emit) => {
    send = emit;
    return { interrupt() {}, close() {} };
  } }, () => {});
  const { id } = await service.submit({ action: 'create', text: 'test', model: '', turnId: randomUUID(), cwd });
  await fs.writeFile(path.join(cwd, 'sample'), 'unstaged\n');
  await fs.writeFile(path.join(cwd, 'later'), 'manual');
  send({ type: 'edited', paths: [path.join(cwd, 'sample')] });
  send({ type: 'end' });
  service.close();
  const reloaded = new ChatService(db, {}, () => {});
  const view = await reloaded.changes(id, 'sample');
  assert.equal(view.root, cwd);
  assert.deepEqual(view.files.sort((a, b) => a.path.localeCompare(b.path)), [
    { path: 'later', status: '??', preexisting: false, edited: false },
    { path: 'sample', status: 'MM', preexisting: true, edited: true },
  ]);
  assert.match(view.diff!.staged!, /-base\n\+staged/);
  assert.match(view.diff!.unstaged!, /-staged\n\+unstaged/);
  await assert.rejects(reloaded.changes(id, '../source/unrelated'), ReviewError);
});

test('review only accepts literal paths returned by Git and never follows untracked links', async t => {
  const { root, temp } = await fixture(t);
  const name = ':(glob)*.txt';
  await fs.writeFile(path.join(root, name), 'first\n');
  await fs.writeFile(path.join(root, 'second.txt'), 'secret\n');
  await git(root, ['add', '.']);
  await fs.symlink(path.join(root, 'second.txt'), path.join(root, 'link'));
  await fs.writeFile(path.join(root, 'sp ace\nline'), 'untracked\n');
  await fs.writeFile(path.join(root, 'binary'), Buffer.from([0, 1]));
  await fs.writeFile(path.join(root, 'large'), 'a'.repeat(132000));
  await fs.mkdir(path.join(root, 'child'));
  const tree = await checkout(path.join(root, 'child'));
  const diff = (await fileDiff(tree, name))!.staged!;
  assert.match(diff, /\+first/);
  assert.doesNotMatch(diff, /secret/);
  assert.equal((await fileDiff(tree, 'sp ace\nline'))?.unstaged, '+untracked');
  for (const file of ['binary', 'link', 'large']) assert.ok((await fileDiff(tree, file))?.notice);
  for (const file of ['.git/config', 'sample', '*', '/etc/hosts']) await assert.rejects(fileDiff(tree, file), ReviewError);
  await assert.rejects(checkout(temp), ReviewError);
});

test('checkout picker lists linked worktrees without changing the selected branch or subfolder', async t => {
  const { root, temp } = await fixture(t);
  const other = path.join(temp, 'other worktree');
  const subdir = path.join(root, 'src');
  await fs.mkdir(subdir);
  await git(root, ['worktree', 'add', '-b', 'feature/example', other, 'HEAD']);
  assert.deepEqual(await chatCheckouts(subdir), [
    { path: subdir, branch: 'main', current: true },
    { path: other, branch: 'feature/example', current: false },
  ]);
  assert.equal((await chatCheckouts(other))[0]?.branch, 'feature/example');
  assert.equal((await git(root, ['branch', '--show-current'])).trim(), 'main');
  await git(root, ['switch', '-c', 'feature/changed']);
  assert.equal((await chatCheckouts(subdir))[0]?.branch, 'feature/changed');
  assert.equal((await chatCheckouts(other))[0]?.branch, 'feature/example');
  assert.deepEqual(await chatCheckouts(temp), []);
});
