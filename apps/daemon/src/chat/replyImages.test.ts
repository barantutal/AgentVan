import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { test, type TestContext } from 'node:test';
import {
  parseReplyImageLinks,
  REPLY_IMAGE_LIMITS,
  type ReplyImageRef,
} from '@agentvan/shared';
import { claudeChat } from '../adapters/claude-code/chat.ts';
import { openDb } from '../db.ts';
import { ProjectCatalog } from '../projects.ts';
import { buildServer, type ServerDeps } from '../server.ts';
import { Store } from '../store.ts';
import { ChatService, type ChatEvent, type ChatProvider } from './service.ts';
import { inspectImageBytes } from './imageInspect.ts';
import { ReplyImageService } from './replyImages.ts';

// --- Synthetic valid image generators (no external assets or personal files) ---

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

function makePng(width: number, height: number, rgb: [number, number, number] = [40, 140, 220]): Buffer {
  const sig = Buffer.from('89504e470d0a1a0a', 'hex');
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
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
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function makeJpeg(width: number, height: number): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);
  const sof0 = Buffer.alloc(19);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(17, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 3;
  sof0.set([1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1], 10);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00, 0x7f, 0x00]);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, app0, sof0, sos, eoi]);
}

function makeWebpLossless(width: number, height: number): Buffer {
  const payload = Buffer.alloc(8);
  payload[0] = 0x2f; // VP8L signature
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  payload.writeUInt32LE(bits >>> 0, 1);
  const chunk = Buffer.alloc(8 + payload.length);
  chunk.write('VP8L', 0, 4, 'ascii');
  chunk.writeUInt32LE(payload.length, 4);
  payload.copy(chunk, 8);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(4 + chunk.length, 4);
  header.write('WEBP', 8, 4, 'ascii');
  return Buffer.concat([header, chunk]);
}

test('parses ordinary links and Markdown image syntax while ignoring code, web and incomplete fragments', () => {
  const sample = [
    '[📱 New design](/tmp/example-screen.png)',
    '![Details](./screens/details.webp)',
    '[Before](screens/before.jpg) [After](screens/after.png)',
    '[Source](src/view.ts:42) · [Website](https://example.org)',
    '![Remote](https://example.org/banner.png)',
    '[Caps](./SHOT%20(1).PNG) and ![](file:///demo/sub/pic.JPEG)',
    'Inline `[ignored](/tmp/inline.png)` and `![ignored](./inline.webp)`',
    '```markdown',
    '[fenced](/tmp/fenced.png)',
    '![fenced](./fenced.jpg)',
    '```',
    'Streaming fragment: [📱 New design](/tmp/example-screen.p',
    'Another fragment: ![alt](./screens/part.png',
    '[line anchor](./screens/shot.png:10) and [hash](./screens/shot.png#L10)',
    '[bad scheme](data:image/png;base64,AAAA) and [host](file://other-host/a.png)',
  ].join('\n');

  const parsed = parseReplyImageLinks(sample);
  assert.deepEqual(
    parsed.map((c) => ({ syntax: c.syntax, caption: c.caption, path: c.path, href: c.href })),
    [
      { syntax: 'link', caption: '📱 New design', path: '/tmp/example-screen.png', href: '/tmp/example-screen.png' },
      { syntax: 'image', caption: 'Details', path: 'screens/details.webp', href: './screens/details.webp' },
      { syntax: 'link', caption: 'Before', path: 'screens/before.jpg', href: 'screens/before.jpg' },
      { syntax: 'link', caption: 'After', path: 'screens/after.png', href: 'screens/after.png' },
      { syntax: 'link', caption: 'Caps', path: 'SHOT (1).PNG', href: './SHOT%20(1).PNG' },
      { syntax: 'image', caption: '', path: '/demo/sub/pic.JPEG', href: 'file:///demo/sub/pic.JPEG' },
    ],
  );
  // Ensure leading '!' is consumed only for Markdown image syntax.
  assert.equal(sample.slice(parsed[0]!.start, parsed[0]!.end), '[📱 New design](/tmp/example-screen.png)');
  assert.equal(sample.slice(parsed[1]!.start, parsed[1]!.end), '![Details](./screens/details.webp)');
});

