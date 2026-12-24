import { ChatList } from './ChatList.tsx';
import { Machines } from './Machines.tsx';
import { fold, isLiveExternalSession, isShellTerminal, needsAttention, type SearchResponse, searchTerms, type SessionDTO, type TerminalDTO } from '@agentvan/shared';
import { type RefObject, useEffect, useId, useMemo, useRef, useState } from 'react';
import { api } from '../api.ts';
import { IS_MAC, formatCost, projectLabels, relativeTime, sessionTitle, statusLabel, statusTone } from '../format.ts';
import { enableNotifications, notificationState } from '../notifications.ts';
import { currentSession, currentView, orderedAgentTerminals, orderedShellTerminals, type Pane, type RailView, useStore } from '../store.ts';
import { setThemePref, type ThemePref, useThemePref } from '../theme.ts';
import { hasUpdateIndicator, useUpdateStore } from '../updates.ts';
import { Highlight } from './Highlight.tsx';
import { ResizablePanel } from './ResizablePanel.tsx';
import { Icon, type IconName } from './Icon.tsx';
import { NEW_MEMORY, usePendingCount } from './AgentVanMemory.tsx';
import { Logo } from './Logo.tsx';
import { MemoryPanel } from './MemoryPanel.tsx';
import { ProviderQuotaButton } from './ProviderQuotaButton.tsx';
import { StatusDot, TONE_TEXT } from './StatusDot.tsx';

/** Sessions shown initially in a folder group, and how many "show more" adds */
const GROUP_PAGE = 5;
const GROUP_MORE = 20;
const SEARCH_DEBOUNCE_MS = 250;
const COLLAPSED_KEY = 'agentvan.collapsedFolders';

function loadCollapsed(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function saveCollapsed(value: Set<string>) {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...value]));
  } catch {
    // If browser storage is disabled, it is remembered for this page load only.
  }
}

interface Folder {
  /** Starting project/workspace; empty if unknown */
  cwd: string;
  sessions: SessionDTO[];
}

const projectMenuItem =
  'flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left hover:bg-hover focus-visible:bg-hover focus-visible:outline-none';

function ProjectMenu({ label, onSettings, onRemove }: {
  label: string;
  onSettings?: () => void;
  onRemove(): void;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);

  return (
    <>
      <button
        type="button"
        aria-label={`Actions for ${label}`}
        title="Project actions"
        popoverTarget={id}
        onClick={(e) => {
          if (!menu.current) return;
          const { right, top, bottom } = e.currentTarget.getBoundingClientRect();
          const above = window.innerHeight - bottom < 80 && top >= 80;
          menu.current.style.right = `${window.innerWidth - right}px`;
          menu.current.style.top = above ? 'auto' : `${bottom + 4}px`;
          menu.current.style.bottom = above ? `${window.innerHeight - top + 4}px` : 'auto';
        }}
        className="flex size-7 shrink-0 items-center justify-center rounded-md text-faint hover:bg-raised hover:text-text"
      >
        <Icon name="more" size={16} />
      </button>
      <div
        id={id}
        popover="auto"
        ref={menu}
        role="group"
        aria-label={`Actions for ${label}`}
        className="fixed left-auto m-0 w-48 rounded-lg border border-border bg-panel p-1 text-[13px] text-text shadow-2xl"
      >
        {onSettings && (
          <button
            type="button"
            className={projectMenuItem}
            onClick={() => {
              menu.current?.hidePopover();
              onSettings();
            }}
          >
            <Icon name="sliders" size={15} className="text-muted" />
            Claude Code settings
          </button>
        )}
        <button
          type="button"
          className={`${projectMenuItem} text-error`}
          onClick={() => {
            menu.current?.hidePopover();
            onRemove();
          }}
        >
          <Icon name="trash" size={15} />
          Remove from history
        </button>
      </div>
    </>
  );
}

function RemoveHistoryDialog({ cwd, label, onClose }: { cwd: string; label: string; onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const removeProjectHistory = useStore((s) => s.removeProjectHistory);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await removeProjectHistory(cwd);
      ref.current?.close();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove project history.');
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onClose={onClose}
      onCancel={(e) => {
        if (busy) e.preventDefault();
      }}
      className="m-auto w-[min(380px,calc(100vw-32px))] rounded-xl border border-border bg-panel p-5 text-text shadow-2xl backdrop:bg-black/50"
    >
      <h2 id={titleId} className="text-[15px] font-semibold">Remove project history?</h2>
      <p id={descriptionId} className="mt-2 break-words text-[13px] text-muted">
        Past sessions for <strong className="font-semibold text-text">{label}</strong> will be removed from History and search.
        The original transcripts stay on disk.
      </p>
      {error && <p role="alert" className="mt-3 text-[13px] text-error">{error}</p>}
      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => ref.current?.close()}
          className="rounded-md border border-border px-3 py-1.5 text-[13px] hover:bg-hover disabled:opacity-60"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void remove()}
          className="rounded-md border border-error/30 bg-error-soft px-3 py-1.5 text-[13px] font-medium text-error hover:border-error disabled:opacity-60"
        >
          {busy ? 'Removing…' : 'Remove from history'}
        </button>
      </div>
    </dialog>
  );
}

export function SectionTitle({ children, count }: { children: string; count?: number }) {
  return (
    <div className="flex items-center gap-2 px-2 pb-1.5 pt-4 text-[11px] font-semibold uppercase tracking-[0.06em] text-faint">
      <span>{children}</span>
      {count !== undefined && count > 0 && <span className="tabular-nums tracking-normal text-muted">{count}</span>}
    </div>
  );
}

