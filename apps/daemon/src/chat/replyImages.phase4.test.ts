import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { test, type TestContext } from 'node:test';
import type { ChatSummary, ChatTurn } from '@agentvan/shared';
import { openDb } from '../db.ts';
import { ProjectCatalog } from '../projects.ts';
import { SearchIndex } from '../search.ts';
import { Store } from '../store.ts';
import { ChatService, type ChatEvent, type ChatProvider } from './service.ts';
import { ReplyImageService } from './replyImages.ts';

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 4, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crcBuf]);
}

function makePng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const sig = Buffer.from('89504e470d0a1a0a', 'hex');
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    raw[y * rowLen] = 0;
    for (let x = 0; x < width; x++) {
      const o = y * rowLen + 1 + x * 3;
      raw[o] = rgb[0];
      raw[o + 1] = rgb[1];
      raw[o + 2] = rgb[2];
    }
  }
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function openStack(home: string, maxArtifactBytes?: number) {
  const db = openDb(path.join(home, 'agentvan.db'));
  const store = new Store(db);
  const calls: Array<{ emit: (e: ChatEvent) => void; outputDir?: string; interrupted: boolean }> = [];
  const provider: ChatProvider = (_chat, _resume, _text, emit, _images, opts) => {
    const entry = { emit, outputDir: opts?.outputDir, interrupted: false };
    calls.push(entry);
    return {
      interrupt() {
        entry.interrupted = true;
        emit({ type: 'end' });
      },
      close() {},
    };
  };
  let chats!: ChatService;
  const catalog = new ProjectCatalog({ store, chats: { list: () => chats.list() } });
  const replyImages = new ReplyImageService({ db, home, catalog, store, maxArtifactBytes });
  chats = new ChatService(
    db,
    { 'claude-code': provider },
    () => {},
    undefined,
    path.join(home, 'answer-images'),
    undefined,
    undefined,
    undefined,
    undefined,
    replyImages,
  );
  replyImages.bindChats(chats);
  return {
    db,
    store,
    calls,
    chats,
    replyImages,
    close() {
      chats.close();
      db.close();
    },
  };
}

function makeWorkspace(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-images-p4-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(project, 'screens'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, home, project };
}

