// Run after npm run build with electron apps/desktop/tests/machines.smoke.mjs.
// Uses an isolated profile, real preload and built panel. No network beyond loopback.
import { app, BrowserWindow, ipcMain } from 'electron';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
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
const local = { id: randomUUID(), turnId: randomUUID(), agent: 'codex', cwd: home, status: 'ready',
  updatedAt: new Date().toISOString(), model: '', title: 'Local task' };
const localPosts = [];
const server = createServer(async (req, res) => {
  if (req.url === '/api/resources') return res.end(JSON.stringify({ cpu: 0, ram: 64, disk: 91 }));
  if (req.url === '/api/chats/' + local.id + '/machine-handoff')
    return res.end(JSON.stringify({ turnId: local.turnId, prompt: 'Review local task', readOnly: true }));
  if (req.url === '/api/chat-preferences') return res.end(JSON.stringify({ projectId: 'pinned', rules: [] }));
  if (req.url === '/api/chats' && req.method === 'POST') {
    let data = '';
    for await (const chunk of req) data += chunk;
    localPosts.push(JSON.parse(data));
    return res.end(JSON.stringify(local));
  }
  const file = req.url === '/' ? 'index.html' : /^\/assets\/[\w.-]+$/.test(req.url) ? req.url : '';
  if (!file || !fs.existsSync(path.join(dist, file))) { res.writeHead(404); res.end(); return; }
  res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
  res.end(fs.readFileSync(path.join(dist, file)));
});
const id = randomUUID();
const events = new WebSocketServer({ server });
let panel;
events.on('connection', (socket, req) => {
  if (req.url === '/ws/events') panel = socket;
});
const sent = [];
let sourceTurn = 'turn';
let lostLaunch;
const gitRequests = [];
const base = 'a'.repeat(40);
let patch = 'diff --git a/sample b/sample\n@@ -1 +1 @@\n-old\n+new\n';
const client = machineClient(home, { isEncryptionAvailable: () => false }, async (url, init) => {
  const { pathname, hostname } = new URL(url);
  const host = hostname.split('.')[0];
  if (pathname === '/pair') return Response.json({}, { headers: { 'set-cookie': '__Host-agentvan_phone=' + 'a'.repeat(64) } });
  if (host === 'sleep') throw Error('offline');
  if (pathname === '/api/state') return Response.json({
    resources: host === 'alpha' ? { cpu: 33, ram: 78, disk: 50 } : undefined,
    canCreateChat: true, canContinue: true,
    chats: [{ id, turnId: 'turn', grant: host, agent: 'codex', status: 'ready', title: 'Shared task',
      project: 'Atlas', updatedAt: new Date().toISOString(), model: 'Default', action: 'send' }],
  });
  if (pathname.endsWith('/handoff')) return Response.json({
    turnId: sourceTurn, grant: host, prompt: 'Review the draft from ' + host, readOnly: false,
  });
  if (pathname.endsWith('/machine-patch')) return Response.json({ turnId: sourceTurn, grant: host, base, patch });
  if (pathname === '/api/handoff-git') {
    const data = JSON.parse(init.body);
    gitRequests.push({ host, ...data });
    return Response.json({ applied: !!data.patch });
  }
  if (pathname === '/api/chats/options') return Response.json({ ticket: 'ticket', machineHandoff: true,
    projects: [{ id: 'folder', name: 'Atlas', gitHandoff: true }], agents: [{ agent: 'codex', models: [] }] });
  if (init.method === 'POST') {
    if (host === 'alpha' && JSON.parse(init.body).handoff && !lostLaunch) {
      lostLaunch = init.body;
      throw new Error('Lost chat response after applying changes');
    }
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
  ipcMain.handle('agentvan:pickDirectory', () => home);
  await win.loadURL('http://127.0.0.1:' + server.address().port);
  const evaluate = script => win.webContents.executeJavaScript(script).catch(error => {
    throw new Error('Failed renderer script: ' + script, { cause: error });
  });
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
  await until('document.querySelector("dialog article dl")?.textContent.includes("91%")');
  const meters = await evaluate('[...document.querySelectorAll("dialog article")].map(el => [...el.querySelectorAll("dl dd")].map(d => d.textContent))');
  assert.deepEqual(meters[0], ['0%', '64%', '91%']);
  assert.deepEqual(meters[1], ['33%', '78%', '50%']);
  assert.deepEqual(meters.slice(2), [['—', '—', '—'], ['—', '—', '—']]);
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
  const choose = (name, value) => evaluate(`(() => {
    const el = document.querySelector('select[aria-label="${name}"]');
    el.value = [...el.options].find(o => o.textContent.includes("${value}")).value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  const start = button('Start on destination');
  await evaluate(button('Continue on another machine') + '.click()');
  await until(`document.querySelector('dialog dialog textarea')?.value === 'Review the draft from beta'`);
  assert.equal(await evaluate(`document.querySelector('dialog dialog select').innerText.includes('beta')`), false);
  await choose('Destination machine', 'alpha');
  await until(`!!document.querySelector('select[aria-label="Destination folder"]')`);
  assert.equal(await evaluate(start + '.disabled'), true);
  await choose('Destination folder', 'Atlas');
  await evaluate(`(() => {
    const el = document.querySelector('dialog dialog textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, 'Reviewed text');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(start + '?.disabled === false');
  if (process.env.AGENTVAN_HANDOFF_CAPTURE) {
    await wait(200);
    fs.writeFileSync(process.env.AGENTVAN_HANDOFF_CAPTURE, (await win.webContents.capturePage()).toPNG());
  }
  sourceTurn = 'different';
  await evaluate(start + '.click()');
  await until('document.body.innerText.includes("The source changed")');
  assert.equal(sent.length, 2);
  sourceTurn = 'turn';
  await evaluate(button('Review Git changes') + '.click()');
  const apply = button('Apply and start');
  await until(apply + '?.disabled === true');
  assert.deepEqual(gitRequests, [{ host: 'alpha', ticket: 'ticket', project: 'folder', base }]);
  const checkbox = 'document.querySelector("dialog dialog input[type=checkbox]")';
  await evaluate(checkbox + '.click()');
  await until(apply + '?.disabled === false');
  if (process.env.AGENTVAN_GIT_CAPTURE) {
    await evaluate('document.querySelector("dialog dialog footer").scrollIntoView()');
    await wait(200);
    fs.writeFileSync(process.env.AGENTVAN_GIT_CAPTURE, (await win.webContents.capturePage()).toPNG());
  }
  const originalDiff = patch;
  patch += '+another change\n';
  await evaluate(apply + '.click()');
  await until('document.body.innerText.includes("Remove the diff")');
  assert.equal(gitRequests.length, 1);
  assert.equal(sent.length, 2);
  patch = originalDiff;
  await evaluate(apply + '.click()');
  await until(button('Retry handoff') + '?.disabled === false');
  await evaluate(button('Retry handoff') + '.click()');
  await until('document.body.innerText.includes("Response from alpha")');
  assert.equal(gitRequests.length, 2);
  assert.deepEqual({ host: 'alpha', pathname: '/api/chats', ...JSON.parse(lostLaunch) }, sent[2]);
  assert.deepEqual(gitRequests[1], { host: 'alpha', ticket: 'ticket', project: 'folder', base, patch });
  assert.deepEqual(sent.slice(2), [{ host: 'alpha', pathname: '/api/chats', project: 'folder', ticket: 'ticket',
    prompt: 'Reviewed text', agent: 'codex', model: '', handoff: 'ask' }]);
  panel.send(JSON.stringify({ type: 'snapshot', sessions: [], terminals: [], episodes: [], indexing: { running: false },
    chatAgents: ['codex'], chats: [local] }));
  await evaluate(button('Overview') + '.click()');
  await until('document.body.innerText.includes("Recent handoffs")');
  const links = await evaluate('localStorage.getItem("agentvan.machineHandoffs")');
  assert.equal(JSON.parse(links).length, 1);
  assert.doesNotMatch(links, /Reviewed text|Shared task|example.ts.net/);
  await choose('Filter by machine', 'This computer');
  await until(`!!document.querySelector('button[aria-label="Hand off Local task"]')`);
  await evaluate(`document.querySelector('button[aria-label="Hand off Local task"]').click()`);
  await until(`document.querySelector('dialog dialog textarea')?.value === 'Review local task'`);
  await choose('Destination machine', 'beta');
  await until(`!!document.querySelector('select[aria-label="Destination folder"]')`);
  await choose('Destination folder', 'Atlas');
  await until(start + '?.disabled === false');
  assert.equal(await evaluate('!!' + button('Review Git changes')), false);
  await evaluate(start + '.click()');
  await until('document.body.innerText.includes("Response from beta")');
  assert.equal(sent[3].host, 'beta');
  assert.equal(sent[3].prompt, 'Review local task');
  assert.equal(sent[3].handoff, 'deny-edits');
  await evaluate(button('Continue on another machine') + '.click()');
  await until('!!document.querySelector("dialog dialog textarea")');
  await choose('Destination machine', 'This computer');
  await until('!!' + button('Choose local project folder…'));
  await evaluate(button('Choose local project folder…') + '.click()');
  await until(start + '?.disabled === false');
  await evaluate(start + '.click()');
  await until('!document.querySelector("dialog[open]")');
  assert.equal(localPosts.length, 1);
  assert.deepEqual(localPosts[0], { action: 'create', portable: true, turnId: localPosts[0].turnId,
    agent: 'codex', model: '', permission: 'ask', cwd: home, projectId: 'pinned', text: 'Review the draft from beta' });
  console.log('Desktop machine switching, draft isolation, message, launch and all three handoff routes passed.');
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
