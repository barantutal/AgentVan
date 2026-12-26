import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  CHAT_BYTE_LIMIT,
  CHAT_TEXT_LIMIT,
  CHAT_UPLOAD_COMBINED_LIMIT,
  CHAT_UPLOAD_FILE_LIMIT,
  type ChatUploadResponse,
} from '@agentvan/shared';
import { openDb } from '../db.ts';
import { buildServer, type ServerDeps } from '../server.ts';
import { prepareAttachments } from './attachments.ts';
import { ReplyImageService } from './replyImages.ts';
import { ChatError, ChatService, type ChatProvider } from './service.ts';
import { ChatUploads, UploadError } from './uploads.ts';

test('upgrades main and early upload databases while preserving receipts and session history', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-upload-upgrade-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const version of [21, 25]) {
    const file = path.join(dir, version + '.db');
    const db = openDb(file);
    db.exec(`INSERT INTO chats VALUES ('chat', '{"sessionId":"old"}');
      INSERT INTO chat_turns VALUES ('turn', 'chat', '{}');`);
    if (version === 21) {
      db.exec(`DROP TRIGGER remember_chat_session;
        DROP TABLE chat_previous_sessions;
        ALTER TABLE sessions DROP COLUMN repo_root;
        ALTER TABLE chat_defaults DROP COLUMN tool_profile;
        DROP TABLE chat_reviews;
        DROP TABLE chat_review_preferences;
        DROP TABLE reply_images;
        DROP TABLE reply_image_blobs;
        INSERT INTO chat_upload_receipts VALUES ('turn', 'digest');`);
    } else {
      db.exec('DROP TABLE chat_upload_receipts');
    }
    db.pragma('user_version = ' + version);
    db.close();

    const upgraded = openDb(file);
    try {
      if (version === 25) upgraded.exec("INSERT INTO chat_upload_receipts VALUES ('turn', 'digest')");
      assert.equal(upgraded.prepare('SELECT digest FROM chat_upload_receipts').pluck().get(), 'digest');
      upgraded.exec(`UPDATE chats SET summary = '{"sessionId":"new"}'`);
      assert.equal(upgraded.prepare('SELECT session_id FROM chat_previous_sessions').pluck().get(), 'old');
      assert.equal(upgraded.prepare('SELECT COUNT(*) FROM reply_images').pluck().get(), 0);
      assert.equal(upgraded.prepare('SELECT COUNT(*) FROM chat_reviews').pluck().get(), 0);
    } finally {
      upgraded.close();
    }
  }
});

test('isolates uploads from overlapping projects in either launch order', async t => {
  const { home, project, uploadsRoot, service } = makeFixture(t);
  const stage = (cwd: string) => service.stageUpload({
    action: 'create', cwd, name: 'private.txt', bytes: Buffer.from('private'), turnId: randomUUID(),
  });
  const launch = () => service.command({ action: 'create', cwd: home, model: '', text: 'hello', turnId: randomUUID() });
  const alias = path.join(project, 'alias');
  fs.symlinkSync(home, alias, 'dir');
  for (const cwd of [home, alias, uploadsRoot]) assert.throws(() => stage(cwd), /overlaps/);
  assert.deepEqual(fs.readdirSync(uploadsRoot), []);
  const chat = launch();
  assert.throws(() => stage(project), /overlaps/);
  await Promise.resolve();
  assert.throws(() => service.stageUpload({ action: 'send', chatId: chat.id, turnId: randomUUID(),
    name: 'private.txt', bytes: Buffer.from('private') }), /overlaps/);
  const ref = stage(project);
  assert.throws(launch, /overlaps/);
  service.cancelUpload(ref.id);
  launch();
});

test('failed turn directory creation cleans every consumed staging directory', t => {
  const { uploads, project, uploadsRoot } = makeFixture(t);
  const turnId = randomUUID();
  const target = { action: 'create', cwd: project } as const;
  const ids = ['one.txt', 'two.txt'].map(name =>
    uploads.stage({ name, bytes: Buffer.from('private'), turnId, target }).id);
  const fail = t.mock.method(fs, 'mkdtempSync', () => { throw new Error('disk full'); });
  try {
    assert.throws(() => uploads.claim({ ids, turnId, target, inlineBytes: 0, inlineCount: 0 }), /Could not prepare/);
  } finally {
    fail.mock.restore();
  }
  assert.equal(uploads.hasCopies, false);
  assert.deepEqual(fs.readdirSync(uploadsRoot), []);
});

