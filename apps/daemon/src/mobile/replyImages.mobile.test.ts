import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { test, type TestContext } from 'node:test';
import type { PhoneChatPage } from '@agentvan/shared';
import { ChatService, type ChatEvent, type ChatProvider } from '../chat/service.ts';
import { ReplyImageService } from '../chat/replyImages.ts';
import { loadConfig } from '../config.ts';
import { openDb } from '../db.ts';
import { ProjectCatalog } from '../projects.ts';
import { SearchIndex } from '../search.ts';
import { SessionService } from '../sessions.ts';
import { Store } from '../store.ts';
import { Approvals } from './approvals.ts';
import { Devices } from './devices.ts';
import { phoneServer } from './server.ts';
// @ts-ignore Plain JS Electron helper imported directly for paired remote client integration test
import { machineClient } from '../../../desktop/src/machines.js';

const HOST = 'mac.alpha.ts.net:8443';
const ORIGIN = 'https://' + HOST;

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

async function setupMobileFixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-mobile-img-')));
  const home = path.join(root, 'home');
  const projectA = path.join(root, 'project-a');
  const projectB = path.join(root, 'project-b');
  for (const dir of [home, path.join(home, 'phone'), path.join(projectA, 'screens'), path.join(projectB, 'screens')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(home, 'phone', 'index.html'), 'mobile');

  const config = loadConfig({ AGENTVAN_HOME: home, AGENTVAN_WEB_DIST: home });
  const db = openDb(path.join(home, 'agentvan.db'));
  const store = new Store(db);
  const search = new SearchIndex(db);
  const sessions = new SessionService(store);
  const devices = new Devices(home);
  devices.enable(ORIGIN);
  const approvals = new Approvals(store, sessions, () => {});

  const calls: Array<{ emit: (e: ChatEvent) => void; outputDir?: string }> = [];
  const provider: ChatProvider = (_chat, _resume, _text, emit, _images, opts) => {
    calls.push({ emit, outputDir: opts?.outputDir });
    return { interrupt() {}, close() {} };
  };

  let chats!: ChatService;
  const catalog = new ProjectCatalog({ store, chats: { list: () => chats.list() } });
  const replyImages = new ReplyImageService({ db, home, catalog, store });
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

  const app = await phoneServer(
    { config, store, sessions, search, chats, replyImages, adapters: new Map() } as any,
    devices,
    approvals,
  );

  t.after(async () => {
    await app.close();
    chats.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { root, home, projectA, projectB, devices, calls, chats, replyImages, app };
}

test('mobile listener serves authorized chat images without host paths and enforces instant revocation', async (t) => {
  const { projectA, projectB, devices, calls, chats, app } = await setupMobileFixture(t);

  const shotA = makePng(300, 520, [20, 140, 220]);
  const shotTemp = makePng(240, 400, [210, 60, 90]);
  const shotB = makePng(200, 200, [100, 100, 100]);
  fs.writeFileSync(path.join(projectA, 'screens', 'view.png'), shotA);
  fs.writeFileSync(path.join(projectB, 'screens', 'private.png'), shotB);

  const chatA = chats.command({ action: 'create', cwd: projectA, model: '', text: 'shared chat', turnId: randomUUID() });
  const tempPath = path.join(calls[0]!.outputDir!, 'temp-shot.png');
  fs.writeFileSync(tempPath, shotTemp);
  calls[0]!.emit({
    type: 'text',
    text: `[📱 New design](${tempPath})\n![Project shot](./screens/view.png)\n[Unregistered](/tmp/example-screen.png)`,
  });
  calls[0]!.emit({ type: 'end' });

  const chatB = chats.command({ action: 'create', cwd: projectB, model: '', text: 'unshared chat', turnId: randomUUID() });
  calls[1]!.emit({ type: 'text', text: '![Secret](./screens/private.png)' });
  calls[1]!.emit({ type: 'end' });

  // Pair a phone and grant ONLY projectA.
  const code = devices.invite().code;
  const pairRes = await app.inject({
    method: 'POST',
    url: '/pair',
    headers: { host: HOST, origin: ORIGIN },
    payload: { code, name: 'Test Phone' },
  });
  assert.equal(pairRes.statusCode, 200);
  const cookieHeader = pairRes.headers['set-cookie']!.toString().split(';')[0]!;
  const deviceId = devices.active[0]!.id;
  devices.allowProject(deviceId, projectA, 'chatProjects');
  const grantId = devices.active[0]!.chatProjects![0]!.id;

  const auth = { host: HOST, origin: ORIGIN, cookie: cookieHeader };

  // Fetch Chat A page -> includes verified image refs, zero host paths or import prompts leaked.
  const pageRes = await app.inject({ method: 'GET', url: `/api/chat/${chatA.id}`, headers: auth });
  assert.equal(pageRes.statusCode, 200);
  const rawBody = pageRes.body;
  assert.ok(!rawBody.includes(projectA), 'host project path must not appear in mobile image metadata');
  assert.ok(!rawBody.includes(tempPath));
  assert.ok(!rawBody.includes('/tmp/example-screen.png'));
  const page = pageRes.json() as PhoneChatPage;
  const assistant = page.messages.find((m) => m.kind === 'assistant')!;
  assert.equal(assistant.images?.length, 3);
  for (const img of assistant.images!) {
    assert.ok(assistant.text.includes('(' + img.href + ')'));
    assert.equal(img.displayPath, undefined);
    assert.equal(img.canImport, undefined);
  }

  const readyTemp = assistant.images!.find((i) => i.filename === 'temp-shot.png')!;
  const readyProject = assistant.images!.find((i) => i.filename === 'view.png')!;
  const deniedTmp = assistant.images!.find((i) => i.filename === 'example-screen.png')!;
  assert.equal(readyTemp.status, 'ready');
  assert.equal(readyProject.status, 'ready');
  assert.equal(deniedTmp.status, 'denied');

  // Serve thumbnail, original and download for both ready images.
  for (const [ref, expected] of [[readyTemp, shotTemp], [readyProject, shotA]] as const) {
    const thumb = await app.inject({ method: 'GET', url: `/api/chat/${chatA.id}/images/${ref.id}?variant=thumb`, headers: auth });
    assert.equal(thumb.statusCode, 200);
    assert.equal(thumb.headers['content-type'], 'image/png');
    assert.equal(thumb.headers['x-content-type-options'], 'nosniff');
    assert.equal(thumb.headers['cache-control'], 'private, no-store');
    assert.ok(Buffer.from(thumb.rawPayload).equals(expected));

    const dl = await app.inject({ method: 'GET', url: `/api/chat/${chatA.id}/images/${ref.id}?download=1`, headers: auth });
    assert.equal(dl.statusCode, 200);
    assert.match(String(dl.headers['content-disposition']), /^attachment; filename=/);
  }

  // Denied image returns 403; unshared Chat B returns 404.
  assert.equal((await app.inject({ method: 'GET', url: `/api/chat/${chatA.id}/images/${deniedTmp.id}`, headers: auth })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: `/api/chat/${chatB.id}`, headers: auth })).statusCode, 404);

  // Revoke folder grant -> subsequent reads immediately blocked!
  devices.removeProject(deviceId, grantId, 'chatProjects');
  assert.equal((await app.inject({ method: 'GET', url: `/api/chat/${chatA.id}/images/${readyTemp.id}`, headers: auth })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/api/chat/${chatA.id}/images/${readyProject.id}?download=1`, headers: auth })).statusCode, 404);

  // Re-grant folder, verify read works, then revoke the device -> immediate 401!
  devices.allowProject(deviceId, projectA, 'chatProjects');
  assert.equal((await app.inject({ method: 'GET', url: `/api/chat/${chatA.id}/images/${readyTemp.id}`, headers: auth })).statusCode, 200);
  devices.revoke(deviceId);
  assert.equal((await app.inject({ method: 'GET', url: `/api/chat/${chatA.id}/images/${readyTemp.id}`, headers: auth })).statusCode, 401);
});

test('paired remote desktop machineClient fetches authorized remote images and fails closed on revocation', async (t) => {
  const { home, projectA, devices, calls, chats, app } = await setupMobileFixture(t);
  const shot = makePng(180, 320, [50, 190, 140]);
  fs.writeFileSync(path.join(projectA, 'screens', 'remote.png'), shot);

  const chat = chats.command({ action: 'create', cwd: projectA, model: '', text: 'remote check', turnId: randomUUID() });
  calls[0]!.emit({ type: 'text', text: '[Remote shot](./screens/remote.png)' });
  calls[0]!.emit({ type: 'end' });

  // Bridge machineClient's fetch directly to Fastify app.inject (real HTTP parsing + cookie auth).
  const bridgeFetch = async (urlStr: string, init: any) => {
    const parsed = new URL(urlStr);
    const res = await app.inject({
      method: init.method ?? 'GET',
      url: parsed.pathname + parsed.search,
      headers: { host: parsed.host, ...(init.headers ?? {}) },
      payload: init.body,
    });
    const setCookie = res.headers['set-cookie'];
    const cookies = Array.isArray(setCookie) ? setCookie : setCookie ? [String(setCookie)] : [];
    const payloadBuf = Buffer.from(res.rawPayload);
    return {
      ok: res.statusCode >= 200 && res.statusCode < 300,
      status: res.statusCode,
      headers: {
        get: (name: string) => {
          const v = res.headers[name.toLowerCase()];
          return Array.isArray(v) ? v.join(', ') : v ? String(v) : null;
        },
        getSetCookie: () => cookies,
      },
      body: {
        async *[Symbol.asyncIterator]() {
          yield payloadBuf;
        },
        async cancel() {},
      },
    };
  };

  const clientHome = path.join(home, 'desktop-client');
  fs.mkdirSync(clientHome, { recursive: true });
  const fakeStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'keychain',
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
  };

  const handle = machineClient(clientHome, fakeStorage, bridgeFetch);
  const code = devices.invite().code;
  const paired = await handle({ op: 'pair', origin: ORIGIN, code });
  assert.ok(paired.data?.id);
  const machineId = paired.data.id;
  const deviceId = devices.active[0]!.id;
  devices.allowProject(deviceId, projectA, 'chatProjects');
  const grantId = devices.active[0]!.chatProjects![0]!.id;

  const history = await handle({ op: 'history', id: machineId, chat: chat.id });
  assert.ok(history.data);
  const assistant = history.data.messages.find((m: any) => m.kind === 'assistant');
  assert.equal(assistant.images.length, 1);
  assert.equal(assistant.images[0].status, 'ready');
  assert.equal(assistant.images[0].displayPath, undefined);

  const img = await handle({
    op: 'chatImage',
    id: machineId,
    chat: chat.id,
    imageId: assistant.images[0].id,
    variant: 'original',
  });
  assert.equal(img.data.mime, 'image/png');
  assert.ok(Buffer.from(img.data.data, 'base64').equals(shot));

  // Revoke folder grant -> machineClient fails closed.
  devices.removeProject(deviceId, grantId, 'chatProjects');
  const afterGrantRevoke = await handle({
    op: 'chatImage',
    id: machineId,
    chat: chat.id,
    imageId: assistant.images[0].id,
    variant: 'thumb',
  });
  assert.equal(afterGrantRevoke.error, 'missing');

  // Revoke device -> machineClient reports unpaired.
  devices.revoke(deviceId);
  const afterDeviceRevoke = await handle({
    op: 'chatImage',
    id: machineId,
    chat: chat.id,
    imageId: assistant.images[0].id,
    variant: 'thumb',
  });
  assert.equal(afterDeviceRevoke.error, 'unpaired');
});

test('a nested folder grant cannot read captured checkout siblings, including by ID', async (t) => {
  const { projectA, devices, calls, chats, replyImages, app } = await setupMobileFixture(t);
  const shared = path.join(projectA, 'screens');
  const file = path.join(projectA, 'private.png');
  const bytes = makePng(9, 12, [1, 2, 3]);
  fs.writeFileSync(file, bytes);
  const chat = chats.command({ action: 'create', cwd: shared, model: '', text: 'nested', turnId: randomUUID() },
    { root: projectA, files: [] });
  calls[0]!.emit({ type: 'text', text: '[Sibling](' + file + ')' });
  calls[0]!.emit({ type: 'end' });
  fs.unlinkSync(file);
  const ref = Object.values(replyImages.listForChat(chat.id)).flat()[0]!;
  assert.ok(replyImages.readImage({ scope: 'chat', conversationId: chat.id, imageId: ref.id }).bytes.equals(bytes));
  const pair = await app.inject({ method: 'POST', url: '/pair', headers: { host: HOST, origin: ORIGIN },
    payload: { code: devices.invite().code, name: 'Nested' } });
  const headers = { host: HOST, origin: ORIGIN, cookie: pair.headers['set-cookie']!.toString().split(';')[0]! };
  devices.allowProject(devices.active[0]!.id, shared, 'chatProjects');
  const url = '/api/chat/' + chat.id;
  for (const query of ['?variant=thumb', '?variant=original', '?download=1']) {
    assert.equal((await app.inject({ method: 'GET', url: url + '/images/' + ref.id + query, headers })).statusCode, 403);
  }
  const page = await app.inject({ method: 'GET', url, headers });
  assert.equal(page.statusCode, 200);
  assert.ok(!page.body.includes(projectA));
  const image = (page.json() as PhoneChatPage).messages.at(-1)!.images![0]!;
  assert.equal(image.status, 'denied');
  assert.equal(image.width, undefined);
});

test('paired history and handoff hide image paths split by streaming or the message limit', async t => {
  const { projectA, devices, calls, chats, app } = await setupMobileFixture(t);
  const chat = chats.command({ action: 'create', cwd: projectA, model: '', text: 'review', turnId: randomUUID() });
  const pair = await app.inject({ method: 'POST', url: '/pair', headers: { host: HOST, origin: ORIGIN },
    payload: { code: devices.invite().code, name: 'Preview' } });
  const headers = { host: HOST, origin: ORIGIN, cookie: pair.headers['set-cookie']!.toString().split(';')[0]! };
  devices.allowProject(devices.active[0]!.id, projectA, 'chatProjects');
  devices.setContinue(devices.active[0]!.id, true);
  const url = '/api/chat/' + chat.id;
  const call = calls[0]!;
  const dir = call.outputDir!;
  const fragment = 'See [Screen](<file://' + dir + '/screen (1)';
  call.emit({ type: 'text', text: fragment });
  const history = () => app.inject({ method: 'GET', url, headers });
  const partial = await history();
  assert.equal(partial.statusCode, 200);
  assert.ok(!partial.body.includes(dir));
  call.emit({ type: 'text', text: '.png>) [Web](https://example.org)' });
  call.emit({ type: 'text', separate: true, text: 'x'.repeat(4000 - fragment.length) + fragment + '.png>)' });
  call.emit({ type: 'end' });
  const page = await history();
  assert.equal(page.statusCode, 200);
  assert.ok(!page.body.includes(dir));
  const replies = (page.json() as PhoneChatPage).messages.filter(m => m.kind === 'assistant');
  assert.ok(replies[0]?.text.includes('[Screen](0.png) [Web](https://example.org)'));
  assert.ok(replies[1]?.truncated);
  assert.equal(replies[1]?.images, undefined);
  const handoff = await app.inject({ method: 'GET', url: url + '/handoff', headers });
  assert.equal(handoff.statusCode, 200);
  assert.ok(!handoff.body.includes(dir));
});

test('phone history limits preview resolution to the current page and visible text', async (t) => {
  const { projectA, devices, calls, chats, app } = await setupMobileFixture(t);
  const chat = chats.command({ action: 'create', cwd: projectA, model: '', text: 'history', turnId: randomUUID() });
  calls[0]!.emit({ type: 'text', text: '[Old](old.png)' });
  calls[0]!.emit({ type: 'end' });
  for (let i = 1; i <= 6; i++) {
    chats.command({ action: 'send', id: chat.id, previous: chats.get(chat.id).turnId, turnId: randomUUID(), text: 'next' });
    calls[i]!.emit({ type: 'text', text: 'x'.repeat(4000) + '[Hidden](hidden.png)' });
    calls[i]!.emit({ type: 'end' });
  }
  const allTurns = t.mock.method(chats, 'turns');
  const pair = await app.inject({ method: 'POST', url: '/pair', headers: { host: HOST, origin: ORIGIN },
    payload: { code: devices.invite().code, name: 'Paged' } });
  const headers = { host: HOST, origin: ORIGIN, cookie: pair.headers['set-cookie']!.toString().split(';')[0]! };
  devices.allowProject(devices.active[0]!.id, projectA, 'chatProjects');
  const url = '/api/chat/' + chat.id;
  const page = await app.inject({ method: 'GET', url, headers });
  assert.equal(page.statusCode, 200);
  assert.ok(!page.body.includes('hidden.png'));
  const older = await app.inject({ method: 'GET', url: url + '?before=' + page.json().before, headers });
  assert.equal(older.statusCode, 200);
  assert.equal(older.json().messages.at(-1).images[0].filename, 'old.png');
  assert.equal(allTurns.mock.callCount(), 0);
});

test('phone polling never clobbers desktop access on uncaptured checkout siblings and sanitizes duplicate, bracketed or >24 links', async (t) => {
  const { projectA, devices, calls, chats, replyImages, app } = await setupMobileFixture(t);
  const shared = path.join(projectA, 'screens');
  const siblingFile = path.join(projectA, 'uncaptured-sibling.png');
  const bracketFile = path.join(shared, 'shot[1].png');
  const siblingBytes = makePng(24, 24, [40, 90, 200]);
  const bracketBytes = makePng(16, 16, [200, 120, 40]);
  fs.writeFileSync(siblingFile, siblingBytes);
  fs.writeFileSync(bracketFile, bracketBytes);

  const chat = chats.command(
    { action: 'create', cwd: shared, model: '', text: 'nested uncaptured', turnId: randomUUID() },
    { root: projectA, files: [] },
  );
  const overflowLinks = Array.from({ length: 26 }, (_, idx) => `[Extra ${idx}](${path.join(projectA, `extra-${idx}.png`)})`).join(' ');
  calls[0]!.emit({
    type: 'text',
    text: [
      `[Sibling](${siblingFile})`,
      `[${bracketFile}](${bracketFile})`,
      `[Again](./shot%5B1%5D.png) [Duplicate](./shot%5B1%5D.png)`,
      overflowLinks,
    ].join('\n'),
  });
  calls[0]!.emit({ type: 'end' });

  // Simulate a legacy/uncaptured project reference (blob_digest = NULL) evaluated on desktop first.
  chats['db'].prepare("UPDATE reply_images SET blob_digest = NULL WHERE filename = 'uncaptured-sibling.png'").run();
  const desktopMapBefore = replyImages.listForChat(chat.id);
  const siblingRef = Object.values(desktopMapBefore).flat().find((r) => r.filename === 'uncaptured-sibling.png')!;
  assert.equal(siblingRef.status, 'ready');

  // Pair phone granted ONLY `shared` (`projectA/screens`), then poll `/api/chat/:id` and `/api/chat/:id/handoff`.
  const pair = await app.inject({
    method: 'POST',
    url: '/pair',
    headers: { host: HOST, origin: ORIGIN },
    payload: { code: devices.invite().code, name: 'Nested Guard' },
  });
  const headers = { host: HOST, origin: ORIGIN, cookie: pair.headers['set-cookie']!.toString().split(';')[0]! };
  const devId = devices.active[0]!.id;
  devices.allowProject(devId, shared, 'chatProjects');
  devices.setContinue(devId, true);

  const pageRes = await app.inject({ method: 'GET', url: `/api/chat/${chat.id}`, headers });
  assert.equal(pageRes.statusCode, 200);
  // Zero host paths may appear even past the 24-preview cap.
  assert.ok(!pageRes.body.includes(projectA), 'mobile response must strip host paths even beyond 24 links');
  const msg = (pageRes.json() as PhoneChatPage).messages.find((m) => m.kind === 'assistant')!;
  // Duplicate `./shot%5B1%5D.png` must not push duplicate ReplyImageRef IDs.
  const ids = (msg.images ?? []).map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length, 'mobile image metadata must deduplicate repeated hrefs');
  // Sibling is denied to phone, while Desktop readImage MUST still succeed without being poisoned!
  assert.equal(msg.images?.find((i) => i.filename === 'uncaptured-sibling.png')?.status, 'denied');
  assert.ok(
    replyImages.readImage({ scope: 'chat', conversationId: chat.id, imageId: siblingRef.id }).bytes.equals(siblingBytes),
    'phone poll must not corrupt desktop access to uncaptured checkout sibling images',
  );

  const handoffRes = await app.inject({ method: 'GET', url: `/api/chat/${chat.id}/handoff`, headers });
  assert.equal(handoffRes.statusCode, 200);
  assert.ok(!handoffRes.body.includes(projectA), 'mobile handoff prompt must strip all host image paths');
});
