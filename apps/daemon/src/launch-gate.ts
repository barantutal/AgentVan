import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { LaunchLockState, StopItem, StopOutcome, StopReport } from '@agentvan/shared';
import type { DB } from './db.ts';

export const LOCKED = 'Agent launches are locked or the lock changed. Check Settings → General and try again.';
const key = 'agent_launch_lock';

export interface StopTarget extends Omit<StopItem, 'outcome'> {
  stop?: () => Promise<Exclude<StopOutcome, 'pending'>>;
}

// One gate per daemon. A lock/unlock cycle invalidates requests that were still
// awaiting project validation, a provider probe, a retry or a queued callback.
export class LaunchGate {
  private readonly context = new AsyncLocalStorage<string>();
  private readonly listeners = new Set<() => void>();
  private readonly sources = new Set<() => StopTarget[]>();
  private readonly background = new Set<StopTarget>();
  private state: LaunchLockState;

  constructor(private readonly db: DB, private readonly publish?: (state: LaunchLockState) => void,
    readonly emergencyEnabled = false, private readonly timeoutMs = 10_000) {
    const stored = db.prepare<[string], string>('SELECT value FROM meta WHERE key=?').pluck().get(key);
    this.state = { locked: false, revision: randomUUID(), persisted: true };
    if (stored !== undefined) {
      try {
        const value = JSON.parse(stored);
        if (typeof value.locked !== 'boolean' || typeof value.revision !== 'string') throw new Error();
        this.state = { locked: value.locked, revision: value.revision, persisted: true };
        if (value.report) this.state.report = value.report;
        // A restart is not evidence that runners or tmux sessions exited.
        if (value.report?.stopping) {
          value.report.stopping = false;
          for (const item of value.report.items) {
            if (item.outcome === 'pending') item.outcome = item.kind === 'delivery' ? 'inspect' : 'unverified';
          }
          this.save({ ...this.state, locked: true, revision: randomUUID() });
        }
      } catch {
        this.state = { ...this.state, locked: true, persisted: false };
      }
    }
  }

  snapshot(): LaunchLockState {
    return { ...structuredClone(this.state), emergencyEnabled: this.emergencyEnabled };
  }
  get blocked() {
    const revision = this.context.getStore();
    return this.state.locked || (revision !== undefined && revision !== this.state.revision);
  }

  scope<T>(fn: () => T): T {
    return this.context.run(this.context.getStore() ?? this.state.revision, fn);
  }

  permit() {
    const revision = this.state.revision;
    return () => !this.blocked && revision === this.state.revision;
  }

  check() {
    if (this.blocked) throw new Error(LOCKED);
  }

  onLock(fn: () => void) {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  change(locked: boolean, expected: string) {
    if (!locked && this.state.report?.stopping) throw new Error('Stop in progress.');
    if (locked === this.state.locked && this.state.persisted) return this.snapshot();
    if (expected !== this.state.revision) throw new Error('Launch lock changed. Refresh and try again.');
    this.save({ ...this.state, locked, revision: randomUUID() });
    if (locked) this.invalidate();
    this.publish?.(this.snapshot());
    return this.snapshot();
  }

  private save(next: LaunchLockState) {
    next.persisted = true;
    // Never open in memory if the durable update fails.
    try {
      this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(key, JSON.stringify(next));
    } catch {
      if (!next.locked) throw new Error('Could not save launch lock. Launches remain locked.');
      next.persisted = false;
    }
    this.state = next;
  }

  private invalidate() {
    for (const fn of this.listeners) {
      try { fn(); } catch { console.warn('[launch-lock] failed to invalidate pending work'); }
    }
  }

  register(source: () => StopTarget[]) {
    this.sources.add(source);
  }

  track<T>(kind: 'review' | 'summary' | 'memory', label: string, controller: AbortController, done: Promise<T>) {
    const target: StopTarget = {
      id: randomUUID(), kind, label,
      stop: async () => {
        controller.abort();
        // Runners settle only after their child has closed, including on cancellation.
        await done.catch(() => {});
        return 'stopped';
      },
    };
    this.background.add(target);
    const remove = () => this.background.delete(target);
    void done.then(remove, remove);
    return done;
  }

  private targets() {
    const targets = [...this.background];
    let index = 0;
    for (const source of this.sources) {
      try { targets.push(...source()); }
      catch {
        targets.push({ id: 'inventory-' + index, kind: 'run', label: 'Inventory unavailable', stop: async () => 'failed' });
      }
      index++;
    }
    return targets;
  }

  preview(): StopItem[] {
    return this.targets().map(({ id, kind, label, stop }) => ({ id, kind, label, outcome: stop ? 'pending' : 'unsupported' }));
  }

  emergencyStop(expected: string) {
    if (!this.emergencyEnabled) throw new Error('Emergency stop unavailable.');
    if (this.state.report?.stopping) return this.snapshot();
    if (expected !== this.state.revision) throw new Error('Launch lock changed. Refresh and try again.');
    const report: StopReport = { id: randomUUID(), startedAt: Date.now(), stopping: true, items: [] };
    const seen = new Set<string>();
    const update = () => {
      if (this.state.report !== report) return;
      this.save({ ...this.state });
      this.publish?.(this.snapshot());
    };
    const scan = () => {
      for (const target of this.targets()) {
        if (seen.has(target.id)) continue;
        seen.add(target.id);
        const { id, kind, label, stop } = target;
        const item: StopItem = { id, kind, label, outcome: stop ? 'pending' : 'unsupported' };
        report.items.push(item);
        if (!stop) continue;
        // Defer callbacks until the lock is durable and all sources are captured.
        void Promise.resolve().then(stop).then(outcome => { item.outcome = outcome; },
          () => { item.outcome = kind === 'delivery' ? 'inspect' : 'failed'; }).then(() => {
            if (this.db.open) update();
          });
      }
    };
    scan();
    this.save({ locked: true, persisted: true, revision: randomUUID(), report });
    this.invalidate();
    this.publish?.(this.snapshot());
    const check = () => {
      if (!this.db.open || this.state.report !== report) return;
      const before = seen.size;
      scan();
      if (Date.now() - report.startedAt >= this.timeoutMs) {
        for (const item of report.items) {
          if (item.outcome === 'pending') item.outcome = item.kind === 'delivery' ? 'inspect' : 'unverified';
        }
      } else if (report.items.some(item => item.outcome === 'pending') || before !== seen.size) {
        if (before !== seen.size) update();
        setTimeout(check, 100).unref();
        return;
      }
      report.stopping = false;
      this.state.revision = randomUUID();
      update();
    };
    setTimeout(check, 100).unref();
    return this.snapshot();
  }
}
