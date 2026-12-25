import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ChatFrame, ChatRequest } from '@agentvan/shared';
import { openDb } from '../db.ts';
import { buildServer, type ServerDeps } from '../server.ts';
import { ChatError, ChatService, type ChatEvent, type ChatProvider } from './service.ts';
import { ChatUploads, safeRemoveOwnedDir, UploadError } from './uploads.ts';

function makeSecurityFixture(t: TestContext, uploadOpts?: ConstructorParameters<typeof ChatUploads>[1]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uploads-sec-home-'));
  const projA = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'uploads-sec-projA-')));
  const projB = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'uploads-sec-projB-')));
  const uploadsRoot = path.join(home, 'chat-uploads');
  const uploads = new ChatUploads(uploadsRoot, uploadOpts);
  const db = openDb(':memory:');
  const calls: {
    chatId: string;
    cwd: string;
    resume: boolean;
    text: string;
    addDir?: string;
    emit: (event: ChatEvent) => void;
    closed: boolean;
    interrupted: boolean;
  }[] = [];
  const provider: ChatProvider = (chat, resume, text, emit, _images, options) => {
    const call = {
      chatId: chat.id,
      cwd: chat.cwd,
      resume,
      text,
      addDir: options?.addDir,
      emit,
      closed: false,
      interrupted: false,
    };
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
    id => ({ id, agent: 'claude-code', cwd: projA, canFork: true, revision: 'rev-1', messages: [] }),
    path.join(home, 'answer-images'),
    undefined,
    path.join(home, 'projects'),
    uploads,
  );
  t.after(() => {
    service.close();
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(projA, { recursive: true, force: true });
    fs.rmSync(projB, { recursive: true, force: true });
  });
  return { home, projA, projB, uploadsRoot, uploads, db, calls, service };
}