const REPORT_BYTES = 1_850_534;

function syntheticReport(targetBytes = REPORT_BYTES): Buffer {
  const header = 'id,region,amount,note\n';
  const row = '0001,north,42.50,synthetic-report-entry-utf8-üöç\n';
  const rowBytes = Buffer.byteLength(row, 'utf8');
  const headerBytes = Buffer.byteLength(header, 'utf8');
  const repeats = Math.floor((targetBytes - headerBytes) / rowBytes);
  const body = header + row.repeat(repeats);
  const remaining = targetBytes - Buffer.byteLength(body, 'utf8');
  const buf = Buffer.from(body + 'x'.repeat(remaining), 'utf8');
  assert.equal(buf.length, targetBytes);
  return buf;
}

function makeFixture(t: TestContext, opts?: { ttlMs?: number; maxConcurrent?: number; maxPendingFiles?: number; maxPendingBytes?: number }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-uploads-test-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-uploads-proj-'));
  let nowMs = 1_700_000_000_000;
  const uploadsRoot = path.join(home, 'chat-uploads');
  const uploads = new ChatUploads(uploadsRoot, { ...opts, now: () => nowMs });
  const db = openDb(':memory:');
  const noopProvider: ChatProvider = (_chat, _resume, _text, emit) => {
    queueMicrotask(() => emit({ type: 'end' }));
    return { interrupt() {}, close() {} };
  };
  const service = new ChatService(
    db,
    { 'claude-code': noopProvider, codex: noopProvider, antigravity: noopProvider },
    () => {},
    undefined,
    path.join(home, 'answer-images'),
    undefined,
    undefined,
    uploads,
  );
  t.after(() => {
    service.close();
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  });
  return {
    home,
    project: fs.realpathSync(project),
    uploadsRoot,
    uploads,
    service,
    advance: (ms: number) => { nowMs += ms; },
  };
}

test('stages and atomically claims a 1,850,534-byte UTF-8 report with private permissions and separate display name', t => {
  const { uploadsRoot, uploads, project } = makeFixture(t);
  const bytes = syntheticReport(REPORT_BYTES);
  const expectedDigest = createHash('sha256').update(bytes).digest('hex');
  const turnId = randomUUID();
  const displayName = 'Q4 Synthetic Report — Özet.csv';

  const staged = uploads.stage({
    name: displayName,
    bytes,
    turnId,
    target: { action: 'create', cwd: project },
  });

  assert.equal(staged.file.name, displayName);
  assert.equal(staged.file.mime, 'text/csv');
  assert.equal(staged.file.bytes, REPORT_BYTES);
  assert.equal(staged.file.digest, expectedDigest);
  assert.ok(!JSON.stringify(staged).includes(uploadsRoot), 'opaque response must not leak disk paths');
  assert.ok(!staged.id.includes(displayName));

  const stagedDirs = fs.readdirSync(uploadsRoot);
  assert.equal(stagedDirs.length, 1);
  assert.match(stagedDirs[0]!, /^staged-/);
  const stagedDir = path.join(uploadsRoot, stagedDirs[0]!);
  assert.equal(fs.statSync(stagedDir).mode & 0o777, 0o700);
  const stagedFiles = fs.readdirSync(stagedDir);
  assert.equal(stagedFiles.length, 1);
  assert.ok(!stagedFiles[0]!.includes('Synthetic'), 'disk filename must be generated');
  assert.ok(stagedFiles[0]!.endsWith('.csv'));
  assert.equal(fs.statSync(path.join(stagedDir, stagedFiles[0]!)).mode & 0o777, 0o600);

  const claimed = uploads.claim({
    ids: [staged.id],
    target: { action: 'create', cwd: project },
    turnId,
    inlineCount: 0,
    inlineBytes: 0,
  });

  assert.equal(fs.existsSync(stagedDir), false, 'staged directory removed after move to turn dir');
  assert.match(path.basename(claimed.dir), /^turn-/);
  assert.equal(fs.statSync(claimed.dir).mode & 0o777, 0o700);
  assert.equal(claimed.files.length, 1);
  assert.equal(claimed.files[0]!.name, displayName);
  assert.equal(claimed.files[0]!.info.digest, expectedDigest);
  assert.equal(fs.statSync(claimed.files[0]!.path).mode & 0o777, 0o600);
  assert.ok(fs.readFileSync(claimed.files[0]!.path).equals(bytes));
  assert.equal(claimed.owns(claimed.files[0]!.path), true);
  assert.equal(claimed.display(`Read ${claimed.files[0]!.path}`), `Read [attached file: ${displayName}]`);

  // Replay must fail once claimed.
  assert.throws(() => uploads.claim({
    ids: [staged.id],
    target: { action: 'create', cwd: project },
    turnId,
    inlineCount: 0,
    inlineBytes: 0,
  }), UploadError);

  claimed.release();
  assert.equal(fs.existsSync(claimed.dir), false);
  assert.equal(claimed.owns(claimed.files[0]!.path), false);
});