function Row({
  active,
  onClick,
  session,
  title,
  meta,
  status,
  waiting = false,
}: {
  active: boolean;
  onClick(): void;
  session: SessionDTO | null;
  title: string;
  meta: string;
  status?: string;
  /** Highlighted with a yellow border in the waiting-on-you section */
  waiting?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'true' : undefined}
      className={`mb-0.5 flex w-full items-start gap-2.5 rounded-[10px] border px-2.5 py-2 text-left transition-colors ${
        active
          ? 'border-hover bg-raised'
          : waiting
            ? 'border-attention/25 bg-attention/[0.06] hover:bg-attention/10'
            : 'border-transparent hover:bg-raised'
      }`}
    >
      <span className="mt-[5px]">
        <StatusDot session={session} />
      </span>
      <span className="min-w-0 flex-1">
        <span className={`block truncate text-[13px] text-text ${active || waiting ? 'font-medium' : ''}`}>{title}</span>
        <span className="flex items-center gap-1.5 text-[11.5px] text-muted">
          {status && session && <span className={`shrink-0 ${TONE_TEXT[statusTone(session)]}`}>{status}</span>}
          {status && meta && <span className="text-faint">·</span>}
          {session?.agentKind === 'codex' && <span className="shrink-0 rounded border border-border px-1">Codex</span>}
          {session?.agentKind === 'gemini' && <span className="shrink-0 rounded border border-border px-1">Gemini</span>}
          {session?.agentKind === 'antigravity' && <span className="shrink-0 rounded border border-border px-1">Antigravity</span>}
          <span className="truncate">{meta}</span>
        </span>
      </span>
    </button>
  );
}

const samePane = (a: Pane | null, b: Pane) => a?.kind === b.kind && a.id === b.id;

