import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.ts';
import { LaunchGate } from '../launch-gate.ts';
import { IntegrationAccounts } from '../integrations/accounts.ts';
import { ReadPermissions } from './reads.ts';

const account = { provider: 'calendar' as const, id: 'local', label: 'Private label', identity: 'private' };
const args = { timeMin: '2027-02-05T00:00:00Z', timeMax: '2027-02-06T00:00:00Z' };
const task = { projectId: 'project', runId: 'run', taskId: 'schedule', agent: 'codex', model: 'demo', policyRevision: 1 };

function setup(t: TestContext) {
  const db = openDb(':memory:');
  const gate = new LaunchGate(db);
  const permissions = new ReadPermissions(db, gate);
  const accounts = new IntegrationAccounts(db, 'fixture', 4777);
  const signal = new AbortController();
  const session = permissions.session(task, accounts, signal.signal);
  t.after(() => { signal.abort(); db.close(); });
  return { db, gate, permissions, accounts, session, signal };
}

test('expired, missing and stale identities cannot initiate a read', async t => {
  const { db, permissions, session, accounts, signal } = setup(t);
  let calls = 0;
  accounts.read = async () => { calls++; return {} as never; };
  await assert.rejects(session.read(account, 'events', args, ''));
  const pending = session.read(account, 'events', args, 'attempt');
  const id = permissions.list()[0]!.id;
  db.prepare('UPDATE task_permissions SET expires=0').run();
  assert.throws(() => permissions.decide(id, 'once'));
  permissions.decide(id, 'deny');
  await assert.rejects(pending);
  const stale = permissions.session(task, accounts, signal.signal, () => false);
  await assert.rejects(stale.read(account, 'events', args, 'attempt'));
  assert.equal(calls, 0);
});

test('revocation aborts transport and discards a late success, even across lock and unlock', async t => {
  for (const reason of ['revoke', 'locked', 'disconnected']) {
    const { gate, permissions, session, accounts } = setup(t);
    let done!: () => void;
    let transport!: AbortSignal;
    accounts.read = async (_account, _operation, _args, signal) => {
      transport = signal;
      await new Promise<void>(resolve => { done = resolve; });
      return { busy: ['private result'] } as never;
    };
    const pending = session.read(account, 'events', args, 'attempt');
    const id = permissions.list()[0]!.id;
    permissions.decide(id, 'once');
    await Promise.resolve();
    if (reason === 'locked') gate.change(false, gate.change(true, gate.snapshot().revision).revision);
    else if (reason === 'revoke') permissions.decide(id, 'revoke');
    else permissions.cancel(r => r.accountId === account.id, reason);
    assert.equal(transport.aborted, true);
    done();
    await assert.rejects(pending);
    assert.throws(() => session.check());
    assert.equal(permissions.list().length, 0);
    assert.doesNotMatch(JSON.stringify(permissions.history()), /private|2027-02/i);
  }
});

test('restart invalidates pending continuations and a failed journal blocks reads', async t => {
  const { permissions, session, db, accounts } = setup(t);
  let calls = 0;
  accounts.read = async () => { calls++; return {} as never; };
  const pending = session.read(account, 'events', args, 'attempt');
  const id = permissions.list()[0]!.id;
  const fresh = new ReadPermissions(db);
  assert.throws(() => fresh.decide(id, 'once'));
  assert.throws(() => permissions.decide(id, 'once'));
  session.finish();
  await assert.rejects(pending);
  db.pragma('query_only = ON');
  await assert.rejects(session.read(account, 'events', args, 'new'));
  assert.equal(calls, 0);
});

test('only identical searches can reuse an approval within the same worker', async t => {
  const { permissions, session, accounts, signal } = setup(t);
  const gmail = { ...account, provider: 'gmail' as const };
  const slack = { ...account, id: 'other', provider: 'slack' as const };
  let calls = 0;
  accounts.read = async () => { calls++; return {} as never; };
  const query = { query: 'private search' };
  const first = session.read(gmail, 'search', query, 'a');
  const grant = permissions.list()[0]!.id;
  permissions.decide(grant, 'task');
  await first;
  await session.read(gmail, 'search', query, 'b');
  const body = session.read(gmail, 'get', { messageId: 'msg' }, 'c');
  assert.equal(permissions.list()[1]!.state, 'pending');
  permissions.decide(grant, 'revoke');
  await assert.rejects(body);
  assert.equal(permissions.list().length, 0);
  for (const candidate of [slack, gmail]) {
    const other = permissions.session({ ...task, projectId: 'another' }, accounts, signal.signal);
    const pending = other.read(candidate, 'search', query, 'a');
    assert.equal(permissions.list()[0]!.state, 'pending');
    permissions.decide(permissions.list()[0]!.id, 'deny');
    await assert.rejects(pending);
  }
  assert.equal(calls, 2);
  assert.doesNotMatch(JSON.stringify(permissions.history()), /private search|msg/);
});