test('captures temporary screenshot with no open UI before producer cleanup and restores exact pixels across daemon restart', (t) => {
  const { home, project } = makeWorkspace(t);
  const pngBytes = makePng(220, 380, [15, 160, 210]);

  // First daemon lifecycle: no WebSocket subscriber or UI viewer opened.
  const first = openStack(home);
  const chat = first.chats.command({ action: 'create', cwd: project, model: '', text: 'capture test', turnId: randomUUID() });
  const call = first.calls[0]!;
  assert.ok(call.outputDir, 'turn must receive a private per-turn output directory');

  const tmpShot = path.join(call.outputDir, 'temp-screen.png');
  fs.writeFileSync(tmpShot, pngBytes);
  call.emit({ type: 'text', text: `[📱 New design](${tmpShot})` });

  // Simulate aggressive producer deleting the temporary screenshot BEFORE turn end!
  fs.unlinkSync(tmpShot);
  assert.equal(fs.existsSync(tmpShot), false);

  call.emit({ type: 'end' });
  first.close();

  // Verify restrictive artifact permissions on disk.
  const artifactsDir = path.join(home, 'artifacts');
  const blobsDir = path.join(artifactsDir, 'blobs');
  assert.equal(fs.statSync(artifactsDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(blobsDir).mode & 0o777, 0o700);
  const blobFiles = fs.readdirSync(blobsDir);
  assert.equal(blobFiles.length, 1);
  assert.equal(fs.statSync(path.join(blobsDir, blobFiles[0]!)).mode & 0o777, 0o600);

  // Second daemon lifecycle (simulating full daemon restart).
  const second = openStack(home);
  t.after(() => second.close());
  second.chats.recover();

  const items = second.replyImages.listForChat(chat.id);
  const refs = Object.values(items).flat();
  assert.equal(refs.length, 1);
  assert.equal(refs[0]!.status, 'ready');
  assert.equal(refs[0]!.mime, 'image/png');
  assert.equal(refs[0]!.width, 220);
  assert.equal(refs[0]!.height, 380);

  const served = second.replyImages.readImage({ scope: 'chat', conversationId: chat.id, imageId: refs[0]!.id });
  assert.ok(served.bytes.equals(pngBytes), 'restored pixels must match original screenshot byte-for-byte');
  assert.equal(served.downloadName, 'temp-screen.png');
});

test('deduplicates identical bytes across chats, preserves on archive/restore, keeps shared blob until last owner deletion, and never touches source files', (t) => {
  const { home, project } = makeWorkspace(t);
  const sharedPng = makePng(160, 120, [90, 200, 90]);
  const projectFile = path.join(project, 'screens', 'shared.png');
  fs.writeFileSync(projectFile, sharedPng);

  const stack = openStack(home);
  t.after(() => stack.close());

  const chat1 = stack.chats.command({ action: 'create', cwd: project, model: '', text: 'first chat', turnId: randomUUID() });
  stack.calls[0]!.emit({ type: 'text', text: '![Shared](./screens/shared.png)' });
  stack.calls[0]!.emit({ type: 'end' });

  const chat2 = stack.chats.command({ action: 'create', cwd: project, model: '', text: 'second chat', turnId: randomUUID() });
  stack.calls[1]!.emit({ type: 'text', text: '[Shared copy](./screens/shared.png)' });
  stack.calls[1]!.emit({ type: 'end' });

  const blobsDir = path.join(home, 'artifacts', 'blobs');
  assert.equal(fs.readdirSync(blobsDir).length, 1, 'identical bytes must deduplicate to one blob file');

  const ref1 = Object.values(stack.replyImages.listForChat(chat1.id)).flat()[0]!;
  const ref2 = Object.values(stack.replyImages.listForChat(chat2.id)).flat()[0]!;
  assert.notEqual(ref1.id, ref2.id);

  // Independent access checks: Chat 1 cannot read Chat 2's reference ID.
  assert.throws(
    () => stack.replyImages.readImage({ scope: 'chat', conversationId: chat1.id, imageId: ref2.id }),
    /not found/i,
  );

  // Archive and restore preserve Chat 1's screenshot even across GC.
  stack.chats.setArchived({ chats: [{ id: chat1.id, turnId: chat1.turnId }], archived: true });
  stack.replyImages.pruneOrphans();
  assert.ok(stack.replyImages.readImage({ scope: 'chat', conversationId: chat1.id, imageId: ref1.id }).bytes.equals(sharedPng));
  stack.chats.setArchived({ chats: [{ id: chat1.id, turnId: chat1.turnId }], archived: false });

  // Delete first owner: shared blob remains intact for Chat 2.
  const del1 = stack.chats.deleteChat(chat1.id);
  assert.equal(del1.removedRefs, 1);
  assert.equal(del1.removedBlobs, 0);
  assert.equal(fs.readdirSync(blobsDir).length, 1);
  assert.ok(stack.replyImages.readImage({ scope: 'chat', conversationId: chat2.id, imageId: ref2.id }).bytes.equals(sharedPng));

  // Delete last owner: unreferenced managed blob is removed, while project source file stays untouched.
  const del2 = stack.chats.deleteChat(chat2.id);
  assert.equal(del2.removedRefs, 1);
  assert.equal(del2.removedBlobs, 1);
  assert.deepEqual(fs.readdirSync(blobsDir), []);
  assert.ok(fs.readFileSync(projectFile).equals(sharedPng), 'project source file must never be deleted');
});

test('never overwrites an earlier message screenshot when a source filename is reused in a later turn', (t) => {
  const { home, project } = makeWorkspace(t);
  const bluePng = makePng(120, 120, [20, 80, 230]);
  const redPng = makePng(120, 120, [230, 40, 40]);
  const reusedPath = path.join(project, 'screens', 'latest.png');

  const stack = openStack(home);
  t.after(() => stack.close());

  fs.writeFileSync(reusedPath, bluePng);
  const chat = stack.chats.command({ action: 'create', cwd: project, model: '', text: 'turn 1', turnId: randomUUID() });
  stack.calls[0]!.emit({ type: 'text', text: '[Turn 1 shot](./screens/latest.png)' });
  stack.calls[0]!.emit({ type: 'end' });

  // Overwrite the exact same filename on disk before Turn 2.
  fs.writeFileSync(reusedPath, redPng);
  stack.chats.command({ action: 'send', id: chat.id, previous: chat.turnId, turnId: randomUUID(), text: 'turn 2' });
  stack.calls[1]!.emit({ type: 'text', text: '[Turn 2 shot](./screens/latest.png)' });
  stack.calls[1]!.emit({ type: 'end' });

  // Delete source file to prove both turns live safely in managed artifacts.
  fs.unlinkSync(reusedPath);

  const turns = stack.chats.turns(chat.id);
  const item1 = turns[0]!.items.find((i) => i.kind === 'assistant')!;
  const item2 = turns[1]!.items.find((i) => i.kind === 'assistant')!;
  const byItem = stack.replyImages.listForChat(chat.id);

  const served1 = stack.replyImages.readImage({ scope: 'chat', conversationId: chat.id, imageId: byItem[item1.id]![0]!.id });
  const served2 = stack.replyImages.readImage({ scope: 'chat', conversationId: chat.id, imageId: byItem[item2.id]![0]!.id });

  assert.ok(served1.bytes.equals(bluePng), 'Turn 1 must retain its original blue pixels');
  assert.ok(served2.bytes.equals(redPng), 'Turn 2 must retain its new red pixels');
});

test('handles cancelled turns, stale staging/orphan cleanup, storage limits and lazy legacy resolution', (t) => {
  const { home, project } = makeWorkspace(t);
  const pngA = makePng(100, 100, [50, 50, 200]);
  const pngB = makePng(100, 100, [200, 150, 50]);
  fs.writeFileSync(path.join(project, 'screens', 'legacy-ok.png'), pngA);

  const stack = openStack(home);
  t.after(() => stack.close());

  // 1. Cancelled turn still captures emitted temporary screenshot before releasing turn output dir.
  const stoppedChat = stack.chats.command({ action: 'create', cwd: project, model: '', text: 'cancel me', turnId: randomUUID() });
  const outShot = path.join(stack.calls[0]!.outputDir!, 'partial.png');
  fs.writeFileSync(outShot, pngB);
  stack.calls[0]!.emit({ type: 'text', text: `[Partial](${outShot})` });
  stack.chats.command({ action: 'stop', id: stoppedChat.id, turnId: stoppedChat.turnId });

  const partialRef = Object.values(stack.replyImages.listForChat(stoppedChat.id)).flat()[0]!;
  assert.equal(partialRef.status, 'ready');
  assert.ok(stack.replyImages.readImage({ scope: 'chat', conversationId: stoppedChat.id, imageId: partialRef.id }).bytes.equals(pngB));

  // 2. Stale .tmp staging files and unreferenced orphan files are swept by recover().
  const blobsDir = path.join(home, 'artifacts', 'blobs');
  const staleTmp = path.join(blobsDir, '.interrupted-write.tmp');
  const orphanFile = path.join(blobsDir, '0'.repeat(64) + '.png');
  fs.writeFileSync(staleTmp, 'partial');
  fs.writeFileSync(orphanFile, pngA);
  stack.replyImages.recover();
  assert.equal(fs.existsSync(staleTmp), false);
  assert.equal(fs.existsSync(orphanFile), false);
  assert.equal(fs.readdirSync(blobsDir).length, 1, 'referenced blob must survive recovery');

  // 3. Legacy chat inserted directly into SQLite (no pre-existing reply_images rows):
  //    existing project image resolves lazily; missing legacy file reports clear unavailability and supports reattachment.
  const legacyChatId = randomUUID();
  const legacyTurnId = randomUUID();
  const legacyItemId = randomUUID();
  const legacyChat: ChatSummary = {
    id: legacyChatId,
    agent: 'claude-code',
    sessionId: legacyChatId,
    cwd: project,
    model: '',
    title: 'Legacy chat',
    updatedAt: new Date().toISOString(),
    turnId: legacyTurnId,
    status: 'ready',
  };
  const legacyTurn: ChatTurn = {
    id: legacyTurnId,
    items: [
      { kind: 'user', id: legacyTurnId, at: legacyChat.updatedAt, text: 'old prompt' },
      {
        kind: 'assistant',
        id: legacyItemId,
        at: legacyChat.updatedAt,
        text: '[Still here](./screens/legacy-ok.png) [Gone forever](./screens/deleted-legacy.png)',
      },
    ],
  };
  stack.db.prepare('INSERT INTO chats VALUES (?, ?)').run(legacyChatId, JSON.stringify(legacyChat));
  stack.db.prepare('INSERT INTO chat_turns VALUES (?, ?, ?)').run(legacyTurnId, legacyChatId, JSON.stringify(legacyTurn));

  const legacyRefs = stack.replyImages.listForChat(legacyChatId)[legacyItemId]!;
  const okRef = legacyRefs.find((r) => r.href === './screens/legacy-ok.png')!;
  const missingRef = legacyRefs.find((r) => r.href === './screens/deleted-legacy.png')!;
  assert.equal(okRef.status, 'ready');
  assert.ok(stack.replyImages.readImage({ scope: 'chat', conversationId: legacyChatId, imageId: okRef.id }).bytes.equals(pngA));
  assert.equal(missingRef.status, 'missing');
  assert.equal(missingRef.canImport, true);
  assert.match(missingRef.reason ?? '', /not captured/i);

  // Explicit reattachment restores the missing legacy image.
  const reattached = stack.replyImages.importImage({
    scope: 'chat',
    conversationId: legacyChatId,
    imageId: missingRef.id,
    bytes: pngB,
  });
  assert.equal(reattached.status, 'ready');
  assert.ok(stack.replyImages.readImage({ scope: 'chat', conversationId: legacyChatId, imageId: missingRef.id }).bytes.equals(pngB));

  // 4. Storage cap prevents exceeding budget while keeping existing artifacts intact.
  const tightHome = path.join(path.dirname(home), 'tight-home');
  fs.mkdirSync(tightHome, { recursive: true });
  const tight = openStack(tightHome, 100); // 100-byte cap
  t.after(() => tight.close());
  const tightChat = tight.chats.command({ action: 'create', cwd: project, model: '', text: 'tight cap', turnId: randomUUID() });
  const bigOut = path.join(tight.calls[0]!.outputDir!, 'over-budget.png');
  fs.writeFileSync(bigOut, pngA);
  tight.calls[0]!.emit({ type: 'text', text: `[Over budget](${bigOut}) [Project fallback](./screens/legacy-ok.png)` });
  tight.calls[0]!.emit({ type: 'end' });
  const tightRefs = Object.values(tight.replyImages.listForChat(tightChat.id)).flat();
  assert.equal(tightRefs.find((r) => r.href === bigOut)?.status, 'oversized');
  assert.equal(tightRefs.find((r) => r.href === './screens/legacy-ok.png')?.status, 'ready');
});

test('recovery never follows redirected storage roots or removes unrelated files', (t) => {
  const { home, project } = makeWorkspace(t);
  const stack = openStack(home);
  t.after(() => stack.close());
  const turn = path.join(project, 'turn-abcdef');
  const blobs = path.join(project, 'blobs');
  fs.mkdirSync(turn);
  fs.mkdirSync(blobs);
  const source = path.join(blobs, '0'.repeat(64) + '.png');
  fs.writeFileSync(source, 'keep');
  fs.symlinkSync(project, path.join(home, 'turn-outputs'));
  fs.symlinkSync(project, path.join(home, 'artifacts'));
  stack.replyImages.recover();
  assert.ok(fs.existsSync(turn));
  assert.equal(fs.readFileSync(source, 'utf8'), 'keep');

  fs.unlinkSync(path.join(home, 'artifacts'));
  fs.mkdirSync(path.join(home, 'artifacts'));
  const managed = path.join(home, 'artifacts', 'blobs');
  fs.symlinkSync(blobs, managed);
  stack.replyImages.pruneOrphans();
  assert.ok(fs.existsSync(source));
  fs.unlinkSync(managed);
  fs.mkdirSync(managed);
  fs.writeFileSync(path.join(managed, 'notes.txt'), 'keep');
  stack.replyImages.pruneOrphans();
  assert.ok(fs.existsSync(path.join(managed, 'notes.txt')));
});

test('a replaced chat folder cannot redirect legacy previews or capture into another project', (t) => {
  const { home, project, root } = makeWorkspace(t);
  const stack = openStack(home);
  t.after(() => stack.close());
  const chat = stack.chats.command({ action: 'create', cwd: project, model: '', text: 'show', turnId: randomUUID() });
  const call = stack.calls[0]!;
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'shot.png'), makePng(4, 4, [10, 20, 30]));
  fs.renameSync(project, project + '-old');
  fs.symlinkSync(other, project);
  call.emit({ type: 'text', text: '[Shot](shot.png)' });
  call.emit({ type: 'end' });
  const refs = Object.values(stack.replyImages.listForChat(chat.id)).flat();
  assert.ok(!refs.some(ref => ref.status === 'ready'));
  assert.equal(stack.db.prepare('SELECT COUNT(*) FROM reply_image_blobs').pluck().get(), 0);
});

