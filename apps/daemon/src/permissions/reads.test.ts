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
