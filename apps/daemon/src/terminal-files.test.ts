import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { buildServer, type ServerDeps } from './server.ts';
import { safeFileName, saveTerminalFile } from './terminal-files.ts';

test('dropped file names stay readable but cannot leave their folder', () => {
  assert.equal(safeFileName('Screenshot 2026-12-24 at 08.32.00.png'), 'Screenshot 2026-12-24 at 08.32.00.png');
  assert.equal(safeFileName('../../etc/passwd'), 'passwd');
  assert.equal(safeFileName('a\\b\x00c'), 'bc');
  for (const name of ['', '..', '.', undefined, 42]) assert.equal(safeFileName(name), 'file');
});

test('dropped files are saved privately and old copies are cleaned up', async t => {
  const home = mkdtempSync(join(tmpdir(), 'terminal-files-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const old = await saveTerminalFile(home, 'old.png', Buffer.from('old'));
  const week = 8 * 24 * 60 * 60;
  utimesSync(dirname(old), Date.now() / 1000 - week, Date.now() / 1000 - week);
  const file = await saveTerminalFile(home, 'new.png', Buffer.from('new'));
  assert.equal(readFileSync(file, 'utf8'), 'new');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(existsSync(old), false);
});

test('terminal file uploads require authentication and return the saved path', async t => {
  const home = mkdtempSync(join(tmpdir(), 'terminal-files-'));
  const host = '127.0.0.1:4777';
  const origin = 'http://' + host;
  const config = { allowedOrigins: [origin], token: 'test', webDist: home, home: '' };
  const app = await buildServer({ config } as unknown as ServerDeps);
  config.home = home; // set afterwards so the mobile routes, which also need it, stay off
  t.after(async () => { await app.close(); rmSync(home, { recursive: true, force: true }); });
  const request = {
    method: 'POST' as const, url: '/api/terminal-files?name=' + encodeURIComponent('Screenshot 1.png'),
    headers: { host, origin, cookie: 'agentvan_token=test', 'content-type': 'application/octet-stream' },
    payload: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  };
  assert.equal((await app.inject({ ...request, headers: { ...request.headers, cookie: '' } })).statusCode, 401);
  assert.equal((await app.inject({ ...request, headers: { ...request.headers, origin: 'https://example.org' } })).statusCode, 403);
  assert.equal((await app.inject({ ...request, payload: Buffer.alloc(0) })).statusCode, 400);
  const response = await app.inject(request);
  assert.equal(response.statusCode, 200);
  const { path } = response.json() as { path: string };
  assert.ok(path.startsWith(join(home, 'terminal-files')));
  assert.ok(path.endsWith('/Screenshot 1.png'));
  assert.deepEqual([...readFileSync(path)], [0x89, 0x50, 0x4e, 0x47]);
});
