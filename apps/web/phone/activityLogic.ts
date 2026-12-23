import type { ActivityEventDTO, ActivityEventType, ActivityFilter } from '@agentvan/shared';

export type ActivityTone = 'started' | 'completed' | 'failed' | 'stopped' | 'attention';

export interface ActivityEventMeta {
  label: string;
  tone: ActivityTone;
}

const META: Record<ActivityEventType, ActivityEventMeta> = {
  task_started: { label: 'Task started', tone: 'started' },
  task_completed: { label: 'Task completed', tone: 'completed' },
  task_failed: { label: 'Task failed', tone: 'failed' },
  task_stopped: { label: 'Task stopped', tone: 'stopped' },
  approval_requested: { label: 'Approval requested', tone: 'attention' },
  approval_approved: { label: 'Approval approved', tone: 'completed' },
  approval_denied: { label: 'Approval denied', tone: 'failed' },
  question_received: { label: 'Question received', tone: 'attention' },
  question_answered: { label: 'Question answered', tone: 'completed' },
};

export function eventMeta(type: ActivityEventType): ActivityEventMeta {
  return META[type];
}

export function formatRelativeTime(iso: string, now: number): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const seconds = Math.max(0, Math.floor((now - ts) / 1000));
  if (seconds < 45) return 'Just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function formatExactTime(iso: string, now: number): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const date = new Date(ts);
  const current = new Date(now);
  const sameDay = date.toDateString() === current.toDateString();
  const sameYear = date.getFullYear() === current.getFullYear();
  if (sameDay) {
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(!sameYear && { year: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatDuration(durationMs?: number): string | null {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return null;
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 1) return '<1s';
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

export function formatAwayDuration(sinceIso: string, now: number): string {
  const ts = Date.parse(sinceIso);
  if (!Number.isFinite(ts)) return 'just now';
  const minutes = Math.max(0, Math.floor((now - ts) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  if (hours < 24) return rem ? `${hours}h ${rem}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

function localDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function dateGroupLabel(iso: string, now: number): { key: string; label: string } {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return { key: 'unknown', label: 'Earlier' };
  const date = new Date(ts);
  const today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const key = localDayKey(date);
  if (key === localDayKey(today)) return { key, label: 'Today' };
  if (key === localDayKey(yesterday)) return { key, label: 'Yesterday' };
  const sameYear = date.getFullYear() === today.getFullYear();
  const label = date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(!sameYear && { year: 'numeric' }),
  });
  return { key, label };
}

export interface ActivityDateGroup {
  key: string;
  label: string;
  events: ActivityEventDTO[];
}

export function groupActivityByDate(events: ActivityEventDTO[], now: number): ActivityDateGroup[] {
  const groups: ActivityDateGroup[] = [];
  const byKey = new Map<string, ActivityDateGroup>();
  for (const event of events) {
    const { key, label } = dateGroupLabel(event.createdAt, now);
    let group = byKey.get(key);
    if (!group) {
      group = { key, label, events: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.events.push(event);
  }
  return groups;
}

/**
 * Merges incremental delta events and resolved request IDs into an existing reverse-chronological list.
 * Never duplicates events and removes newly resolved items when viewing the `attention` filter.
 */
export function mergeIncrementalActivity(
  existing: ActivityEventDTO[],
  incoming: ActivityEventDTO[],
  resolvedIds: string[] | undefined,
  filter: ActivityFilter,
): { merged: ActivityEventDTO[]; added: ActivityEventDTO[] } {
  const resolvedSet = new Set(resolvedIds ?? []);
  const existingIds = new Set(existing.map((e) => e.id));
  const added = incoming.filter((e) => !existingIds.has(e.id));

  const incomingById = new Map(incoming.map((e) => [e.id, e]));
  const combined = [
    ...added,
    ...existing.map((e) => incomingById.get(e.id) ?? e),
  ]
    .map((e) => (resolvedSet.has(e.id) ? { ...e, pending: false, resolved: true } : e))
    .filter((e) => !(filter === 'attention' && resolvedSet.has(e.id)));
  combined.sort((a, b) => b.seq - a.seq);
  return { merged: combined, added };
}

/**
 * Optimistically marks viewed events or events up to `upToSeq` as read.
 * Events with `seq > upToSeq` stay unread so concurrent incoming events are never lost.
 */
export function applyLocalRead(
  events: ActivityEventDTO[],
  opts: { eventId?: string; upToSeq?: number },
): ActivityEventDTO[] {
  return events.map((e) => {
    if (!e.unread) return e;
    if (opts.eventId && e.id === opts.eventId) return { ...e, unread: false };
    if (opts.upToSeq !== undefined && e.seq <= opts.upToSeq) return { ...e, unread: false };
    return e;
  });
}