test('session previews stop reading project files if the recorded root is redirected', t => {
  const { home, project, root } = makeWorkspace(t);
  const stack = openStack(home);
  t.after(() => stack.close());
  const id = randomUUID();
  const at = new Date().toISOString();
  stack.store.saveSession({
    id, agentKind: 'claude-code', projectCwd: project, cwd: project, terminalId: null,
    origin: 'external', status: 'ended', unread: false, attention: null, hookSeen: false,
    lastEventAt: at, lastActivityAt: at, endedAt: at, transcriptPath: null, transcriptOffset: 0,
    summary: null, createdAt: at,
  });
  const item = { kind: 'assistant' as const, id: 'shot', at, text: '[Shot](shot.png)' };
  fs.writeFileSync(path.join(project, 'shot.png'), makePng(4, 4, [10, 20, 30]));
  const ref = stack.replyImages.listForSession(id, [item]).shot![0]!;
  assert.equal(ref.status, 'ready');
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'shot.png'), makePng(8, 8, [30, 20, 10]));
  fs.renameSync(project, project + '-old');
  fs.symlinkSync(other, project);
  // Emulate startup with a fresh project catalog after the folder change.
  const restarted = openStack(home);
  t.after(() => restarted.close());
  assert.throws(() => restarted.replyImages.readImage({
    scope: 'session', conversationId: id, imageId: ref.id,
  }), { status: 404 });
  assert.throws(() => restarted.replyImages.listForSession(id, [item]), { status: 404 });
});

