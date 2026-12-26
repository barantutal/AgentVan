import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { MemoryBulkResult, MemoryResponse } from '@agentvan/shared';
import { listNativeMemory } from './adapters/claude-code/memory.ts';
import { emptySummary } from './adapters/types.ts';
import { openDb } from './db.ts';
import { MemoryStore } from './memory-store.ts';
import { buildServer, type ServerDeps } from './server.ts';
import { SessionService } from './sessions.ts';
import { Store } from './store.ts';

test('Claude import copies the reviewed selection, preserves provenance and never replaces prior work', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-import-'));
  const cwd = path.join(root, 'app');
  const projectDir = cwd.replace(/[^A-Za-z0-9]/g, '-');
  const projects = path.join(root, 'projects');
  const native = path.join(projects, projectDir, 'memory');
  fs.mkdirSync(cwd);
  fs.mkdirSync(native, { recursive: true });
  const source = path.join(native, 'guide.md');
  const markdown = '---\nname: Proje Rehberi\ndescription: Guide\nmetadata:\n  type: project\n  originSessionId: s1\n  modified: 2026-11-01\n---\n\nSee [[notes]].\n';
  fs.writeFileSync(source, markdown);
  fs.writeFileSync(path.join(native, 'MEMORY.md'), 'Index');
  fs.writeFileSync(path.join(native, 'notes.md'), 'Reference text');
  fs.writeFileSync(path.join(native, 'empty.md'), '  ');
  fs.writeFileSync(path.join(native, 'other.md'), 'Unselected');
  if (process.platform !== 'win32') fs.symlinkSync(source, path.join(native, 'alias.md'));

  const db = openDb(':memory:');
  const store = new Store(db);
  const memory = new MemoryStore(path.join(root, 'memory'));
  const host = '127.0.0.1:4777';
  const origin = 'http://' + host;
  const app = await buildServer({
    config: { allowedOrigins: [origin], token: 'test', webDist: root },
    store, memory, adapters: new Map([['claude-code', { listNativeMemory: () => listNativeMemory(projects) }]]),
  } as unknown as ServerDeps);
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const headers = { host, origin, cookie: 'agentvan_token=test' };
  const url = '/api/agentvan-memory/import';
  const list = async () => (await app.inject({ url: '/api/memory', headers })).json<MemoryResponse>().projects[0]!;
  const post = (payload: object) => app.inject({ method: 'POST', url, headers, payload });
  assert.equal((await app.inject({ method: 'POST', url, headers: { host, origin }, payload: {} })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url, headers: { ...headers, origin: 'http://other' }, payload: {} })).statusCode, 403);
  const unknown = await list();
  assert.equal(unknown.path, null);
  assert.equal((await post({ projectDir, scope: null, records: unknown.memories })).statusCode, 400);

  new SessionService(store).applyTranscript({
    sessionId: 's1', agentKind: 'claude-code', transcriptPath: path.join(projects, projectDir, 's1.jsonl'),
    summary: { ...emptySummary(), cwd, messageCount: 1 }, offset: 1, fileModifiedAt: new Date().toISOString(),
  });
  const project = await list();
  assert.equal(project.path, cwd);
  assert.deepEqual(project.memories.map((m) => m.file), ['empty.md', 'guide.md', 'notes.md', 'other.md']);
  const records = project.memories.slice(0, 3).map(({ id, revision }) => ({ id, revision }));
  const payload = { projectDir, scope: null, records };
  assert.equal((await post({ ...payload, scope: '../outside' })).statusCode, 400);
  assert.equal((await post({ ...payload, records: [{ id: '../file.md' }] })).statusCode, 400);
  fs.writeFileSync(source, markdown + 'changed');
  assert.equal((await post(payload)).statusCode, 400);
  assert.equal(memory.list().length, 0);
  fs.writeFileSync(source, markdown);

  const response = await post(payload);
  assert.equal(response.statusCode, 200);
  const result = response.json<MemoryBulkResult>();
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0]!.error, /Body/);
  assert.equal(result.done.length, 2);
  const [guide, notes] = result.done;
  assert.equal(guide?.id, 'projects/app/inbox/proje-rehberi');
  assert.equal(guide.source, 'imported');
  assert.equal(guide.modifiedAt, '2026-11-01');
  assert.equal(guide.originSessionId, 's1');
  assert.equal(guide.originAgent, 'claude-code');
  assert.equal(guide.type, 'project');
  assert.ok(guide.reviewAfter);
  assert.deepEqual(guide.links, ['notes']);
  assert.equal(notes?.type, 'reference');
  assert.equal(notes.description, 'notes');
  assert.equal(fs.readFileSync(source, 'utf8'), markdown);
  assert.equal(fs.readFileSync(path.join(native, 'MEMORY.md'), 'utf8'), 'Index');
  assert.ok(guide.proposal?.quarantine);
  await assert.rejects(memory.approve(guide.id), /individually/);
  const approved = await memory.approve(guide.id, {}, guide.proposal.quarantine);
  await memory.edit(approved.id, { body: 'Local edits' });
  await memory.reject(notes.id);
  assert.equal((await post(payload)).json<MemoryBulkResult>().done.length, 0);
  assert.equal(memory.get(approved.id)?.body, 'Local edits');
  assert.equal(memory.list().length, 2);
  const global = await post({ projectDir, scope: 'global', records: [records[1]] });
  assert.equal(global.json<MemoryBulkResult>().done[0]?.id, 'global/inbox/proje-rehberi');
});
