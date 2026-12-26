import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ReviewRequest } from '@agentvan/shared';
import { openDb } from './db.ts';
import { MemoryStore, type ProposeInput } from './memory-store.ts';
import { MemoryReviews } from './memory-review.ts';
import { type AgentTurn, type Providers, turnArgs } from './orchestration/providers.ts';
import { git } from './orchestration/workspace.ts';
import { readUserTurns, userEvidence, type ConversationTurn } from './review-evidence.ts';
import { SearchIndex } from './search.ts';
import { Store } from './store.ts';

async function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-review-tests-'));
  const cwd = path.join(dir, 'app');
  fs.mkdirSync(cwd);
  await git(cwd, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(cwd, 'sample.ts'), 'export const database = "local";\n');
  await git(cwd, ['add', '.']);
  await git(cwd, ['commit', '-m', 'fixture']);
  fs.writeFileSync(path.join(cwd, 'private.ts'), 'const database = "NEVER_SHARE";');
  const memory = new MemoryStore(path.join(dir, 'memory'));
  const scope = await memory.resolveProject(cwd);
  const calls: AgentTurn[] = [];
  const decision = (id: string) => ({ id, decision: 'approve', evidence: ['user'], reason: 'Durable' });
  const model = {
    respond: async (ids: string[], _turn: AgentTurn) => JSON.stringify(ids.map(decision)),
  };
  const providers: Providers = { inventory: async () => [], turn: async turn => {
    calls.push(turn);
    const data = JSON.parse(turn.prompt.split('\n').at(-1)!);
    const text = await model.respond(data.map((r: { id: string }) => r.id), turn);
    return { text, usage: { agent: turn.kind, tokens: 42, durationMs: 1, reportedUsd: null } };
  } };
  const quote = 'Always test against the production database engine';
  const source: { messages: Array<string | ConversationTurn> } = { messages: [quote + ' password=reallysecret'] };
  const open = () => new MemoryReviews(path.join(dir, 'runs'), memory, providers,
    async () => source.messages, () => {});
  const service = open();
  t.after(async () => { await service.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function propose(name: string, extra: Partial<ProposeInput> = {}) {
    const result = await memory.propose({
      scope, name, type: 'feedback', description: 'Test database engine', body: quote,
      originSessionId: 's', reason: 'Use production dialect', proposedBy: 'extractor',
      evidence: [{ sessionId: 's', quote }], source: 'extracted', verified: true, ...extra,
    });
    assert.ok(result.ok);
    return result.record.id;
  }
  const request = (ids: string[]): ReviewRequest => ({
    ids, kind: 'codex', paid: false, model: '', effort: '', mode: 'preview', roots: { [scope]: fs.realpathSync(cwd) },
  });
  async function wait(id: string) {
    for (let i = 0; i < 400; i++) {
      const run = service.get(id);
      if (run.status !== 'running') return run;
      await sleep(15);
    }
    throw new Error('Review did not settle');
  }
  return { cwd, memory, service, open, propose, request, wait, model, calls, decision, source };
}

test('preview uses private, scoped evidence, applies a mixed batch once and restores originals after restart', async t => {
  const f = await fixture(t);
  const ids = await Promise.all(['approve', 'dismiss', 'edit'].map(n => f.propose(n)));
  const original = ids.map(id => f.memory.reviewSource(id));
  const hidden = await f.propose('hidden');
  f.model.respond = async ids => JSON.stringify(ids.map(id => ({
    ...f.decision(id), decision: id.split('/').at(-1),
    ...(id.endsWith('/edit') ? { edits: { description: 'Clarified', body: 'Use the production database engine.' } } : {}),
  })));
  const run = await f.wait(f.service.start(f.request(ids)).id);
  assert.equal(run.status, 'completed');
  assert.ok(run.items.every(item => item.state === 'ready'));
  assert.deepEqual(ids.map(id => f.memory.reviewSource(id)), original);
  assert.equal(f.calls.length, 1);
  const call = f.calls[0]!;
  assert.ok(call.privatePrompt && call.readOnly && call.memoryReview);
  assert.match(call.prompt, /sample.ts:1/);
  assert.doesNotMatch(call.prompt, /reallysecret|NEVER_SHARE|inbox\/hidden/);
  const result = await f.service.action(run.id, { action: 'apply', ids });
  assert.equal(result.warning, undefined);
  assert.ok(result.items.every(item => item.state === 'applied'));
  assert.equal(f.memory.get('projects/app/active/edit')?.description, 'Clarified');
  assert.ok(f.memory.get(hidden));
  assert.equal(f.memory.list().filter(m => m.status === 'rejected').length, 0);
  await f.service.action(run.id, { action: 'apply', ids });
  assert.equal(f.calls.length, 1);
  const restored = await f.open().action(run.id, { action: 'undo', ids });
  assert.ok(restored.items.every(i => i.state === 'undone'));
  assert.deepEqual(ids.map(id => f.memory.reviewSource(id)), original);
  assert.equal(f.memory.list().filter(m => m.status === 'active').length, 0);
});

test('automatic review separates scopes, protects global, archives, changes to rules and allows later proposals', async t => {
  const f = await fixture(t);
  const fields = { type: 'feedback' as const, body: 'Old rule', description: 'Original' };
  await f.memory.create('app', { name: 'update', ...fields });
  await f.memory.create('app', { name: 'archive', ...fields });
  await f.memory.proposeArchive({ scope: 'app', name: 'archive', reason: 'test', proposedBy: 'agent', source: 'agent', verified: true });
  const ids = [await f.propose('update'), await f.propose('world', { scope: 'global' }), await f.propose('drop'),
    'projects/app/inbox/archive', await f.propose('keep')];
  f.model.respond = async ids => JSON.stringify(ids.map(id => id.endsWith('/drop')
    ? { ...f.decision(id), decision: 'dismiss' } : id.startsWith('global/') || id.endsWith('/archive') ?
    { ...f.decision(id), decision: 'ask', evidence: [] } : f.decision(id)));
  const run = await f.wait(f.service.start({ ...f.request(ids), mode: 'apply' }).id);
  assert.equal(run.items.filter(i => i.state === 'manual').length, 3);
  assert.equal(f.calls.length, 2);
  assert.doesNotMatch(f.calls.find(t => t.prompt.includes('global/inbox'))!.prompt, /projects\/app|sample.ts/);
  assert.equal(f.memory.get('projects/app/active/update')?.body, 'Old rule');
  assert.ok(f.memory.get('projects/app/active/archive'));
  assert.ok(f.memory.get('projects/app/active/keep'));
  const again = await f.propose('drop', { body: 'New evidence' });
  await f.memory.edit('projects/app/active/keep', { body: 'Manual correction' });
  const result = await f.service.action(run.id, { action: 'undo', ids });
  assert.equal(f.memory.get(again)?.body, 'New evidence');
  assert.equal(f.memory.get('projects/app/active/keep')?.body, 'Manual correction');
  assert.equal(result.items.filter(i => i.note?.startsWith('Undo skipped')).length, 2);
});

test('changes to checkout, proposal or active target block stale preview decisions', async t => {
  const f = await fixture(t);
  const ids = [await f.propose('first'), await f.propose('second'), await f.propose('third')];
  const { id } = await f.wait(f.service.start(f.request(ids)).id);
  await f.memory.edit(ids[0]!, { body: 'Edited during review' });
  await f.memory.create('app', { name: 'second', type: 'feedback', description: 'Added', body: 'Concurrent change' });
  await f.service.action(id, { action: 'apply', ids: ids.slice(0, 2) });
  await git(f.cwd, ['commit', '--allow-empty', '-m', 'advance']);
  const run = await f.service.action(id, { action: 'apply', ids });
  assert.ok(run.items.every(i => i.state === 'stale'));
  assert.equal(f.memory.get('projects/app/active/second')?.body, 'Concurrent change');
  assert.equal(f.memory.get(ids[0]!)?.body, 'Edited during review');
});

test('unknown, missing or repeated IDs, bad evidence and invalid edits never authorize a write', async t => {
  const f = await fixture(t);
  const id = await f.propose('example');
  const good = f.decision(id);
  for (const raw of [[good, good], [f.decision('unknown')], [], [{ ...good, evidence: ['invented'] }],
    [{ ...good, decision: 'edit', edits: { body: 'x', description: 'y', name: 'renamed' } }]]) {
    f.model.respond = async () => JSON.stringify(raw);
    const run = await f.wait(f.service.start({ ...f.request([id]), mode: 'apply' }).id);
    assert.equal(run.items[0]?.state, 'failed');
    assert.ok(f.memory.get(id));
  }
  const request = f.request([id]);
  assert.throws(() => f.service.start({ ...request, roots: { app: '/unexpected' } }), /checkout/);
  assert.throws(() => f.service.start({ ...request, kind: 'other' as 'codex' }), /settings/);
  assert.equal(userEvidence(f.memory.get(id)!, ['an unrelated user message']), undefined);
});

test('stop cancels an in-flight review and concurrent runs are rejected', async t => {
  const f = await fixture(t);
  const id = await f.propose('example');
  f.model.respond = async (_, turn) => {
    await sleep(10_000, undefined, { signal: turn.signal });
    return '[]';
  };
  const run = f.service.start({ ...f.request([id]), mode: 'apply' });
  assert.throws(() => f.service.start(f.request([id])), /in progress/);
  for (let i = 0; !f.calls.length && i < 200; i++) await sleep(10);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.service.action(run.id, { action: 'stop' })).status, 'stopped');
  assert.ok(f.memory.get(id));
});

