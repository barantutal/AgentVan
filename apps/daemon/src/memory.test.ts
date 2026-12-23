import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AgentVanMemoryDTO, EpisodeContent } from '@agentvan/shared';
import { openDb } from './db.ts';
import { buildExtractionPrompt, Extractor, normalizeProposals } from './extractor.ts';
import { type McpContext, McpServer } from './mcp.ts';
import { MemoryError, MemoryStore, type ProposeInput, renderMemory, searchMemories } from './memory-store.ts';
import { type LlmRequest, type LlmResult, type LlmRunner, MASK } from './summarizer.ts';

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-mem-'));
  const cwd = path.join(dir, 'app');
  fs.mkdirSync(cwd);
  const memory = new MemoryStore(path.join(dir, 'memory'));
  const project = await memory.resolveProject(cwd);
  const log = () => execFileSync('git', ['-C', memory.root, 'log', '--format=%s'], { encoding: 'utf8' }).trim().split('\n');
  return { dir, cwd, memory, project, log };
}

const proposal = (over: Partial<ProposeInput> = {}): ProposeInput => ({
  scope: 'app',
  name: 'tests-use-real-database',
  type: 'feedback',
  description: 'Integration tests run against a real database',
  body: 'No mocks in tests.\n\n**Why:** A mock missed a schema change.\n\n**How to apply:** Use a test container.',
  proposedBy: 'extractor',
  reason: 'The user corrected this twice.',
  evidence: [{ sessionId: 's1', quote: 'do not mock' }],
  originAgent: 'claude-code',
  originSessionId: 's1',
  source: 'extracted',
  ...over,
});

const names = (records: AgentVanMemoryDTO[], status: string) => records.filter((r) => r.status === status).map((r) => r.name);

// --- store ---

test('a proposal lands in the queue; the file holds the proposal block and evidence', async () => {
  const f = await fixture();
  const result = await f.memory.propose(proposal());
  assert.equal(result.ok, true);
  const [record] = f.memory.list();
  assert.equal(record?.id, 'projects/app/inbox/tests-use-real-database');
  assert.equal(record?.status, 'inbox');
  assert.deepEqual(record?.proposal?.evidence, [{ sessionId: 's1', quote: 'do not mock' }]);
  assert.equal(record?.proposal?.action, 'create');
  assert.deepEqual(record?.warnings, []);

  const source = fs.readFileSync(record?.path ?? '', 'utf8');
  assert.ok(source.startsWith('---\nname: tests-use-real-database\n'));
  assert.ok(source.includes('  proposal:\n    action: create\n    proposedBy: extractor\n'));
  assert.equal(f.log()[0], 'propose: app/tests-use-real-database');
});

test('approval: the file moves to active, the proposal block is removed, a commit is made', async () => {
  const f = await fixture();
  await f.memory.propose(proposal());
  const approved = await f.memory.approve('projects/app/inbox/tests-use-real-database');
  assert.equal(approved.status, 'active');
  assert.equal(approved.proposal, null);
  assert.equal(approved.originSessionId, 's1');
  assert.equal(approved.reviewAfter, null, 'rule types get no review date');
  assert.deepEqual(names(f.memory.list(), 'inbox'), []);
  assert.ok(!fs.readFileSync(approved.path, 'utf8').includes('proposal'));
  assert.equal(f.log()[0], 'approve: app/tests-use-real-database');
  assert.equal(execFileSync('git', ['-C', f.memory.root, 'status', '--porcelain'], { encoding: 'utf8' }), '');
});