test('an unreadable preview directory does not prevent daemon recovery', t => {
  const { home } = makeWorkspace(t);
  const stack = openStack(home);
  t.after(() => stack.close());
  const dir = path.join(home, 'turn-outputs');
  fs.mkdirSync(dir);
  const read = fs.readdirSync;
  const mock = t.mock.method(fs, 'readdirSync', (target: fs.PathLike, ...args: unknown[]) => {
    if (target === dir) throw new Error('Permission denied');
    return Reflect.apply(read, fs, [target, ...args]);
  });
  try {
    assert.doesNotThrow(() => stack.chats.recover());
  } finally {
    mock.mock.restore();
  }
});

test('unavailable preview storage does not prevent a text reply from completing', (t) => {
  const { home, project } = makeWorkspace(t);
  const stack = openStack(home);
  t.after(() => stack.close());
  fs.writeFileSync(path.join(home, 'artifacts'), 'unavailable');
  fs.writeFileSync(path.join(project, 'shot.png'), makePng(4, 4, [10, 20, 30]));
  const chat = stack.chats.command({ action: 'create', cwd: project, model: '', text: 'go', turnId: randomUUID() });
  const call = stack.calls[0]!;
  call.emit({ type: 'text', text: 'Done [shot](shot.png)' });
  call.emit({ type: 'end' });
  assert.equal(stack.chats.get(chat.id).status, 'ready');
  assert.equal(fs.existsSync(call.outputDir!), false);
  assert.equal(stack.chats.turns(chat.id)[0]?.items.at(-1)?.kind, 'assistant');
});