test('rejects forged refs, concurrent claims, traversal, symlinks, hard links, tampering, and missing files; cleanup never follows symlinks', t => {
  const { uploadsRoot, uploads, projA } = makeSecurityFixture(t);
  const turnId = randomUUID();
  const target = { action: 'create', cwd: projA } as const;

  // Forged and traversal references fail safely.
  for (const forged of ['../etc/passwd', 'staged-abcdef', 'a'.repeat(32), '', 'turn-123456/secret']) {
    assert.throws(() => uploads.claim({ ids: [forged], target, turnId, inlineCount: 0, inlineBytes: 0 }), UploadError);
    assert.equal(uploads.cancel(forged), false);
  }

  // Concurrent claims on the same ref: exactly one succeeds, the second fails.
  const raceRef = uploads.stage({ name: 'race.txt', bytes: Buffer.from('race data'), turnId, target });
  const results = [0, 1].map(() => {
    try {
      return { ok: true as const, claimed: uploads.claim({ ids: [raceRef.id], target, turnId, inlineCount: 0, inlineBytes: 0 }) };
    } catch (err) {
      return { ok: false as const, err };
    }
  });
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(results.filter(r => !r.ok).length, 1);
  results.find(r => r.ok)!.claimed.release();

  // Hard link (nlink === 2) is rejected on claim and cleaned up.
  const hlTurn = randomUUID();
  const hlRef = uploads.stage({ name: 'hl.txt', bytes: Buffer.from('hardlink-check'), turnId: hlTurn, target });
  const hlDir = path.join(uploadsRoot, fs.readdirSync(uploadsRoot).find(d => d.startsWith('staged-'))!);
  const hlFile = path.join(hlDir, fs.readdirSync(hlDir)[0]!);
  const extraLink = path.join(os.tmpdir(), `hl-extra-${randomUUID()}.txt`);
  fs.linkSync(hlFile, extraLink);
  t.after(() => fs.rmSync(extraLink, { force: true }));
  assert.throws(() => uploads.claim({ ids: [hlRef.id], target, turnId: hlTurn, inlineCount: 0, inlineBytes: 0 }), UploadError);
  assert.equal(fs.existsSync(hlDir), false);

  // Symlink replacing staged file is rejected on claim and target file outside stays untouched.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'uploads-sec-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const outsideSecret = path.join(outside, 'secret.txt');
  fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE');

  const symTurn = randomUUID();
  const symRef = uploads.stage({ name: 'sym.txt', bytes: Buffer.from('TOP_SECRET_OUTSIDE'), turnId: symTurn, target });
  const symDir = path.join(uploadsRoot, fs.readdirSync(uploadsRoot).find(d => d.startsWith('staged-'))!);
  const symFile = path.join(symDir, fs.readdirSync(symDir)[0]!);
  fs.unlinkSync(symFile);
  fs.symlinkSync(outsideSecret, symFile);
  assert.throws(() => uploads.claim({ ids: [symRef.id], target, turnId: symTurn, inlineCount: 0, inlineBytes: 0 }), UploadError);
  assert.equal(fs.readFileSync(outsideSecret, 'utf8'), 'TOP_SECRET_OUTSIDE');

  // Same-size tampered content fails SHA-256 integrity verification on claim.
  const tamperTurn = randomUUID();
  const tamperRef = uploads.stage({ name: 'tamper.txt', bytes: Buffer.from('AAAA'), turnId: tamperTurn, target });
  const tamperDir = path.join(uploadsRoot, fs.readdirSync(uploadsRoot).find(d => d.startsWith('staged-'))!);
  const tamperFile = path.join(tamperDir, fs.readdirSync(tamperDir)[0]!);
  fs.writeFileSync(tamperFile, 'BBBB');
  assert.throws(() => uploads.claim({ ids: [tamperRef.id], target, turnId: tamperTurn, inlineCount: 0, inlineBytes: 0 }), UploadError);
  assert.equal(fs.existsSync(tamperDir), false);

  // Missing staged file fails safely on claim.
  const missingTurn = randomUUID();
  const missingRef = uploads.stage({ name: 'gone.txt', bytes: Buffer.from('gone'), turnId: missingTurn, target });
  const missingDir = path.join(uploadsRoot, fs.readdirSync(uploadsRoot).find(d => d.startsWith('staged-'))!);
  fs.rmSync(missingDir, { recursive: true, force: true });
  assert.throws(() => uploads.claim({ ids: [missingRef.id], target, turnId: missingTurn, inlineCount: 0, inlineBytes: 0 }), UploadError);

  // Symlink placed inside an active turn dir or replacing turn dir is NEVER followed during release().
  const cleanTurn = randomUUID();
  const cleanRef = uploads.stage({ name: 'clean.txt', bytes: Buffer.from('ok'), turnId: cleanTurn, target });
  const claimed = uploads.claim({ ids: [cleanRef.id], target, turnId: cleanTurn, inlineCount: 0, inlineBytes: 0 });
  fs.symlinkSync(outside, path.join(claimed.dir, 'link-to-outside-dir'));
  fs.symlinkSync(outsideSecret, path.join(claimed.dir, 'link-to-outside-file'));
  claimed.release();
  assert.equal(fs.existsSync(claimed.dir), false);
  assert.equal(fs.readFileSync(outsideSecret, 'utf8'), 'TOP_SECRET_OUTSIDE');

  // Symlink replacing an owned directory entry itself only unlinks the symlink.
  const fakeTurnLink = path.join(uploadsRoot, 'turn-symlinked1');
  fs.symlinkSync(outside, fakeTurnLink);
  safeRemoveOwnedDir(uploadsRoot, fakeTurnLink);
  assert.equal(fs.existsSync(fakeTurnLink), false);
  assert.equal(fs.readFileSync(outsideSecret, 'utf8'), 'TOP_SECRET_OUTSIDE');
});

