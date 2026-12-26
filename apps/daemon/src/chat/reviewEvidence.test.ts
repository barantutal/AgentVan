import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openDb } from '../db.ts';
import { codexProtocol } from '../adapters/codex/chat.ts';
import { containsSecret, maskSecrets } from '../summarizer.ts';
import { ChatService, type ChatEvent, type ChatProvider } from './service.ts';
import {
  normalizeReviewPath,
  parseCodexPatch,
  REVIEW_MAX_BYTES,
  REVIEW_MAX_FILES,
  ReviewEvidenceCollector,
  type ReviewEvidenceResult,
} from './reviewEvidence.ts';

test('normalizeReviewPath normalizes project-relative paths and rejects escaping, unsafe and sensitive paths', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-review-path-')));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-review-outside-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'top-secret');
    fs.symlinkSync(outside, path.join(dir, 'src', 'escape-link'));
    fs.writeFileSync(path.join(dir, '.env.local'), 'private');
    fs.symlinkSync('.env.local', path.join(dir, 'settings'));
    fs.symlinkSync(path.join(outside, 'missing'), path.join(dir, 'dangling'));

    const ok1 = normalizeReviewPath(dir, path.join(dir, 'src', 'upload.ts'));
    assert.deepEqual(ok1, { ok: true, path: 'src/upload.ts' });

    const ok2 = normalizeReviewPath(dir, './src/upload.ts');
    assert.deepEqual(ok2, { ok: true, path: 'src/upload.ts' });

    const rejectedPaths = [
      '../outside.ts',
      path.join(outside, 'secret.txt'),
      'src/escape-link/secret.txt',
      'src/escape-link/../safe.ts',
      'settings',
      'dangling',
      '.envrc',
      '.env-backup',
      '.env',
      '.env.local',
      'config/.env.production',
      '.git/config',
      '.ssh/id_rsa',
      'certs/server.pem',
      'certs/private.key',
      '.npmrc',
      'src/trailing.',
      'src/space ',
      'src/bad\u202ename.ts',
      'src/bad\\path.ts',
      '',
    ];
    for (const candidate of rejectedPaths) {
      const res = normalizeReviewPath(dir, candidate);
      assert.equal(res.ok, false, `Expected ${JSON.stringify(candidate)} to be rejected`);
    }
    assert.equal(normalizeReviewPath(path.join(dir, 'missing'), 'example.ts').ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('Codex add/delete payloads contain literal file contents, even for blank and diff-like lines', () => {
  for (const kind of ['add', 'delete'] as const) {
    const lines = ['export const n = 1;', '', '+literal', '@@ -1 +1 @@', '--- literal'];
    const result = parseCodexPatch(lines.join('\n') + '\n', kind);
    assert.equal(result.ok, true);
    const entries = [...result.linesById.values()];
    assert.deepEqual(entries.map(l => l.content), lines);
    assert.ok(entries.every(l => l.prefix === (kind === 'add' ? '+' : '-')));
    assert.equal(kind === 'add' ? entries[3]!.newLine : entries[3]!.oldLine, 4);
    assert.equal(parseCodexPatch('const token = "abcdefgh";', kind).ok, false);
    const empty = parseCodexPatch('', kind);
    assert.ok(empty.ok);
    assert.deepEqual([...empty.linesById.values()].map(l => l.content), ['']);
  }
});

test('parseCodexPatch handles unified and headerless Codex diffs, maps line IDs, and rejects binary, moves, secrets and ambiguous diffs', () => {
  const unified = parseCodexPatch(
    [
      '@@ -40,4 +40,5 @@ async function upload() {',
      '   try {',
      '     await send(req);',
      '-  } catch (err) {',
      '+  } catch (err) {',
      '+    scheduleRetry(req);',
      '   }',
    ].join('\n'),
    'update',
  );
  assert.equal(unified.ok, true);
  assert.equal(unified.hunks.length, 1);
  assert.equal(unified.linesById.get('L1')?.newLine, 40);
  assert.equal(unified.linesById.get('L3')?.kind, 'del');
  assert.equal(unified.linesById.get('L3')?.oldLine, 42);
  assert.equal(unified.linesById.get('L4')?.kind, 'add');
  assert.equal(unified.linesById.get('L4')?.newLine, 42);
  assert.equal(unified.linesById.get('L5')?.kind, 'add');
  assert.equal(unified.linesById.get('L5')?.newLine, 43);

  // Headerless Codex diff still gets deterministic local line IDs.
  const headerless = parseCodexPatch('-oldValue\n+newValue', 'update');
  assert.equal(headerless.ok, true);
  assert.equal(headerless.linesById.get('L1')?.kind, 'del');
  assert.equal(headerless.linesById.get('L1')?.oldLine, undefined);
  assert.equal(headerless.linesById.get('L2')?.kind, 'add');
  assert.equal(headerless.linesById.get('L2')?.newLine, undefined);

  // Reject binary, rename, mode change, multi-file smuggling, malformed lines and empty diffs.
  for (const bad of [
    '',
    '   ',
    'Binary files a/img.png and b/img.png differ',
    'GIT binary patch\nliteral 4\n',
    'rename from a.ts\nrename to b.ts\n@@ -1 +1 @@\n-a\n+b',
    'new file mode 120000\n@@ -0,0 +1 @@\n+target',
    'diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/b.ts b/b.ts\n@@ -1 +1 @@\n-c\n+d',
    '@@ -1 +1 @@\n-ok\n+bad\0null',
    '@@ -1 +1 @@\n unexpected-without-prefix\nnot-a-diff-line',
    '@@ -1 +1 @@\n only context line',
  ]) {
    const res = parseCodexPatch(bad, 'update');
    assert.equal(res.ok, false, `Expected diff to be rejected: ${JSON.stringify(bad)}`);
    assert.equal(res.reasonCode, 'unsupported_patch');
  }

  // Secret scanning checks context, additions AND deletions.
  for (const secretDiff of [
    '@@ -1 +1 @@ const token = "abcdefgh";\n-a\n+b',
    '@@ const token = "abcdefgh";\n-a\n+b',
    '@@ -1,2 +1,2 @@\n const token = "sk-ant-secretvalue123456";\n-a\n+b',
    '@@ -1,2 +1,2 @@\n-const apiKey = "ghp_abcdefghijklmnopqrstuvwxyz123456";\n+const apiKey = env.KEY;',
    '@@ -1,2 +1,2 @@\n-const x = 1;\n+const x = "AKIAIOSFODNN7EXAMPLE";',
    '@@ -1 +1 @@\n-a\n+-----BEGIN RSA PRIVATE KEY-----',
  ]) {
    const res = parseCodexPatch(secretDiff, 'update');
    assert.equal(res.ok, false);
    assert.equal(res.reasonCode, 'secret_detected');
  }
});

test('source files keep code expressions reviewable while literals, pasted values and config files still stop the review', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-review-secrets-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const freeze = (file: string, body: string) => {
    const collector = new ReviewEvidenceCollector('chat', 'turn', dir);
    collector.record('item', [{ path: file, kind: 'add', diff: body }]);
    return collector.freeze();
  };
  const code = [
    'interface Session { token: string; }',
    'const apiKey = options.getApiKey?.(chat.cwd) ?? null;',
    'const token = Symbol();',
    "const secret = crypto.randomBytes(24).toString('hex');",
    'const password = process.env.DB_PASSWORD;',
    'console.log(`${base}/auth?token=${config.token}`);',
    'const secret = /^[a-f0-9]{64}$/;',
    'connect(host, password=password)',
  ];
  assert.equal(freeze('src/auth.ts', code.join('\n')).ok, true);
  for (const line of code) {
    // The redaction rule matches every one of these lines. Config, shell and prose keep that strict check.
    assert.ok(maskSecrets(line).count > 0, line);
    assert.equal(containsSecret(line), true, line);
    assert.equal(containsSecret(line, true), false, line);
    for (const file of ['deploy/config.yml', 'scripts/run.sh', 'README.md']) {
      const blocked = freeze(file, line);
      assert.ok(!blocked.ok, file + ': ' + line);
      assert.equal(blocked.reasonCode, 'secret_detected');
    }
  }
  assert.equal(parseCodexPatch('@@ -1 +1 @@\n token: string;\n-a\n+b', 'update').ok, false);
  assert.equal(parseCodexPatch('@@ -1 +1 @@\n token: string;\n-a\n+b', 'update', true).ok, true);

  for (const leak of [
    'const token = "abcdefgh";',
    "const config = { token: 'tok-interrupted' };",
    '// password = hunter2',
    'const url = "https://example.test/login?password=secretword&user=bob";',
    'const dsn = "Server=db;Password=secretword;";',
    'const token = `abc123def456`;',
    'const token = abc-123-def;',
    'const key = "ghp_abcdefghijklmnopqrstuvwxyz123456";',
    '-----BEGIN RSA PRIVATE KEY-----',
  ]) {
    const blocked = freeze('src/auth.ts', leak);
    assert.ok(!blocked.ok, leak);
    assert.equal(blocked.reasonCode, 'secret_detected');
    // A comparison can cover 128 files, so the reason names the one to fix.
    assert.match(blocked.reason, /\(src\/auth\.ts\)\.$/);
  }
});

test('ReviewEvidenceCollector deduplicates items, preserves repeated-file patch order, anchors revisions, and enforces limits without silent truncation', () => {
  const cwd = process.cwd();
  const collector = new ReviewEvidenceCollector('chat-1', 'turn-1', cwd);

  // First edit to src/upload.ts
  collector.record('item-1', [{
    path: path.join(cwd, 'src/upload.ts'),
    kind: 'update',
    diff: '@@ -10,2 +10,3 @@\n try {\n-  upload();\n+  upload();\n+  retry();\n }',
  }]);
  // Duplicate completion event for item-1 must be ignored.
  collector.record('item-1', [{
    path: path.join(cwd, 'src/upload.ts'),
    kind: 'update',
    diff: '@@ -10,2 +10,3 @@\n try {\n-  upload();\n+  upload();\n+  retry();\n }',
  }]);
  // Second distinct edit to the same file preserves ordinal order and distinct patchId.
  collector.record('item-2', [{
    path: 'src/upload.ts',
    kind: 'update',
    diff: '@@ -11,3 +11,3 @@\n   upload();\n-  retry();\n+  retryAll();\n }',
  }]);

  const res = collector.freeze();
  assert.equal(res.ok, true);
  assert.equal(res.evidence.fileCount, 1);
  assert.equal(res.evidence.patchCount, 2);
  assert.equal(res.evidence.patches[0]!.patchId, 'p1');
  assert.equal(res.evidence.patches[0]!.ordinal, 1);
  assert.equal(res.evidence.patches[1]!.patchId, 'p2');
  assert.equal(res.evidence.patches[1]!.ordinal, 2);

  const a1 = res.evidence.resolveAnchor('p1', 'L4');
  assert.ok(a1);
  assert.equal(a1.path, 'src/upload.ts');
  assert.equal(a1.patchOrdinal, 1);
  assert.equal(a1.lineNumber, 12);
  assert.match(a1.excerpt, /\+  retry\(\);/);

  const a2 = res.evidence.resolveAnchor('p2', 'L3');
  assert.ok(a2);
  assert.equal(a2.patchOrdinal, 2);
  assert.equal(a2.lineNumber, 12);
  assert.match(a2.excerpt, /\+  retryAll\(\);/);

  assert.equal(res.evidence.resolveAnchor('p99', 'L1'), null);
  assert.equal(res.evidence.resolveAnchor('p1', 'L999'), null);

  // Enforce 20-file limit and discard buffer on overflow.
  const tooManyFiles = new ReviewEvidenceCollector('chat-1', 'turn-files', cwd);
  for (let i = 1; i <= REVIEW_MAX_FILES + 1; i += 1) {
    tooManyFiles.record(`item-${i}`, [{
      path: `src/file-${i}.ts`,
      kind: 'add',
      diff: `@@ -0,0 +1 @@\n+export const n = ${i};`,
    }]);
  }
  assert.equal(tooManyFiles.isRejected, true);
  assert.equal(tooManyFiles.patchCount, 0);
  const filesRes = tooManyFiles.freeze();
  assert.equal(filesRes.ok, false);
  assert.equal(filesRes.reasonCode, 'limit_files');

  // Enforce 64 KiB byte limit and discard buffer without silent truncation.
  const tooLarge = new ReviewEvidenceCollector('chat-1', 'turn-bytes', cwd);
  const bigLine = 'x'.repeat(20_000);
  for (let i = 1; i <= 5; i += 1) {
    tooLarge.record(`big-${i}`, [{
      path: `src/big-${i}.ts`,
      kind: 'add',
      diff: `@@ -0,0 +1 @@\n+${bigLine}`,
    }]);
  }
  assert.equal(tooLarge.isRejected, true);
  assert.equal(tooLarge.patchCount, 0);
  const bytesRes = tooLarge.freeze();
  assert.equal(bytesRes.ok, false);
  assert.equal(bytesRes.reasonCode, 'limit_bytes');
  assert.ok(REVIEW_MAX_BYTES === 64 * 1024);

  // Move is rejected and discards buffer.
  const moved = new ReviewEvidenceCollector('chat-1', 'turn-move', cwd);
  moved.record('m1', [{ path: 'src/a.ts', moveTo: 'src/b.ts', kind: 'update', diff: '-a\n+b' }]);
  const movedRes = moved.freeze();
  assert.equal(movedRes.ok, false);
  assert.equal(movedRes.reasonCode, 'unsupported_patch');
});

test('Phase 1 exit test: replays approved, auto-applied, blocked, duplicate and repeated edits without leaking dirty files or earlier turns', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-phase1-')));
  // Preexisting unrelated dirty file in the workspace must never enter the review payload.
  fs.writeFileSync(path.join(dir, 'dirty-unrelated.ts'), 'export const dirty = "should-never-appear";\n');

  const db = openDb(':memory:');
  const captured: { turnId: string; result: ReviewEvidenceResult }[] = [];
  let optIn = false;

  const rpcs: ReturnType<typeof codexProtocol>[] = [];
  const provider: ChatProvider = (chat, _resume, text, emit) => {
    const sent: any[] = [];
    const rpc = codexProtocol(chat, text, msg => sent.push(msg), emit);
    rpcs.push(rpc);
    rpc.start();
    rpc.receive({ id: 'init', result: {} });
    rpc.receive({ id: 'account', result: { account: { type: 'chatgpt' } } });
    rpc.receive({ id: 'config', result: { config: { mcp_servers: {} } } });
    rpc.receive({
      id: 'thread',
      result: {
        thread: { id: chat.sessionId ?? '11111111-1111-4111-8111-111111111111' },
        cwd: chat.cwd,
        sandbox: chat.permission === 'full' ? { type: 'dangerFullAccess' } : { type: 'readOnly', networkAccess: false },
        approvalPolicy: chat.permission === 'full' ? 'never' : 'on-request',
        approvalsReviewer: chat.permission === 'auto' ? 'auto_review' : 'user',
        modelProvider: 'openai',
      },
    });
    rpc.receive({ id: 'turn', result: { turn: { id: 'codex-turn-' + rpcs.length } } });
    return { interrupt: rpc.interrupt, close() {} };
  };

  const service = new ChatService(db, { codex: provider }, () => {}, undefined, undefined, undefined, undefined, undefined, {
    prepareTurn(launch) {
      return optIn && launch.isLocalDirectSend ? { enabled: true } : null;
    },
    beforePublishSuccess(_chat, turnId, result) {
      captured.push({ turnId, result });
      return undefined;
    },
  });
  t.after(() => {
    service.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const notify = (rpcIndex: number, method: string, extra: object) => {
    rpcs[rpcIndex]!.receive({
      method,
      params: { threadId: '11111111-1111-4111-8111-111111111111', turnId: 'codex-turn-' + (rpcIndex + 1), ...extra },
    });
  };
  const requestApproval = (rpcIndex: number, id: number, itemId: string) => {
    rpcs[rpcIndex]!.receive({
      id,
      method: 'item/fileChange/requestApproval',
      params: { threadId: '11111111-1111-4111-8111-111111111111', turnId: 'codex-turn-' + (rpcIndex + 1), itemId },
    });
  };

  // Turn 1: review disabled -> edit occurs, zero review evidence captured.
  optIn = false;
  const turn1Id = randomUUID();
  const chat = service.command({
    action: 'create',
    agent: 'codex',
    cwd: dir,
    model: 'gpt-5.4',
    permission: 'accept-edits',
    text: 'first turn edit',
    turnId: turn1Id,
  });
  const earlierPatch = [{ path: path.join(dir, 'src/earlier.ts'), kind: { type: 'add', move_path: null }, diff: '@@ -0,0 +1 @@\n+export const fromEarlierTurn = true;' }];
  notify(0, 'item/started', { item: { id: 'early-item', type: 'fileChange', changes: earlierPatch } });
  requestApproval(0, 1, 'early-item');
  notify(0, 'item/completed', { item: { id: 'early-item', type: 'fileChange', status: 'completed' } });
  notify(0, 'turn/completed', { turn: { id: 'codex-turn-1', status: 'completed' } });
  assert.equal(captured.length, 0);

  // Turn 2: review enabled -> approved edit, blocked edit, duplicate completion, repeated edit to same file.
  optIn = true;
  const turn2Id = randomUUID();
  service.command({
    action: 'send',
    id: chat.id,
    previous: turn1Id,
    permission: 'supervised',
    text: 'second turn edits',
    turnId: turn2Id,
  });
  const patch1 = [{ path: path.join(dir, 'src/upload.ts'), kind: { type: 'update', move_path: null }, diff: '@@ -40,2 +40,3 @@\n } catch (err) {\n-  log(err);\n+  log(err);\n+  retry();\n }' }];
  const blockedPatch = [{ path: path.join(dir, 'src/blocked.ts'), kind: { type: 'update', move_path: null }, diff: '-a\n+blockedChange' }];
  const patch2 = [{ path: path.join(dir, 'src/upload.ts'), kind: { type: 'update', move_path: null }, diff: '@@ -41,3 +41,3 @@\n   log(err);\n-  retry();\n+  retryOnAnyError();\n }' }];

  // 1) Approved edit
  notify(1, 'item/started', { item: { id: 'item-approved', type: 'fileChange', changes: patch1 } });
  requestApproval(1, 2, 'item-approved');
  const req1 = service.pending(chat.id)!;
  service.command({ action: 'decide', id: chat.id, turnId: turn2Id, requestId: req1.id, allow: true });
  notify(1, 'item/completed', { item: { id: 'item-approved', type: 'fileChange', status: 'completed' } });
  // Duplicate completion for the same itemId must not create a second patch.
  notify(1, 'item/completed', { item: { id: 'item-approved', type: 'fileChange', status: 'completed' } });

  // 2) Blocked edit must not enter payload
  notify(1, 'item/started', { item: { id: 'item-blocked', type: 'fileChange', changes: blockedPatch } });
  requestApproval(1, 3, 'item-blocked');
  const req2 = service.pending(chat.id)!;
  service.command({ action: 'decide', id: chat.id, turnId: turn2Id, requestId: req2.id, allow: false });
  notify(1, 'item/completed', { item: { id: 'item-blocked', type: 'fileChange', status: 'declined' } });

  // 3) Repeated edit to same file
  notify(1, 'item/started', { item: { id: 'item-repeat', type: 'fileChange', changes: patch2 } });
  requestApproval(1, 4, 'item-repeat');
  const req3 = service.pending(chat.id)!;
  service.command({ action: 'decide', id: chat.id, turnId: turn2Id, requestId: req3.id, allow: true });
  notify(1, 'item/completed', { item: { id: 'item-repeat', type: 'fileChange', status: 'completed' } });

  notify(1, 'turn/completed', { turn: { id: 'codex-turn-2', status: 'completed' } });

  assert.equal(captured.length, 1);
  const res2 = captured[0]!.result;
  assert.equal(res2.ok, true);
  assert.equal(res2.evidence.fileCount, 1);
  assert.equal(res2.evidence.patchCount, 2);
  assert.doesNotMatch(res2.evidence.serialized, /dirty-unrelated|fromEarlierTurn|blockedChange/);
  assert.match(res2.evidence.serialized, /src\/upload\.ts/);
  assert.match(res2.evidence.serialized, /retryOnAnyError/);

  // Turn 3: auto-applied edit (accept-edits + full) enters payload cleanly without earlier turns.
  const turn3Id = randomUUID();
  service.command({
    action: 'send',
    id: chat.id,
    previous: turn2Id,
    permission: 'full',
    confirmFull: true,
    text: 'third turn auto edit',
    turnId: turn3Id,
  });
  const autoPatch = [{ path: path.join(dir, 'src/retry.test.ts'), kind: { type: 'add', move_path: null }, diff: 'test("retry", () => {});\n// ok\n' }];
  notify(2, 'item/started', { item: { id: 'item-auto', type: 'fileChange', changes: autoPatch } });
  notify(2, 'item/completed', { item: { id: 'item-auto', type: 'fileChange', status: 'completed', changes: autoPatch } });
  notify(2, 'turn/completed', { turn: { id: 'codex-turn-3', status: 'completed' } });

  assert.equal(captured.length, 2);
  const res3 = captured[1]!.result;
  assert.equal(res3.ok, true);
  assert.equal(res3.evidence.fileCount, 1);
  assert.equal(res3.evidence.patchCount, 1);
  assert.match(res3.evidence.serialized, /src\/retry\.test\.ts/);
  assert.doesNotMatch(res3.evidence.serialized, /src\/upload\.ts|dirty-unrelated|fromEarlierTurn/);
});
