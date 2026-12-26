import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { IntegrationAccount, PermissionChoice, PermissionEvent, PermissionRequest, ReadScope, TaskScope } from '@agentvan/shared';
import type { DB } from '../db.ts';
import type { LaunchGate } from '../launch-gate.ts';
import { calendarTimestamp } from '../integrations/providers.ts';
import type { IntegrationAccounts } from '../integrations/accounts.ts';

const ttl = 600_000;
const stale = 'Permission expired or revoked. Review the task again.';
type Entry = {
  request: PermissionRequest;
  controller: AbortController;
  timer: NodeJS.Timeout;
  resolve: (allowed: boolean) => void;
  allowed: Promise<boolean>;
  detach: () => void;
  reviewed?: (share: boolean) => void;
};

function parameters(account: IntegrationAccount, operation: string, args: Record<string, unknown>) {
  const fields = account.provider === 'calendar' && operation === 'events' ? ['timeMin', 'timeMax']
    : account.provider === 'gmail' && operation === 'get' ? ['messageId']
    : (account.provider === 'gmail' || account.provider === 'slack') && operation === 'search' ? ['query'] : [];
  if (!fields.length || Array.isArray(args) || Object.keys(args).length !== fields.length ||
      fields.some(k => typeof args[k] !== 'string' || !(args[k] as string).trim() ||
        (args[k] as string).length > 512 || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(args[k] as string))) {
    throw new Error('Unsupported account request.');
  }
  if (account.provider === 'calendar') {
    const timeMin = calendarTimestamp(args.timeMin);
    const timeMax = calendarTimestamp(args.timeMax);
    if (!timeMin || timeMin >= timeMax) throw new Error('Invalid calendar interval.');
    return JSON.stringify({ timeMin, timeMax });
  }
  if (operation === 'get' && !/^[a-z0-9_-]{1,128}$/i.test(String(args.messageId))) throw new Error('Invalid Gmail message ID.');
  return JSON.stringify(Object.fromEntries(fields.map(k => [k, String(args[k]).trim()])));
}

// Only the live daemon holds original arguments and continuations. A database
// record or a caller-provided ID alone cannot resume a privileged operation.
export class ReadPermissions {
  private entries = new Map<string, Entry>();

  constructor(private db: DB, private gate?: LaunchGate) {
    db.transaction(() => {
      db.prepare(`INSERT INTO permission_events(at,grant_id,reason)
        SELECT ?,id,'restart' FROM task_permissions WHERE state IN ('pending','active')`).run(Date.now());
      db.exec("UPDATE task_permissions SET state='expired', remaining=0 WHERE state IN ('pending','active')");
    })();
    this.prune();
    gate?.onLock(() => this.cancel(() => true, 'locked'));
  }

  enabled(cwd: string, policy = process.env.AGENTVAN_ACCOUNT_READS ?? 'on') {
    if (policy === 'on') return true;
    if (!path.isAbsolute(policy)) return false;
    try { return fs.realpathSync(cwd) === fs.realpathSync(policy); } catch { return false; }
  }

  private prune() {
    const cutoff = Date.now() - 30 * 86400000;
    this.db.prepare('DELETE FROM permission_events WHERE at < ?').run(cutoff);
    this.db.prepare('DELETE FROM task_permissions WHERE expires < ?').run(cutoff + ttl);
  }

  private event(id: string, reason: string) {
    this.db.prepare('INSERT INTO permission_events(at, grant_id, reason) VALUES(?,?,?)').run(Date.now(), id, reason);
  }

  list() {
    return [...this.entries.values()].map(e => ({ ...e.request }));
  }

  history(runId?: string, taskId?: string): PermissionEvent[] {
    const rows = this.db.prepare(`SELECT at,grant_id AS id,reason,scope FROM permission_events
      JOIN task_permissions ON grant_id=task_permissions.id
      WHERE at>=? AND (? IS NULL OR json_extract(scope,'$.runId')=?)
        AND (? IS NULL OR json_extract(scope,'$.taskId')=?) ORDER BY seq DESC LIMIT 100`)
      .all(Date.now() - 30 * 86400000, runId ?? null, runId ?? null, taskId ?? null, taskId ?? null) as { at: number; id: string; reason: string; scope: string }[];
    return rows.map(({ scope, ...row }) => ({ ...JSON.parse(scope), ...row }));
  }

  private end(id: string, reason: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    clearTimeout(entry.timer);
    entry.detach();
    entry.controller.abort();
    entry.resolve(false);
    entry.reviewed?.(false);
    this.db.transaction(() => {
      this.db.prepare('UPDATE task_permissions SET state=?,remaining=0 WHERE id=?').run(reason, id);
      this.event(id, reason);
    })();
  }

  cancel(matches: (r: PermissionRequest) => boolean, reason: string) {
    for (const { request } of this.entries.values()) {
      if (!matches(request)) continue;
      try { this.end(request.id, reason); } catch { console.warn('Could not record permission cancellation'); }
    }
  }