test('approve with edits: name, type and body change; the project type gets a review date', async () => {
  const f = await fixture();
  await f.memory.propose(proposal());
  const approved = await f.memory.approve('projects/app/inbox/tests-use-real-database', {
    name: 'test-database',
    type: 'project',
    body: 'Corrected body.\n\n**Why:** Reason.',
  });
  assert.equal(approved.id, 'projects/app/active/test-database');
  assert.equal(approved.type, 'project');
  assert.equal(approved.body, 'Corrected body.\n\n**Why:** Reason.');
  assert.match(approved.reviewAfter ?? '', /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(approved.reviewDue, false);
  assert.equal(f.memory.list().length, 1);
});

test("a proposal with an active record's name is an update; on approval it replaces it and keeps the creation date", async () => {
  const f = await fixture();
  await f.memory.propose(proposal());
  const first = await f.memory.approve('projects/app/inbox/tests-use-real-database');

  assert.deepEqual(await f.memory.propose(proposal()), { ok: false, reason: 'unchanged' });
  const update = await f.memory.propose(proposal({ body: 'New rule.\n\n**Why:** Changed.' }));
  assert.equal(update.ok && update.record.proposal?.action, 'update');
  assert.equal(f.memory.list().length, 2, 'the old active record stays until approval');

  const approved = await f.memory.approve('projects/app/inbox/tests-use-real-database');
  assert.equal(approved.body, 'New rule.\n\n**Why:** Changed.');
  assert.equal(approved.createdAt, first.createdAt);
  assert.equal(f.memory.list().length, 1);
});

test('bulk approve and reject: all proposals move in one commit; a missing one is reported, not fatal', async () => {
  const f = await fixture();
  await f.memory.propose(proposal());
  await f.memory.propose(proposal({ name: 'short-answers', description: 'Keep answers short' }));
  await f.memory.propose(proposal({ name: 'no-emojis', description: 'No emojis in commits' }));
  await f.memory.propose(proposal({ name: 'tabs-not-spaces', description: 'Indent with tabs' }));
  const before = f.log().length;

  const approved = await f.memory.bulk('approve', [
    'projects/app/inbox/tests-use-real-database',
    'projects/app/inbox/short-answers',
    'projects/app/inbox/missing',
  ]);
  assert.deepEqual(approved.done.map((r) => r.status), ['active', 'active']);
  assert.equal(approved.failed.length, 1);
  assert.equal(approved.failed[0]?.id, 'projects/app/inbox/missing');
  assert.equal(f.log().length, before + 1);
  assert.equal(f.log()[0], 'approve: 2 records');

  const rejected = await f.memory.bulk('reject', ['projects/app/inbox/no-emojis', 'projects/app/inbox/tabs-not-spaces']);
  assert.equal(rejected.failed.length, 0);
  const all = f.memory.list();
  assert.deepEqual(names(all, 'inbox'), []);
  assert.deepEqual(names(all, 'active').sort(), ['short-answers', 'tests-use-real-database']);
  assert.deepEqual(names(all, 'rejected').sort(), ['no-emojis', 'tabs-not-spaces']);
  assert.equal(f.log()[0], 'reject: 2 records');
});

test('rejection: the proposal is kept and cannot be proposed again under its name; a pending proposal is not repeated either', async () => {
  const f = await fixture();
  await f.memory.propose(proposal());
  assert.deepEqual(await f.memory.propose(proposal({ body: 'other' })), { ok: false, reason: 'pending' });

  const rejected = await f.memory.reject('projects/app/inbox/tests-use-real-database');
  assert.equal(rejected.status, 'rejected');
  assert.deepEqual(await f.memory.propose(proposal()), { ok: false, reason: 'rejected' });

  // A restored rejected proposal goes back to the queue.
  const restored = await f.memory.restore(rejected.id);
  assert.equal(restored.status, 'inbox');
});

test('archive, restore, "still true" and in-place edit', async () => {
  const f = await fixture();
  const created = await f.memory.create('global', { name: 'short-answers', type: 'user', description: 'Wants short answers', body: 'Keep it short.' });
  assert.equal(created.id, 'global/active/short-answers');
  assert.equal(created.source, 'manual');
  await assert.rejects(f.memory.create('global', { name: 'short-answers', type: 'user', description: 'x', body: 'y' }), MemoryError);

  const edited = await f.memory.edit(created.id, { description: 'Answers should be short', type: 'project' });
  assert.equal(edited.description, 'Answers should be short');
  assert.match(edited.reviewAfter ?? '', /^\d{4}/);

  // Write by hand a record whose review date has passed.
  const stale = renderMemory('stale-status', 'Old project status', { type: 'project', created: null, modified: null, originAgent: null, originSessionId: null, source: 'manual', reviewAfter: '2026-01-01', proposal: null }, 'Status.\n\n**Why:** x');
  fs.writeFileSync(path.join(f.memory.root, 'global', 'active', 'stale-status.md'), stale);
  assert.equal(f.memory.get('global/active/stale-status')?.reviewDue, true);
  const kept = await f.memory.keep('global/active/stale-status');
  assert.equal(kept.reviewDue, false);

  const archived = await f.memory.archive(created.id);
  assert.equal(archived.id, 'global/archive/short-answers');
  assert.equal((await f.memory.restore(archived.id)).status, 'active');
  assert.deepEqual(f.log().slice(0, 5), ['restore: global/short-answers', 'archive: global/short-answers', 'keep: global/stale-status', 'edit: global/short-answers', 'create: global/short-answers']);
});

test('invalid ID and status errors; the store root cannot be escaped', async () => {
  const f = await fixture();
  await f.memory.propose(proposal());
  await assert.rejects(f.memory.approve('../../etc/passwd'), /Invalid record ID/);
  await assert.rejects(f.memory.approve('projects/app/inbox/missing'), /not found/);
  await assert.rejects(f.memory.archive('projects/app/inbox/tests-use-real-database'), /current status/);
  await assert.rejects(f.memory.propose(proposal({ scope: 'missing-project' })), /No such scope/);
  await assert.rejects(f.memory.propose(proposal({ name: 'Capital Letters' })), /lowercase letters/);
});

test('a malformed file is not dropped but listed with its reason; warnings are computed', async () => {
  const f = await fixture();
  const dir = path.join(f.memory.root, 'global', 'active');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'broken.md'), 'no frontmatter');
  fs.writeFileSync(path.join(dir, 'wrong-name.md'), '---\nname: other-name\ndescription: x\nmetadata:\n  type: user\n---\n\nbody');
  fs.writeFileSync(path.join(dir, 'no-reason.md'), '---\nname: no-reason\ndescription: A rule\nmetadata:\n  type: feedback\n---\n\nJust the rule.');

  const records = f.memory.list();
  const by = (name: string) => records.find((r) => r.name === name || r.id.endsWith(`/${name}`));
  assert.equal(by('broken')?.status, 'invalid');
  assert.match(by('wrong-name')?.warnings[0] ?? '', /does not match the file name/);
  assert.deepEqual(by('no-reason')?.warnings, ['No reason (Why) given.']);
  await assert.rejects(f.memory.archive('global/active/broken'), /File is malformed/);
});