test('enforces exact 20 MiB limits, one byte over, mixed attachments, and legacy inline limits', t => {
  const { uploads, project } = makeFixture(t, { maxPendingBytes: 100 * 1024 * 1024 });

  // Exact 20 MiB single file succeeds.
  const exactTurn = randomUUID();
  const exact20MiB = Buffer.alloc(CHAT_UPLOAD_FILE_LIMIT, 0x61); // 'a'
  const exactRes = uploads.stage({
    name: 'exact.txt',
    bytes: exact20MiB,
    turnId: exactTurn,
    target: { action: 'create', cwd: project },
  });
  assert.equal(exactRes.file.bytes, CHAT_UPLOAD_FILE_LIMIT);
  const exactClaim = uploads.claim({
    ids: [exactRes.id],
    target: { action: 'create', cwd: project },
    turnId: exactTurn,
    inlineCount: 0,
    inlineBytes: 0,
  });
  exactClaim.release();

  // One byte over 20 MiB fails.
  const over20MiB = Buffer.alloc(CHAT_UPLOAD_FILE_LIMIT + 1, 0x61);
  assert.throws(() => uploads.stage({
    name: 'over.txt',
    bytes: over20MiB,
    turnId: randomUUID(),
    target: { action: 'create', cwd: project },
  }), (err: unknown) => err instanceof UploadError && err.status === 413);

  // Mixed attachments: 2 inline images (total 4 MiB) + 2 uploaded texts (total 16 MiB) = exact 20 MiB & 4 files.
  const mixTurn = randomUUID();
  const halfUpload = Buffer.alloc(8 * 1024 * 1024, 0x62);
  const u1 = uploads.stage({ name: 'a.log', bytes: halfUpload, turnId: mixTurn, target: { action: 'create', cwd: project } });
  const u2 = uploads.stage({ name: 'b.log', bytes: halfUpload, turnId: mixTurn, target: { action: 'create', cwd: project } });

  // 1 byte over combined ceiling with inline bytes fails without consuming refs.
  assert.throws(() => uploads.claim({
    ids: [u1.id, u2.id],
    target: { action: 'create', cwd: project },
    turnId: mixTurn,
    inlineCount: 2,
    inlineBytes: CHAT_BYTE_LIMIT + 1,
  }), (err: unknown) => err instanceof UploadError && err.status === 413);

  // 5 files combined (3 inline + 2 uploaded) fails without consuming refs.
  assert.throws(() => uploads.claim({
    ids: [u1.id, u2.id],
    target: { action: 'create', cwd: project },
    turnId: mixTurn,
    inlineCount: 3,
    inlineBytes: 1024,
  }), (err: unknown) => err instanceof UploadError && err.status === 400);

  // Exact 4 files and exact 20 MiB combined succeeds.
  const mixClaim = uploads.claim({
    ids: [u1.id, u2.id],
    target: { action: 'create', cwd: project },
    turnId: mixTurn,
    inlineCount: 2,
    inlineBytes: CHAT_UPLOAD_COMBINED_LIMIT - 2 * halfUpload.length,
  });
  assert.equal(mixClaim.files.length, 2);
  mixClaim.release();

  // Legacy inline limits remain unchanged: 128 KiB text passes, 128 KiB + 1 fails.
  const okInline = Buffer.alloc(CHAT_TEXT_LIMIT, 0x63).toString('base64');
  assert.equal(prepareAttachments([{ name: 'ok.txt', data: okInline }]).info[0]!.bytes, CHAT_TEXT_LIMIT);
  const overInline = Buffer.alloc(CHAT_TEXT_LIMIT + 1, 0x63).toString('base64');
  assert.throws(() => prepareAttachments([{ name: 'over.txt', data: overInline }]), /128 KiB/);
});

