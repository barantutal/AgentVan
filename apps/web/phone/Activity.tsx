import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ActivityAwaySummary,
  ActivityEventDTO,
  ActivityEventType,
  ActivityFeedResponse,
  ActivityFilter,
  ActivityReadResponse,
} from '@agentvan/shared';
import { agents, api } from './api.ts';
import { feedback, isIOS } from './native.ts';
import {
  applyLocalRead,
  eventMeta,
  formatAwayDuration,
  formatDuration,
  formatExactTime,
  formatRelativeTime,
  groupActivityByDate,
  mergeIncrementalActivity,
} from './activityLogic.ts';

const FILTERS: { id: ActivityFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'attention', label: 'Needs attention' },
  { id: 'completed', label: 'Completed' },
  { id: 'failed', label: 'Failed' },
  { id: 'following', label: 'Following' },
];

const EVENT_ICONS: Record<ActivityEventType, string> = {
  task_started: 'M8 5v14l11-7-11-7Z',
  task_completed: 'M20 6 9 17l-5-5',
  task_failed: 'M12 8v5m0 3.5h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  task_stopped: 'M7 7h10v10H7z',
  approval_requested: 'M12 3 5 6v6c0 4.5 3 7.7 7 9 4-1.3 7-4.5 7-9V6l-7-3Zm0 5v4m0 3h.01',
  approval_approved: 'M12 3 5 6v6c0 4.5 3 7.7 7 9 4-1.3 7-4.5 7-9V6l-7-3Zm-3 9 2 2 4-4',
  approval_denied: 'M12 3 5 6v6c0 4.5 3 7.7 7 9 4-1.3 7-4.5 7-9V6l-7-3Zm-2.5 6.5 5 5m0-5-5 5',
  question_received: 'M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.5-3 4m0 3h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  question_answered: 'M21 11.5a8.5 8.5 0 0 1-12.3 7.6L3 21l1.4-4.7A8.5 8.5 0 1 1 21 11.5Zm-12.5.5 2.2 2.2 4.8-4.8',
};

function EventIcon({ type }: { type: ActivityEventType }) {
  return (
    <svg
      aria-hidden="true"
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={EVENT_ICONS[type]} />
    </svg>
  );
}

const EMPTY_COPY: Record<ActivityFilter, { title: string; body: string }> = {
  all: {
    title: 'No activity yet',
    body: 'Completed tasks, approvals, questions and errors from your shared chats and open sessions will appear here.',
  },
  attention: {
    title: 'Nothing needs your attention',
    body: 'Resolved and expired requests automatically clear from this list.',
  },
  completed: {
    title: 'No completed tasks yet',
    body: 'Finished Chat and Session turns will show up here with their duration.',
  },
  failed: {
    title: 'No failed tasks',
    body: 'Interrupted or failed agent runs will be tracked here.',
  },
  following: {
    title: 'No followed activity',
    body: 'Follow a chat or session to keep its updates in this view.',
  },
};