test('a session from a subdirectory finds the same project; an unknown directory does not create a project', async () => {
  const f = await fixture();
  fs.mkdirSync(path.join(f.cwd, 'backend'));
  assert.equal(await f.memory.findProject(path.join(f.cwd, 'backend')), 'app');
  assert.equal(await f.memory.findProject(f.dir), null);
  assert.deepEqual(f.memory.scopes().map((s) => s.name), ['global', 'app']);
});

test('search: name matches rank first, Turkish suffixes and letter differences are tolerated, types are filtered', async () => {
  const f = await fixture();
  await f.memory.create('global', { name: 'kisa-cevap', type: 'user', description: 'Cevaplar kısa olmalı', body: 'Uzun açıklama istemez.' });
  await f.memory.create('app', { name: 'test-veritabani', type: 'feedback', description: 'Testler gerçek veritabanında koşar', body: 'Mock yok.\n\n**Why:** x' });
  await f.memory.create('app', { name: 'deploy-adimlari', type: 'reference', description: 'Yayın adımları wiki sayfasında', body: 'Veritabanı göçü önce yapılır.' });
  const records = f.memory.list();

  assert.deepEqual(searchMemories(records, 'veritabanında').map((r) => r.name), ['test-veritabani', 'deploy-adimlari']);
  assert.deepEqual(searchMemories(records, 'KISA').map((r) => r.name), ['kisa-cevap']);
  assert.deepEqual(searchMemories(records, 'veritabani', { types: ['reference'] }).map((r) => r.name), ['deploy-adimlari']);
  assert.deepEqual(searchMemories(records, 'olmayan'), []);
});

// --- extraction ---

class FakeRunner implements LlmRunner {
  readonly model = 'fake';
  readonly requests: LlmRequest[] = [];
  next: unknown = { proposals: [] };
  async run(request: LlmRequest): Promise<LlmResult> {
    this.requests.push(request);
    return { content: this.next, costUsd: 0 };
  }
}

const EPISODE: EpisodeContent = { title: 'Test setup', goal: 'Fix the tests', done: [], decisions: ['No mocks'], open: [], files: [] };
const raw = (over: object = {}) => ({ name: 'Tests Use Real DB', scope: 'project', type: 'feedback', description: 'Tests run against a real database', body: 'No mocks.\n\n**Why:** a mock missed a bug', reason: 'Correction', quote: 'do not mock, use the real db', ...over });