test('isolates simultaneous chats in same project, rejects cross-project/fork/handoff/mobile/non-Claude claims, and recovers cleanly on restart', t => {
  const { projA, projB, uploadsRoot, calls, service, db } = makeSecurityFixture(t);

  // Two simultaneous Claude chats in the same project get distinct per-turn directories.
  const tA = randomUUID();
  const tB = randomUUID();
  const refA = service.stageUpload({ name: 'alpha.csv', bytes: Buffer.from('ALPHA_ONLY'), turnId: tA, action: 'create', cwd: projA });
  const refB = service.stageUpload({ name: 'beta.csv', bytes: Buffer.from('BETA_ONLY'), turnId: tB, action: 'create', cwd: projA });

  // Different project cannot claim projA's ref.
  assert.throws(() => service.command({
    action: 'create', agent: 'claude-code', cwd: projB, model: '', text: 'steal', turnId: tA, uploads: [refA.id],
  }), ChatError);

  // Mobile, portable handoff, session fork, Codex, and Antigravity cannot claim refA.
  assert.throws(() => service.command({
    action: 'create', agent: 'codex', cwd: projA, model: '', text: 'steal', turnId: tA, uploads: [refA.id],
  }), ChatError);
  assert.throws(() => service.command({
    action: 'create', agent: 'antigravity', cwd: projA, model: '', text: 'steal', turnId: tA, uploads: [refA.id],
  }), ChatError);
  assert.throws(() => service.command({
    action: 'create', agent: 'claude-code', cwd: projA, model: '', text: 'steal', turnId: tA, portable: true, permission: 'ask', uploads: [refA.id],
  }), ChatError);
  assert.throws(() => service.command({
    action: 'create', agent: 'claude-code', cwd: projA, model: '', text: 'steal', turnId: tA,
    source: { id: 'sess-1', mode: 'fork', revision: 'rev-1' }, uploads: [refA.id],
  }), ChatError);
  assert.throws(() => service.command({
    action: 'create', agent: 'claude-code', cwd: projA, model: '', text: 'steal', turnId: tA, uploads: [refA.id],
  }, undefined, undefined, 'phone-grant-1'), ChatError);

  // Start both simultaneous Claude chats in projA.
  const chatA = service.command({ action: 'create', agent: 'claude-code', cwd: projA, model: '', text: 'run A', turnId: tA, uploads: [refA.id] });
  const chatB = service.command({ action: 'create', agent: 'claude-code', cwd: projA, model: '', text: 'run B', turnId: tB, uploads: [refB.id] });
  assert.equal(calls.length, 2);
  const dirA = calls[0]!.addDir!;
  const dirB = calls[1]!.addDir!;
  assert.notEqual(dirA, dirB);
  assert.equal(fs.existsSync(dirA), true);
  assert.equal(fs.existsSync(dirB), true);

  // Finishing chatA deletes ONLY dirA; dirB remains live until chatB finishes.
  calls[0]!.emit({ type: 'end' });
  assert.equal(fs.existsSync(dirA), false);
  assert.equal(fs.existsSync(dirB), true);

  // Chat A's resumed turn cannot claim a ref bound to Chat B.
  const tB2 = randomUUID();
  const refForB = service.stageUpload({ name: 'b2.txt', bytes: Buffer.from('B2'), turnId: tB2, action: 'send', chatId: chatB.id });
  assert.throws(() => service.command({
    action: 'send', id: chatA.id, previous: tA, turnId: tB2, text: 'steal B', uploads: [refForB.id],
  }), ChatError);

  // Phone send cannot claim refForB either.
  calls[1]!.emit({ type: 'end' });
  assert.equal(fs.existsSync(dirB), false);
  assert.throws(() => service.phoneCommand({
    action: 'send', id: chatB.id, previous: tB, turnId: tB2, text: 'phone steal', uploads: [refForB.id],
  }, 'device-grant'), ChatError);

  // Chat handoff (`from`) cannot claim uploads.
  const tHandoff = randomUUID();
  const refHandoff = service.stageUpload({ name: 'h.txt', bytes: Buffer.from('H'), turnId: tHandoff, action: 'create', cwd: projA });
  assert.throws(() => service.command({
    action: 'create', agent: 'claude-code', cwd: projA, model: '', text: 'handoff', turnId: tHandoff,
    from: { id: chatA.id, turnId: tA }, uploads: [refHandoff.id],
  }), ChatError);

  // Simulated daemon restart: active turn dir and abandoned staged dir are wiped by recover().
  const tActive = randomUUID();
  const refActive = service.stageUpload({ name: 'active.txt', bytes: Buffer.from('ACTIVE'), turnId: tActive, action: 'send', chatId: chatA.id });
  service.command({ action: 'send', id: chatA.id, previous: tA, turnId: tActive, text: 'working', uploads: [refActive.id] });
  const activeDir = calls[2]!.addDir!;
  assert.equal(fs.existsSync(activeDir), true);

  const restarted = new ChatService(db, {}, () => {}, undefined, undefined, undefined, undefined, new ChatUploads(uploadsRoot));
  restarted.recover();
  assert.equal(fs.existsSync(activeDir), false, 'restart recovery must wipe surviving turn-* directories');
  assert.equal(fs.readdirSync(uploadsRoot).length, 0, 'restart recovery must wipe abandoned staged-* directories');
  assert.equal(restarted.get(chatA.id).status, 'error');
  restarted.close();
});