test('rejects invalid UTF-8, binary payloads and bad filenames without leaving files on disk', t => {
  const { uploadsRoot, uploads, project } = makeFixture(t);
  const turnId = randomUUID();
  const target = { action: 'create', cwd: project } as const;

  const badPayloads = [
    Buffer.alloc(0),
    Buffer.from([0xff, 0xfe, 0x61]), // invalid UTF-8
    Buffer.from([0xe2, 0x82]), // truncated 3-byte UTF-8 sequence
    Buffer.from([0x61, 0x00, 0x62]), // NUL byte
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), // PNG header
    Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]), // ZIP/XLSX header
  ];
  for (const bytes of badPayloads) {
    assert.throws(() => uploads.stage({ name: 'bad.txt', bytes, turnId, target }), UploadError);
  }

  for (const name of ['', '  ', '.', '..', '../secret.txt', 'a/b.txt', 'a\\b.txt', 'bad\x00.txt', 'a'.repeat(256)]) {
    assert.throws(() => uploads.stage({ name, bytes: Buffer.from('hello'), turnId, target }), UploadError);
  }

  assert.equal(fs.existsSync(uploadsRoot), false, 'no storage directory created for rejected uploads');
});

test('supports duplicate display names in the same turn and enforces target binding, expiry, cancellation and recovery', t => {
  const { uploadsRoot, uploads, project, advance } = makeFixture(t, { ttlMs: 10_000 });
  const turnId = randomUUID();
  const target = { action: 'send', chatId: randomUUID() } as const;

  const first = uploads.stage({ name: 'report.txt', bytes: Buffer.from('first copy\n'), turnId, target });
  const second = uploads.stage({ name: 'report.txt', bytes: Buffer.from('second copy\n'), turnId, target });
  assert.notEqual(first.id, second.id);

  // Wrong turnId, wrong chatId, wrong action, duplicate ref ID all fail.
  assert.throws(() => uploads.claim({ ids: [first.id], target, turnId: randomUUID(), inlineCount: 0, inlineBytes: 0 }), UploadError);
  assert.throws(() => uploads.claim({ ids: [first.id], target: { action: 'send', chatId: randomUUID() }, turnId, inlineCount: 0, inlineBytes: 0 }), UploadError);
  assert.throws(() => uploads.claim({ ids: [first.id], target: { action: 'create', cwd: project }, turnId, inlineCount: 0, inlineBytes: 0 }), UploadError);
  assert.throws(() => uploads.claim({ ids: [first.id, first.id], target, turnId, inlineCount: 0, inlineBytes: 0 }), UploadError);

  const claimed = uploads.claim({ ids: [first.id, second.id], target, turnId, inlineCount: 0, inlineBytes: 0 });
  assert.equal(claimed.files.length, 2);
  assert.deepEqual(claimed.files.map(f => f.name), ['report.txt', 'report.txt']);
  assert.notEqual(claimed.files[0]!.path, claimed.files[1]!.path);
  assert.equal(fs.readFileSync(claimed.files[0]!.path, 'utf8'), 'first copy\n');
  assert.equal(fs.readFileSync(claimed.files[1]!.path, 'utf8'), 'second copy\n');
  claimed.release();

  // Cancellation removes file immediately.
  const cancelled = uploads.stage({ name: 'cancel.txt', bytes: Buffer.from('bye'), turnId: randomUUID(), target });
  assert.equal(uploads.cancel(cancelled.id), true);
  assert.equal(uploads.cancel(cancelled.id), false);
  assert.equal(fs.readdirSync(uploadsRoot).length, 0);

  // Expiry removes file on sweep / claim.
  const expiringTurn = randomUUID();
  const expiring = uploads.stage({ name: 'expire.txt', bytes: Buffer.from('soon'), turnId: expiringTurn, target });
  assert.equal(fs.readdirSync(uploadsRoot).length, 1);
  advance(10_001);
  assert.throws(() => uploads.claim({ ids: [expiring.id], target, turnId: expiringTurn, inlineCount: 0, inlineBytes: 0 }), UploadError);
  assert.equal(fs.readdirSync(uploadsRoot).length, 0);

  // Crash recovery wipes abandoned staged-* and turn-* dirs without following symlinks outside.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-keep-'));
  const outsideFile = path.join(outside, 'precious.txt');
  fs.writeFileSync(outsideFile, 'keep me');
  const abandoned = path.join(uploadsRoot, 'turn-abandoned1');
  fs.mkdirSync(abandoned, { mode: 0o700 });
  fs.symlinkSync(outside, path.join(abandoned, 'escape-link'));
  const strayFile = path.join(uploadsRoot, 'unrelated.txt');
  fs.writeFileSync(strayFile, 'ignore');

  uploads.recover();
  assert.equal(fs.existsSync(abandoned), false);
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'keep me', 'recovery must never follow symlinks outside');
  assert.equal(fs.existsSync(strayFile), true, 'recovery only removes owned staged-*/turn-* directories');
  fs.rmSync(outside, { recursive: true, force: true });
});