test('dedicated CLI mode rejects unsupported combinations and keeps data off argv', () => {
  const turn = { kind: 'codex', memoryReview: true, privatePrompt: true, readOnly: true, prompt: 'test input' } as AgentTurn;
  const args = turnArgs(turn);
  assert.ok(args.includes('--ephemeral') && args.includes('read-only') && args.includes('--ignore-user-config'));
  assert.equal(args.includes(turn.prompt), false);
  const claude = turnArgs({ ...turn, kind: 'claude-code' });
  assert.equal(claude[claude.indexOf('--tools') + 1], '');
  assert.ok(claude.includes('--strict-mcp-config'));
  assert.throws(() => turnArgs({ ...turn, kind: 'gemini' }));
  assert.throws(() => turnArgs({ ...turn, privatePrompt: false }));
});

test('the same content under different names keeps one active copy and undo respects dependencies', async t => {
  const f = await fixture(t);
  const ids = [await f.propose('one'), await f.propose('two')];
  const run = await f.wait(f.service.start({ ...f.request(ids), mode: 'apply' }).id);
  assert.deepEqual(run.items.map(i => i.decision), ['approve', 'dismiss']);
  assert.deepEqual(run.items.map(i => i.state), ['applied', 'applied']);
  await f.service.action(run.id, { action: 'undo', ids: [ids[0]!] });
  assert.ok(f.memory.get('projects/app/active/one'));
  const restored = await f.service.action(run.id, { action: 'undo', ids });
  assert.ok(restored.items.every(i => i.state === 'undone'));
  const preview = await f.wait(f.service.start(f.request(ids)).id);
  await f.service.action(preview.id, { action: 'apply', ids: [ids[1]!] });
  assert.ok(f.memory.get(ids[1]!));
});