test('calendar handoff permits only a reviewed free slot with no raw model fields', async () => {
  const { suggestedSlot } = await import('../integrations/agent-read.ts');
  const slot = { start: '2027-02-05T10:00:00Z', end: '2027-02-05T11:00:00Z', notes: 'private' };
  const text = JSON.stringify(slot);
  const data = { busy: [], incomplete: false };
  assert.equal(suggestedSlot(text, args, data), slot.start + ' – ' + slot.end);
  assert.equal(suggestedSlot(text, args, { ...data, incomplete: true }), undefined);
  assert.equal(suggestedSlot(text, args, { ...data, busy: [slot] }), undefined);
  assert.equal(suggestedSlot(text, { ...args, timeMax: slot.start }, data), undefined);
});

test('permission routes reject untrusted callers, changed scope and duplicate decisions', async t => {
  const { buildServer } = await import('../server.ts');
  const { permissions, accounts, session, db } = setup(t);
  const host = '127.0.0.1:4777';
  const origin = 'http://' + host;
  const headers = { host, origin, cookie: 'agentvan_token=fixture' };
  const app = await buildServer({ accounts, orchestration: { permissions },
    config: { token: 'fixture', allowedOrigins: [origin], webDist: '/nonexistent' },
  } as unknown as Parameters<typeof buildServer>[0]);
  t.after(() => app.close());
  let calls = 0;
  accounts.read = async () => { calls++; return { busy: ['private result'] } as never; };
  const pending = session.read(account, 'events', args, 'attempt');
  const url = '/api/permissions';
  const payload = { id: permissions.list()[0]!.id, choice: 'once' };
  const post = () => app.inject({ method: 'POST', url, headers, payload });
  const current = await app.inject({ url, headers });
  assert.equal(current.headers['cache-control'], 'no-store');
  assert.equal(current.json().requests[0].label, account.label);
  assert.equal((await app.inject({ url: url + '?taskId=other', headers })).json().requests.length, 0);
  assert.equal((await app.inject({ url, headers: { host } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url, headers: { ...headers, cookie: 'mobile=fixture' }, payload })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url, headers: { ...headers, origin: 'https://other.invalid' }, payload })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url, headers, payload: { ...payload, taskId: 'other' } })).statusCode, 400);
  assert.equal(calls, 0);
  const results = await Promise.all([post(), post()]);
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409]);
  await pending;
  session.dispatch();
  session.finish();
  assert.equal(calls, 1);
  assert.equal(permissions.history(task.runId, 'other').length, 0);
  assert.equal(permissions.history()[1]?.reason, 'model_dispatch');
  const journal = db.prepare('SELECT * FROM task_permissions JOIN permission_events ON grant_id=id').all();
  assert.doesNotMatch(JSON.stringify(journal), /private|2027-02/i);
  db.prepare('UPDATE permission_events SET at=0').run();
  assert.deepEqual(permissions.history(), []);
});

test('legacy assignment hints, rollback and unrelated checkouts cannot authorize reads', t => {
  const { accounts, permissions } = setup(t);
  accounts.list = () => [account];
  const legacy = [{ accountId: account.id, agent: task.agent }];
  assert.deepEqual(accounts.assigned(legacy, task.agent, task.taskId), []);
  assert.deepEqual(accounts.assigned([{ ...legacy[0]!, taskId: task.taskId }], 'other', task.taskId), []);
  assert.equal(permissions.enabled(process.cwd(), 'off'), false);
  assert.equal(permissions.enabled(process.cwd(), 'malformed'), false);
  assert.equal(permissions.enabled(process.cwd(), process.cwd()), true);
  assert.equal(permissions.enabled(process.cwd(), '/'), false);
});

test('an exhausted search approval cannot authorize a retry or a different parameter', async t => {
  const { permissions, accounts, session } = setup(t);
  const slack = { ...account, provider: 'slack' as const };
  let calls = 0;
  accounts.read = async () => { calls++; throw new Error('private message'); };
  const read = () => session.read(slack, 'search', { query: 'test' }, 'a');
  const first = read();
  permissions.decide(permissions.list()[0]!.id, 'once');
  await assert.rejects(first, /Account read failed/);
  const again = read();
  const second = permissions.list()[1]!;
  assert.equal(second.state, 'pending');
  permissions.decide(second.id, 'deny');
  await assert.rejects(again);
  assert.equal(calls, 1);
});

test('invalid scopes never prompt, and a changed checkout stops result delivery', async t => {
  const { accounts, permissions, signal } = setup(t);
  let current = true;
  const session = permissions.session(task, accounts, signal.signal, () => current);
  await assert.rejects(session.read(account, 'events', { ...args, timeMax: args.timeMin }, 'attempt'));
  await assert.rejects(session.read(account, 'events', { ...args, query: 'broader' }, 'attempt'));
  assert.deepEqual(permissions.list(), []);
  accounts.read = async () => ({ busy: [] }) as never;
  const read = session.read(account, 'events', args, 'attempt');
  permissions.decide(permissions.list()[0]!.id, 'once');
  await read;
  current = false;
  assert.throws(session.dispatch);
  assert.equal(permissions.history()[0]!.reason, 'scope_changed');
  assert.equal(permissions.list().length, 0);
});