test('keeps raw bytes, upload refs, and private paths out of AgentVan records and events while preserving approval details and permission boundaries', async t => {
  const { home, projA, calls, service, db } = makeSecurityFixture(t);
  const secretBody = 'SENSITIVE_REPORT_PAYLOAD_88421\n';
  const turnId = randomUUID();
  const staged = service.stageUpload({ name: 'finance.csv', bytes: Buffer.from(secretBody), turnId, action: 'create', cwd: projA });

  // 1. Read-only mode: sharing a file grants NO edit, write, shell, or MCP permission.
  const roChat = service.command({
    action: 'create', agent: 'claude-code', cwd: projA, model: '', text: 'read finance',
    turnId, permission: 'deny-edits', uploads: [staged.id],
  });
  const roCall = calls[0]!;
  const roDir = roCall.addDir!;
  const roFile = path.join(roDir, fs.readdirSync(roDir)[0]!);
  const frames: ChatFrame[] = [];
  const off = service.subscribe(roChat.id, f => frames.push(structuredClone(f)));
  t.after(off);

  const deniedFlags: boolean[] = [];
  roCall.emit({
    type: 'request',
    request: { id: 'req-edit', tool: 'Write', path: path.join(projA, 'out.xlsx'), after: 'data' },
    answer: allow => deniedFlags.push(allow),
  });
  roCall.emit({
    type: 'request',
    request: { id: 'req-bash', tool: 'ClaudeTool', name: 'Bash', cwd: projA, input: { command: 'python3 make.py' } },
    answer: allow => deniedFlags.push(allow),
  });
  assert.deepEqual(deniedFlags, [false, false], 'Read only must block Write and Bash even when an external file is shared');

  // Tool, subagent activity, edited path, and error events must redact private staged paths.
  roCall.emit({ type: 'tool', key: 't-read', name: 'Read', detail: roFile, files: [roFile] });
  roCall.emit({ type: 'result', key: 't-read', status: 'Completed', files: [roFile] });
  roCall.emit({
    type: 'subagent',
    id: 'sub-1',
    role: 'analyzer',
    description: `Inspect ${roFile}`,
    activity: `Reading ${roFile}`,
    item: { kind: 'tool', key: 'st-1', name: 'Read', detail: roFile, files: [roFile] },
  });
  roCall.emit({ type: 'text', text: 'Report: ' });
  for (const text of roFile) roCall.emit({ type: 'text', text });
  roCall.emit({ type: 'text', text: ' /' });
  roCall.emit({ type: 'subagent', id: 'sub-1', item: { kind: 'user', text: roFile } });
  for (const text of [roDir, roFile.slice(roDir.length)]) {
    roCall.emit({ type: 'subagent', id: 'sub-1', item: { kind: 'assistant', text } });
  }
  roCall.emit({ type: 'edited', paths: [roFile] });
  roCall.emit({ type: 'end', error: `Failed reading ${roFile}` });

  // Inspect persisted DB rows and emitted WebSocket frames for leaks.
  const turnJson = db.prepare<[string], string>('SELECT data FROM chat_turns WHERE id = ?').pluck().get(turnId)!;
  const chatJson = db.prepare<[string], string>('SELECT summary FROM chats WHERE id = ?').pluck().get(roChat.id)!;
  const chatFilesRows = db.prepare<[string], string>('SELECT path FROM chat_files WHERE chat_id = ?').pluck().all(roChat.id);
  const serializedFrames = JSON.stringify(frames);

  const sub = await service.subagentTranscript(roChat.id, 'sub-1');
  assert.match(turnJson, /Report: \[attached file: finance.csv\] \//);
  assert.deepEqual(sub.items.filter(i => 'text' in i).map(i => i.text),
    ['[attached file: finance.csv]', '[attached file: finance.csv]']);
  for (const blob of [turnJson, chatJson, serializedFrames, JSON.stringify(sub)]) {
    assert.ok(!blob.includes(secretBody), 'raw file bytes must never appear in records or frames');
    assert.ok(!blob.includes(staged.id), 'upload reference ID must never appear in records or frames');
    assert.ok(!blob.includes(roDir), 'private turn directory path must never appear in records or frames');
  }
  const folder = path.join(home, 'projects', 'fixture', roChat.sessionId!, 'subagents');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'agent-sub-1.jsonl'), JSON.stringify({
    type: 'assistant', uuid: 'a1', isSidechain: true,
    message: { id: 'm1', content: [{ type: 'text', text: 'On disk: ' + roFile }] },
  }) + '\n');
  const fromDisk = await service.subagentTranscript(roChat.id, 'sub-1');
  assert.match(JSON.stringify(fromDisk.items), /On disk: \[attached files\]"/);
  assert.equal(chatFilesRows.length, 0, 'staged upload paths must not be recorded in chat_files');
  assert.ok(turnJson.includes('[attached file: finance.csv]'));

  // 2. Plan mode: blocks Edit/Write, still requires explicit approval for Core Bash while preserving command details.
  const planTurn = randomUUID();
  const planRef = service.stageUpload({ name: 'plan.csv', bytes: Buffer.from('x,y\n1,2\n'), turnId: planTurn, action: 'create', cwd: projA });
  const planChat = service.command({
    action: 'create', agent: 'claude-code', cwd: projA, model: '', text: 'plan report',
    turnId: planTurn, permission: 'plan', claudeProfile: 'core', uploads: [planRef.id],
  });
  const planCall = calls[1]!;
  const planAnswers: boolean[] = [];
  planCall.emit({
    type: 'request',
    request: { id: 'plan-write', tool: 'Write', path: path.join(projA, 'out.txt'), after: 'no' },
    answer: allow => planAnswers.push(allow),
  });
  assert.deepEqual(planAnswers, [false], 'Plan mode must block Write even with attached files');

  const bashCmd = `python3 summarize.py ${planCall.addDir}`;
  planCall.emit({
    type: 'request',
    request: { id: 'plan-bash', tool: 'ClaudeTool', name: 'Bash', cwd: projA, input: { command: bashCmd } },
    answer: allow => planAnswers.push(allow),
  });
  // Meaningful approval details are preserved on pending request while awaiting explicit decision.
  const pendingReq = service.pending(planChat.id) as Extract<ChatRequest, { tool: 'ClaudeTool' }>;
  assert.equal(pendingReq.tool, 'ClaudeTool');
  assert.equal(pendingReq.name, 'Bash');
  assert.equal(pendingReq.input.command, bashCmd);
  planCall.emit({ type: 'end' });

  // 3. Accept-edits mode: NEVER auto-approves Edit/Write targeting staged copy outside project, nor Bash/MCP.
  const aeTurn = randomUUID();
  const aeRef = service.stageUpload({ name: 'ae.csv', bytes: Buffer.from('a,b\n'), turnId: aeTurn, action: 'create', cwd: projA });
  const aeChat = service.command({
    action: 'create', agent: 'claude-code', cwd: projA, model: '', text: 'edit',
    turnId: aeTurn, permission: 'accept-edits', claudeProfile: 'full', uploads: [aeRef.id],
  });
  const aeCall = calls[2]!;
  const aeStagedFile = path.join(aeCall.addDir!, fs.readdirSync(aeCall.addDir!)[0]!);
  let aeEditAuto = false;
  aeCall.emit({
    type: 'request',
    request: { id: 'ae-staged-edit', tool: 'Edit', path: aeStagedFile, before: 'a', after: 'z' },
    answer: () => { aeEditAuto = true; },
  });
  assert.equal(aeEditAuto, false, 'accept-edits must NOT auto-approve edits to staged files outside chat.cwd');
  assert.equal(service.pending(aeChat.id)?.id, 'ae-staged-edit');
  aeCall.emit({ type: 'end' });
});