test('missing source evidence prevents apply and private proposals stay local', async t => {
  const f = await fixture(t);
  const ids = [await f.propose('okay'), await f.propose('sensitive', { body: 'api_key=privatevalue' })];
  const run = await f.wait(f.service.start(f.request(ids)).id);
  assert.doesNotMatch(f.calls[0]!.prompt, /privatevalue|inbox\/sensitive/);
  f.source.messages = [];
  const result = await f.service.action(run.id, { action: 'apply', ids });
  assert.deepEqual(result.items.map(i => i.state), ['stale', 'manual']);
  for (const id of ids) assert.ok(f.memory.get(id));
});

test('multi-batch review keeps prior work on quota failure and never switches agent', async t => {
  const f = await fixture(t);
  const ids = await Promise.all(Array.from({ length: 11 }, (_, i) => f.propose('database-' + i)));
  f.model.respond = async ids => {
    if (f.calls.length > 1) throw new Error('quota exhausted');
    return JSON.stringify(ids.map(id => ({ ...f.decision(id), decision: 'dismiss' })));
  };
  const run = await f.wait(f.service.start({ ...f.request(ids), mode: 'apply' }).id);
  assert.equal(run.status, 'failed');
  assert.match(run.error!, /quota/);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(c => c.kind === 'codex'));
  assert.equal(run.items.filter(i => i.state === 'applied').length, 10);
  assert.equal(run.items.filter(i => i.state === 'waiting').length, 1);
});

