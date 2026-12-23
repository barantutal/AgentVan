import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyLocalRead,
  dateGroupLabel,
  eventMeta,
  formatAwayDuration,
  formatDuration,
  formatRelativeTime,
  groupActivityByDate,
  mergeIncrementalActivity,
} from '../phone/activityLogic.ts';

function makeEvent(overrides = {}) {
  return {
    id: 'e1',
    seq: 1,
    source: 'chat',
    type: 'task_completed',
    agent: 'codex',
    project: 'Atlas',
    targetId: 'chat-1',
    title: 'Fix search',
    unread: true,
    createdAt: '2026-12-23T10:00:00.000Z',
    ...overrides,
  };
}

test('date grouping separates Today, Yesterday, and earlier dates in reverse chronological order', () => {
  const now = new Date(2026, 11, 23, 15, 0, 0).getTime();
  const todayIso = new Date(2026, 11, 23, 14, 30, 0).toISOString();
  const yesterdayIso = new Date(2026, 11, 22, 18, 0, 0).toISOString();
  const earlierIso = new Date(2026, 11, 19, 9, 15, 0).toISOString();

  assert.equal(dateGroupLabel(todayIso, now).label, 'Today');
  assert.equal(dateGroupLabel(yesterdayIso, now).label, 'Yesterday');
  assert.notEqual(dateGroupLabel(earlierIso, now).label, 'Today');
  assert.notEqual(dateGroupLabel(earlierIso, now).label, 'Yesterday');

  const groups = groupActivityByDate(
    [
      makeEvent({ id: 'a', seq: 3, createdAt: todayIso }),
      makeEvent({ id: 'b', seq: 2, createdAt: yesterdayIso }),
      makeEvent({ id: 'c', seq: 1, createdAt: earlierIso }),
    ],
    now,
  );
  assert.deepEqual(
    groups.map((g) => g.label),
    ['Today', 'Yesterday', dateGroupLabel(earlierIso, now).label],
  );
  assert.equal(groups[0].events[0].id, 'a');
});

test('relative time, duration and away duration format deterministically', () => {
  const now = Date.parse('2026-12-23T12:00:00.000Z');
  assert.equal(formatRelativeTime('2026-12-23T11:59:40.000Z', now), 'Just now');
  assert.equal(formatRelativeTime('2026-12-23T11:45:00.000Z', now), '15m ago');
  assert.equal(formatRelativeTime('2026-12-23T09:00:00.000Z', now), '3h ago');
  assert.equal(formatRelativeTime('2026-12-21T12:00:00.000Z', now), '2d ago');

  assert.equal(formatAwayDuration('2026-12-23T11:13:00.000Z', now), '47 min');
  assert.equal(formatAwayDuration('2026-12-23T09:45:00.000Z', now), '2h 15m');

  assert.equal(formatDuration(400), '<1s');
  assert.equal(formatDuration(14_000), '14s');
  assert.equal(formatDuration(108_000), '1m 48s');
  assert.equal(formatDuration(3_720_000), '1h 2m');
  assert.equal(formatDuration(undefined), null);

  assert.equal(eventMeta('approval_requested').tone, 'attention');
  assert.equal(eventMeta('task_completed').tone, 'completed');
  assert.equal(eventMeta('task_failed').tone, 'failed');
});

test('incremental merge deduplicates events, updates resolved requests, and clears resolved items under attention filter', () => {
  const req = makeEvent({
    id: 'req-1',
    seq: 10,
    type: 'approval_requested',
    pending: true,
    resolved: false,
  });
  const done = makeEvent({ id: 'done-1', seq: 9, type: 'task_completed' });
  const incoming = makeEvent({ id: 'approved-1', seq: 11, type: 'approval_approved' });

  const allMerged = mergeIncrementalActivity([req, done], [incoming, req], ['req-1'], 'all');
  assert.deepEqual(
    allMerged.merged.map((e) => e.id),
    ['approved-1', 'req-1', 'done-1'],
  );
  assert.equal(allMerged.merged[1].pending, false);
  assert.equal(allMerged.merged[1].resolved, true);
  assert.equal(allMerged.added.length, 1);

  const attentionMerged = mergeIncrementalActivity([req], [], ['req-1'], 'attention');
  assert.equal(attentionMerged.merged.length, 0);
});

test('optimistic mark-all-as-read leaves newer concurrent events unread', () => {
  const events = [
    makeEvent({ id: 'new', seq: 15, unread: true }),
    makeEvent({ id: 'seen', seq: 14, unread: true }),
    makeEvent({ id: 'older', seq: 10, unread: true }),
  ];
  const updated = applyLocalRead(events, { upToSeq: 14 });
  assert.equal(updated.find((e) => e.id === 'new').unread, true);
  assert.equal(updated.find((e) => e.id === 'seen').unread, false);
  assert.equal(updated.find((e) => e.id === 'older').unread, false);
});