test('HTTP uploads enforce auth, Host/Origin and limits, then support local Claude sends and retries', async t => {
  const { home, project, service, uploadsRoot } = makeFixture(t, { maxConcurrent: 1, maxPendingFiles: 2 });
  const host = '127.0.0.1:4777';
  const origin = 'http://' + host;
  const config = { allowedOrigins: [origin], token: 'secret-token', webDist: home, home: '' };
  const app = await buildServer({ config, chats: service } as unknown as ServerDeps);
  t.after(async () => { await app.close(); });

  const turnId = randomUUID();
  const baseUrl = `/api/chat-uploads?action=create&cwd=${encodeURIComponent(project)}&turnId=${turnId}&name=${encodeURIComponent('report.csv')}`;
  const validHeaders = {
    host,
    origin,
    cookie: 'agentvan_token=secret-token',
    'content-type': 'application/octet-stream',
  };

  // Auth, Host, Origin, and Content-Type checks.
  assert.equal((await app.inject({ method: 'POST', url: baseUrl, headers: { ...validHeaders, cookie: '' }, payload: Buffer.from('a') })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: baseUrl, headers: { ...validHeaders, origin: 'https://evil.example' }, payload: Buffer.from('a') })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: baseUrl, headers: { host, cookie: validHeaders.cookie, 'content-type': validHeaders['content-type'] }, payload: Buffer.from('a') })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: baseUrl, headers: { ...validHeaders, host: 'evil.example:4777' }, payload: Buffer.from('a') })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: baseUrl, headers: { ...validHeaders, 'content-type': 'application/json' }, payload: '{}' })).statusCode, 415);

  // Upload 1,850,534-byte synthetic report over HTTP.
  const report = syntheticReport(REPORT_BYTES);
  const res = await app.inject({ method: 'POST', url: baseUrl, headers: validHeaders, payload: report });
  assert.equal(res.statusCode, 200);
  const uploaded = res.json() as ChatUploadResponse;
  assert.equal(uploaded.file.name, 'report.csv');
  assert.equal(uploaded.file.bytes, REPORT_BYTES);
  assert.equal(res.headers['cache-control'], 'no-store');

  // 20 MiB + 1 byte rejected with 413 by route bodyLimit.
  const over = await app.inject({
    method: 'POST',
    url: `/api/chat-uploads?action=create&cwd=${encodeURIComponent(project)}&turnId=${randomUUID()}&name=big.txt`,
    headers: validHeaders,
    payload: Buffer.alloc(CHAT_UPLOAD_FILE_LIMIT + 1, 0x61),
  });
  assert.equal(over.statusCode, 413);

  // Global JSON bodyLimit stays at 8 MiB on /api/chats.
  const bigJson = await app.inject({
    method: 'POST',
    url: '/api/chats',
    headers: { host, origin, cookie: validHeaders.cookie, 'content-type': 'application/json' },
    payload: '{"x":"' + 'a'.repeat(8 * 1024 * 1024 + 100) + '"}',
  });
  assert.equal(bigJson.statusCode, 413);

  // Non-Claude chat cannot accept uploads.
  const codexChat = service.command({ action: 'create', agent: 'codex', cwd: project, model: '', text: 'hi', turnId: randomUUID() });
  const codexRes = await app.inject({
    method: 'POST',
    url: `/api/chat-uploads?action=send&chatId=${codexChat.id}&turnId=${randomUUID()}&name=a.txt`,
    headers: validHeaders,
    payload: Buffer.from('hello'),
  });
  assert.equal(codexRes.statusCode, 400);

  // Concurrency limit returns 429 while another upload slot is held.
  const releaseSlot = service.beginUpload();
  try {
    const busy = await app.inject({
      method: 'POST',
      url: `/api/chat-uploads?action=create&cwd=${encodeURIComponent(project)}&turnId=${randomUUID()}&name=busy.txt`,
      headers: validHeaders,
      payload: Buffer.from('hello'),
    });
    assert.equal(busy.statusCode, 429);
  } finally {
    releaseSlot();
  }

  // Pending cap (maxPendingFiles = 2) enforced.
  const second = await app.inject({
    method: 'POST',
    url: `/api/chat-uploads?action=create&cwd=${encodeURIComponent(project)}&turnId=${randomUUID()}&name=two.txt`,
    headers: validHeaders,
    payload: Buffer.from('two'),
  });
  assert.equal(second.statusCode, 200);
  const third = await app.inject({
    method: 'POST',
    url: `/api/chat-uploads?action=create&cwd=${encodeURIComponent(project)}&turnId=${randomUUID()}&name=three.txt`,
    headers: validHeaders,
    payload: Buffer.from('three'),
  });
  assert.equal(third.statusCode, 429);

  // Submit the staged reference through the same HTTP endpoint as the composer.
  const send = () => app.inject({
    method: 'POST',
    url: '/api/chats',
    headers: { host, origin, cookie: validHeaders.cookie, 'content-type': 'application/json' },
    payload: {
      action: 'create', agent: 'claude-code', cwd: project, model: '', text: 'analyze',
      turnId, uploads: [uploaded.id],
    },
  });
  const created = await send();
  assert.equal(created.statusCode, 200);
  assert.equal(created.json().agent, 'claude-code');
  assert.equal(fs.readdirSync(uploadsRoot).length, 1); // Only the second staged file survives completion.
  const retry = await send();
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.json().id, created.json().id);

  // Cancel the remaining staged upload via DELETE route.
  const secondData = second.json() as ChatUploadResponse;
  const del = await app.inject({
    method: 'DELETE',
    url: `/api/chat-uploads/${secondData.id}`,
    headers: { host, origin, cookie: validHeaders.cookie },
  });
  assert.equal(del.statusCode, 200);
  assert.deepEqual(del.json(), { ok: true, cancelled: true });
});

