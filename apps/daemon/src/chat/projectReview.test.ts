import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { openDb } from '../db.ts';
import { command } from '../orchestration/process.ts';
import { captureProjectReview, projectPatches } from './projectReview.ts';
import { reviewBatches } from './reviewEvidence.ts';
import { CliReviewRunner, type ChatReviewRunRequest } from './reviewRunner.ts';
import { ChatReviewService } from './reviewService.ts';
import { ChatService, type ChatEvent } from './service.ts';

function repo(t: TestContext) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-project-review-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture',
    '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  const write = (name: string, body: string) => fs.writeFileSync(path.join(cwd, name), body);
  git('init', '-q', '-b', 'main');
  write('file one.ts', 'old\n');
  write('util.ts', 'export const answer = 42;\n');
  write('.gitignore', 'ignored.ts\n');
  git('add', '.');
  git('commit', '-qm', 'initial');
  return { cwd, git, write };
}

test('working tree and branch exclude each other, screen new files and bound related source reads', async t => {
  const { cwd, git, write } = repo(t);
  git('checkout', '-qb', 'topic');
  write('file one.ts', 'onBranch\n');
  git('commit', '-qam', 'feature');
  write('file one.ts', 'unstaged\n');
  write('staged.ts', 'staged\n');
  git('add', 'staged.ts');
  write('new.ts', 'untracked\n');
  write('blank.ts', '  \n\n');
  write('ignored.ts', 'private\n');
  const signal = new AbortController().signal;
  const tree = () => captureProjectReview('c', 't', { scope: 'working-tree', cwd }, signal);
  const result = await tree();
  assert.ok(result.ok);
  assert.equal(result.evidence.fileCount, 3);
  assert.match(result.evidence.serialized, /\+unstaged/);
  assert.match(result.evidence.serialized, /\+staged/);
  assert.match(result.evidence.serialized, /\+untracked/);
  assert.doesNotMatch(result.evidence.serialized, /private|ignored\.ts/);
  const prompts: string[] = [];
  const cli = new CliReviewRunner('codex', { cliRunner: {
    model: '',
    async run(req) {
      prompts.push(req.prompt);
      return { content: prompts.length === 1 ? { findings: [], contextFiles: ['util.ts', '../private.ts', 'ignored.ts'] } : { findings: [] }, costUsd: 1 };
    },
  } });
  const review = await cli.run({ scope: 'working-tree', instructions: 'Focus on retries', evidence: result.evidence });
  assert.equal(review.costUsd, 2);
  assert.match(prompts[0]!, /Focus on retries/);
  assert.match(prompts[1]!, /answer = 42/);
  assert.doesNotMatch(prompts[1]!, /private|ignored\.ts/);

  write('util.ts', 'newer\n');
  const branch = await captureProjectReview('c', 't', { scope: 'branch', cwd, target: 'main' }, signal);
  assert.ok(branch.ok);
  assert.equal(branch.evidence.fileCount, 1);
  assert.match(branch.evidence.serialized, /\+onBranch/);
  assert.doesNotMatch(branch.evidence.serialized, /unstaged|untracked|newer/);
  const branchContext = JSON.parse(await branch.evidence.readContext!(['util.ts', 'util.ts'])) as { path: string; text: string }[];
  assert.equal(branchContext.length, 1);
  assert.match(branchContext[0]!.text, /answer = 42/);
  write('.env.local', 'sensitive\n');
  assert.equal((await tree()).ok, false);
  fs.unlinkSync(path.join(cwd, '.env.local'));
  fs.symlinkSync('util.ts', path.join(cwd, 'alias.ts'));
  assert.equal((await tree()).ok, false);
});

test('auth code stays reviewable and a hard-coded credential names the file that stopped the comparison', async t => {
  const { cwd, git, write } = repo(t);
  write('auth.ts', 'export function login(token: string) {\n  return verify(token);\n}\n');
  write('session.ts', 'export const ttl = 60;\n');
  git('add', '.');
  git('commit', '-qm', 'auth');
  write('session.ts', 'export const ttl = 120;\n');
  write('auth.ts', 'export function login(token: string, password: string) {\n  return verify(token, password);\n}\n');
  const signal = new AbortController().signal;
  const tree = () => captureProjectReview('c', 't', { scope: 'working-tree', cwd }, signal);
  const result = await tree();
  assert.ok(result.ok);
  assert.match(result.evidence.serialized, /password: string/);
  const context = JSON.parse(await result.evidence.readContext!(['auth.ts'])) as { path: string }[];
  assert.deepEqual(context.map(file => file.path), ['auth.ts']);

  write('session.ts', 'export const ttl = 120;\nexport const token = "abcdefgh";\n');
  const blocked = await tree();
  assert.ok(!blocked.ok);
  assert.equal(blocked.reasonCode, 'secret_detected');
  assert.match(blocked.reason, /\(session\.ts\)/);
  const withContext = await captureProjectReview('c', 't', { scope: 'branch', cwd, target: 'main' }, signal);
  assert.equal(withContext.ok, false);
});