test('extraction validation: name becomes kebab-case, made-up quotes are dropped, invalid types and extras are removed', () => {
  const messages = ['Please do not  Mock, use the real DB instead.'];
  const out = normalizeProposals(
    { proposals: [raw(), raw({ name: 'x2', quote: 'I never said this though' }), raw({ name: 'x3', type: 'episode' }), raw({ name: 'x4', body: 'api_key=abcdef123456' }), raw({ name: 'x5' })] },
    messages,
  );
  assert.deepEqual(out.map((p) => p.name), ['tests-use-real-db', 'x2', 'x4']);
  assert.equal(out[0]?.quote, 'do not mock, use the real db', 'case and whitespace differences are accepted');
  assert.equal(out[1]?.quote, '', 'a quote not found in the messages does not count as evidence');
  assert.equal(out[2]?.body, `api_key=${MASK}`);
  assert.deepEqual(normalizeProposals({ proposals: 'not a list' }, messages), []);
});

test('extraction prompt: known records are included; over budget the newest messages are kept and this is stated', () => {
  const messages = Array.from({ length: 30 }, (_, i) => `message ${i} ${'x'.repeat(1400)}`);
  const prompt = buildExtractionPrompt(EPISODE, messages, { active: ['- a [user, global]: A'], pending: [], rejected: ['- r [feedback, project]: R'] });
  assert.ok(prompt.includes('earliest messages are omitted'));
  assert.ok(prompt.includes('message 29') && !prompt.includes('message 0 '));
  assert.ok(prompt.includes('<existing_memories>\n- a [user, global]: A') && prompt.includes('<pending_review>\n(none)'));
  assert.ok(prompt.includes('<previously_rejected>\n- r [feedback, project]: R'));
});

test('extraction: proposals are written to the queue; rejected ones and project proposals without a known project are skipped', async () => {
  const f = await fixture();
  const runner = new FakeRunner();
  const extractor = new Extractor(runner, f.memory);
  const input = { sessionId: 's1', agentKind: 'claude-code', project: f.project, episode: EPISODE, userMessages: ['do not mock, use the real db for this'] };

  assert.equal(await extractor.extract({ ...input, userMessages: [] }), 0);
  assert.equal(runner.requests.length, 0, 'no user messages, no model call');

  runner.next = { proposals: [raw(), raw({ name: 'general-preference', scope: 'global', type: 'user' })] };
  assert.equal(await extractor.extract(input), 2);
  const inbox = f.memory.list().filter((r) => r.status === 'inbox');
  assert.deepEqual(inbox.map((r) => [r.scope, r.name, r.source, r.proposal?.proposedBy]), [
    ['global', 'general-preference', 'extracted', 'extractor'],
    ['app', 'tests-use-real-db', 'extracted', 'extractor'],
  ]);
  assert.deepEqual(inbox[1]?.proposal?.evidence, [{ sessionId: 's1', quote: 'do not mock, use the real db' }]);

  // On the second run the model sees the pending ones; the same proposal is not written again.
  assert.equal(await extractor.extract(input), 0);
  assert.ok(runner.requests[1]?.prompt.includes('<pending_review>\n- general-preference [user, global]'));

  await f.memory.reject('projects/app/inbox/tests-use-real-db');
  assert.equal(await extractor.extract(input), 0);
  assert.ok(runner.requests[2]?.prompt.includes('<previously_rejected>\n- tests-use-real-db'));

  // A session with no known project can only write global proposals.
  runner.next = { proposals: [raw({ name: 'new-project-rule' })] };
  assert.equal(await extractor.extract({ ...input, project: null }), 0);
});

// --- MCP ---

async function mcpFixture(approvalPolicy: () => boolean | 'always' | 'confident' | 'auto' = () => true) {
  const f = await fixture();
  const db = openDb(':memory:');
  let changes = 0;
  const mcp = new McpServer(
    f.memory,
    db,
    '0.0.0',
    () => {
      changes += 1;
    },
    approvalPolicy,
  );
  const ctx: McpContext = { sessionId: 's-current', cwd: f.cwd };
  const call = async (name: string, args: object, context: McpContext = ctx) => {
    const res = (await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, context)) as {
      result: { content: Array<{ text: string }>; isError?: boolean };
    };
    return { text: res.result.content[0]?.text ?? '', isError: res.result.isError === true };
  };
  const injections = () => db.prepare('SELECT channel, memory_id FROM injections ORDER BY id').all() as Array<{ channel: string; memory_id: string | null }>;
  return { ...f, db, mcp, ctx, call, injections, changes: () => changes };
}