test('Q&A evidence pairs short user confirmations with preceding assistant questions and searches indexed history', async t => {
  const f = await fixture(t);
  const id = await f.propose('apple-developer-account', {
    scope: 'global',
    type: 'user',
    description: 'Ücretli Apple Developer hesabım var',
    body: 'Kullanıcının aktif ücretli Apple Developer hesabı bulunuyor.',
    evidence: [],
    originSessionId: null,
  });
  const record = f.memory.get(id)!;

  // Short reply "var" alone has no keywords, but paired with the assistant's question it produces clear Q&A evidence.
  const qa = userEvidence(record, [
    { assistant: 'Ücretli Apple Developer hesabın var mı?', user: 'var' },
  ]);
  assert.ok(qa, 'Q&A turn should match');
  assert.match(qa!, /Assistant:.*Apple Developer/);
  assert.match(qa!, /User: var/);

  // History fallback via SearchIndex finds earlier sessions and isolates project scopes.
  const db = openDb(':memory:');
  const store = new Store(db);
  const search = new SearchIndex(db);
  const otherCwd = path.join(path.dirname(f.cwd), 'other-app');
  fs.mkdirSync(otherCwd);
  await f.memory.resolveProject(otherCwd);
  const at = '2026-12-01T10:00:00.000Z';
  const baseSession = {
    agentKind: 'claude-code' as const,
    terminalId: null,
    origin: 'panel' as const,
    status: 'ended' as const,
    unread: false,
    attention: null,
    hookSeen: false,
    lastEventAt: null,
    endedAt: at,
    transcriptPath: null,
    transcriptOffset: 0,
    summary: null,
    lastActivityAt: at,
    createdAt: at,
  };
  store.saveSession({ ...baseSession, id: 'sess-app', cwd: f.cwd, projectCwd: f.cwd }, { silent: true });
  store.saveSession({ ...baseSession, id: 'sess-other', cwd: otherCwd, projectCwd: otherCwd }, { silent: true });
  search.add('sess-app', [
    { kind: 'assistant', id: 'a1', at, text: 'Ücretli Apple Developer hesabın var mı?' },
    { kind: 'user', id: 'u1', at, text: 'var' },
  ]);
  search.add('sess-other', [
    { kind: 'assistant', id: 'a2', at, text: 'Should we deploy Kubernetes manifests to eu-west-1?' },
    { kind: 'user', id: 'u2', at, text: 'evet' },
  ]);

  const turnsFn = readUserTurns(store, new Map(), f.memory, search);
  const globalTurns = await turnsFn(record);
  const fromHistory = userEvidence(record, globalTurns);
  assert.ok(fromHistory && /Apple Developer/.test(fromHistory) && /User: var/.test(fromHistory));

  // Project-scoped record in `app` must NOT pull evidence from `other-app` sessions.
  const isolatedId = await f.propose('deploy-region', {
    type: 'project',
    description: 'Deploy Kubernetes manifests to eu-west-1',
    body: 'Deploy Kubernetes manifests to eu-west-1.\n\n**Why:** latency',
    evidence: [],
    originSessionId: null,
  });
  const isolatedTurns = await turnsFn(f.memory.get(isolatedId)!);
  assert.equal(userEvidence(f.memory.get(isolatedId)!, isolatedTurns), undefined);
  db.close();
});