test('paired previews withhold partial paths at every split without hiding complete links or code', () => {
  const prefix = '[Source](src/app.ts:42) `[Example](/example.png)` [First](first.png) ';
  for (const link of [
    '[View](/private/screen(1).png "Title")',
    '![Detail](<file:///private/screen (1).png>)',
    '[/private/screen.png](/private/screen.png)',
  ]) {
    for (let i = link.indexOf('/private') + 1; i < link.length; i++) {
      let end: number | undefined;
      const links = parseReplyImageLinks(prefix + link.slice(0, i), Infinity, start => { end = start; });
      assert.equal(end, prefix.length);
      assert.deepEqual(links.map(l => l.href), ['first.png']);
    }
    assert.equal(parseReplyImageLinks(prefix + link, Infinity, () => assert.fail('complete link')).length, 2);
  }
});

test('inspects valid PNG, JPEG and WebP bytes and rejects malformed or oversized images', () => {
  const png = inspectImageBytes(makePng(320, 640));
  assert.deepEqual(png, { ok: true, mime: 'image/png', width: 320, height: 640, bytes: makePng(320, 640).length });

  const jpg = inspectImageBytes(makeJpeg(1280, 720));
  assert.deepEqual(jpg, { ok: true, mime: 'image/jpeg', width: 1280, height: 720, bytes: makeJpeg(1280, 720).length });

  const webp = inspectImageBytes(makeWebpLossless(480, 360));
  assert.deepEqual(webp, { ok: true, mime: 'image/webp', width: 480, height: 360, bytes: makeWebpLossless(480, 360).length });

  // Spoofed HTML bytes pretending to be an image.
  const spoofed = inspectImageBytes(Buffer.from('<html><script>alert(1)</script></html>'));
  assert.equal(spoofed.ok, false);
  assert.equal(spoofed.status, 'unsupported');

  // Corrupted PNG IDAT payload (valid header, undecodable compressed data).
  const badPng = makePng(16, 16);
  const idatIdx = badPng.indexOf('IDAT');
  badPng[idatIdx + 6] = (badPng[idatIdx + 6] ?? 0) ^ 0xff;
  const corrupt = inspectImageBytes(badPng);
  assert.equal(corrupt.ok, false);
  assert.equal(corrupt.status, 'invalid');

  // Oversized dimensions exceeding pixel / side limit.
  const hugeJpg = makeJpeg(REPLY_IMAGE_LIMITS.maxWidth + 1, 100);
  const overDim = inspectImageBytes(hugeJpg);
  assert.equal(overDim.ok, false);
  assert.equal(overDim.status, 'oversized');

  // Oversized byte length.
  const overBytes = inspectImageBytes(Buffer.alloc(REPLY_IMAGE_LIMITS.maxBytes + 1, 0));
  assert.equal(overBytes.ok, false);
  assert.equal(overBytes.status, 'oversized');
});

