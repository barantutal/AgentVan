// macOS: npm run build && node_modules/.bin/electron apps/desktop/tests/menu-bar.smoke.mjs
// Isolated desktop profile, local fixture daemon and the real packaged panel code.
import { app, BrowserWindow, nativeImage, Tray } from 'electron';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocketServer } from 'ws';

assert.equal(process.platform, 'darwin');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-menu-test-'));
app.setPath('userData', home);
app.once('quit', () => fs.rmSync(home, { recursive: true, force: true }));
const dist = path.resolve(import.meta.dirname, '../../web/dist');
const token = randomUUID();
fs.writeFileSync(path.join(home, 'token'), token);
const launches = [];
const server = createServer(async (req, res) => {
  if (req.url === '/auth?token=' + token) return res.writeHead(302, { location: '/' }).end();
  if (req.url === '/api/agents') return res.end(JSON.stringify([{ kind: 'codex', installed: true }]));
  if (req.url === '/api/terminals' && req.method === 'POST') {
    let raw = '';
    for await (const part of req) raw += part;
    const request = JSON.parse(raw);
    launches.push(request);
    return res.end(JSON.stringify({ terminal: { ...request, id: 't12345678', createdAt: new Date().toISOString(),
      currentSessionId: null, closedAt: null } }));
  }
  const file = req.url === '/' ? 'index.html' : /^\/assets\/[\w.-]+$/.test(req.url) ? req.url : '';
  if (!file || !fs.existsSync(path.join(dist, file))) return res.writeHead(404).end();
  res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
  res.end(fs.readFileSync(path.join(dist, file)));
});
let events, menu, tray;
new WebSocketServer({ server }).on('connection', (socket, req) => {
  if (req.url === '/ws/events') events = socket;
});
const setContextMenu = Tray.prototype.setContextMenu;
Tray.prototype.setContextMenu = function (value) {
  setContextMenu.call(this, value);
  tray = this;
  menu = value;
};
async function until(test, description) {
  for (let i = 0; i < 160; i++) {
    if (await test()) return;
    await wait(50);
  }
  throw Error('Timed out waiting for ' + description);
}

async function smoke() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  process.env.AGENTVAN_PORT = String(server.address().port);
  process.env.AGENTVAN_HOME = home;
  process.env.AGENTVAN_WEB_DIST = dist;
  await import('../src/main.js');
  await until(() => events && BrowserWindow.getAllWindows()[0]?.isVisible(), 'panel');
  const [win] = BrowserWindow.getAllWindows();
  const chat = { id: randomUUID(), turnId: randomUUID(), agent: 'codex', cwd: '/demo/Atlas',
    turnStartedAt: new Date(Date.now() - 8 * 60_000).toISOString(),
    dailyUsage: { midnight: new Date().setHours(0, 0, 0, 0), tokens: 12345, costUsd: 0.35 },
    title: 'Private task', updatedAt: new Date().toISOString(), model: '', status: 'working' };
  events.send(JSON.stringify({ type: 'snapshot', sessions: [], terminals: [], episodes: [], indexing: { running: false },
    chatAgents: ['codex'], chats: [chat] }));
  await until(() => tray?.getTitle() === '▶ 1', 'running count');
  assert.equal(menu.items[1].label, 'Codex · Atlas · Chat · 8m');
  assert.ok(menu.items.some(item => item.label === 'Today · 12,345 tokens · $0.35 reported'));
  win.close();
  assert.equal(win.isVisible(), false);
  events.send(JSON.stringify({ type: 'chat', chat: { ...chat, status: 'approval' } }));
  await until(() => tray.getTitle() === '! 1', 'hidden window approval');
  assert.equal(win.isVisible(), false);
  assert.equal(menu.items[1].label, 'Codex · Atlas · Chat request · <1m');
  menu.items[1].click();
  await until(() => win.isVisible() && win.webContents.executeJavaScript('sessionStorage.getItem("agentvan.chat") === "' + chat.id + '"'), 'chat navigation');
  events.send(JSON.stringify({ type: 'chat', chat: { ...chat, status: 'ready' } }));
  await until(() => tray.getTitle() === '', 'idle menu');
  assert.equal(menu.items[0].label, 'No active agents');
  const icon = nativeImage.createFromPath(path.resolve(import.meta.dirname, '../src/menuBarTemplate.png'));
  assert.deepEqual(icon.getSize(), { width: 20, height: 18 });
  assert.deepEqual(icon.getScaleFactors(), [1, 2]);
  assert.ok(icon.isTemplateImage());
  const width = tray.getBounds().width;
  assert.ok(width >= 20 && width <= 40, 'Unexpected idle tray width: ' + width);
  const previous = events;
  previous.close();
  await until(() => tray.getTitle() === '–', 'disconnect');
  assert.equal(menu.items[0].label, 'Disconnected');
  await until(() => events !== previous, 'reconnection');
  assert.equal(tray.getTitle(), '–');
  events.send(JSON.stringify({ type: 'snapshot', sessions: [], terminals: [], episodes: [], indexing: { running: false },
    chatAgents: ['codex'], chats: [chat] }));
  await until(() => tray.getTitle() === '▶ 1', 'fresh snapshot');
  await until(() => menu.items.find(item => item.label === 'Start Agent')?.submenu?.items.length === 1, 'installed agents');
  const agent = menu.items.find(item => item.label === 'Start Agent').submenu.items[0];
  assert.equal(agent.label, 'Codex');
  assert.equal(agent.submenu.items[0].label, 'Atlas');
  win.close();
  agent.submenu.items[0].click();
  await until(() => win.isVisible() && launches.length === 1, 'quick launch');
  assert.deepEqual(launches, [{ agentKind: 'codex', cwd: '/demo/Atlas', profile: 'full' }]);
  console.log('macOS tray, elapsed time, usage, quick launch, background navigation and reconnect passed.');
}

smoke().then(() => app.quit()).catch(error => {
  console.error(error);
  app.exit(1);
});