test('broad project access never reimports private artifacts and substituted blob bytes are rejected', (t) => {
  const { home, root, project } = makeWorkspace(t);
  const stack = openStack(home);
  t.after(() => stack.close());
  const bytes = makePng(4, 4, [255, 0, 0]);
  fs.writeFileSync(path.join(project, 'source.png'), bytes);
  const chat = stack.chats.command({ action: 'create', cwd: project, model: '', text: 'source', turnId: randomUUID() });
  stack.calls[0]!.emit({ type: 'text', text: '![Source](source.png)' });
  stack.calls[0]!.emit({ type: 'end' });
  const dir = path.join(home, 'artifacts', 'blobs');
  const file = path.join(dir, fs.readdirSync(dir)[0]!);
  const other = stack.chats.command({ action: 'create', cwd: root, model: '', text: 'other', turnId: randomUUID() });
  stack.calls[1]!.emit({ type: 'text', text: '[Private](' + file + ')' });
  stack.calls[1]!.emit({ type: 'end' });
  assert.equal(Object.values(stack.replyImages.listForChat(other.id)).flat()[0]?.status, 'denied');

  const ref = Object.values(stack.replyImages.listForChat(chat.id)).flat()[0]!;
  fs.writeFileSync(file, makePng(4, 4, [0, 0, 255]));
  assert.throws(() => stack.replyImages.readImage({ scope: 'chat', conversationId: chat.id, imageId: ref.id }),
    /no longer available/);
});

