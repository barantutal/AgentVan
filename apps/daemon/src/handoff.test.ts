import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LAUNCH_AGENTS, phoneChatText } from '@agentvan/shared';
import { openDb } from './db.ts';
import { handoffPrompt, machinePrompt, workspaceStatus } from './handoff.ts';
import { SearchIndex } from './search.ts';
import { buildServer, type ServerDeps } from './server.ts';
import { SessionService } from './sessions.ts';
import { Store } from './store.ts';
import { shellQuote } from './util.ts';
import { ChatService } from './chat/service.ts';
import { git } from './orchestration/workspace.ts';

test('handoff keeps the first and latest request through long runs, omitting tools and other sessions', t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const search = new SearchIndex(db);
  search.add('other', [{ kind: 'user', id: 'a', at: null, text: 'unrelated' }]);
  search.add('source', [
    { kind: 'user', id: 'a', at: null, text: 'Fix checkout' },
    { kind: 'user', id: 'b', at: null, text: 'Only edit the tests ' + '🎉'.repeat(2000) + ' Do not commit' },
    ...Array.from({ length: 30 }, (_, i) => ({
      kind: 'assistant' as const, id: String(i), at: null, text: 'progress ' + i + "🎉'".repeat(2000),
    })),
    { kind: 'tool', id: 'tool', at: null, name: 'Bash', summary: 'private command' },
  ]);
  const prompt = handoffPrompt(search.handoffMessages('source'), null, '');
  assert.match(prompt, /Fix checkout[\s\S]+Only edit the tests[\s\S]+progress 29/);
  assert.match(prompt, /Do not commit/);
  assert.doesNotMatch(prompt, /unrelated|private command|progress 0|�/);
  assert.ok(Buffer.byteLength(shellQuote(prompt)) < 12_000);
});

test('handoff uses cached notes, labels stale summaries and masks before clipping', () => {
  const content = {
    title: 'Checkout', goal: 'Fix checkout', decisions: ['Keep API'], done: ['Wrote tests'],
    open: ['Run tests', 'password=hidden123'], files: ['checkout.ts'],
  };
  const prompt = handoffPrompt([
    { kind: 'user', text: 'token=secret123\0' },
    { kind: 'assistant', text: 'Build failed\n-----BEGIN PRIVATE KEY-----' + 'x'.repeat(5000) + '-----END PRIVATE KEY-----' },
  ], { content, stale: true }, '## fix\n M token=gitsecret');
  assert.doesNotMatch(prompt, /hidden123|secret123|gitsecret|PRIVATE KEY|\0/);
  for (const part of ['outdated', 'Keep API', 'Wrote tests', 'Run tests', 'checkout.ts', 'Build failed', '## fix']) {
    assert.ok(prompt.includes(part), part);
  }
  assert.equal(handoffPrompt([], null, '## main'), '');
  assert.match(handoffPrompt([], { content, stale: false }, ''), /Run tests/);
});

test('machine handoff fits paired chat input, masks partial keys and keeps the latest constraints', () => {
  const prompt = machinePrompt([
    { kind: 'user', text: 'Fix checkout\0password=private123' },
    { kind: 'user', text: 'Only tests ' + '🎉'.repeat(2000) + ' Do not commit' },
    { kind: 'assistant', text: 'Latest result ' + '🎉'.repeat(2000) + '-----BEGIN PRIVATE KEY-----hidden' },
  ]);
  assert.equal(phoneChatText(prompt), prompt);
  assert.equal(Buffer.from(prompt).toString(), prompt);
  assert.match(prompt, /Fix checkout[\s\S]*Only tests[\s\S]*Do not commit[\s\S]*Latest result/);
  assert.doesNotMatch(prompt, /private123|PRIVATE KEY|hidden|\0/);
  assert.doesNotMatch(machinePrompt([{ kind: 'user', text: '-----BEGIN PRIVATE KEY-----hidden' }]), /hidden/);
});

test('workspace status is optional and includes branch and filenames without diffs', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'handoff-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  assert.equal(await workspaceStatus(cwd), '');
  execFileSync('git', ['init', '-q', '-b', 'topic'], { cwd });
  writeFileSync(join(cwd, 'test.txt'), 'file contents');
  const status = await workspaceStatus(cwd);
  assert.match(status, /topic/);
  assert.match(status, /\?\? test.txt/);
  assert.doesNotMatch(status, /file contents/);
});