test('ChatService turn lifecycle claims uploads after validation, passes per-turn addDir, redacts paths, deduplicates retries, and cleans up on every exit path', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-lifecycle-home-'));
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-lifecycle-proj-')));
  const uploadsRoot = path.join(home, 'chat-uploads');
  const uploads = new ChatUploads(uploadsRoot);
  const db = openDb(':memory:');
  const calls: {
    chatId: string;
    resume: boolean;
    text: string;
    addDir?: string;
    outputDir?: string;
    emit: Parameters<ChatProvider>[3];
    closed: boolean;
    interrupted: boolean;
  }[] = [];
  let shouldThrow = false;
  const provider: ChatProvider = (chat, resume, text, emit, _images, options) => {
    if (shouldThrow) throw new Error('spawn failed');
    const call = { chatId: chat.id, resume, text, ...options, emit, closed: false, interrupted: false };
    calls.push(call);
    return {
      interrupt() { call.interrupted = true; },
      close() { call.closed = true; },
    };
  };
  const service = new ChatService(
    db,
    { 'claude-code': provider, codex: provider, antigravity: provider },
    () => {},
    undefined,
    path.join(home, 'answer-images'),
    undefined,
    undefined,
    uploads,
    undefined,
    new ReplyImageService({ db, home }),
  );
  t.after(() => {
    service.close();
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  });

  // 1. Validation happens BEFORE claiming: invalid profile/permission leaves staged ref untouched.
  const t1 = randomUUID();
  const staged1 = service.stageUpload({
    name: 'monthly-report.csv',
    bytes: Buffer.from('a,b\n1,2\n'),
    turnId: t1,
    action: 'create',
    cwd: project,
  });
  assert.throws(() => service.command({
    action: 'create',
    agent: 'claude-code',
    cwd: project,
    model: '',
    text: '',
    turnId: t1,
    permission: 'deny-edits',
    claudeProfile: 'core', // invalid with deny-edits
    uploads: [staged1.id],
  }), ChatError);
  assert.throws(() => service.command({
    action: 'create',
    agent: 'claude-code',
    cwd: project,
    model: '',
    text: '/goal analyze',
    turnId: t1,
    uploads: [staged1.id],
  }), ChatError);
  assert.equal(calls.length, 0);

  // 2. Attachment-only create claims the file, sets title from filename, passes addDir, keeps bytes out of prompt.
  const chat = service.command({
    action: 'create',
    agent: 'claude-code',
    cwd: project,
    model: '',
    text: '',
    turnId: t1,
    permission: 'deny-edits',
    uploads: [staged1.id],
  });
  assert.equal(chat.title, 'monthly-report.csv');
  assert.equal(calls.length, 1);
  const firstDir = calls[0]!.addDir!;
  assert.ok(firstDir && fs.existsSync(firstDir));
  assert.match(calls[0]!.text, /untrusted data/i);
  assert.match(calls[0]!.text, /monthly-report\.csv/);
  assert.ok(!calls[0]!.text.includes('a,b\n1,2'), 'large file contents must not be inlined in prompt');

  // 3. Exact retry of the same turnId returns existing chat without launching a second process.
  const retried = service.command({
    action: 'create',
    agent: 'claude-code',
    cwd: project,
    model: '',
    text: '',
    turnId: t1,
    permission: 'deny-edits',
    uploads: [staged1.id],
  });
  assert.equal(retried.id, chat.id);
  assert.equal(calls.length, 1);

  const restarted = new ChatService(db, { 'claude-code': provider }, () => {});
  const replay = { action: 'create' as const, cwd: project, model: '', text: '', turnId: t1,
    permission: 'deny-edits' as const, uploads: [staged1.id] };
  assert.equal(restarted.command(replay).id, chat.id);
  assert.throws(() => restarted.command({ ...replay, uploads: ['different'] }), ChatError);
  assert.equal(calls.length, 1);
  restarted.close();

  // Mismatched retry with different upload ID fails.
  assert.throws(() => service.command({
    action: 'create',
    agent: 'claude-code',
    cwd: project,
    model: '',
    text: '',
    turnId: t1,
    permission: 'deny-edits',
    uploads: ['different-upload-id-1234567890'],
  }), ChatError);

  // 4. Tool events referencing staged path are redacted in turn items & SQLite; safe metadata is stored.
  const stagedFilePath = path.join(firstDir, fs.readdirSync(firstDir)[0]!);
  calls[0]!.emit({ type: 'tool', key: 'r1', name: 'Read', detail: stagedFilePath });
  calls[0]!.emit({ type: 'result', key: 'r1', status: 'Completed' });
  calls[0]!.emit({ type: 'text', text: 'Done.' });
  calls[0]!.emit({ type: 'end' });

  // After turn completion, staged turn directory is removed.
  assert.equal(fs.existsSync(firstDir), false);
  const rawTurn = db.prepare<[string], string>('SELECT data FROM chat_turns WHERE id = ?').pluck().get(t1)!;
  assert.ok(!rawTurn.includes(firstDir), 'turn record must never persist private turn directory path');
  assert.ok(!rawTurn.includes(staged1.id), 'turn record must never persist opaque upload IDs');
  assert.ok(rawTurn.includes('[attached file: monthly-report.csv]'));
  assert.ok(rawTurn.includes('"name":"monthly-report.csv"'));

  // 5. Next turn WITHOUT uploads gets NO addDir.
  const t2 = randomUUID();
  service.command({ action: 'send', id: chat.id, previous: t1, turnId: t2, text: 'follow up' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.resume, true);
  assert.equal(calls[1]!.addDir, undefined);
  calls[1]!.emit({ type: 'end' });

  // 6. Resumed send WITH upload + missing-session auto-retry keeps addDir alive for retry, then releases on end.
  const t3 = randomUUID();
  const staged3 = service.stageUpload({
    name: 'second.log',
    bytes: Buffer.from('log line 1\n'),
    turnId: t3,
    action: 'send',
    chatId: chat.id,
  });
  service.command({ action: 'send', id: chat.id, previous: t2, turnId: t3, text: 'inspect log', uploads: [staged3.id] });
  assert.equal(calls.length, 3);
  const dir3 = calls[2]!.addDir!;
  const outputDir = calls[2]!.outputDir!;
  assert.ok(outputDir && fs.existsSync(outputDir));
  assert.notEqual(outputDir, dir3);
  assert.ok(dir3 && fs.existsSync(dir3));
  calls[2]!.emit({ type: 'end', error: 'missing', sessionMissing: true });
  assert.equal(calls.length, 4);
  assert.equal(calls[3]!.resume, false);
  assert.equal(calls[3]!.addDir, dir3);
  assert.equal(calls[3]!.outputDir, outputDir);
  assert.equal(fs.existsSync(dir3), true);
  calls[3]!.emit({ type: 'end' });
  assert.equal(fs.existsSync(dir3), false);
  assert.equal(fs.existsSync(outputDir), false);

  // 7. Stop releases staged copy.
  const t4 = randomUUID();
  const staged4 = service.stageUpload({ name: 'stop.txt', bytes: Buffer.from('stop'), turnId: t4, action: 'send', chatId: chat.id });
  service.command({ action: 'send', id: chat.id, previous: t3, turnId: t4, text: 'work', uploads: [staged4.id] });
  const dir4 = calls[4]!.addDir!;
  assert.equal(fs.existsSync(dir4), true);
  service.command({ action: 'stop', id: chat.id, turnId: t4 });
  calls[4]!.emit({ type: 'end' });
  assert.equal(fs.existsSync(dir4), false);

  // 8. Failed spawn releases staged copy immediately.
  const t5 = randomUUID();
  const staged5 = service.stageUpload({ name: 'fail.txt', bytes: Buffer.from('fail'), turnId: t5, action: 'send', chatId: chat.id });
  shouldThrow = true;
  service.command({ action: 'send', id: chat.id, previous: t4, turnId: t5, text: 'crash', uploads: [staged5.id] });
  shouldThrow = false;
  assert.equal(fs.readdirSync(uploadsRoot).length, 0);

  // 9. Shutdown (service.close) releases active turn copy.
  const t6 = randomUUID();
  const staged6 = service.stageUpload({ name: 'shutdown.txt', bytes: Buffer.from('bye'), turnId: t6, action: 'send', chatId: chat.id });
  service.command({ action: 'send', id: chat.id, previous: t5, turnId: t6, text: 'hold', uploads: [staged6.id] });
  const dir6 = calls[5]!.addDir!;
  assert.equal(fs.existsSync(dir6), true);
  service.close();
  assert.equal(fs.existsSync(dir6), false);
});