test('startup recovery salvages interrupted turn-output screenshots before sweeping turn-outputs and deleteChat cleans FTS5 rows', (t) => {
  const { home, project } = makeWorkspace(t);
  const salvagedPng = makePng(90, 140, [40, 200, 120]);
  const stalePng = makePng(40, 40, [200, 40, 40]);

  // Simulate an active turn crashing mid-flight after saving a screenshot into turn-outputs/turn-<id>.
  const first = openStack(home);
  const search1 = new SearchIndex(first.db);
  first.chats.onSaved((chat, turn) => search1.upsertChatTurn(chat.id, turn));

  const chat = first.chats.command({ action: 'create', cwd: project, model: '', text: 'crash test', turnId: randomUUID() });
  const call = first.calls[0]!;
  const survivedFile = path.join(call.outputDir!, 'survived.png');
  const staleFile = path.join(call.outputDir!, 'unflushed.png');
  fs.writeFileSync(staleFile, stalePng);
  // Seed an orphan streaming row whose text never flushed to chat_turns before crash.
  first.replyImages.captureTurnIncremental(
    first.chats.get(chat.id),
    {
      id: chat.turnId,
      items: [{ kind: 'assistant', id: 'unflushed-item', at: new Date().toISOString(), text: `[Stale](${staleFile})` }],
    },
    call.outputDir,
  );
  // Flush the actual saved turn referencing survived.png BEFORE survived.png existed on disk, then write survived.png right before crash.
  const assistantId = randomUUID();
  const savedTurn: ChatTurn = {
    id: chat.turnId,
    items: [
      { kind: 'user', id: chat.turnId, at: new Date().toISOString(), text: 'crash test' },
      { kind: 'assistant', id: assistantId, at: new Date().toISOString(), text: `UniqueCrashMarker [Survived](${survivedFile})` },
    ],
  };
  first.db.prepare('UPDATE chat_turns SET data = ? WHERE id = ?').run(JSON.stringify(savedTurn), chat.turnId);
  search1.upsertChatTurn(chat.id, savedTurn);
  fs.writeFileSync(survivedFile, salvagedPng);
  // Clear the in-process 5-minute turn watchdog timer and close DB directly to simulate abrupt process crash.
  for (const live of (first.chats as any).live.values()) {
    clearTimeout(live.timeout);
    clearTimeout(live.flush);
  }
  (first.chats as any).live.clear();
  first.db.close();

  const second = openStack(home);
  t.after(() => second.close());
  const search2 = new SearchIndex(second.db);
  second.chats.onSaved((c, turn) => search2.upsertChatTurn(c.id, turn));
  second.chats.recover();

  // Turn directory swept, survived.png salvaged into managed blobs, unflushed streaming row & blob pruned.
  assert.deepEqual(fs.readdirSync(path.join(home, 'turn-outputs')), []);
  const byItem = second.replyImages.listForChat(chat.id);
  assert.equal(byItem['unflushed-item'], undefined);
  assert.equal(byItem[assistantId]?.[0]?.status, 'ready');
  const served = second.replyImages.readImage({
    scope: 'chat',
    conversationId: chat.id,
    imageId: byItem[assistantId]![0]!.id,
  });
  assert.ok(served.bytes.equals(salvagedPng));

  // Verify deleteChat removes FTS5 entries so reused chat_messages integer rowids neither collide nor return ghost hits.
  assert.equal(search2.searchChatMessages('UniqueCrashMarker').totalHits, 1);
  second.chats.deleteChat(chat.id);
  assert.equal(search2.searchChatMessages('UniqueCrashMarker').totalHits, 0);

  const nextChat = second.chats.command({ action: 'create', cwd: project, model: '', text: 'fresh chat', turnId: randomUUID() });
  second.calls[0]!.emit({ type: 'text', text: 'FreshChatReply' });
  second.calls[0]!.emit({ type: 'end' });
  assert.equal(search2.searchChatMessages('UniqueCrashMarker').totalHits, 0);
  assert.equal(search2.searchChatMessages('FreshChatReply').totalHits, 1);
  assert.ok(nextChat.id);
});