test('MCP handshake: version is echoed, instructions and tool list are returned, notifications get no reply', async () => {
  const f = await mcpFixture();
  const init = (await f.mcp.handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, f.ctx)) as {
    result: { protocolVersion: string; instructions: string; capabilities: object };
  };
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.ok(init.result.instructions.includes('memory_propose'));
  assert.ok(init.result.instructions.includes('memory_delete'));
  assert.equal(await f.mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, f.ctx), null);

  const list = (await f.mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, f.ctx)) as { result: { tools: Array<{ name: string }> } };
  assert.deepEqual(list.result.tools.map((t) => t.name), ['memory_search', 'memory_get', 'memory_propose', 'memory_delete', 'episode_search', 'episode_get']);
  const unknown = (await f.mcp.handle({ jsonrpc: '2.0', id: 3, method: 'resources/list' }, f.ctx)) as { error: { code: number } };
  assert.equal(unknown.error.code, -32601);
});

test("MCP search and read: only approved records in the session's scope are visible; pulls are logged", async () => {
  const f = await mcpFixture();
  await f.memory.create('app', { name: 'test-database', type: 'feedback', description: 'Tests run against a real database', body: 'No mocks.\n\n**Why:** x' });
  await f.memory.propose(proposal({ name: 'pending-rule', description: 'Pending rule about the database' }));
  const other = path.join(f.dir, 'other');
  fs.mkdirSync(other);
  const otherProject = await f.memory.resolveProject(other);
  await f.memory.create(otherProject, { name: 'other-project-rule', type: 'feedback', description: 'Database in another project', body: 'x\n\n**Why:** y' });

  const search = await f.call('memory_search', { query: 'database' });
  assert.ok(search.text.includes('- test-database [feedback, project] — Tests run against a real database'));
  assert.ok(!search.text.includes('pending-rule') && !search.text.includes('other-project-rule'));

  const got = await f.call('memory_get', { name: 'test-database' });
  assert.ok(got.text.startsWith('# test-database\ntype: feedback · scope: project'));
  assert.ok(got.text.includes('No mocks.'));
  assert.equal((await f.call('memory_get', { name: 'pending-rule' })).isError, true, 'an unapproved record cannot be read');

  assert.deepEqual(f.injections(), [
    { channel: 'search', memory_id: null },
    { channel: 'pull', memory_id: 'projects/app/active/test-database' },
  ]);
});

test('MCP propose: lands in the queue, not active; a rejected one is not queued again', async () => {
  const f = await mcpFixture();
  const args = { name: 'Commit Message Language', type: 'feedback', description: 'Commit messages are written in English', body: 'Write in English.\n\n**Why:** team', reason: 'The user said so' };
  const first = await f.call('memory_propose', args);
  assert.ok(first.text.includes('Queued for the user\'s review as a new entry "commit-message-language" (project scope)'));
  assert.equal(f.changes(), 1);

  const [record] = f.memory.list();
  assert.equal(record?.status, 'inbox');
  assert.equal(record?.proposal?.proposedBy, 'agent');
  assert.equal(record?.originSessionId, 's-current');
  assert.equal((await f.call('memory_get', { name: 'commit-message-language' })).isError, true);

  assert.ok((await f.call('memory_propose', args)).text.includes('already waiting for review'));
  await f.memory.reject(record?.id ?? '');
  assert.ok((await f.call('memory_propose', args)).text.includes('rejected a proposal with this name before'));

  const bad = await f.call('memory_propose', { ...args, type: 'episode' });
  assert.equal(bad.isError, true);
  const noProject = await f.call('memory_propose', { ...args, name: 'x' }, { sessionId: null, cwd: null });
  assert.ok(noProject.isError && noProject.text.includes('scope "global"'));
  assert.ok((await f.call('memory_propose', { ...args, name: 'global-rule', scope: 'global' }, { sessionId: null, cwd: null })).text.includes('global scope'));
});