test('review allows global factual creates, global dismissals, factual updates, and project creates without a checkout', async t => {
  const f = await fixture(t);
  await f.memory.create('global', { name: 'existing-global', type: 'user', description: 'Already saved', body: 'Already saved fact.' });
  await f.memory.create('app', { name: 'deploy-target', type: 'project', description: 'Deploy target', body: 'Uses staging.\n\n**Why:** safe' });

  const globalUserId = await f.propose('apple-dev', {
    scope: 'global',
    type: 'user',
    description: 'Has paid Apple Developer account',
    body: 'User has an active paid Apple Developer account.',
    evidence: [],
  });
  const globalRuleId = await f.propose('global-style', {
    scope: 'global',
    type: 'feedback',
    description: 'Always speak concisely across all repos',
    body: 'Keep responses short.\n\n**Why:** speed',
    evidence: [],
  });
  const globalDupId = await f.propose('dup-global', {
    scope: 'global',
    type: 'user',
    description: 'Already saved duplicate',
    body: 'Already saved fact.',
    evidence: [],
  });
  const projectNoCheckoutId = await f.propose('release-cadence', {
    type: 'project',
    description: 'Release cadence is weekly on Fridays',
    body: 'Ship releases every Friday.\n\n**Why:** team schedule',
    evidence: [],
  });
  const projectFactUpdateId = await f.propose('deploy-target', {
    type: 'project',
    description: 'Deploy target updated',
    body: 'Uses staging and canary.\n\n**Why:** safe rollout',
    evidence: [],
  });

  f.source.messages = [
    { assistant: 'Do you have a paid Apple Developer account?', user: 'yes' },
    'Always speak concisely across all repos, keep responses short.',
    'Release cadence is weekly on Fridays so we ship releases every Friday.',
    'Update deploy target to use staging and canary for safe rollout.',
  ];
  f.model.respond = async ids => JSON.stringify(ids.map(id =>
    id.endsWith('/dup-global')
      ? { id, decision: 'dismiss', evidence: ['active'], reason: 'Covered by existing-global' }
      : { id, decision: 'approve', evidence: ['user'], reason: 'Confirmed by user' },
  ));

  const ids = [globalUserId, globalRuleId, globalDupId, projectNoCheckoutId, projectFactUpdateId];
  const run = await f.wait(f.service.start({ ...f.request(ids), roots: {}, mode: 'apply' }).id);

  const stateOf = (id: string) => run.items.find(i => i.id === id)?.state;
  assert.equal(stateOf(globalUserId), 'applied', 'global user fact with Q&A evidence applies');
  assert.equal(stateOf(globalDupId), 'applied', 'global duplicate dismissal applies');
  assert.equal(stateOf(globalRuleId), 'manual', 'global behavioral feedback rule still requires manual approval');
  assert.equal(stateOf(projectNoCheckoutId), 'applied', 'project fact with user evidence applies even without checkout');
  assert.equal(stateOf(projectFactUpdateId), 'applied', 'same-type project fact update with user evidence applies');
  assert.ok(f.memory.get('global/active/apple-dev'));
  assert.equal(f.memory.get(globalDupId), null);
  assert.ok(f.memory.get(globalRuleId), 'global feedback rule stays in inbox');
  assert.ok(f.memory.get('projects/app/active/release-cadence'));
  assert.match(f.memory.get('projects/app/active/deploy-target')?.body ?? '', /canary/);
});

test('an unverified proposal cannot be routed through a model review', async t => {
  const f = await fixture(t);
  const id = await f.propose('unverified', { verified: false });
  assert.throws(() => f.service.start(f.request([id])), /individual review/);
  assert.equal(f.calls.length, 0);
});