  decide(id: string, choice: PermissionChoice) {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(stale);
    const r = entry.request;
    if (choice === 'revoke') return this.end(id, 'revoked');
    if (r.state === 'review' && (choice === 'private' || choice === 'share')) {
      this.check(entry);
      if (!entry.reviewed || (choice === 'share' && !r.review?.slot)) throw new Error(stale);
      this.event(id, choice);
      const resolve = entry.reviewed;
      delete entry.reviewed;
      resolve(choice === 'share');
      return;
    }
    if (r.state !== 'pending') throw new Error(stale);
    if (choice === 'deny') return this.end(id, 'denied');
    if (choice !== 'once' && choice !== 'task') throw new Error('Unknown permission decision.');
    this.check(entry);
    const uses = choice === 'once' ? 1 : 4;
    this.db.transaction(() => {
      const updated = this.db.prepare("UPDATE task_permissions SET state='active',remaining=? WHERE id=? AND state='pending' AND expires>?")
        .run(uses, id, Date.now());
      if (!updated.changes) throw new Error(stale);
      this.event(id, choice);
    })();
    r.state = 'active';
    r.remaining = uses;
    entry.resolve(true);
  }

  private check(entry: Entry) {
    const r = entry.request;
    this.gate?.check();
    if (r.expires <= Date.now() || entry.controller.signal.aborted || this.entries.get(r.id) !== entry ||
        (this.gate && r.lockRevision !== this.gate.snapshot().revision)) throw new Error(stale);
  }

  private ask(scope: ReadScope, label: string, parameters: string, signal: AbortSignal) {
    this.gate?.check();
    signal.throwIfAborted();
    this.prune();
    const id = randomUUID();
    const request: PermissionRequest = { ...scope, label, parameters, id, state: 'pending',
      remaining: 0, expires: Date.now() + ttl, lastUsed: null };
    this.db.transaction(() => {
      this.db.prepare("INSERT INTO task_permissions(id,scope,expires,remaining,state) VALUES(?,?,?,0,'pending')")
        .run(id, JSON.stringify(scope), request.expires);
      this.event(id, 'requested');
    })();
    let resolve!: (allowed: boolean) => void;
    const allowed = new Promise<boolean>(done => { resolve = done; });
    const abort = () => this.cancel(r => r.id === id, 'cancelled');
    const timer = setTimeout(() => this.cancel(r => r.id === id, 'expired'), ttl);
    timer.unref();
    signal.addEventListener('abort', abort, { once: true });
    const entry = { request, controller: new AbortController(), timer, resolve, allowed,
      detach: () => signal.removeEventListener('abort', abort) };
    this.entries.set(id, entry);
    return entry;
  }

  session(task: TaskScope, accounts: IntegrationAccounts, signal: AbortSignal, current = () => true, project?: string) {
    const used: Entry[] = [];
    const group = new AbortController();
    const combined = AbortSignal.any([signal, group.signal]);
    const invalidate = () => group.abort();
    const check = () => {
      combined.throwIfAborted();
      if (!current()) {
        this.cancel(r => used.some(e => e.request.id === r.id), 'scope_changed');
        throw new Error(stale);
      }
      for (const entry of used) this.check(entry);
    };
    return {
      check,
      signal: () => combined,
      dispatch: () => {
        check();
        this.db.transaction(() => {
          for (const e of used) this.event(e.request.id, 'model_dispatch');
        })();
      },
      review: async (text: string, slot?: string) => {
        check();
        const entry = used.at(-1)!;
        this.event(entry.request.id, 'review');
        entry.request.review = { text: text.slice(0, 4000), slot };
        entry.request.state = 'review';
        const share = await new Promise<boolean>(resolve => { entry.reviewed = resolve; });
        check();
        return share && slot ? 'User-approved time slot (UTC) ' + slot : '[Private account response withheld]';
      },
      finish: () => {
        for (const entry of used) entry.controller.signal.removeEventListener('abort', invalidate);
        this.cancel(r => used.some(e => e.request.id === r.id), 'ended');
        group.abort();
      },
      read: async (account: IntegrationAccount, operation: string, args: Record<string, unknown>, attemptId: string) => {
        check();
        if (!attemptId || !task.taskId || !task.runId || !task.projectId || !task.agent) throw new Error(stale);
        const params = parameters(account, operation, args);
        let entry = used.find(({ request: r }) => r.accountId === account.id && r.operation === operation &&
          r.provider === account.provider && r.parameters === params && r.remaining > 0);
        if (!entry) {
          entry = this.ask({ ...task, accountId: account.id, provider: account.provider, operation, attemptId,
            lockRevision: this.gate?.snapshot().revision ?? '' }, account.label, params, combined);
          entry.controller.signal.addEventListener('abort', invalidate, { once: true });
          entry.request.project = project;
          used.push(entry);
          if (!await entry.allowed) throw new Error(stale);
        }
        check();
        const { request: r } = entry;
        const now = Date.now();
        this.db.transaction(() => {
          const changed = this.db.prepare(`UPDATE task_permissions SET remaining=remaining-1,last_used=?
            WHERE id=? AND state='active' AND remaining>0 AND expires>?`).run(now, r.id, now);
          if (!changed.changes) throw new Error(stale);
          this.event(r.id, 'consumed');
        })();
        r.remaining--;
        r.lastUsed = now;
        const data = await accounts.read(account, operation, JSON.parse(params), entry.controller.signal, check).catch(() => {
          this.event(r.id, 'read_failed');
          throw new Error('Account read failed or was cancelled. Review access before retrying.');
        });
        check();
        this.event(r.id, 'received');
        return data;
      },
    };
  }
}