test('MCP episodes: searches project summaries, skips its own session, reads the file', async () => {
  const f = await mcpFixture();
  const file = await f.memory.writeEpisode(
    f.project,
    { name: '2026-11-17-aaaa1111-hook-experiments', agent: 'claude-code', sessionId: 's-old', startedAt: null, endedAt: null, turns: 3, costUsd: null, models: [], summarizedThrough: 'x', summarizer: 'fake', updated: '2026-11-17T10:00:00.000Z', truncated: false },
    { ...EPISODE, title: 'Hook experiments', decisions: ['use curl'] },
  );
  const insert = f.db.prepare("INSERT INTO episodes (session_id, project, name, path, status, content, created_at, updated_at) VALUES (?, ?, ?, ?, 'ready', ?, ?, ?)");
  const content = JSON.stringify({ ...EPISODE, title: 'Hook experiments', decisions: ['use curl'] });
  insert.run('s-old', f.project, '2026-11-17-aaaa1111-hook-experiments', file, content, '2026-11-17', '2026-11-17T10:00:00.000Z');
  insert.run('s-current', f.project, '2026-11-17-bbbb2222-current', file, content, '2026-11-17', '2026-11-17T11:00:00.000Z');

  const search = await f.call('episode_search', { query: 'curl' });
  assert.ok(search.text.includes('- 2026-11-17-aaaa1111-hook-experiments (2026-11-17) — Hook experiments\n  use curl'));
  assert.ok(!search.text.includes('bbbb2222'));

  const got = await f.call('episode_get', { name: '2026-11-17-aaaa1111-hook-experiments' });
  assert.ok(got.text.startsWith('This is an automatic summary') && got.text.includes('## Decisions\n\n- use curl'));
  assert.ok(!got.text.includes('summarizedThrough'), 'frontmatter is not passed to the agent');
  assert.equal((await f.call('episode_get', { name: 'missing' })).isError, true);
});

test('store apply and proposeArchive: direct writes clear superseded inbox items; archive proposals move to archive on approval', async () => {
  const f = await fixture();
  await f.memory.propose(proposal({ name: 'direct-rule' }));
  assert.deepEqual(names(f.memory.list(), 'inbox'), ['direct-rule']);

  const created = await f.memory.apply({
    scope: 'app',
    name: 'direct-rule',
    type: 'feedback',
    description: 'Applied directly',
    body: 'Body.\n\n**Why:** speed',
    source: 'agent',
  });
  assert.equal(created.ok, true);
  assert.equal(created.ok && created.action, 'create');
  assert.deepEqual(names(f.memory.list(), 'inbox'), [], 'superseded pending proposal is removed');
  assert.deepEqual(names(f.memory.list(), 'active'), ['direct-rule']);

  assert.deepEqual(
    await f.memory.apply({
      scope: 'app',
      name: 'direct-rule',
      type: 'feedback',
      description: 'Applied directly',
      body: 'Body.\n\n**Why:** speed',
      source: 'agent',
    }),
    { ok: false, reason: 'unchanged' },
  );

  const updated = await f.memory.apply({
    scope: 'app',
    name: 'direct-rule',
    type: 'project',
    description: 'Applied directly',
    body: 'Updated body.\n\n**Why:** updated',
    source: 'agent',
  });
  assert.equal(updated.ok && updated.action, 'update');
  assert.equal(updated.ok && created.ok && updated.record.createdAt, created.ok && created.record.createdAt);
  assert.match((updated.ok && updated.record.reviewAfter) || '', /^\d{4}-\d{2}-\d{2}$/);

  const archivedProposal = await f.memory.proposeArchive({
    scope: 'app',
    name: 'direct-rule',
    proposedBy: 'agent',
    reason: 'No longer relevant',
    source: 'agent',
  });
  assert.equal(archivedProposal.ok, true);
  assert.equal(archivedProposal.ok && archivedProposal.record.proposal?.action, 'archive');
  assert.deepEqual(
    await f.memory.proposeArchive({ scope: 'app', name: 'direct-rule', proposedBy: 'agent', reason: 'Duplicate', source: 'agent' }),
    { ok: false, reason: 'pending' },
  );

  const approved = await f.memory.approve('projects/app/inbox/direct-rule');
  assert.equal(approved.status, 'archive');
  assert.deepEqual(names(f.memory.list(), 'active'), []);
  assert.deepEqual(names(f.memory.list(), 'inbox'), []);
  assert.deepEqual(names(f.memory.list(), 'archive'), ['direct-rule']);
});

test('extraction with approval disabled writes directly to active memory while still skipping previously rejected names', async () => {
  const f = await fixture();
  const runner = new FakeRunner();
  const extractor = new Extractor(runner, f.memory, () => false);
  await f.memory.propose(proposal({ name: 'already-rejected' }));
  await f.memory.reject('projects/app/inbox/already-rejected');

  runner.next = { proposals: [raw(), raw({ name: 'already-rejected' })] };
  const input = { sessionId: 's1', agentKind: 'claude-code', project: f.project, episode: EPISODE, userMessages: ['do not mock, use the real db'] };
  assert.equal(await extractor.extract(input), 1);
  assert.deepEqual(names(f.memory.list(), 'active'), ['tests-use-real-db']);
  assert.deepEqual(names(f.memory.list(), 'inbox'), []);
  assert.deepEqual(names(f.memory.list(), 'rejected'), ['already-rejected']);
});