test('keeps captured screenshots viewable locally after the chat folder is removed, and never for a folder grant', (t) => {
  const { home, project } = makeWorkspace(t);
  const temp = makePng(64, 48, [200, 40, 90]);
  const kept = makePng(32, 32, [10, 220, 30]);
  fs.writeFileSync(path.join(project, 'screens', 'kept.png'), kept);
  fs.writeFileSync(path.join(project, 'screens', 'late.png'), makePng(8, 8, [1, 2, 3]));

  const first = openStack(home);
  const chat = first.chats.command({ action: 'create', cwd: project, model: '', text: 'worktree', turnId: randomUUID() });
  const call = first.calls[0]!;
  const tmpShot = path.join(call.outputDir!, 'shot.png');
  fs.writeFileSync(tmpShot, temp);
  call.emit({ type: 'text', text: `[Temp](${tmpShot}) [Kept](screens/kept.png) [Gone](screens/gone.png)` });
  call.emit({ type: 'end' });
  first.close();

  fs.rmSync(project, { recursive: true, force: true });

  const second = openStack(home);
  t.after(() => second.close());
  second.chats.recover();

  const refs = Object.values(second.replyImages.listForChat(chat.id)).flat();
  assert.deepEqual(refs.map((r) => [r.caption, r.status]), [['Temp', 'ready'], ['Kept', 'ready'], ['Gone', 'missing']]);
  assert.ok(refs.every((r) => r.displayPath === undefined && r.canImport === undefined));
  const read = (imageId: string, requireRoot?: string) =>
    second.replyImages.readImage({ scope: 'chat', conversationId: chat.id, imageId, requireRoot });
  assert.ok(read(refs[0]!.id).bytes.equals(temp));
  assert.ok(read(refs[1]!.id).bytes.equals(kept));
  assert.throws(() => read(refs[2]!.id), { status: 404 });
  assert.throws(() => read(refs[0]!.id, project), { status: 404 });
  assert.throws(() => second.replyImages.listForChat(chat.id, { requireRoot: project }), { status: 404 });
  assert.throws(() => second.replyImages.readImage({ scope: 'chat', conversationId: randomUUID(), imageId: refs[0]!.id }), { status: 404 });
});