test('interrupted HTTP upload frees concurrency slot and leaves no file on disk', async t => {
  const { home, projA, uploadsRoot, service } = makeSecurityFixture(t, { maxConcurrent: 1 });
  const host = '127.0.0.1';
  const config = { allowedOrigins: [] as string[], token: 'tok-interrupted', webDist: home, home: '' };
  const app = await buildServer({ config, chats: service } as unknown as ServerDeps);
  await app.listen({ host, port: 0 });
  const addr = app.server.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;
  const origin = `http://${host}:${port}`;
  config.allowedOrigins.push(origin);
  // Rebuild with actual listening port in allowedOrigins.
  await app.close();

  const app2 = await buildServer({ config: { ...config, allowedOrigins: [origin] }, chats: service } as unknown as ServerDeps);
  await app2.listen({ host, port });
  t.after(async () => { await app2.close(); });

  const turnId = randomUUID();
  const urlPath = `/api/chat-uploads?action=create&cwd=${encodeURIComponent(projA)}&turnId=${turnId}&name=interrupted.txt`;

  // Start an upload declaring 2 MiB, send 64 KiB, then abruptly destroy the socket.
  await new Promise<void>((resolve) => {
    const req = http.request({
      host,
      port,
      method: 'POST',
      path: urlPath,
      headers: {
        host: `${host}:${port}`,
        origin,
        cookie: 'agentvan_token=tok-interrupted',
        'content-type': 'application/octet-stream',
        'content-length': String(2 * 1024 * 1024),
      },
    });
    req.on('error', () => resolve());
    req.write(Buffer.alloc(64 * 1024, 0x61));
    setTimeout(() => {
      req.destroy();
      resolve();
    }, 30);
  });

  // Give the server a tick to observe socket close.
  await new Promise(r => setTimeout(r, 80));

  // Concurrency slot must be released (a follow-up upload succeeds with 200) and nothing left from aborted transfer.
  const ok = await app2.inject({
    method: 'POST',
    url: `/api/chat-uploads?action=create&cwd=${encodeURIComponent(projA)}&turnId=${randomUUID()}&name=after-abort.txt`,
    headers: {
      host: `${host}:${port}`,
      origin,
      cookie: 'agentvan_token=tok-interrupted',
      'content-type': 'application/octet-stream',
    },
    payload: Buffer.from('recovered'),
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(fs.readdirSync(uploadsRoot).length, 1);
});