test('MCP memory_delete and approval toggle: queued when approval is on, immediate add/edit/delete when approval is off', async () => {
  let requireApproval = true;
  const f = await mcpFixture(() => requireApproval);
  await f.memory.create('app', { name: 'old-rule', type: 'feedback', description: 'Old project rule', body: 'Old.\n\n**Why:** legacy' });
  await f.memory.create('global', { name: 'old-rule', type: 'user', description: 'Old global rule', body: 'Global old.' });

  // Approval ON: memory_delete queues an archive proposal and keeps the active record intact.
  const delQueued = await f.call('memory_delete', { name: 'old-rule', reason: 'Project migrated away from this.' });
  assert.equal(delQueued.isError, false);
  assert.ok(delQueued.text.includes('Queued for the user\'s review to archive "old-rule" (project scope)'));
  assert.equal((await f.call('memory_get', { name: 'old-rule' })).isError, false, 'still active until approved');
  assert.ok((await f.call('memory_delete', { name: 'old-rule', reason: 'Again' })).text.includes('already waiting for review'));

  // Disambiguating scope targets global.
  const delGlobalQueued = await f.call('memory_delete', { name: 'old-rule', scope: 'global', reason: 'Global rule obsolete.' });
  assert.ok(delGlobalQueued.text.includes('(global scope)'));
  assert.equal((await f.call('memory_delete', { name: 'missing', reason: 'x' })).isError, true);

  // Flip setting to OFF dynamically: add, edit, and delete apply immediately.
  requireApproval = false;
  const created = await f.call('memory_propose', {
    name: 'instant-rule',
    type: 'feedback',
    description: 'Instant rule',
    body: 'Apply immediately.\n\n**Why:** user disabled approval',
    reason: 'User asked',
  });
  assert.equal(created.isError, false);
  assert.ok(created.text.includes('Saved as a new active entry "instant-rule" (project scope)'));
  assert.ok((await f.call('memory_get', { name: 'instant-rule' })).text.includes('Apply immediately.'));

  const updated = await f.call('memory_propose', {
    name: 'instant-rule',
    type: 'feedback',
    description: 'Instant rule updated',
    body: 'Updated immediately.\n\n**Why:** refinement',
    reason: 'User refined',
  });
  assert.equal(updated.isError, false);
  assert.ok(updated.text.includes('Updated active entry "instant-rule" (project scope)'));
  assert.ok((await f.call('memory_get', { name: 'instant-rule' })).text.includes('Updated immediately.'));

  const deleted = await f.call('memory_delete', { name: 'instant-rule', reason: 'No longer needed' });
  assert.equal(deleted.isError, false);
  assert.ok(deleted.text.includes('Archived "instant-rule" (project scope)'));
  assert.equal((await f.call('memory_get', { name: 'instant-rule' })).isError, true, 'archived entry is no longer active');
  assert.equal(f.memory.get('projects/app/archive/instant-rule')?.status, 'archive');
});

test('confident approval mode: extractor auto-applies high-confidence confirmed facts and queues risky/uncertain items', async () => {
  const f = await fixture();
  const runner = new FakeRunner();
  const extractor = new Extractor(runner, f.memory, () => 'confident');
  await f.memory.create('app', { name: 'existing-rule', type: 'project', description: 'Existing', body: 'Original.\n\n**Why:** init' });

  runner.next = {
    proposals: [
      // 1. High-confidence global user fact confirmed by short Q&A reply ("var") -> auto-applies
      raw({
        name: 'apple-dev-account',
        scope: 'global',
        type: 'user',
        description: 'User has a paid Apple Developer account',
        body: 'User has a paid Apple Developer account.',
        quote: 'var',
        confidence: 'high',
      }),
      // 2. Medium-confidence project proposal -> queued
      raw({
        name: 'uncertain-pref',
        scope: 'project',
        type: 'feedback',
        quote: 'do not mock, use the real db',
        confidence: 'medium',
      }),
      // 3. Global behavioral feedback rule even with high confidence -> queued
      raw({
        name: 'global-behavior-rule',
        scope: 'global',
        type: 'feedback',
        quote: 'do not mock, use the real db',
        confidence: 'high',
      }),
    ],
  };

  const count = await extractor.extract({
    sessionId: 's-qa',
    agentKind: 'claude-code',
    project: f.project,
    episode: EPISODE,
    userMessages: ['var', 'do not mock, use the real db please'],
    conversationTurns: [
      { assistant: 'Ücretli Apple Developer hesabın var mı?', user: 'var', sessionId: 's-qa' },
      { user: 'do not mock, use the real db please', sessionId: 's-qa' },
    ],
  });
  assert.equal(count, 3);
  assert.ok(f.memory.get('global/active/apple-dev-account'), 'short Q&A confirmed global user fact auto-applies');
  assert.ok(f.memory.get('projects/app/inbox/uncertain-pref'), 'medium confidence waits in inbox');
  assert.ok(f.memory.get('global/inbox/global-behavior-rule'), 'global feedback rule waits in inbox');

  // Updates to an existing active entry also wait in inbox even if confidence is high.
  runner.next = {
    proposals: [
      raw({
        name: 'existing-rule',
        scope: 'project',
        type: 'project',
        description: 'Updated',
        body: 'Changed.\n\n**Why:** new',
        quote: 'do not mock, use the real db',
        confidence: 'high',
      }),
    ],
  };
  await extractor.extract({
    sessionId: 's-qa2',
    agentKind: 'claude-code',
    project: f.project,
    episode: EPISODE,
    userMessages: ['do not mock, use the real db please'],
  });
  assert.ok(f.memory.get('projects/app/inbox/existing-rule'), 'updates to existing active entry still queue for review');
});