/** Searches messages and summaries shortly after typing stops; stale responses are ignored. */
function useContentSearch(query: string, removedHistory: ReadonlySet<string>): { result: SearchResponse | null; searching: boolean } {
  const [result, setResult] = useState<SearchResponse | null>(null);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    const q = query.trim().slice(0, 200);
    if (q.length < 3) {
      setResult(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      api.search(q).then(
        (response) => {
          if (cancelled) return;
          setResult(response);
          setSearching(false);
        },
        () => {
          if (!cancelled) setSearching(false);
        },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, removedHistory]);

  return { result: result?.query === query.trim().slice(0, 200) ? result : null, searching };
}

function SessionsPanel() {
  const sessions = useStore((s) => s.sessions);
  const chats = useStore((s) => s.chats);
  const removedHistory = useStore((s) => s.removedHistory);
  const terminals = useStore((s) => s.terminals);
  const tabOrder = useStore((s) => s.tabOrder);
  const pinnedTabs = useStore((s) => s.pinnedTabs);
  const active = useStore((s) => s.active);
  const activate = useStore((s) => s.activate);
  const openLauncher = useStore((s) => s.openLauncher);
  const openConfig = useStore((s) => s.openConfig);
  const indexing = useStore((s) => s.indexing);
  const episodes = useStore((s) => s.episodes);

  const [query, setQuery] = useState('');
  const [expandedSummaries, setExpandedSummaries] = useState(false);
  const [collapsed, setCollapsed] = useState(loadCollapsed);
  const [folderLimits, setFolderLimits] = useState<Record<string, number>>({});
  const [removeTarget, setRemoveTarget] = useState<{ cwd: string; label: string } | null>(null);
  const { result, searching } = useContentSearch(query, removedHistory);
  const openGlobalSearch = useStore((s) => s.openGlobalSearch);

  // Keep relative times ("3m") current.
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, []);

  const labels = useMemo(
    () => projectLabels(Object.values(sessions).flatMap((s) => [s.projectCwd, s.cwd].filter((p): p is string => !!p))),
    [sessions],
  );
  const project = (cwd: string | null) => (cwd ? (labels.get(cwd) ?? cwd) : '');

  const openTerminals = useMemo(() => orderedAgentTerminals(terminals, tabOrder), [terminals, tabOrder]);
  // Pinned terminals get their own section and are left out of "Open terminals".
  const [pinnedTerminals, unpinnedTerminals] = useMemo(() => {
    const pinned = new Set(pinnedTabs);
    return [openTerminals.filter((t) => pinned.has(t.id)), openTerminals.filter((t) => !pinned.has(t.id))];
  }, [openTerminals, pinnedTabs]);
  const orchestrationRuns = useStore((s) => s.orchestrationRuns);
  const waitingRuns = useMemo(
    () =>
      Object.values(orchestrationRuns)
        .filter((r) => r.pendingDecision !== null)
        .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '')),
    [orchestrationRuns],
  );

  const linkedChatIds = useMemo(() => {
    const ids = new Set<string>();
    for (const c of Object.values(chats)) {
      ids.add(c.id);
      if (c.sessionId) ids.add(c.sessionId);
    }
    return ids;
  }, [chats]);

  const externalLive = useMemo(() => {
    const live = new Set(openTerminals.map((t) => t.currentSessionId));
    return Object.values(sessions)
      .filter(
        (s) =>
          isLiveExternalSession(s) &&
          !live.has(s.id) &&
          !linkedChatIds.has(s.id) &&
          !removedHistory.has(s.id),
      )
      .sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''));
  }, [sessions, openTerminals, linkedChatIds, removedHistory]);

  const externalAttention = useMemo(() => externalLive.filter((s) => needsAttention(s)), [externalLive]);

  const attention = useMemo(
    () =>
      openTerminals
        .map((t) => ({ terminal: t, session: currentSession(t, sessions) }))
        .filter((x): x is { terminal: TerminalDTO; session: SessionDTO } => !!x.session && needsAttention(x.session)),
    [openTerminals, sessions],
  );

  const history = useMemo(() => {
    const live = new Set(openTerminals.map((t) => t.currentSessionId));
    const liveExternalIds = query.trim() ? new Set<string>() : new Set(externalLive.map((s) => s.id));
    const terms = searchTerms(query);
    return Object.values(sessions)
      .filter((s) => !live.has(s.id) && !liveExternalIds.has(s.id) && !removedHistory.has(s.id) && s.messageCount > 0)
      .filter((s) => {
        if (terms.length === 0) return true;
        const haystack = fold(`${s.title ?? ''} ${s.firstPrompt ?? ''} ${s.lastPrompt ?? ''} ${s.projectCwd ?? ''} ${s.cwd ?? ''}`);
        return terms.every((t) => haystack.includes(t));
      })
      .sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''));
  }, [sessions, openTerminals, externalLive, query, removedHistory]);

  // History is sorted newest first, so groups are also ordered by latest activity.
  const folders = useMemo(() => {
    const byCwd = new Map<string, Folder>();
    for (const session of history) {
      const cwd = session.projectCwd ?? session.cwd ?? '';
      const folder = byCwd.get(cwd) ?? { cwd, sessions: [] };
      folder.sessions.push(session);
      byCwd.set(cwd, folder);
    }
    return [...byCwd.values()];
  }, [history]);

  const toggleFolder = (cwd: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(cwd)) next.delete(cwd);
      else next.add(cwd);
      saveCollapsed(next);
      return next;
    });

  const historyRow = (session: SessionDTO, withProject: boolean) => (
    <Row
      key={session.id}
      active={samePane(active, { kind: 'session', id: session.id })}
      onClick={() => activate({ kind: 'session', id: session.id })}
      session={session.status === 'ended' ? null : session}
      title={sessionTitle(session)}
      meta={[
        withProject ? project(session.projectCwd ?? session.cwd) : '',
        relativeTime(session.lastActivityAt),
        formatCost(session.costUsd),
        episodes[session.id]?.state === 'ready' ? 'summarized' : '',
      ]
        .filter(Boolean)
        .join(' · ')}
    />
  );

  const externalRow = (session: SessionDTO, waiting = false) => (
    <Row
      key={waiting ? `ea-${session.id}` : `ext-${session.id}`}
      active={samePane(active, { kind: 'session', id: session.id })}
      onClick={() => activate({ kind: 'session', id: session.id })}
      session={session}
      title={sessionTitle(session)}
      status={statusLabel(session)}
      meta={[
        session.externalHost || 'External',
        project(session.projectCwd ?? session.cwd),
        relativeTime(session.lastActivityAt),
      ]
        .filter(Boolean)
        .join(' · ')}
      waiting={waiting}
    />
  );

  const terminalRow = (terminal: TerminalDTO) => {
    const session = currentSession(terminal, sessions);
    return (
      <Row
        key={terminal.id}
        active={samePane(active, { kind: 'terminal', id: terminal.id })}
        onClick={() => activate({ kind: 'terminal', id: terminal.id })}
        session={session}
        title={session ? sessionTitle(session) : 'New session'}
        status={session ? statusLabel(session) : undefined}
        meta={project(terminal.cwd)}
      />
    );
  };

  const searchingContent = query.trim().length >= 3;

  return (
    <>
      <button type="button" onClick={() => openLauncher()}
        className="mx-3 mb-2 flex h-9 shrink-0 items-center gap-2 rounded-lg border border-border px-3 text-[13px] hover:bg-raised">
        <Icon name="plus" size={15} />
        New session
      </button>
      <SearchBox
        value={query}
        onChange={(value) => {
          setQuery(value);
          setExpandedSummaries(false);
        }}
        placeholder="Filter sessions"
      />

      <div
        onScroll={(e) => e.currentTarget.querySelector<HTMLElement>('[popover]:popover-open')?.hidePopover()}
        className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3"
      >
        {!query && (attention.length > 0 || externalAttention.length > 0 || waitingRuns.length > 0) && (
          <>
            <SectionTitle count={attention.length + externalAttention.length + waitingRuns.length}>Waiting on you</SectionTitle>
            {waitingRuns.map((run) => (
              <Row
                key={`orch-${run.id}`}
                active={samePane(active, { kind: 'orchestration', id: run.id })}
                onClick={() => activate({ kind: 'orchestration', id: run.id })}
                session={null}
                title={run.goal}
                meta={`${run.pendingDecision?.title ?? run.phase} · ${project(run.cwd)}`}
                waiting
              />
            ))}
            {attention.map(({ terminal, session }) => (
              <Row
                key={`a-${terminal.id}`}
                active={samePane(active, { kind: 'terminal', id: terminal.id })}
                onClick={() => activate({ kind: 'terminal', id: terminal.id })}
                session={session}
                title={sessionTitle(session)}
                status={statusLabel(session)}
                meta={project(terminal.cwd)}
                waiting
              />
            ))}
            {externalAttention.map((session) => externalRow(session, true))}
          </>
        )}

        {!query && pinnedTerminals.length > 0 && (
          <>
            <SectionTitle count={pinnedTerminals.length}>Pinned</SectionTitle>
            {pinnedTerminals.map(terminalRow)}
          </>
        )}

        {!query && (
          <>
            <SectionTitle count={unpinnedTerminals.length}>Open sessions</SectionTitle>
            {openTerminals.length === 0 && externalLive.length === 0 && (
              <p className="px-3 py-1 text-xs text-muted">
                No open sessions. Start a new session or resume one from history.
              </p>
            )}
            {unpinnedTerminals.map(terminalRow)}
          </>
        )}

        {!query && externalLive.length > 0 && (
          <>
            <SectionTitle count={externalLive.length}>External</SectionTitle>
            {externalLive.map((session) => externalRow(session))}
          </>
        )}

        <SectionTitle count={history.length}>{query ? 'Sessions with matching titles' : 'History'}</SectionTitle>
        {indexing.running && (
          <p className="px-3 py-1 text-xs text-muted">
            Scanning sessions… {indexing.done}/{indexing.total}
          </p>
        )}
        {!indexing.running && history.length === 0 && (
          <p className="px-3 py-1 text-xs text-muted">{query ? 'No sessions with matching titles.' : 'No past sessions yet.'}</p>
        )}
        {query && history.slice(0, 8).map((session) => historyRow(session, true))}

        {!query &&
          folders.map((folder) => {
            const isCollapsed = collapsed.has(folder.cwd);
            const limit = folderLimits[folder.cwd] ?? GROUP_PAGE;
            const hidden = folder.sessions.length - limit;
            const label = folder.cwd ? project(folder.cwd) : 'Unknown folder';
            return (
              <div key={folder.cwd} className="mt-1">
                <div className="flex items-center">
                  <button
                    type="button"
                    onClick={() => toggleFolder(folder.cwd)}
                    aria-expanded={!isCollapsed}
                    title={folder.cwd || undefined}
                    className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-muted hover:bg-raised"
                  >
                    <Icon
                      name="chevron"
                      size={12}
                      className={`text-faint transition-transform ${isCollapsed ? '' : 'rotate-90'}`}
                    />
                    <span className="truncate font-semibold text-text">{label}</span>
                    <span className="shrink-0 tabular-nums text-faint">{folder.sessions.length}</span>
                    <span className="ml-auto shrink-0 text-[11px] text-faint">
                      {relativeTime(folder.sessions[0]?.lastActivityAt ?? null)}
                    </span>
                  </button>
                  <ProjectMenu
                    label={label}
                    onSettings={
                      folder.cwd && folder.sessions.some((s) => s.agentKind === 'claude-code')
                        ? () => openConfig(folder.cwd)
                        : undefined
                    }
                    onRemove={() => setRemoveTarget({ cwd: folder.cwd, label })}
                  />
                </div>
                {!isCollapsed && (
                  <div className="ml-[13px] border-l border-border pl-2">
                    {folder.sessions.slice(0, limit).map((session) => historyRow(session, false))}
                    {hidden > 0 && (
                      <button
                        type="button"
                        onClick={() => setFolderLimits((prev) => ({ ...prev, [folder.cwd]: limit + GROUP_MORE }))}
                        className="w-full rounded-md px-2.5 py-1 text-left text-[11.5px] text-muted hover:bg-raised hover:text-text"
                      >
                        Show {Math.min(hidden, GROUP_MORE)} more {Math.min(hidden, GROUP_MORE) === 1 ? 'session' : 'sessions'}
                        {hidden > GROUP_MORE ? ` (${hidden} hidden)` : ''}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}

        {query && (
          <>
            {!searchingContent && <p className="px-3 py-1 text-xs text-muted">Type at least three characters to search messages and summaries.</p>}
            {searchingContent && searching && !result && <p className="px-3 py-1 text-xs text-muted">Searching…</p>}
            {searchingContent && result?.tooShort && (
              <p className="px-3 py-1 text-xs text-muted">At least one term must be three characters or longer.</p>
            )}
            {result && !result.tooShort && (
              <>
                <SectionTitle count={result.summaries.length}>In summaries</SectionTitle>
                {result.summaries.length === 0 && <p className="px-3 py-1 text-xs text-muted">No matching summaries.</p>}
                {result.summaries.slice(0, expandedSummaries ? undefined : 3).map((hit) => {
                  const session = sessions[hit.sessionId];
                  if (!session || removedHistory.has(session.id)) return null;
                  return (
                    <button
                      key={hit.sessionId}
                      type="button"
                      onClick={() => activate({ kind: 'session', id: hit.sessionId, find: { query, summary: true } })}
                      className="mb-1 block w-full rounded-lg px-2.5 py-1.5 text-left hover:bg-raised"
                    >
                      <span className="block truncate text-[13px]">{episodes[hit.sessionId]?.title || sessionTitle(session)}</span>
                      <span className="block truncate text-[11.5px] text-faint">
                        {[project(session.projectCwd ?? session.cwd), relativeTime(hit.at)].filter(Boolean).join(' · ')}
                      </span>
                      <span className="mt-1 line-clamp-2 break-words text-[11.5px] leading-snug text-muted">
                        {hit.leading && '…'}<Highlight text={hit.text} ranges={hit.ranges} />{hit.trailing && '…'}
                      </span>
                    </button>
                  );
                })}
                {result.summaries.length > 3 && (
                  <button
                    type="button"
                    className="px-3 py-1 text-xs text-accent hover:underline"
                    aria-expanded={expandedSummaries}
                    onClick={() => setExpandedSummaries((expanded) => !expanded)}
                  >
                    {expandedSummaries ? 'Show fewer summaries' : `Show ${result.summaries.length - 3} more summaries`}
                  </button>
                )}
                {expandedSummaries && result.summariesTruncated && <p className="px-3 text-xs text-faint">Showing the most recent summaries.</p>}
                <SectionTitle count={result.totalHits}>In messages</SectionTitle>
              </>
            )}
            {searchingContent && result && !result.tooShort && result.sessions.length === 0 && (
              <p className="px-3 py-1 text-xs text-muted">Not found in any message.</p>
            )}
            {searchingContent &&
              result?.sessions.map((hit) => {
                const session = sessions[hit.sessionId];
                if (!session || removedHistory.has(session.id)) return null;
                return (
                  <div key={hit.sessionId} className="mb-1.5 rounded-md px-2.5 py-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        activate({ kind: 'session', id: hit.sessionId, find: { query, itemId: hit.snippets[0]?.itemId } })
                      }
                      className="block w-full text-left"
                    >
                      <span className="block truncate text-[13px] text-text hover:underline">{sessionTitle(session)}</span>
                      <span className="block truncate text-[11.5px] text-muted">
                        {[project(session.projectCwd ?? session.cwd), relativeTime(session.lastActivityAt), `${hit.hits} ${hit.hits === 1 ? 'match' : 'matches'}`]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </button>
                    {hit.snippets.map((snippet) => (
                      <button
                        key={`${snippet.kind}-${snippet.itemId}`}
                        type="button"
                        onClick={() =>
                          activate({ kind: 'session', id: hit.sessionId, find: { query, itemId: snippet.itemId } })
                        }
                        className={`mt-1 block w-full rounded border-l-2 border-border py-0.5 pl-2 text-left text-[11.5px] leading-snug text-muted hover:border-accent hover:bg-raised ${
                          snippet.kind === 'tool' ? 'font-mono text-[11px]' : ''
                        }`}
                      >
                        <span className="line-clamp-2 break-words">
                          {snippet.leading && '…'}
                          <Highlight text={snippet.text} ranges={snippet.ranges} />
                          {snippet.trailing && '…'}
                        </span>
                      </button>
                    ))}
                  </div>
                );
              })}
            {searchingContent && result?.truncated && (
              <p className="px-3 py-1 text-xs text-faint">Too many matches; showing only the most recent.</p>
            )}
            <button
              type="button"
              onClick={() => openGlobalSearch({ tab: 'all', query })}
              className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-bg px-3 py-2 text-xs text-accent hover:bg-raised"
            >
              <Icon name="search" size={13} />
              Search across projects, chats, memory & code ({IS_MAC ? '⌘K' : 'Ctrl K'})
            </button>
          </>
        )}
      </div>
      {removeTarget && <RemoveHistoryDialog {...removeTarget} onClose={() => setRemoveTarget(null)} />}
    </>
  );
}

/** Sidebar search box; shows a ⌘K hint when `shortcut` is set. */
export function SearchBox({
  value,
  onChange,
  placeholder,
  inputRef,
  shortcut = false,
}: {
  value: string;
  onChange(value: string): void;
  placeholder: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  shortcut?: boolean;
}) {
  return (
    <div className="relative shrink-0 px-3.5 pb-2.5">
      <Icon name="search" size={15} className="pointer-events-none absolute left-[26px] top-[10.5px] text-faint" />
      <input
        ref={inputRef}
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className={`h-9 w-full rounded-[10px] border border-border bg-bg pl-[34px] text-[12.5px] text-text outline-none placeholder:text-faint focus:border-accent/60 ${
          shortcut ? 'pr-11' : 'pr-3'
        }`}
      />
      {shortcut && !value && (
        <kbd className="pointer-events-none absolute right-6 top-[9px] rounded-[5px] border border-border bg-raised px-[5px] py-px font-sans text-[10.5px] text-muted">
          {IS_MAC ? '⌘K' : 'Ctrl K'}
        </kbd>
      )}
    </div>
  );
}

const THEME_LABEL: Record<ThemePref, string> = { system: 'System', light: 'Light', dark: 'Dark' };
const THEME_NEXT: Record<ThemePref, ThemePref> = { system: 'dark', dark: 'light', light: 'system' };
const THEME_ICON: Record<ThemePref, IconName> = { system: 'monitor', dark: 'moon', light: 'sun' };

const railButton =
  'relative flex size-10 shrink-0 items-center justify-center rounded-[10px] text-muted transition-colors hover:bg-raised hover:text-text';

function TerminalsSidebarPanel() {
  const terminals = useStore((s) => s.terminals);
  const tabOrder = useStore((s) => s.tabOrder);
  const active = useStore((s) => s.active);
  const activate = useStore((s) => s.activate);
  const openShellLauncher = useStore((s) => s.openShellLauncher);
  const shells = useMemo(() => orderedShellTerminals(terminals, tabOrder), [terminals, tabOrder]);
  const labels = useMemo(() => projectLabels(shells.map((t) => t.cwd)), [shells]);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3">
      <SectionTitle count={shells.length}>Open shell terminals</SectionTitle>
      {shells.length === 0 && (
        <div className="px-2.5 py-2 text-xs text-muted">
          <p>No open shell terminals yet. Shell sessions stay alive in tmux across restarts.</p>
          <button
            type="button"
            onClick={openShellLauncher}
            className="mt-2.5 rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs font-medium text-text hover:bg-raised"
          >
            New terminal
          </button>
        </div>
      )}
      {shells.map((terminal) => {
        const selected = active?.kind === 'terminal' && active.id === terminal.id;
        return (
          <button
            key={terminal.id}
            type="button"
            onClick={() => activate({ kind: 'terminal', id: terminal.id })}
            aria-current={selected ? 'true' : undefined}
            className={`mb-0.5 flex w-full items-start gap-2.5 rounded-[10px] border px-2.5 py-2 text-left transition-colors ${
              selected ? 'border-hover bg-raised' : 'border-transparent hover:bg-raised'
            }`}
          >
            <span className="mt-[3px] text-muted">
              <Icon name="terminal" size={14} />
            </span>
            <span className="min-w-0 flex-1">
              <span className={`block truncate text-[13px] text-text ${selected ? 'font-medium' : ''}`}>
                {labels.get(terminal.cwd) ?? 'Terminal'}
              </span>
              <span className="block truncate font-mono text-[11px] text-faint" title={terminal.cwd}>
                {terminal.cwd}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function RailSleepIndicator() {
  const sleep = useStore((s) => s.sleep);
  const sleepBusy = useStore((s) => s.sleepBusy);
  const connected = useStore((s) => s.connected);
  const setSleepDisabled = useStore((s) => s.setSleepDisabled);

  // Only surface in the rail when sleep is actively disabled so users never forget it's on.
  if (!sleep?.supported || !sleep.sleepDisabled) return null;

  return (
    <button
      type="button"
      role="switch"
      aria-checked
      disabled={!connected || sleepBusy}
      onClick={() => void setSleepDisabled(false)}
      aria-label="System sleep is disabled (click to re-enable)"
      title="macOS sleep is disabled (pmset disablesleep 1). Click to re-enable sleep, or manage in Settings."
      className={`${railButton} bg-raised text-attention hover:text-attention disabled:opacity-50`}
    >
      <Icon name="coffee" />
      <span aria-hidden className="absolute right-2 top-2 size-2 rounded-full bg-attention" />
    </button>
  );
}

function NotificationButton() {
  const [state, setState] = useState(notificationState());
  if (state === 'unsupported') return null;
  if (state === 'default') {
    return (
      <button
        type="button"
        onClick={() => void enableNotifications().then(setState)}
        aria-label="Turn on notifications"
        title="Turn on notifications: get notified when a session asks you something or finishes"
        className={railButton}
      >
        <Icon name="bell-off" />
        <span aria-hidden className="absolute right-2 top-2 size-2 rounded-full bg-lime" />
      </button>
    );
  }
  const denied = state === 'denied';
  return (
    <span
      role="img"
      aria-label={denied ? 'Notifications blocked in the browser' : 'Notifications on'}
      title={
        denied
          ? 'Notifications are blocked in the browser. You can allow them in site settings; until then desktop notifications come from the daemon.'
          : 'Notifications on: you are notified when a session asks you something or finishes. Choose which in Settings.'
      }
      className="flex size-10 shrink-0 items-center justify-center text-muted"
    >
      <Icon name={denied ? 'bell-off' : 'bell'} />
    </span>
  );
}

function OrchestrationSidebarPanel() {
  const runsMap = useStore((s) => s.orchestrationRuns);
  const active = useStore((s) => s.active);
  const openOrchestrator = useStore((s) => s.openOrchestrator);
  const runs = useMemo(
    () => Object.values(runsMap).sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt)),
    [runsMap],
  );
  const labels = useMemo(() => projectLabels(runs.map((r) => r.cwd).filter(Boolean)), [runs]);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3">
      <SectionTitle count={runs.length}>Orchestration runs</SectionTitle>
      {runs.length === 0 && (
        <p className="px-3 py-1 text-xs text-muted">No orchestration runs yet. Start one to coordinate CLI tasks.</p>
      )}
      {runs.map((run) => {
        const selected = active?.kind === 'orchestration' && active.id === run.id;
        const waiting = run.pendingDecision !== null;
        const working = ['planning', 'running', 'verifying', 'triaging', 'applying'].includes(run.phase);
        const dotClass = waiting
          ? 'bg-attention'
          : working
            ? 'bg-working animate-pulse'
            : run.phase === 'done'
              ? 'bg-done'
              : 'bg-faint';
        return (
          <button
            key={run.id}
            type="button"
            onClick={() => openOrchestrator({ id: run.id })}
            className={`mb-0.5 flex w-full items-start gap-2.5 rounded-[10px] border px-2.5 py-2 text-left transition-colors ${
              selected
                ? 'border-hover bg-raised'
                : waiting
                  ? 'border-attention/25 bg-attention/[0.06] hover:bg-attention/10'
                  : 'border-transparent hover:bg-raised'
            }`}
          >
            <span aria-hidden className={`mt-[7px] size-2 shrink-0 rounded-full ${dotClass}`} />
            <span className="min-w-0 flex-1">
              <span className={`block truncate text-[13px] text-text ${selected || waiting ? 'font-medium' : ''}`}>
                {run.goal}
              </span>
              <span className="block truncate text-[11.5px] text-muted">
                {run.pendingDecision ? run.pendingDecision.title : run.phase} · {labels.get(run.cwd) ?? run.cwd} ·{' '}
                {relativeTime(run.updatedAt || run.createdAt)}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** Left icon rail: logo, Sessions, Terminals, Orchestrator and Memory, notifications, theme and daemon status. */
function Rail({ view }: { view: RailView }) {
  const showSidebar = useStore((s) => s.showSidebar);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const toggleSidebar = useStore((s) => s.toggleSidebar);
  const connected = useStore((s) => s.connected);
  const waiting = useStore((s) => {
    const liveTerminalSessions = new Set<string>();
    let count = 0;
    for (const t of Object.values(s.terminals)) {
      if (t.currentSessionId) liveTerminalSessions.add(t.currentSessionId);
      const session = currentSession(t, s.sessions);
      if (session && needsAttention(session)) count += 1;
    }
    const chatIds = new Set<string>();
    for (const c of Object.values(s.chats)) {
      chatIds.add(c.id);
      if (c.sessionId) chatIds.add(c.sessionId);
    }
    for (const session of Object.values(s.sessions)) {
      if (
        isLiveExternalSession(session) &&
        !liveTerminalSessions.has(session.id) &&
        !chatIds.has(session.id) &&
        !s.removedHistory.has(session.id) &&
        needsAttention(session)
      ) {
        count += 1;
      }
    }
    return count;
  });
  const shellCount = useStore(
    (s) => Object.values(s.terminals).filter((t) => isShellTerminal(t)).length,
  );
  const approvals = useStore(s => Object.values(s.chats).filter(c => c.status === 'approval').length);
  const orchWaiting = useStore(
    (s) => Object.values(s.orchestrationRuns).filter((r) => r.pendingDecision !== null).length,
  );
  const pending = usePendingCount();
  const theme = useThemePref();
  const setSettingsTab = useStore((s) => s.setSettingsTab);
  const setShortcutsOpen = useStore((s) => s.setShortcutsOpen);
  const openGlobalSearch = useStore((s) => s.openGlobalSearch);
  const updateStatus = useUpdateStore((s) => s.status);
  const updateIndicator = hasUpdateIndicator(updateStatus);

  const navItems: Array<{
    value: RailView;
    icon: IconName;
    label: string;
    badge: number;
    badgeTone?: 'lime' | 'attention';
    dot?: boolean;
    detail: string;
    title: string;
  }> = [
    {
      value: 'sessions',
      icon: 'sessions',
      label: 'Sessions',
      badge: waiting,
      badgeTone: 'attention',
      detail: waiting > 0 ? `, ${waiting} ${waiting === 1 ? 'session is' : 'sessions are'} waiting on you` : '',
      title: view === 'sessions' ? `Sessions (click to ${sidebarOpen ? 'hide' : 'show'} sidebar)` : 'Sessions',
    },
    {
      value: 'chat', icon: 'chat', label: 'Chats', title: 'Chats', badge: approvals,
      badgeTone: 'attention', detail: approvals ? ', needs your input' : '',
    },
    {
      value: 'terminals',
      icon: 'terminal',
      label: 'Terminals',
      badge: 0,
      dot: shellCount > 0,
      detail: shellCount > 0 ? `, ${shellCount} open` : '',
      title: view === 'terminals' ? `Terminals (click to ${sidebarOpen ? 'hide' : 'show'} sidebar)` : shellCount > 0 ? `Terminals (${shellCount})` : 'Terminals',
    },
    {
      value: 'orchestration',
      icon: 'orchestration',
      label: 'Orchestrator',
      badge: orchWaiting,
      badgeTone: 'attention',
      detail: orchWaiting > 0 ? `, ${orchWaiting} ${orchWaiting === 1 ? 'run awaits' : 'runs await'} your decision` : '',
      title: view === 'orchestration' ? `Orchestrator (click to ${sidebarOpen ? 'hide' : 'show'} sidebar)` : 'Orchestrator',
    },
    {
      value: 'memory',
      icon: 'memory',
      label: 'Memory',
      badge: pending,
      badgeTone: 'lime',
      detail: pending > 0 ? `, ${pending} ${pending === 1 ? 'proposal' : 'proposals'} awaiting approval` : '',
      title: view === 'memory' ? `Memory (click to ${sidebarOpen ? 'hide' : 'show'} sidebar)` : 'Memory',
    },
  ];

  return (
    <nav
      aria-label="Main menu"
      className="rail shell-dark flex w-14 shrink-0 flex-col items-center gap-1.5 overflow-y-auto overflow-x-hidden border-r border-border py-3"
    >
      <span role="img" aria-label="AgentVan" title="AgentVan" className="mb-3 flex shrink-0">
        <Logo size={32} />
      </span>
      <button
        type="button"
        onClick={() => openGlobalSearch({ tab: 'all' })}
        aria-label={`Search across projects (${IS_MAC ? '⌘K' : 'Ctrl K'})`}
        title={`Search everything (${IS_MAC ? '⌘K' : 'Ctrl K'}) · Code (${IS_MAC ? '⌘⇧F' : 'Ctrl ⇧ F'})`}
        className={`${railButton} mb-1 border border-border/70 bg-bg/60`}
      >
        <Icon name="search" size={17} />
      </button>
      {navItems.map((item) => {
        const selected = view === item.value;
        return (
          <button
            key={item.value}
            type="button"
            onClick={() => showSidebar(item.value)}
            aria-current={selected ? 'page' : undefined}
            aria-expanded={selected ? sidebarOpen : undefined}
            aria-label={item.label + item.detail}
            title={item.title}
            className={`relative flex size-10 shrink-0 items-center justify-center rounded-xl transition-colors ${
              selected
                ? 'bg-raised text-text'
                : 'text-muted hover:bg-raised hover:text-text'
            }`}
          >
            {selected && <span aria-hidden className="absolute -left-2 top-[11px] h-[18px] w-[3px] rounded-sm bg-accent" />}
            <Icon name={item.icon} size={19} />
            {item.badge > 0 && (
              <span
                aria-hidden
                className={`absolute right-0.5 top-1 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-bold tabular-nums text-ink ${
                  item.badgeTone === 'lime' ? 'bg-lime' : 'bg-attention'
                }`}
              >
                {item.badge}
              </span>
            )}
            {item.badge === 0 && item.dot && !selected && (
              <span aria-hidden className="absolute right-2 top-2 size-1.5 rounded-full bg-accent" />
            )}
          </button>
        );
      })}

      {window.agentvanDesktop?.machines && <Machines />}
      {!sidebarOpen && (
        <button
          type="button"
          onClick={toggleSidebar}
          aria-label="Show sidebar"
          title={`Show sidebar (${IS_MAC ? '⌘B' : 'Ctrl ⇧ B'})`}
          className={railButton}
        >
          <Icon name="sidebar" size={17} />
        </button>
      )}

      <div className="flex-1" />

      <RailSleepIndicator />
      <ProviderQuotaButton />
      <button
        type="button"
        onClick={() => setShortcutsOpen(true)}
        aria-label="Keyboard shortcuts"
        title={`Keyboard shortcuts (${IS_MAC ? '⌘/' : 'Ctrl /'})`}
        className={railButton}
      >
        <Icon name="help" />
      </button>
      <button
        type="button"
        onClick={() => setSettingsTab(updateIndicator ? 'updates' : 'general')}
        aria-label={updateIndicator && updateStatus?.latestVersion ? `Settings (AgentVan ${updateStatus.latestVersion} update available)` : 'Settings'}
        title={updateIndicator && updateStatus?.latestVersion ? `Settings · AgentVan ${updateStatus.latestVersion} update` : 'Settings'}
        className={railButton}
      >
        <Icon name="settings" />
        {updateIndicator && (
          <span
            aria-hidden
            className={`absolute right-2 top-2 size-2 rounded-full ${
              updateStatus?.state === 'downloaded' || updateStatus?.state === 'postponed'
                ? 'bg-accent'
                : 'bg-attention'
            }`}
          />
        )}
      </button>
      <NotificationButton />
      <button
        type="button"
        onClick={() => setThemePref(THEME_NEXT[theme])}
        aria-label={`Theme: ${THEME_LABEL[theme]}`}
        title={`Theme: ${THEME_LABEL[theme]} (click to change)`}
        className={railButton}
      >
        <Icon name={THEME_ICON[theme]} />
      </button>
      <span
        role="img"
        aria-label={connected ? 'Daemon running' : 'No connection to daemon'}
        title={connected ? `Daemon running · ${window.location.host}` : 'No connection to daemon, retrying'}
        className={`mb-1 mt-2.5 size-2 shrink-0 rounded-full ${
          connected ? 'bg-done shadow-[0_0_0_3px_rgba(76,195,138,0.18)]' : 'bg-error'
        }`}
      />
    </nav>
  );
}

export function Sidebar() {
  const railView = useStore(currentView);
  const connected = useStore((s) => s.connected);
  const loadSleep = useStore((s) => s.loadSleep);
  const sidebarOpen = useStore((s) => s.sidebarOpen);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible' && useStore.getState().connected) {
        void loadSleep();
      }
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [loadSleep]);
  const toggleSidebar = useStore((s) => s.toggleSidebar);
  const openShellLauncher = useStore((s) => s.openShellLauncher);
  const openOrchestrator = useStore((s) => s.openOrchestrator);
  const activate = useStore((s) => s.activate);
  const sessionCount = useStore((s) =>
    Object.values(s.sessions).filter((x) => x.messageCount > 0 && !s.removedHistory.has(x.id)).length,
  );
  const shellCount = useStore((s) => Object.values(s.terminals).filter((t) => isShellTerminal(t)).length);
  const orchCount = useStore((s) => Object.keys(s.orchestrationRuns).length);

  const sidebarView = railView;

  return (
    <>
      <Rail view={railView} />
      <ResizablePanel side="left" label="Navigation sidebar" open={sidebarOpen} className="shell-dark h-full border-r border-border bg-panel max-[900px]:absolute max-[900px]:left-14 max-[900px]:z-20">
        <div className="flex h-12 shrink-0 items-center gap-2 pl-[18px] pr-3">
          <h1 className="text-[15px] font-semibold">
            {sidebarView === 'chat' ? 'Chats' : sidebarView === 'terminals' ? 'Terminals' : sidebarView === 'sessions' ? 'Sessions' : sidebarView === 'orchestration' ? 'Orchestrator' : 'Memory'}
          </h1>
          {sidebarView === 'sessions' && sessionCount > 0 && (
            <span className="text-xs tabular-nums text-faint">{sessionCount}</span>
          )}
          {sidebarView === 'terminals' && shellCount > 0 && (
            <span className="text-xs tabular-nums text-faint">{shellCount}</span>
          )}
          {sidebarView === 'orchestration' && orchCount > 0 && (
            <span className="text-xs tabular-nums text-faint">{orchCount}</span>
          )}
          <div className="ml-auto flex items-center gap-1">
            {sidebarView === 'terminals' && (
              <button
                type="button"
                onClick={openShellLauncher}
                aria-label="New terminal"
                title="New terminal"
                className="flex size-8 items-center justify-center rounded-[9px] border border-border bg-bg text-text hover:bg-raised"
              >
                <Icon name="plus" size={16} />
              </button>
            )}
            {sidebarView === 'orchestration' && (
              <button
                type="button"
                onClick={() => openOrchestrator({ id: '' })}
                aria-label="New orchestration run"
                title="New orchestration run"
                className="flex size-8 items-center justify-center rounded-[9px] border border-border bg-bg text-text hover:bg-raised"
              >
                <Icon name="plus" size={16} />
              </button>
            )}
            {sidebarView === 'memory' && (
              <button
                type="button"
                onClick={() => activate({ kind: 'memory', id: NEW_MEMORY })}
                aria-label="New memory record"
                title="New memory record"
                className="flex size-8 items-center justify-center rounded-[9px] border border-border bg-bg text-text hover:bg-raised"
              >
                <Icon name="plus" size={16} />
              </button>
            )}
            <button
              type="button"
              onClick={toggleSidebar}
              aria-label="Hide sidebar"
              title={`Hide sidebar (${IS_MAC ? '⌘B' : 'Ctrl ⇧ B'})`}
              className="flex size-8 items-center justify-center rounded-[9px] text-muted hover:bg-raised hover:text-text"
            >
              <Icon name="sidebar" size={16} />
            </button>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col">
          {sidebarView === 'chat' ? <ChatList /> : sidebarView === 'sessions' ? (
            <SessionsPanel />
          ) : sidebarView === 'terminals' ? (
            <TerminalsSidebarPanel />
          ) : sidebarView === 'orchestration' ? (
            <OrchestrationSidebarPanel />
          ) : (
            <MemoryPanel />
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2 border-t border-border px-[18px] py-3 text-xs text-muted">
          <span aria-hidden className={`size-[7px] shrink-0 rounded-full ${connected ? 'bg-done' : 'bg-error'}`} />
          <span>{connected ? 'Daemon running' : 'No connection to daemon, retrying'}</span>
          {connected && <span className="ml-auto font-mono text-[11px] text-faint">{window.location.host}</span>}
        </div>
      </ResizablePanel>
    </>
  );
}
