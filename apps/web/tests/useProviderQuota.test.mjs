import assert from 'node:assert/strict';
import test from 'node:test';
import {
  QUOTA_BACKOFF_STEPS_MS,
  QUOTA_RECHECK_MIN_AGE_MS,
  QUOTA_REFRESH_INTERVAL_MS,
  QUOTA_STALE_MS,
} from '../src/providerQuota.ts';
import { createProviderQuotaController } from '../src/useProviderQuota.ts';

function createFakeClock(startMs = Date.parse('2026-12-24T12:00:00Z')) {
  let current = startMs;
  let nextId = 1;
  const timers = new Map();

  return {
    now: () => current,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: current + Math.max(0, ms), fn });
      return /** @type {any} */ (id);
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    pendingCount: () => timers.size,
    async advance(ms) {
      const target = current + ms;
      while (true) {
        let earliestId = null;
        let earliestAt = Infinity;
        for (const [id, entry] of timers) {
          if (entry.at <= target && entry.at < earliestAt) {
            earliestAt = entry.at;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = timers.get(earliestId);
        timers.delete(earliestId);
        current = entry.at;
        entry.fn();
        await Promise.resolve();
      }
      current = target;
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('polls once per installed provider per cycle, skips hidden/disconnected and coalesces rapid reopens', async () => {
  const clock = createFakeClock();
  const calls = [];
  let latest;

  const controller = createProviderQuotaController({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onSnapshot: (snap) => {
      latest = snap;
    },
    fetchProvider: async (agent) => {
      calls.push({ agent, at: clock.now() });
      if (agent === 'antigravity') {
        return { limits: [{ group: 'Group A', minutes: 300, remainingPct: 24 }] };
      }
      return { windows: [{ minutes: 300, used: 32, resetsAt: clock.now() + 2 * 60 * 60_000 }] };
    },
  });

  // Disconnected or hidden or before discovery -> zero lookups.
  controller.setEnvironment({ connected: false, visible: true, chatAgents: ['codex', 'antigravity'] });
  controller.setEnvironment({ connected: true, visible: false, chatAgents: ['codex', 'antigravity'] });
  controller.setEnvironment({ connected: true, visible: true, chatAgents: undefined });
  assert.equal(calls.length, 0);

  // Connected + visible + discovery complete -> one concurrent lookup per installed provider only.
  controller.setEnvironment({ connected: true, visible: true, chatAgents: ['codex', 'antigravity'] });
  await Promise.resolve();
  assert.deepEqual(
    calls.map((c) => c.agent),
    ['codex', 'antigravity'],
  );
  assert.equal(latest.slots[0].percentText, '68% left');
  assert.equal(latest.slots[1].percentText, '24% left');
  assert.equal(latest.slots[2].statusText, 'Not installed');

  // Rapid popover reopens within 1 minute trigger zero additional lookups.
  await clock.advance(15_000);
  controller.onPopoverOpen();
  controller.onPopoverOpen();
  await Promise.resolve();
  assert.equal(calls.length, 2);

  // Reopen after 1 minute triggers one recheck per installed provider, coalescing second open.
  await clock.advance(QUOTA_RECHECK_MIN_AGE_MS);
  controller.onPopoverOpen();
  controller.onPopoverOpen();
  await Promise.resolve();
  assert.equal(calls.length, 4);

  // Hiding stops periodic polling completely.
  controller.setEnvironment({ connected: true, visible: false, chatAgents: ['codex', 'antigravity'] });
  assert.equal(clock.pendingCount(), 0);
  await clock.advance(QUOTA_REFRESH_INTERVAL_MS * 2);
  assert.equal(calls.length, 4);

  // Returning visible after >= 1m re-evaluates expiry and refreshes.
  controller.setEnvironment({ connected: true, visible: true, chatAgents: ['codex', 'antigravity'] });
  await Promise.resolve();
  assert.equal(calls.length, 6);

  // Periodic 5-minute refresh fires once per installed provider while visible.
  await clock.advance(QUOTA_REFRESH_INTERVAL_MS);
  await Promise.resolve();
  assert.equal(calls.length, 8);

  controller.dispose();
});

test('handles reset scheduling, stale 10-minute expiry with unknown reset, failure retention and backoff', async () => {
  const clock = createFakeClock();
  let mode = 'initial';
  let latest;
  const calls = [];

  const controller = createProviderQuotaController({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onSnapshot: (snap) => {
      latest = snap;
    },
    fetchProvider: async (agent) => {
      calls.push({ agent, at: clock.now(), mode });
      if (mode === 'fail') throw new Error('Network error');
      if (agent === 'antigravity') {
        return { limits: [{ group: 'Group A', minutes: 300, remainingPct: 45 }] };
      }
      if (mode === 'after-reset') {
        return { windows: [{ minutes: 10080, used: 20, resetsAt: clock.now() + 24 * 60 * 60_000 }] };
      }
      // Codex has a 5h window resetting in 2 minutes (red 5% left) and a weekly window at 80% left.
      return {
        windows: [
          { minutes: 300, used: 95, resetsAt: clock.now() + 2 * 60_000 },
          { minutes: 10080, used: 20, resetsAt: clock.now() + 24 * 60 * 60_000 },
        ],
      };
    },
  });

  controller.setEnvironment({ connected: true, visible: true, chatAgents: ['codex', 'antigravity'] });
  await Promise.resolve();
  assert.equal(latest.slots[0].percentText, '5% left');
  assert.equal(latest.slots[0].tone, 'critical');
  assert.equal(latest.slots[1].percentText, '45% left');
  assert.equal(latest.slots[1].tone, 'available');

  // When the 2-minute reset window passes, it is dropped and a fresh lookup runs for Codex only.
  mode = 'after-reset';
  await clock.advance(2 * 60_000 + 300);
  await Promise.resolve();
  assert.equal(latest.slots[0].percentText, '80% left');
  assert.equal(latest.slots[0].tone, 'available');
  assert.equal(calls.filter((c) => c.agent === 'codex').length, 2);
  assert.equal(calls.filter((c) => c.agent === 'antigravity').length, 1);

  // Subsequent failures at the 5-minute periodic mark keep unexpired readings with visible error and original timestamp, backing off.
  mode = 'fail';
  const originalFetchedAt = latest.slots[1].fetchedAt;
  await clock.advance(3 * 60_000);
  await Promise.resolve();
  assert.equal(latest.slots[1].tone, 'available');
  assert.equal(latest.slots[1].percentText, '45% left');
  assert.equal(latest.slots[1].fetchedAt, originalFetchedAt);
  assert.ok(latest.slots[1].error);

  const countBeforeBackoff = calls.filter((c) => c.agent === 'antigravity').length;
  await clock.advance(QUOTA_BACKOFF_STEPS_MS[0]);
  await Promise.resolve();
  assert.equal(calls.filter((c) => c.agent === 'antigravity').length, countBeforeBackoff + 1);
  // Second failure backs off for 60s, not 30s.
  await clock.advance(QUOTA_BACKOFF_STEPS_MS[0]);
  await Promise.resolve();
  assert.equal(calls.filter((c) => c.agent === 'antigravity').length, countBeforeBackoff + 1);
  await clock.advance(QUOTA_BACKOFF_STEPS_MS[1] - QUOTA_BACKOFF_STEPS_MS[0]);
  await Promise.resolve();
  assert.equal(calls.filter((c) => c.agent === 'antigravity').length, countBeforeBackoff + 2);

  // Once 10 minutes pass since originalFetchedAt, even unknown-reset Antigravity turns gray (Stale).
  await clock.advance(QUOTA_STALE_MS);
  assert.equal(latest.slots[1].tone, 'unavailable');
  assert.equal(latest.slots[1].statusText, 'Stale');

  // Disconnecting clears readings and cancels all timers.
  controller.setEnvironment({ connected: false, visible: true, chatAgents: ['codex', 'antigravity'] });
  assert.equal(latest.slots[0].statusText, 'Offline');
  assert.equal(clock.pendingCount(), 0);

  controller.dispose();
});

test('ignores out-of-order responses superseded by reconnect or provider changes', async () => {
  const clock = createFakeClock();
  const pending = [];
  let latest;

  const controller = createProviderQuotaController({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onSnapshot: (snap) => {
      latest = snap;
    },
    fetchProvider: (agent) => {
      const req = deferred();
      pending.push({ agent, req });
      return req.promise;
    },
  });

  controller.setEnvironment({ connected: true, visible: true, chatAgents: ['codex'] });
  assert.equal(pending.length, 1);
  const firstReq = pending[0].req;

  // Disconnect and reconnect starts a fresh generation.
  controller.setEnvironment({ connected: false, visible: true, chatAgents: ['codex'] });
  controller.setEnvironment({ connected: true, visible: true, chatAgents: ['codex'] });
  assert.equal(pending.length, 2);
  const secondReq = pending[1].req;

  // Newer response resolves first (90% left).
  secondReq.resolve({ windows: [{ minutes: 300, used: 10, resetsAt: clock.now() + 60 * 60_000 }] });
  await Promise.resolve();
  assert.equal(latest.slots[0].percentText, '90% left');

  // Stale first response resolves later with 5% left -> must be ignored.
  firstReq.resolve({ windows: [{ minutes: 300, used: 95, resetsAt: clock.now() + 60 * 60_000 }] });
  await Promise.resolve();
  assert.equal(latest.slots[0].percentText, '90% left');

  controller.dispose();
});