test('confident approval mode: MCP memory_propose auto-applies confirmed low-risk entries and queues updates, deletes and global rules', async () => {
  const f = await mcpFixture(() => 'confident');

  // Confirmed new global user fact with quote -> auto-applied
  const directGlobal = await f.call('memory_propose', {
    name: 'apple-developer-account',
    scope: 'global',
    type: 'user',
    description: 'User has a paid Apple Developer account',
    body: 'Has an active paid Apple Developer account.',
    reason: 'User confirmed when asked',
    quote: 'Q: Paid Apple Developer account? / A: var',
    confirmed: true,
  });
  assert.equal(directGlobal.isError, false);
  assert.ok(directGlobal.text.includes('Saved as a new active entry'));
  assert.ok(f.memory.get('global/active/apple-developer-account'));

  // Confirmed new project fact with quote -> auto-applied
  const directProject = await f.call('memory_propose', {
    name: 'db-engine',
    type: 'project',
    description: 'Tests run against real Postgres',
    body: 'Use Postgres.\n\n**Why:** parity',
    reason: 'User stated directly',
    quote: 'Always use real Postgres for tests',
    confirmed: true,
  });
  assert.ok(directProject.text.includes('Saved as a new active entry'));
  assert.ok(f.memory.get('projects/app/active/db-engine'));

  // Updating an existing active entry -> queued even when confirmed
  const updateQueued = await f.call('memory_propose', {
    name: 'db-engine',
    type: 'project',
    description: 'Tests run against SQLite',
    body: 'Use SQLite.\n\n**Why:** speed',
    reason: 'Changed mind',
    quote: 'Switch to SQLite',
    confirmed: true,
  });
  assert.ok(updateQueued.text.includes('Queued for the user\'s review'));
  assert.equal(f.memory.get('projects/app/inbox/db-engine')?.proposal?.evidence[0]?.quote, 'Switch to SQLite');

  // Unconfirmed or missing quote -> queued
  const unconfirmed = await f.call('memory_propose', {
    name: 'inferred-style',
    type: 'feedback',
    description: 'Prefers concise diffs',
    body: 'Keep diffs small.\n\n**Why:** readability',
    reason: 'Inferred from session',
    confirmed: false,
  });
  assert.ok(unconfirmed.text.includes('Queued for the user\'s review'));

  // Global behavioral rule -> queued even when confirmed
  const globalRule = await f.call('memory_propose', {
    name: 'global-lint-rule',
    scope: 'global',
    type: 'feedback',
    description: 'Run linter before commit',
    body: 'Always lint.\n\n**Why:** CI',
    reason: 'User said so',
    quote: 'Always run linter before commit',
    confirmed: true,
  });
  assert.ok(globalRule.text.includes('Queued for the user\'s review'));

  // memory_delete in confident mode -> always queued
  const del = await f.call('memory_delete', { name: 'db-engine', reason: 'Obsolete' });
  assert.ok(del.text.includes('already waiting for review') || del.text.includes('Queued for the user\'s review'));
  const delGlobal = await f.call('memory_delete', { name: 'apple-developer-account', scope: 'global', reason: 'Expired' });
  assert.ok(delGlobal.text.includes('Queued for the user\'s review to archive'));
  assert.ok(f.memory.get('global/active/apple-developer-account'), 'still active until approved');
});