test('local Git handoff requires authentication, the trusted origin and the selected folder identity', async t => {
  const db = openDb(':memory:');
  const host = '127.0.0.1:4777';
  const origin = 'http://' + host;
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'local-git-')));
  const chats = new ChatService(db, {}, () => {});
  const app = await buildServer({
    config: { allowedOrigins: [origin], token: 'test', webDist: cwd }, chats, store: new Store(db),
  } as unknown as ServerDeps);
  t.after(async () => { await app.close(); chats.close(); db.close(); rmSync(cwd, { recursive: true, force: true }); });
  await git(cwd, ['init', '-b', 'main']);
  writeFileSync(join(cwd, 'sample'), 'old\n');
  await git(cwd, ['add', 'sample']);
  await git(cwd, ['commit', '-m', 'initial']);
  writeFileSync(join(cwd, 'sample'), 'new\n');
  const base = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
  const patch = await git(cwd, ['diff', '--full-index']);
  await git(cwd, ['restore', 'sample']);
  const agent = 'codex';
  const { projectId } = chats.preferences({ action: 'read', cwd, agent });
  const headers = { host, origin, cookie: 'agentvan_token=test' };
  const request = { method: 'POST' as const, url: '/api/handoff-git', headers, payload: { projectId, cwd, agent, base, patch } };
  assert.equal((await app.inject({ ...request, headers: { host, origin } })).statusCode, 401);
  assert.equal((await app.inject({ ...request, headers: { ...headers, origin: 'https://example.org' } })).statusCode, 403);
  assert.equal((await app.inject({ ...request, payload: { ...request.payload, projectId: 'stale' } })).statusCode, 409);
  assert.equal(readFileSync(join(cwd, 'sample'), 'utf8'), 'old\n');
  assert.equal((await app.inject(request)).json().applied, true);
  assert.equal(readFileSync(join(cwd, 'sample'), 'utf8'), 'new\n');
});

test('authenticated previews use only the source session and work with all agents without a model', async t => {
  const db = openDb(':memory:');
  const store = new Store(db);
  const sessions = new SessionService(store);
  const search = new SearchIndex(db);
  const host = '127.0.0.1:4777';
  const cwd = mkdtempSync(join(tmpdir(), 'preview-'));
  const app = await buildServer({
    config: { allowedOrigins: ['http://' + host], token: 'test', webDist: cwd },
    store, search, adapters: new Map(LAUNCH_AGENTS.map(kind => [kind, {}])),
    episodes: { get: () => ({ episode: null }) },
  } as unknown as ServerDeps);
  t.after(async () => {
    await app.close();
    db.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const headers = { host, cookie: 'agentvan_token=test' };
  const url = '/api/sessions/missing/handoff';
  assert.equal((await app.inject({ url, headers: { host } })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/sessions/missing/chat', headers: { host } })).statusCode, 401);
  assert.equal((await app.inject({ url, headers: { ...headers, origin: 'https://example.org' } })).statusCode, 403);
  assert.equal((await app.inject({ url, headers })).statusCode, 404);
  for (const agentKind of LAUNCH_AGENTS) {
    sessions.registerLaunch({ sessionId: agentKind, terminalId: 't12345678', agentKind, cwd, resumed: false });
    search.add(agentKind, [{ kind: 'user', id: 'one', at: null, text: 'Task for ' + agentKind }]);
    const result = await app.inject({ url: '/api/sessions/' + agentKind + '/handoff', headers });
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.json().cwd, cwd);
    assert.ok(result.json().prompt.includes('Task for ' + agentKind));
    const draft = await app.inject({ url: '/api/sessions/' + agentKind + '/chat', headers });
    assert.equal(draft.statusCode, 200);
    assert.equal(draft.headers['cache-control'], 'no-store');
    assert.equal(draft.json().canFork, false);
    assert.equal(draft.json().messages[0].text, 'Task for ' + agentKind);
    assert.equal(draft.json().prompt, result.json().prompt);
    assert.equal(store.getSession(agentKind)?.status, 'starting');
  }
});