test('empty tracked files stay reviewable and early findings do not block the context round', async t => {
  const { cwd, git, write } = repo(t);
  write('gone.ts', '');
  git('add', '.');
  git('commit', '-qm', 'empty');
  git('checkout', '-qb', 'topic');
  git('rm', '-q', 'gone.ts');
  write('__init__.py', '');
  write('file one.ts', 'changed\n');
  git('add', '.');
  git('commit', '-qm', 'feature');
  const branch = await captureProjectReview('c', 't', { scope: 'branch', cwd, target: 'main' }, new AbortController().signal);
  assert.ok(branch.ok);
  assert.deepEqual(branch.evidence.patches.map(p => [p.path, p.kind]),
    [['__init__.py', 'add'], ['file one.ts', 'update'], ['gone.ts', 'delete']]);
  const mode = 'diff --git a/a.sh b/a.sh\nold mode 100644\nnew mode 100755\n';
  assert.throws(() => projectPatches(mode));
  assert.throws(() => projectPatches('diff --git a/a.ts b/a.ts\nindex 1111111..2222222 100644\n'));

  const finding = { patchId: 'p2', lineId: 'L1', severity: 'low', title: 'Title', impact: 'Impact', suggestion: 'Fix' };
  const prompts: string[] = [];
  const cli = new CliReviewRunner('codex', { cliRunner: {
    model: '',
    async run(req) {
      prompts.push(req.prompt);
      return { content: { findings: [finding], ...(prompts.length === 1 ? { contextFiles: ['util.ts'] } : {}) }, costUsd: 1 };
    },
  } });
  const review = await cli.run({ scope: 'branch', evidence: branch.evidence });
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /answer = 42/);
  assert.deepEqual(review.rawOutput, { findings: [finding] });
});

test('PR review binds a numeric PR to the checkout and rejects missing coverage and unsafe diff headers', async t => {
  const { cwd, git, write } = repo(t);
  write('util.ts', 'change\n');
  const diff = git('diff', '--no-color', 'HEAD');
  const signal = new AbortController().signal;
  let changedFiles = 1;
  const run: typeof command = async (bin, args) => {
    if (bin === 'gh') {
      assert.equal(args[2], '17');
      const stdout = args[1] === 'diff' ? diff : JSON.stringify({
        changedFiles, baseRefOid: 'base', headRefOid: 'head', additions: 1, deletions: 1,
      });
      return { stdout, stderr: '', bytes: Buffer.from(stdout) };
    }
    return command(bin, args, { cwd });
  };
  const capture = () => captureProjectReview('c', 't', { cwd, scope: 'pr', target: '17' }, signal, run);
  const result = await capture();
  assert.ok(result.ok);
  assert.equal(result.evidence.readContext, undefined);
  assert.match(result.evidence.serialized, /\+change/);
  changedFiles = 2;
  assert.equal((await capture()).ok, false);
  assert.throws(() => projectPatches(diff.replace('+++ b/util.ts', '+++ b/.env')));
  assert.throws(() => projectPatches(diff.replace('100644', '120000')));
});