export function ActivityTimeline({
  offline,
  activityRev,
  scopeKey,
  now,
  onOpen,
  onSyncBadge,
}: {
  offline: boolean;
  activityRev?: number;
  scopeKey: string;
  now: number;
  onOpen: (event: ActivityEventDTO) => void;
  onSyncBadge: (away: ActivityAwaySummary, rev: number) => void;
}) {
  const [filter, setFilter] = useState<ActivityFilter>('all');
  const [events, setEvents] = useState<ActivityEventDTO[]>([]);
  const [queued, setQueued] = useState<ActivityEventDTO[]>([]);
  const [away, setAway] = useState<ActivityAwaySummary>();
  const [nextCursor, setNextCursor] = useState<number>();
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [marking, setMarking] = useState(false);
  const [error, setError] = useState('');
  const [olderError, setOlderError] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<number>();

  const latestSeqRef = useRef(0);
  const displayedSeqRef = useRef(0);
  const revRef = useRef(0);
  const loadedRef = useRef(false);
  const reqIdRef = useRef(0);
  const syncBadgeRef = useRef(onSyncBadge);
  syncBadgeRef.current = onSyncBadge;

  const fetchInitial = useCallback(async (activeFilter: ActivityFilter) => {
    const id = ++reqIdRef.current;
    setLoading(true);
    setError('');
    setOlderError(false);
    setQueued([]);
    try {
      const res = await api<ActivityFeedResponse>(
        '/api/activity?limit=30&filter=' + encodeURIComponent(activeFilter),
      );
      if (id !== reqIdRef.current) return;
      setEvents(res.events);
      setAway(res.away);
      setNextCursor(res.nextCursor);
      setHasMore(res.hasMore);
      latestSeqRef.current = res.latestSeq;
      displayedSeqRef.current = res.latestSeq;
      revRef.current = res.rev;
      loadedRef.current = true;
      setLastSyncedAt(res.now);
      syncBadgeRef.current(res.away, res.rev);
    } catch (err) {
      if (id !== reqIdRef.current) return;
      setError((err as Error).message || 'Could not load activity timeline.');
    } finally {
      if (id === reqIdRef.current) setLoading(false);
    }
  }, []);

  // Full fetch on filter change, scope change (e.g. folder grant added/revoked), or reconnect from empty state.
  useEffect(() => {
    if (offline && loadedRef.current) return;
    void fetchInitial(filter);
  }, [filter, scopeKey, fetchInitial]);

  // Re-sync automatically when coming back online.
  const wasOffline = useRef(offline);
  useEffect(() => {
    const recovered = wasOffline.current && !offline;
    wasOffline.current = offline;
    if (recovered) {
      void fetchInitial(filter);
    }
  }, [offline, filter, fetchInitial]);

  // Incremental sync: only transfer new events & resolved IDs when daemon revision advances.
  useEffect(() => {
    if (offline || !loadedRef.current || activityRev === undefined || activityRev === revRef.current) return;
    let active = true;
    const since = latestSeqRef.current;
    const rev = revRef.current;
    const activeFilter = filter;
    void api<ActivityFeedResponse>(
      `/api/activity?filter=${encodeURIComponent(activeFilter)}&since=${since}&rev=${rev}`,
    ).then(
      (delta) => {
        if (!active) return;
        latestSeqRef.current = Math.max(latestSeqRef.current, delta.latestSeq);
        revRef.current = delta.rev;
        setAway(delta.away);
        setLastSyncedAt(delta.now);
        syncBadgeRef.current(delta.away, delta.rev);

        const scrolledDown = typeof window !== 'undefined' && window.scrollY > 80;
        if (scrolledDown && delta.events.length > 0) {
          // Keep user's scroll position undisturbed and hold incoming events in the reveal banner.
          setQueued((prev) => {
            const seen = new Set(prev.map((e) => e.id));
            const fresh = delta.events.filter((e) => !seen.has(e.id));
            return [...fresh, ...prev].sort((a, b) => b.seq - a.seq);
          });
          if (delta.resolvedIds?.length) {
            setEvents((prev) => mergeIncrementalActivity(prev, [], delta.resolvedIds, activeFilter).merged);
          }
        } else {
          displayedSeqRef.current = Math.max(displayedSeqRef.current, delta.latestSeq);
          setEvents((prev) => mergeIncrementalActivity(prev, delta.events, delta.resolvedIds, activeFilter).merged);
        }
      },
      () => {
        // Transient sync errors leave the current list intact; offline banner handles connectivity.
      },
    );
    return () => {
      active = false;
    };
  }, [activityRev, filter, offline]);

  async function loadOlder() {
    if (!nextCursor || loadingMore || offline) return;
    setLoadingMore(true);
    setOlderError(false);
    try {
      const res = await api<ActivityFeedResponse>(
        `/api/activity?limit=30&filter=${encodeURIComponent(filter)}&before=${nextCursor}`,
      );
      setEvents((prev) => {
        const seen = new Set(prev.map((e) => e.id));
        const extra = res.events.filter((e) => !seen.has(e.id));
        return [...prev, ...extra];
      });
      setNextCursor(res.nextCursor);
      setHasMore(res.hasMore);
      setAway(res.away);
      setLastSyncedAt(res.now);
    } catch {
      setOlderError(true);
    } finally {
      setLoadingMore(false);
    }
  }

  function revealQueued() {
    if (!queued.length) return;
    feedback?.('selection');
    displayedSeqRef.current = Math.max(displayedSeqRef.current, latestSeqRef.current);
    setEvents((prev) => mergeIncrementalActivity(prev, queued, undefined, filter).merged);
    setQueued([]);
    window.scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: no-preference)').matches ? 'smooth' : 'auto' });
  }

  async function markAllAsRead() {
    if (offline || marking) return;
    // Mark only up to the watermark actually shown to the user so newly arriving or unrevealed events stay unread.
    const upToSeq = displayedSeqRef.current;
    if (upToSeq <= 0) return;
    setMarking(true);
    try {
      const res = await api<ActivityReadResponse>('/api/activity/read', 'POST', { upToSeq });
      setEvents((prev) => applyLocalRead(prev, { upToSeq }));
      setAway(res.away);
      revRef.current = res.rev;
      setLastSyncedAt(res.now);
      syncBadgeRef.current(res.away, res.rev);
      feedback?.('success');
    } catch {
      feedback?.('error');
      setError('Could not update read state. Check your connection and retry.');
    } finally {
      setMarking(false);
    }
  }

  function handleTap(event: ActivityEventDTO) {
    feedback?.('selection');
    if (event.unread && !offline) {
      setEvents((prev) => applyLocalRead(prev, { eventId: event.id }));
      void api<ActivityReadResponse>('/api/activity/read', 'POST', { eventIds: [event.id] })
        .then((res) => {
          setAway(res.away);
          revRef.current = res.rev;
          setLastSyncedAt(res.now);
          syncBadgeRef.current(res.away, res.rev);
        })
        .catch(() => {});
    }
    onOpen(event);
  }

  const effectiveNow = lastSyncedAt && !offline ? Math.max(now, lastSyncedAt) : now;
  const groups = useMemo(() => groupActivityByDate(events, effectiveNow), [events, effectiveNow]);
  const hasAwayActivity = !!away && (away.unreadCount > 0 || away.needsAttention > 0);
  const awayHasTypedCounts =
    !!away && (away.completed > 0 || away.failed > 0 || away.stopped > 0 || away.needsAttention > 0);
  const livePendingCount = useMemo(
    () => Math.max(away?.needsAttention ?? 0, events.filter((e) => e.pending).length),
    [away?.needsAttention, events],
  );
  const lastCheckedLabel = away ? formatRelativeTime(away.since, effectiveNow) : '';

  return (
    <div className="activity-screen">
      <div className="actions session-heading">
        <h1>Activity</h1>
        {!loading && !offline && (
          <button
            type="button"
            className="activity-refresh"
            onClick={() => {
              feedback?.('selection');
              void fetchInitial(filter);
            }}
          >
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M20 11a8 8 0 1 0-2 6M20 4v7h-7" />
            </svg>
            Refresh
          </button>
        )}
      </div>

      {offline && loadedRef.current && (
        <aside className="activity-stale" role="status">
          Offline · Showing cached activity
          {lastSyncedAt ? ' from ' + formatRelativeTime(new Date(lastSyncedAt).toISOString(), now) : ''}. Reconnect for
          live updates.
        </aside>
      )}

      {away && !loading && (
        <section
          className={hasAwayActivity ? 'away-card active' : 'away-card quiet'}
          aria-label="While you were away summary"
        >
          {hasAwayActivity ? (
            <>
              <div className="away-head">
                <small>While you were away</small>
                <span className="away-since">{formatAwayDuration(away.since, effectiveNow)}</span>
              </div>
              <div className="away-stats">
                {away.completed > 0 && (
                  <button
                    type="button"
                    className="away-stat completed"
                    onClick={() => {
                      feedback?.('selection');
                      setFilter('completed');
                    }}
                  >
                    <strong>{away.completed}</strong> completed
                  </button>
                )}
                {away.failed > 0 && (
                  <button
                    type="button"
                    className="away-stat failed"
                    onClick={() => {
                      feedback?.('selection');
                      setFilter('failed');
                    }}
                  >
                    <strong>{away.failed}</strong> failed
                  </button>
                )}
                {away.stopped > 0 && (
                  <span className="away-stat stopped">
                    <strong>{away.stopped}</strong> stopped
                  </span>
                )}
                {away.needsAttention > 0 && (
                  <button
                    type="button"
                    className="away-stat attention"
                    onClick={() => {
                      feedback?.('selection');
                      setFilter('attention');
                    }}
                  >
                    <strong>{away.needsAttention}</strong> pending
                  </button>
                )}
                {!awayHasTypedCounts && away.unreadCount > 0 && (
                  <span className="away-stat started">
                    <strong>{away.unreadCount}</strong> new {away.unreadCount === 1 ? 'update' : 'updates'}
                  </span>
                )}
              </div>
              {away.unreadCount > 0 && (
                <div className="away-footer">
                  <span>{away.unreadCount} unread</span>
                  <button
                    type="button"
                    className="mark-read-btn"
                    disabled={offline || marking}
                    aria-busy={marking}
                    onClick={() => void markAllAsRead()}
                  >
                    {marking ? 'Marking…' : 'Mark all as read'}
                  </button>
                </div>
              )}
            </>
          ) : (
            <div className="away-head quiet">
              <span className="away-clear"><EventIcon type="task_completed" /> All caught up</span>
              <span className="away-since">
                Last checked {lastCheckedLabel === 'Just now' ? 'just now' : lastCheckedLabel}
              </span>
            </div>
          )}
        </section>
      )}

      <div className="activity-filters" role="group" aria-label="Filter activity">
        {FILTERS.map((item) => {
          const badge = item.id === 'attention' ? livePendingCount : 0;
          return (
            <button
              key={item.id}
              type="button"
              className="filter-pill"
              aria-pressed={filter === item.id}
              onClick={() => {
                if (filter !== item.id) {
                  feedback?.('selection');
                  setFilter(item.id);
                }
              }}
            >
              {item.label}
              {badge > 0 && <b className="pill-count">{badge}</b>}
            </button>
          );
        })}
      </div>

      {queued.length > 0 && (
        <button type="button" className="new-events-pill" onClick={revealQueued}>
          ↑ {queued.length} new {queued.length === 1 ? 'event' : 'events'}
        </button>
      )}

      {error && (
        <aside role="alert" className="activity-error">
          <span>{error}</span>
          <button type="button" disabled={offline} onClick={() => void fetchInitial(filter)}>
            Retry
          </button>
        </aside>
      )}

      {loading ? (
        <p className="loading" role="status">
          Loading activity…
        </p>
      ) : !events.length ? (
        <section className="empty">
          {isIOS && (
            <svg
              aria-hidden="true"
              width="23"
              height="23"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M3 12h4l3-7 4 14 3-7h4" />
            </svg>
          )}
          <h2>{offline && !loadedRef.current ? 'Activity unavailable offline' : EMPTY_COPY[filter].title}</h2>
          <p>
            {offline && !loadedRef.current
              ? 'Reconnect over Tailscale to load recent agent activity from your computer.'
              : EMPTY_COPY[filter].body}
          </p>
          {filter !== 'all' ? (
            <button
              type="button"
              onClick={() => {
                feedback?.('selection');
                setFilter('all');
              }}
            >
              Show all activity
            </button>
          ) : (
            <button type="button" disabled={offline} onClick={() => void fetchInitial(filter)}>
              Refresh
            </button>
          )}
        </section>
      ) : (
        <>
          {groups.map((group) => (
            <section className="activity-group" key={group.key}>
              <small>{group.label} <span>{group.events.length}</span></small>
              <div className="activity-list">
                {group.events.map((event) => {
                  const meta = eventMeta(event.type);
                  const duration = formatDuration(event.durationMs);
                  const relative = formatRelativeTime(event.createdAt, effectiveNow);
                  const exact = formatExactTime(event.createdAt, effectiveNow);
                  const showTool =
                    event.tool &&
                    !(event.tool === 'AskUserQuestion' && (event.type === 'question_received' || event.type === 'question_answered'));
                  return (
                    <button
                      key={event.id}
                      type="button"
                      className={`activity-card tone-${meta.tone}${event.unread ? ' unread' : ''}${event.pending ? ' pending' : ''}`}
                      onClick={() => handleTap(event)}
                    >
                      <span className={`activity-icon tone-${meta.tone}`} aria-hidden="true">
                        <EventIcon type={event.type} />
                      </span>
                      <span className="activity-body">
                        <span className="activity-top">
                          <span className="activity-type">
                            {event.unread && <span className="unread-dot" aria-label="Unread" />}
                            <strong>{meta.label}</strong>
                            {showTool && <span className="activity-tool">{event.tool}</span>}
                          </span>
                          <span className="activity-badges">
                            {event.pending && <span className="activity-pill attention">Action needed</span>}
                            {event.resolved && !event.pending && (
                              <span className="activity-pill resolved">Resolved</span>
                            )}
                            {duration && <span className="activity-duration">{duration}</span>}
                          </span>
                        </span>
                        <span className="activity-title">{event.title}</span>
                        <span className="activity-meta">
                          <span>
                            {event.project} · {agents[event.agent] ?? event.agent} ·{' '}
                            {event.source === 'chat' ? 'Chat' : 'Session'}
                            {event.following && <span className="following"> · Following</span>}
                          </span>
                          <time dateTime={event.createdAt} title={new Date(event.createdAt).toLocaleString()}>
                            {relative} · {exact}
                          </time>
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          ))}

          {hasMore && (
            <div className="activity-more">
              <button
                type="button"
                aria-busy={loadingMore}
                disabled={loadingMore || offline}
                onClick={() => void loadOlder()}
              >
                {loadingMore
                  ? 'Loading…'
                  : olderError
                    ? 'Could not load older activity · Retry'
                    : 'Load older activity'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
