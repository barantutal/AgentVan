import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { LaunchLockState } from '@agentvan/shared';
import type { DB } from './db.ts';

export const LOCKED = 'Agent launches are locked or the lock changed. Check Settings → General and try again.';
const key = 'agent_launch_lock';

// One gate per daemon. A lock/unlock cycle invalidates requests that were still
// awaiting project validation, a provider probe, a retry or a queued callback.
export class LaunchGate {
  private readonly context = new AsyncLocalStorage<string>();
  private readonly listeners = new Set<() => void>();
  private state: LaunchLockState;

  constructor(private readonly db: DB, private readonly publish?: (state: LaunchLockState) => void) {
    const stored = db.prepare<[string], string>('SELECT value FROM meta WHERE key=?').pluck().get(key);
    this.state = { locked: false, revision: randomUUID(), persisted: true };
    if (stored !== undefined) {
      try {
        const value = JSON.parse(stored);
        if (typeof value.locked !== 'boolean' || typeof value.revision !== 'string') throw new Error();
        this.state = { locked: value.locked, revision: value.revision, persisted: true };
      } catch {
        this.state = { ...this.state, locked: true, persisted: false };
      }
    }
  }

  snapshot() { return { ...this.state }; }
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
    if (locked === this.state.locked && this.state.persisted) return this.snapshot();
    if (expected !== this.state.revision) throw new Error('Launch lock changed. Refresh and try again.');
    const next = { locked, revision: randomUUID(), persisted: true };
    // Never open in memory if the durable update fails.
    try {
      this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(key, JSON.stringify(next));
    } catch {
      if (!locked) throw new Error('Could not save launch lock. Launches remain locked.');
      next.persisted = false;
    }
    this.state = next;
    if (locked) {
      for (const fn of this.listeners) {
        try { fn(); } catch { console.warn('[launch-lock] failed to invalidate pending work'); }
      }
    }
    this.publish?.(this.snapshot());
    return this.snapshot();
  }
}
