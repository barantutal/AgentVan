// Run after npm run build with electron apps/desktop/tests/machines.smoke.mjs.
// Uses an isolated profile, real preload and built panel. No network beyond loopback.
import { app, BrowserWindow, ipcMain } from 'electron';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { machineClient } from '../src/machines.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-desktop-test-'));
app.setPath('userData', home);
app.once('quit', () => fs.rmSync(home, { recursive: true, force: true }));
const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, '../../web/dist');
const server = createServer((req, res) => {
  const file = req.url === '/' ? 'index.html' : /^\/assets\/[\w.-]+$/.test(req.url) ? req.url : '';
  if (!file || !fs.existsSync(path.join(dist, file))) { res.writeHead(404); res.end(); return; }
  res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
  res.end(fs.readFileSync(path.join(dist, file)));
});
const id = randomUUID();
const sent = [];
const client = machineClient(home, { isEncryptionAvailable: () => false }, async (url, init) => {
  const { pathname, hostname } = new URL(url);
  const host = hostname.split('.')[0];
  if (pathname === '/pair') return Response.json({}, { headers: { 'set-cookie': '__Host-agentvan_phone=' + 'a'.repeat(64) } });
  if (host === 'sleep') throw Error('offline');
  if (pathname === '/api/state') return Response.json({
    canCreateChat: true, canContinue: true,
    chats: [{ id, turnId: 'turn', grant: host, agent: 'codex', status: 'ready', title: 'Shared task',
      project: 'Atlas', updatedAt: new Date().toISOString(), model: 'Default', action: 'send' }],
  });
  if (pathname === '/api/chats/options') return Response.json({ ticket: 'ticket',
    projects: [{ id: 'folder', name: 'Atlas' }], agents: [{ agent: 'codex', models: [] }] });
  if (init.method === 'POST') {
    sent.push({ host, pathname, ...JSON.parse(init.body) });
    return Response.json({ ok: true, id });
  }
  return Response.json({ messages: [{ kind: 'assistant', text: 'Response from ' + host }], turnId: 'turn' });
});
app.whenReady().then(async () => {
  for (const host of ['alpha', 'beta', 'sleep']) await client({ op: 'pair', origin: 'https://' + host + '.example.ts.net', code: '00000000' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const win = new BrowserWindow({ width: 1160, height: 760, show: false,
    webPreferences: { preload: path.join(here, '../src/preload.cjs'), sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  ipcMain.handle('agentvan:machines', (event, input) => {
    assert.equal(event.senderFrame, win.webContents.mainFrame);
    return client(input);
  });
  for (const name of ['getStatus', 'getPreferences']) ipcMain.handle('agentvan:updates:' + name, () => null);
  await win.loadURL('http://127.0.0.1:' + server.address().port);
  const evaluate = script => win.webContents.executeJavaScript(script);
  const until = async script => {
    for (let n = 0; n < 80; n++) {
      if (await evaluate(script)) return;
      await wait(100);
    }
    throw Error('Timed out: ' + script + '\n' + await evaluate('document.body.innerText'));
  };
  const button = name => '[...document.querySelectorAll("dialog button")].find(b => b.textContent.trim() === "' + name + '")';
  const selectChat = host => evaluate('[...document.querySelectorAll("dialog aside button")].find(b => b.textContent.includes("' + host + '")).click()');
  const type = value => evaluate('(() => { const el = document.querySelector("dialog textarea"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(el, "' + value + '"); el.dispatchEvent(new Event("input", { bubbles:true })) })()');
  await until('document.querySelector(\'button[aria-label="Machines"]\') !== null');
  await evaluate('document.querySelector(\'button[aria-label="Machines"]\').click()');
  await until('document.querySelectorAll("dialog aside button").length === 2 && document.body.innerText.includes("Unavailable")');
  if (process.env.AGENTVAN_TEST_CAPTURE) {
    await wait(1000);
    fs.writeFileSync(process.env.AGENTVAN_TEST_CAPTURE, (await win.webContents.capturePage()).toPNG());
  }
  await selectChat('alpha');
  await until('document.body.innerText.includes("Response from alpha")');
  await type('alpha draft');
  await selectChat('beta');
  await until('document.body.innerText.includes("Response from beta")');
  assert.equal(await evaluate('document.querySelector("dialog textarea").value'), '');
  await type('hello beta');
  await until(button('Send message') + '?.disabled === false');
  await evaluate(button('Send message') + '.click()');
  await until('document.querySelector("dialog textarea").value === ""');
  assert.deepEqual(sent, [{ host: 'beta', pathname: '/api/chat/' + id, action: 'send', text: 'hello beta', turnId: 'turn', grant: 'beta' }]);
  await selectChat('alpha');
  await until('document.querySelector("dialog textarea")?.value === "alpha draft"');
  await evaluate(button('Overview') + '.click()');
  await until('document.querySelectorAll("dialog article").length === 4');
  await evaluate('[...document.querySelectorAll("dialog article")].find(el => el.textContent.includes("beta")).querySelector("button").click()');
  await until('document.querySelectorAll("dialog article").length === 1');
  await evaluate(button('New chat') + '.click()');
  await until('!!document.querySelector("dialog textarea")');
  await type('new task');
  await evaluate(button('Start chat') + '.click()');
  await until('document.body.innerText.includes("Response from beta")');
  assert.equal(sent[1].host, 'beta');
  assert.equal(sent[1].pathname, '/api/chats');
  assert.equal(sent[1].project, 'folder');
  console.log('Desktop machine switching, draft isolation, message and launch routing passed.');
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