test('Auto requires explicit consent, reviews every batch and keeps manual reviews separate and idempotent', async t => {
  const { cwd, write } = repo(t);
  const db = openDb(':memory:');
  const seen: ChatReviewRunRequest[] = [];
  const reviews = new ChatReviewService(db, {
    reviewer: 'codex', defaultModel: '', available: true,
    async run(req) {
      seen.push(req);
      return { rawOutput: { findings: [] }, model: req.model ?? '', durationMs: 1, costUsd: 0.01 };
    },
  });
  let emit!: (e: ChatEvent) => void;
  const chats = new ChatService(db, { 'claude-code': (_chat, _resume, _text, callback) => {
    emit = callback;
    return { interrupt() {}, close() {} };
  } }, () => {});
  chats.setReviewHooks(reviews);
  t.after(() => { chats.close(); reviews.close(); db.close(); });
  const data = 'export const data = "test";\n'.repeat(6000);
  write('large.ts', data);
  const chat = chats.command({ action: 'create', agent: 'claude-code', cwd, turnId: randomUUID(),
    text: 'edit', model: 'opus', review: { mode: 'auto', scope: 'auto', reviewer: 'codex' } });
  function complete(file: string, diff: string) {
    emit({ type: 'edited', paths: [file], itemId: randomUUID(), changes: [{ path: file, kind: 'add', diff }] });
    emit({ type: 'end' });
  }
  complete('large.ts', data);
  assert.equal(reviews.listForChat(chat.id).reviews[0]?.reasonCode, 'limit_bytes');
  assert.equal(seen.length, 0);
  reviews.setPreference(chat.id, { mode: 'auto', reviewer: 'codex', model: 'gpt-5.4', effort: 'high',
    scope: 'auto', allowWorkingTree: true, instructions: 'Check correctness' });
  const turnId = randomUUID();
  chats.command({ action: 'send', id: chat.id, previous: chat.turnId, turnId, text: 'again' });
  complete('large.ts', data);
  await reviews.drain();
  const reviewed = reviews.listForChat(chat.id).reviews[1]!;
  assert.equal(reviewed.scope, 'working-tree');
  assert.equal(reviewed.fallback, true);
  assert.equal(reviewed.status, 'completed');
  assert.equal(seen.length, 2);
  assert.equal(reviewed.costUsd, 0.02);
  assert.equal(seen[0]!.effort, 'high');
  assert.equal(seen[0]!.instructions, 'Check correctness');
  assert.ok(seen[0]!.evidence.resolveAnchor('p1', 'L1'));
  assert.equal(seen[1]!.evidence.resolveAnchor('p1', 'L1'), null);
  assert.ok(seen[1]!.evidence.resolveAnchor('p1', 'L6000'));
  assert.equal(seen.reduce((sum, r) => sum + (r.evidence.serialized.match(/\[L\d+ /g)?.length ?? 0), 0), 6000);
  const request = { requestId: randomUUID(), turnId, scope: 'working-tree' as const, reviewer: 'codex' as const, model: 'gpt-5.4' };
  assert.throws(() => reviews.startManual(chat.id, { ...request, scope: 'branch', target: '--output=bad' }));
  assert.throws(() => reviews.startManual(chat.id, { ...request, scope: 'pr', target: '../1' }));
  assert.throws(() => reviews.startManual(chat.id, { ...request, turnId: randomUUID() }));
  assert.equal(reviews.startManual(chat.id, request).id, reviews.startManual(chat.id, request).id);
  await reviews.drain();
  assert.equal(seen.length, 4);
  assert.equal(reviews.listForChat(chat.id).reviews.length, 3);
  assert.equal(reviews.getPreference(chat.id).allowWorkingTree, true);
  chats.command({ action: 'send', id: chat.id, previous: turnId, turnId: randomUUID(), text: 'another edit' });
  complete('.env', 'secret file');
  await reviews.drain();
  assert.equal(seen.length, 4);
  assert.equal(reviews.listForChat(chat.id).reviews.at(-1)?.reasonCode, 'unsupported_patch');
  assert.equal(reviewBatches(seen[0]!.evidence).length, 1);
  assert.equal(await seen[0]!.evidence.readContext!(['util.ts']), '[]');
  reviews.setPreference(chat.id, { mode: 'off' });
  assert.equal(reviews.setPreference(chat.id, { mode: 'auto' }).allowWorkingTree, false);
});

test('project review classifies file-count and byte-size overflows with limit reason codes', async t => {
  const { cwd, write } = repo(t);
  const signal = new AbortController().signal;
  write('huge.ts', 'a'.repeat(1024 * 1024 + 10));
  const oversized = await captureProjectReview('c', 't', { scope: 'working-tree', cwd }, signal);
  assert.equal(oversized.ok, false);
  assert.equal(oversized.reasonCode, 'limit_bytes');
  fs.unlinkSync(path.join(cwd, 'huge.ts'));
  for (let i = 0; i < 129; i += 1) write(`f${i}.ts`, `export const n = ${i};\n`);
  const tooMany = await captureProjectReview('c', 't', { scope: 'working-tree', cwd }, signal);
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.reasonCode, 'limit_files');
});
