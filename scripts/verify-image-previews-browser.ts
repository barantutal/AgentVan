import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { openDb } from '../apps/daemon/src/db.ts';
import { ProjectCatalog } from '../apps/daemon/src/projects.ts';
import { ChatService, type ChatEvent, type ChatProvider } from '../apps/daemon/src/chat/service.ts';
import { ReplyImageService } from '../apps/daemon/src/chat/replyImages.ts';
import { buildServer, type ServerDeps } from '../apps/daemon/src/server.ts';
import { Settings } from '../apps/daemon/src/settings.ts';
import { Store } from '../apps/daemon/src/store.ts';
import { SearchIndex } from '../apps/daemon/src/search.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const webDist = path.join(repoRoot, 'apps', 'web', 'dist');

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

async function main() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-browser-check-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(project, 'screens'), { recursive: true });

  // Synthetic fixtures: portrait, landscape, tiny, and a 4th image we'll remove to verify failed full-size load.
  fs.writeFileSync(path.join(project, 'screens', 'portrait.png'), makePng(390, 844, [45, 130, 210]));
  fs.writeFileSync(path.join(project, 'screens', 'landscape.png'), makePng(1280, 720, [70, 170, 110]));
  fs.writeFileSync(path.join(project, 'screens', 'tiny.png'), makePng(48, 48, [220, 140, 40]));
  const ephemeralPath = path.join(project, 'screens', 'ephemeral.png');
  fs.writeFileSync(ephemeralPath, makePng(640, 480, [160, 80, 190]));

  const db = openDb(path.join(home, 'agentvan.db'));
  const store = new Store(db);
  const settings = new Settings(db, {});
  const search = new SearchIndex(db);
  const calls: Array<{ emit: (e: ChatEvent) => void }> = [];
  const provider: ChatProvider = (_chat, _resume, _text, emit) => {
    calls.push({ emit });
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
    replyImages,
  );
  replyImages.bindChats(chats);

  // Seed enough turns to make the conversation scrollable, then finish with mixed image examples.
  const chat = chats.command({
    action: 'create',
    cwd: project,
    model: '',
    text: 'Image preview browser check',
    turnId: randomUUID(),
  });
  const filler = Array.from({ length: 18 }, (_, i) => `Paragraph ${i + 1}: synthetic conversation filler line for scrolling checks.`).join('\n\n');
  calls[0]!.emit({ type: 'text', text: filler });
  calls[0]!.emit({ type: 'end' });

  chats.command({
    action: 'send',
    id: chat.id,
    previous: chat.turnId,
    turnId: randomUUID(),
    text: 'Show the screenshots',
  });
  const reply = [
    '[📱 Portrait](./screens/portrait.png) ![Landscape](./screens/landscape.png)',
    '![Tiny](./screens/tiny.png) [Ephemeral](./screens/ephemeral.png)',
    '[📱 New design](/tmp/example-screen.png)',
    '[Missing](./screens/missing.png)',
    '[Source](src/view.ts:42) · [Website](https://example.org) · ![Remote](https://example.org/banner.png)',
  ].join('\n\n');
  calls[1]!.emit({ type: 'text', text: reply });
  calls[1]!.emit({ type: 'end' });
  // Keep ephemeral.png uncaptured (lazy legacy mode) so deleting its source file exercises failed full-size load.
  db.prepare("UPDATE reply_images SET blob_digest = NULL WHERE filename = 'ephemeral.png'").run();

  const token = 'browser-check-token-0123456789abcdef';
  const config = {
    home,
    port: 0,
    host: '127.0.0.1' as const,
    dev: false,
    dbPath: path.join(home, 'agentvan.db'),
    token,
    tmuxSocket: 'test',
    tmuxConfPath: path.join(home, 'tmux.conf'),
    pluginDir: path.join(home, 'plugin'),
    webDist,
    claudeProjectsDir: path.join(home, 'claude'),
    allowedOrigins: [] as string[],
    memoryDir: path.join(home, 'memory'),
    summaries: { model: 'haiku' },
  };

  // Bind an ephemeral port first by picking a free port via net.
  const { createServer } = await import('node:net');
  const port = await new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const p = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
  config.port = port;
  config.allowedOrigins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];

  const app = await buildServer({
    config,
    chats,
    replyImages,
    store,
    settings,
    search,
    sessions: { list: () => [], markSeen: () => {} },
    terminals: { list: () => [] },
    indexer: { state: { done: 0, total: 0, running: false } },
    adapters: new Map(),
    episodes: { get: () => null, list: () => [] },
    memory: { list: () => [], scopes: () => [] },
    mcp: {},
    notifier: { panelConnected: () => {}, panelClosed: () => {} },
    accounts: { list: () => [] },
    orchestration: { summaries: () => [] },
    reviews: { list: () => [] },
  } as unknown as ServerDeps);

  await app.listen({ host: '127.0.0.1', port });
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const electronBin = path.resolve(repoRoot, '../../node_modules/.bin/electron');
    const bin = fs.existsSync(electronBin) ? electronBin : 'electron';
    const checkScript = path.join(repoRoot, 'scripts', 'electron-browser-check.cjs');

    const output = await new Promise<string>((resolve, reject) => {
      const electronData = path.join(root, 'electron-data');
      const child = spawn(bin, [checkScript, baseUrl, token, chat.id, ephemeralPath, `--user-data-dir=${electronData}`], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d.toString()));
      child.stderr.on('data', (d) => (stderr += d.toString()));
      child.on('close', (code) => {
        if (code === 0) resolve(stdout);
        else reject(new Error(`Electron browser check exited ${code}:\n${stderr}\n${stdout}`));
      });
    });

    const parsed = JSON.parse(output.trim().slice(output.indexOf('{')));
    assert.equal(parsed.ok, true);
    const { layoutMetrics, interactionResults } = parsed;
    assert.equal(layoutMetrics.brokenImgs, 0);
    assert.equal(layoutMetrics.hasCodeBtn, true);
    assert.equal(layoutMetrics.hasWebLink, true);
    assert.equal(layoutMetrics.hasRemoteImg, false);
    assert.equal(interactionResults.scrollPreserved, true);
    assert.equal(interactionResults.draftPreserved, true);
    assert.equal(parsed.failedLoadVerified, true);

    const portrait = layoutMetrics.imgBoxes.find((b: { alt: string }) => b.alt.includes('Portrait'));
    const landscape = layoutMetrics.imgBoxes.find((b: { alt: string }) => b.alt.includes('Landscape'));
    const tiny = layoutMetrics.imgBoxes.find((b: { alt: string }) => b.alt.includes('Tiny'));
    assert.ok(portrait && portrait.renderHeight <= 360 && portrait.renderWidth < portrait.renderHeight, 'Portrait kept whole within 360px');
    assert.ok(landscape && landscape.renderWidth <= 480 && landscape.renderWidth > landscape.renderHeight, 'Landscape constrained within 480px');
    assert.ok(tiny && tiny.renderWidth <= 48 && tiny.renderHeight <= 48, 'Tiny original must not be enlarged');

    console.log('Browser verification PASSED:', JSON.stringify(parsed, null, 2));
  } finally {
    await app.close();
    chats.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