async function makeServerFixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-images-test-')));
  const home = path.join(root, 'home');
  const projectA = path.join(root, 'project-a');
  const projectB = path.join(root, 'project-b');
  const outsideTmp = path.join(root, 'outside-tmp');
  for (const dir of [home, projectA, projectB, outsideTmp, path.join(projectA, 'screens'), path.join(projectB, 'screens')]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = openDb(path.join(home, 'agentvan.db'));
  const store = new Store(db);
  const calls: Array<{ emit: (event: ChatEvent) => void; outputDir?: string }> = [];
  const provider: ChatProvider = (_chat, _resume, _text, emit, _images, opts) => {
    calls.push({ emit, outputDir: opts?.outputDir });
    return { interrupt() {}, close() {} };
  };

  let chats!: ChatService;
  const catalog = new ProjectCatalog({ store, chats: { list: () => chats.list() } });
  const replyImages = new ReplyImageService({ db, home, catalog, store });
  chats = new ChatService(
    db,
    { 'claude-code': provider, codex: provider, antigravity: provider },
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

  const host = '127.0.0.1:4777';
  const origin = 'http://' + host;
  const config = { allowedOrigins: [origin], token: 'test-token-1234', webDist: home, home };
  const app = await buildServer({ config, chats, store, replyImages } as unknown as ServerDeps);

  t.after(async () => {
    await app.close();
    chats.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const authHeaders = { host, origin, cookie: 'agentvan_token=test-token-1234' };
  return { root, home, projectA, projectB, outsideTmp, db, store, calls, chats, replyImages, app, authHeaders, host, origin };
}

test('enforces project boundaries, denies unregistered /tmp, traversal, symlinks and cross-chat reads, and supports explicit import', async (t) => {
  const { projectA, projectB, outsideTmp, calls, chats, app, authHeaders, db } = await makeServerFixture(t);

  const pngA = makePng(240, 420, [10, 120, 240]);
  const webpA = makeWebpLossless(320, 200);
  const jpgB = makeJpeg(600, 400);
  const tmpPng = makePng(180, 320, [200, 40, 80]);

  fs.writeFileSync(path.join(projectA, 'screens', 'after.png'), pngA);
  fs.writeFileSync(path.join(projectA, 'screens', 'details.webp'), webpA);
  fs.writeFileSync(path.join(projectA, 'screens', 'malformed.png'), 'not-a-png');
  fs.writeFileSync(path.join(projectB, 'screens', 'secret.jpg'), jpgB);
  const unregisteredPath = path.join(outsideTmp, 'example-screen.png');
  fs.writeFileSync(unregisteredPath, tmpPng);
  // Symlink inside Project A escaping to Project B.
  fs.symlinkSync(path.join(projectB, 'screens', 'secret.jpg'), path.join(projectA, 'screens', 'escape.jpg'));

  // Create Chat B first so Project B is also a known project in ProjectCatalog.
  const chatB = chats.command({ action: 'create', cwd: projectB, model: '', text: 'chat b', turnId: randomUUID() });
  calls[0]!.emit({ type: 'text', text: '![Project B](./screens/secret.jpg)' });
  calls[0]!.emit({ type: 'end' });

  // Create Chat A with mixed valid, denied, traversal, symlink, malformed, missing and unregistered links.
  const chatA = chats.command({ action: 'create', cwd: projectA, model: '', text: 'chat a', turnId: randomUUID() });
  const replyText = [
    `[📱 New design](${unregisteredPath})`,
    '![Details](./screens/details.webp)',
    `[After](${path.join(projectA, 'screens', 'after.png')})`,
    `[Other project](${path.join(projectB, 'screens', 'secret.jpg')})`,
    '[Traversal](../project-b/screens/secret.jpg)',
    '[Symlink](./screens/escape.jpg)',
    '[Malformed](./screens/malformed.png)',
    '[Missing](./screens/does-not-exist.png)',
    '[Source](src/view.ts:42) · [Website](https://example.org)',
  ].join('\n');
  calls[1]!.emit({ type: 'text', text: replyText });
  calls[1]!.emit({ type: 'end' });

  // Raw image bytes must never appear in SQLite chat_turns, while original Markdown stays verbatim.
  const turnJson = db.prepare<[string], string>('SELECT data FROM chat_turns WHERE chat_id = ?').pluck().get(chatA.id)!;
  const savedTurn = JSON.parse(turnJson) as { items: Array<{ kind: string; text?: string }> };
  assert.equal(savedTurn.items.find((i) => i.kind === 'assistant')?.text, replyText, 'original Markdown must be preserved');
  assert.ok(!turnJson.includes(pngA.toString('base64')), 'raw bytes must stay out of chat_turns');

  // Unauthenticated request rejected with 401; bad Host/Origin rejected with 403.
  const unauth = await app.inject({ method: 'GET', url: `/api/chats/${chatA.id}/images`, headers: { host: authHeaders.host } });
  assert.equal(unauth.statusCode, 401);
  const badOrigin = await app.inject({
    method: 'GET',
    url: `/api/chats/${chatA.id}/images`,
    headers: { ...authHeaders, origin: 'https://evil.example' },
  });
  assert.equal(badOrigin.statusCode, 403);

  const listRes = await app.inject({ method: 'GET', url: `/api/chats/${chatA.id}/images`, headers: authHeaders });
  assert.equal(listRes.statusCode, 200);
  const body = listRes.json() as { items: Record<string, ReplyImageRef[]> };
  const refs = Object.values(body.items).flat();
  const byHref = new Map(refs.map((r) => [r.href, r]));

  assert.equal(byHref.get(unregisteredPath)?.status, 'denied');
  assert.equal(byHref.get(unregisteredPath)?.canImport, true);
  assert.equal(byHref.get('./screens/details.webp')?.status, 'ready');
  assert.equal(byHref.get('./screens/details.webp')?.mime, 'image/webp');
  assert.equal(byHref.get('./screens/details.webp')?.width, 320);
  assert.equal(byHref.get('./screens/details.webp')?.height, 200);

  const afterRef = byHref.get(path.join(projectA, 'screens', 'after.png'))!;
  assert.equal(afterRef.status, 'ready');
  assert.equal(afterRef.mime, 'image/png');
  assert.equal(afterRef.width, 240);
  assert.equal(afterRef.height, 420);

  // Distinct known project root, traversal and symlink escape are denied.
  assert.equal(byHref.get(path.join(projectB, 'screens', 'secret.jpg'))?.status, 'denied');
  assert.equal(byHref.get('../project-b/screens/secret.jpg')?.status, 'denied');
  assert.equal(byHref.get('./screens/escape.jpg')?.status, 'denied');
  assert.equal(byHref.get('./screens/malformed.png')?.status, 'unsupported');
  assert.equal(byHref.get('./screens/does-not-exist.png')?.status, 'missing');

  // Fetch ready image (original & download) with safe headers.
  const imgRes = await app.inject({ method: 'GET', url: `/api/chats/${chatA.id}/images/${afterRef.id}`, headers: authHeaders });
  assert.equal(imgRes.statusCode, 200);
  assert.equal(imgRes.headers['content-type'], 'image/png');
  assert.equal(imgRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(imgRes.headers['cache-control'], 'private, no-store');
  assert.ok(Buffer.from(imgRes.rawPayload).equals(pngA));

  const dlRes = await app.inject({
    method: 'GET',
    url: `/api/chats/${chatA.id}/images/${afterRef.id}?download=1`,
    headers: authHeaders,
  });
  assert.equal(dlRes.statusCode, 200);
  assert.match(String(dlRes.headers['content-disposition']), /^attachment; filename="after\.png"$/);

  // Denied image cannot be fetched.
  const deniedRef = byHref.get(unregisteredPath)!;
  const deniedGet = await app.inject({ method: 'GET', url: `/api/chats/${chatA.id}/images/${deniedRef.id}`, headers: authHeaders });
  assert.equal(deniedGet.statusCode, 403);

  // Cross-conversation unauthorized read: Chat B cannot read Chat A's image ID.
  const crossGet = await app.inject({ method: 'GET', url: `/api/chats/${chatB.id}/images/${afterRef.id}`, headers: authHeaders });
  assert.equal(crossGet.statusCode, 404);

  // Explicit user import attaches bytes to the denied unregistered reference.
  const importRes = await app.inject({
    method: 'POST',
    url: `/api/chats/${chatA.id}/images/${deniedRef.id}/import`,
    headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
    payload: tmpPng,
  });
  assert.equal(importRes.statusCode, 200);
  const imported = importRes.json() as ReplyImageRef;
  assert.equal(imported.status, 'ready');
  assert.equal(imported.mime, 'image/png');
  assert.equal(imported.width, 180);
  assert.equal(imported.height, 320);

  const importedGet = await app.inject({ method: 'GET', url: `/api/chats/${chatA.id}/images/${deniedRef.id}`, headers: authHeaders });
  assert.equal(importedGet.statusCode, 200);
  assert.ok(Buffer.from(importedGet.rawPayload).equals(tmpPng));
});

test('traces a real Claude adapter producer writing a temporary screenshot to AGENTVAN_TURN_OUTPUT_DIR', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-images-producer-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });

  const pngBytes = makePng(200, 360, [30, 180, 110]);
  const scriptPath = path.join(root, 'fake-claude.mjs');
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const outDir = process.env.AGENTVAN_TURN_OUTPUT_DIR;
const png = Buffer.from(${JSON.stringify(pngBytes.toString('base64'))}, 'base64');
const target = path.join(outDir, 'example-screen.png');
fs.writeFileSync(target, png);

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: msg.request_id, response: { commands: [] } },
    }) + '\\n');
  } else if (msg.type === 'user') {
    process.stdout.write(JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: '[📱 New design](' + target + ')' }] },
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'success',
      session_id: '00000000-0000-4000-8000-000000000001',
    }) + '\\n');
    rl.close();
  }
});
`,
    { mode: 0o755 },
  );

  const db = openDb(path.join(home, 'agentvan.db'));
  const store = new Store(db);
  let chats!: ChatService;
  const catalog = new ProjectCatalog({ store, chats: { list: () => chats.list() } });
  const replyImages = new ReplyImageService({ db, home, catalog, store });
  chats = new ChatService(
    db,
    { 'claude-code': claudeChat(scriptPath) },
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

  const host = '127.0.0.1:4777';
  const origin = 'http://' + host;
  const config = { allowedOrigins: [origin], token: 'prod-token', webDist: home, home };
  const app = await buildServer({ config, chats, store, replyImages } as unknown as ServerDeps);

  t.after(async () => {
    await app.close();
    chats.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const done = new Promise<void>((resolve) => {
    chats.onIdle(() => resolve());
  });
  const chat = chats.command({ action: 'create', agent: 'claude-code', cwd: project, model: '', text: 'Take a screenshot', turnId: randomUUID() });
  await done;

  const headers = { host, origin, cookie: 'agentvan_token=prod-token' };
  const listRes = await app.inject({ method: 'GET', url: `/api/chats/${chat.id}/images`, headers });
  assert.equal(listRes.statusCode, 200);
  const refs = Object.values((listRes.json() as { items: Record<string, ReplyImageRef[]> }).items).flat();
  assert.equal(refs.length, 1);
  assert.equal(refs[0]!.caption, '📱 New design');
  assert.equal(refs[0]!.status, 'ready');
  assert.equal(refs[0]!.mime, 'image/png');
  assert.equal(refs[0]!.width, 200);
  assert.equal(refs[0]!.height, 360);

  const getRes = await app.inject({ method: 'GET', url: `/api/chats/${chat.id}/images/${refs[0]!.id}`, headers });
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.headers['content-type'], 'image/png');
  assert.ok(Buffer.from(getRes.rawPayload).equals(pngBytes));

  // Turn output directory must have been cleaned up after capture.
  const turnOutputsDir = path.join(home, 'turn-outputs');
  if (fs.existsSync(turnOutputsDir)) {
    assert.deepEqual(fs.readdirSync(turnOutputsDir), []);
  }
});

test('ignores 4-space indented code fences, blocks VP8X WebP decompression bombs, and rejects import on non-importable refs', async (t) => {
  // 1. Indented code fences inside Markdown list items must be ignored like top-level fences.
  const listWithIndentedFence = [
    '- Example usage:',
    '    ```markdown',
    '    ![Indented fence](./screens/ignored.png)',
    '    [Also ignored](/tmp/ignored.png)',
    '    ```',
    '- Actual preview: ![Real](./screens/real.png)',
  ].join('\n');
  const parsed = parseReplyImageLinks(listWithIndentedFence);
  assert.deepEqual(parsed.map((c) => c.href), ['./screens/real.png']);

  // 2. Extended WebP (VP8X) with matching inner VP8L dimensions succeeds, while oversized or mismatched inner VP8L fails.
  function makeExtendedWebp(canvasW: number, canvasH: number, innerW: number, innerH: number): Buffer {
    const vp8xPayload = Buffer.alloc(10);
    const cw = canvasW - 1;
    const ch = canvasH - 1;
    vp8xPayload[4] = cw & 0xff;
    vp8xPayload[5] = (cw >>> 8) & 0xff;
    vp8xPayload[6] = (cw >>> 16) & 0xff;
    vp8xPayload[7] = ch & 0xff;
    vp8xPayload[8] = (ch >>> 8) & 0xff;
    vp8xPayload[9] = (ch >>> 16) & 0xff;
    const vp8x = Buffer.alloc(8 + 10);
    vp8x.write('VP8X', 0, 4, 'ascii');
    vp8x.writeUInt32LE(10, 4);
    vp8xPayload.copy(vp8x, 8);

    const vp8lPayload = Buffer.alloc(8);
    vp8lPayload[0] = 0x2f;
    const bits = ((innerW - 1) & 0x3fff) | (((innerH - 1) & 0x3fff) << 14);
    vp8lPayload.writeUInt32LE(bits >>> 0, 1);
    const vp8l = Buffer.alloc(8 + vp8lPayload.length);
    vp8l.write('VP8L', 0, 4, 'ascii');
    vp8l.writeUInt32LE(vp8lPayload.length, 4);
    vp8lPayload.copy(vp8l, 8);

    const riff = Buffer.alloc(12);
    riff.write('RIFF', 0, 4, 'ascii');
    riff.writeUInt32LE(4 + vp8x.length + vp8l.length, 4);
    riff.write('WEBP', 8, 4, 'ascii');
    return Buffer.concat([riff, vp8x, vp8l]);
  }

  assert.deepEqual(inspectImageBytes(makeExtendedWebp(320, 240, 320, 240)), {
    ok: true,
    mime: 'image/webp',
    width: 320,
    height: 240,
    bytes: 46,
  });
  const webpBomb = inspectImageBytes(makeExtendedWebp(64, 64, 10_000, 10_000));
  assert.equal(webpBomb.ok, false);
  assert.equal(webpBomb.status, 'oversized');

  const webpMismatch = inspectImageBytes(makeExtendedWebp(320, 240, 100, 100));
  assert.equal(webpMismatch.ok, false);
  assert.equal(webpMismatch.status, 'invalid');

  // 3. Non-importable references (can_import = 0, e.g. symlink escape or malformed file) must reject import with 403.
  const { projectA, projectB, calls, chats, app, authHeaders } = await makeServerFixture(t);
  const validPng = makePng(64, 64, [10, 20, 30]);
  fs.writeFileSync(path.join(projectB, 'screens', 'target.png'), validPng);
  fs.symlinkSync(path.join(projectB, 'screens', 'target.png'), path.join(projectA, 'screens', 'escape.png'));
  fs.writeFileSync(path.join(projectA, 'screens', 'corrupt.png'), 'not-an-image');

  const chat = chats.command({ action: 'create', cwd: projectA, model: '', text: 'import guard', turnId: randomUUID() });
  calls[0]!.emit({ type: 'text', text: '[Escape](./screens/escape.png) [Corrupt](./screens/corrupt.png)' });
  calls[0]!.emit({ type: 'end' });

  const listRes = await app.inject({ method: 'GET', url: `/api/chats/${chat.id}/images`, headers: authHeaders });
  const refs = Object.values((listRes.json() as { items: Record<string, ReplyImageRef[]> }).items).flat();
  for (const ref of refs) {
    assert.equal(ref.canImport, undefined);
    const res = await app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/images/${ref.id}/import`,
      headers: { ...authHeaders, 'content-type': 'application/octet-stream' },
      payload: validPng,
    });
    assert.equal(res.statusCode, 403);
  }
});
