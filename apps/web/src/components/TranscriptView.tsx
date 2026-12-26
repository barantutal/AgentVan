import { isLiveExternalSession, type ReplyImageRef, type SessionDTO, searchTerms, type TranscriptItem } from '@agentvan/shared';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.ts';
import { filePreview, type FileReference } from '../markdownFileLink.ts';
import { hasReplyImageCandidates, NO_REPLY_IMAGES, sessionImageUrl } from '../replyImages.ts';
import { clockTime, effortText, formatContext, formatCost, IS_MAC, relativeTime, sessionTitle, shortModel, statusLabel, statusTone } from '../format.ts';
import { type Find, useStore } from '../store.ts';
import { EpisodeCard } from './EpisodeCard.tsx';
import { FindBar, useConversationFind } from './FindBar.tsx';
import { HighlightTerms } from './Highlight.tsx';
import { Icon } from './Icon.tsx';
import { Markdown } from './Markdown.tsx';
import { ReplyImagesContext, ReplyImagesProvider, type ReplyImageAdapter } from './ReplyImageCard.tsx';
import { StatusDot, TONE_BADGE } from './StatusDot.tsx';
import { ContinueInChat, SwitchAgent } from './SwitchAgent.tsx';

export const TranscriptProject = createContext<string | null | undefined>(null);

async function openReplyFile(file: FileReference, cwd: string | null | undefined) {
  const { active, activate } = useStore.getState();
  let preview = filePreview(file, cwd);
  if (!preview && file.path.startsWith('/')) {
    // Only consult the catalog on click for absolute paths outside the conversation folder.
    const projects = await api.projects().catch(() => []);
    if (active !== useStore.getState().active) return false;
    preview = filePreview(file, cwd, projects);
  }
  if (!preview) return false;
  activate(preview);
  return true;
}

export function Item({ item, terms, target }: { item: TranscriptItem; terms: string[]; target: boolean }) {
  const projectPath = useContext(TranscriptProject);
  const replyImages = useContext(ReplyImagesContext);
  const ring = target ? 'ring-2 ring-attention/70 rounded-lg' : '';
  switch (item.kind) {
    case 'user':
      return (
        <div data-item-id={item.id} className={`rounded-lg border border-border bg-raised px-3.5 py-2.5 @min-[560px]/chat:ml-auto @min-[560px]/chat:w-fit @min-[560px]/chat:max-w-[90%] @min-[560px]/chat:rounded-2xl @min-[560px]/chat:rounded-br-md @min-[900px]/chat:px-5 @min-[900px]/chat:py-3.5 ${ring}`}>
          <div className="mb-1 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wide text-accent">
            <span>You</span>
            <span className="font-normal normal-case tracking-normal text-faint">{clockTime(item.at)}</span>
          </div>
          <div className="whitespace-pre-wrap break-words text-[13px] @min-[560px]/chat:text-sm @min-[560px]/chat:leading-relaxed @min-[1200px]/chat:text-[15px]">
            <HighlightTerms text={item.text} terms={terms} />
          </div>
        </div>
      );
    case 'assistant':
      return (
        <div
          data-item-id={item.id}
          className={`px-3.5 text-[13px] leading-relaxed @min-[560px]/chat:text-sm @min-[1200px]/chat:text-[15px] ${target ? `py-2 ${ring}` : ''}`}
        >
          <Markdown
            text={item.text}
            terms={terms}
            projectPath={projectPath}
            openFile={file => openReplyFile(file, projectPath)}
            replyImages={replyImages ? {
              itemId: item.id,
              refs: replyImages.byItem[item.id],
              loading: replyImages.loading,
              adapter: replyImages,
            } : undefined}
          />
        </div>
      );
    case 'tool':
      return (
        <div data-item-id={item.id} className={`flex gap-2 px-3.5 font-mono text-[11.5px] text-muted ${target ? `py-1 ${ring}` : ''}`}>
          <span className="shrink-0 text-faint">{item.name}</span>
          <span className="truncate">
            <HighlightTerms text={item.summary} terms={terms} />
          </span>
        </div>
      );
    case 'marker':
      return (
        <div className="flex items-center gap-3 px-3.5 text-[11px] text-faint">
          <span className="h-px flex-1 bg-border" />
          <span>{item.label}</span>
          <span className="h-px flex-1 bg-border" />
        </div>
      );
  }
}

const INITIAL_LIMIT = 400;
const MAX_LIMIT = 10_000;

/**
 * Read-only transcript of a session. When opened from search, scrolls to the matching
 * entry and highlights the terms; the session can be resumed in the panel from here.
 */
export function TranscriptView({ session, find }: { session: SessionDTO; find?: Find }) {
  const openLauncher = useStore((s) => s.openLauncher);
  const activate = useStore((s) => s.activate);
  const chat = useStore(s => s.chats[session.id] ?? Object.values(s.chats).find(c => c.sessionId === session.id));
  const liveTerminal = useStore((s) => (session.terminalId ? s.terminals[session.terminalId] : undefined));
  const [items, setItems] = useState<TranscriptItem[] | null>(null);
  const [window_, setWindow] = useState({ hasBefore: false, hasAfter: false });
  const [limit, setLimit] = useState(INITIAL_LIMIT);
  const [latest, setLatest] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [replyImageState, setReplyImageState] = useState<{
    sessionId: string;
    settledSig: string;
    items: Record<string, ReplyImageRef[]>;
  }>({ sessionId: '', settledSig: '', items: {} });
  const replyImageMap = replyImageState.sessionId === session.id ? replyImageState.items : NO_REPLY_IMAGES;
  const scrollRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const shouldAutoScroll = useRef(true);
  const nearBottomRef = useRef(true);
  const loadedSessionRef = useRef<string | null>(null);

  const liveExternal = !chat && isLiveExternalSession(session);
  const targetId = latest ? undefined : find?.itemId;
  const globalTerms = useMemo(() => {
    if (!find) return [];
    const all = searchTerms(find.query);
    return find.summary ? all : all.filter((term) => term.length >= 2);
  }, [find]);
  const transcriptFind = useConversationFind({
    enabled: true,
    containerRef: scrollRef,
    resetKey: session.id,
    initialQuery: find?.query,
    contentDeps: [items, replyImageMap],
  });
  const episodeTerms = transcriptFind.open ? transcriptFind.terms : find?.summary ? globalTerms : undefined;
  const itemTerms = transcriptFind.open ? transcriptFind.terms : find?.summary ? [] : globalTerms;

  useEffect(() => {
    let cancelled = false;
    if (limit === INITIAL_LIMIT && !latest) {
      setItems(null);
    } else {
      setLoadingMore(true);
    }
    setError(null);
    api.transcript(session.id, { around: targetId, limit }).then(
      (response) => {
        if (cancelled) return;
        loadedSessionRef.current = session.id;
        setItems(response.items);
        setWindow({ hasBefore: response.hasBefore, hasAfter: response.hasAfter });
        setLoadingMore(false);
      },
      (err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not read the transcript.');
          setLoadingMore(false);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [session.id, targetId, limit, latest]);

  // Mark an unread external session as seen while the user is viewing it.
  useEffect(() => {
    if (!liveExternal || !session.unread) return;
    const seen = () => {
      if (!document.hidden) void api.markSeen(session.id).catch(() => {});
    };
    seen();
    window.addEventListener('focus', seen);
    document.addEventListener('visibilitychange', seen);
    return () => {
      window.removeEventListener('focus', seen);
      document.removeEventListener('visibilitychange', seen);
    };
  }, [liveExternal, session.id, session.unread]);

  // Live-refresh the transcript tail as new activity arrives for a monitored external session.
  useEffect(() => {
    if (!liveExternal || targetId || loadedSessionRef.current !== session.id) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      api.transcript(session.id, { limit }).then(
        (response) => {
          if (cancelled) return;
          if (nearBottomRef.current) shouldAutoScroll.current = true;
          setItems(response.items);
          setWindow({ hasBefore: response.hasBefore, hasAfter: response.hasAfter });
        },
        () => {
          // Transient read error while file is being appended; next activity will retry.
        },
      );
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [liveExternal, targetId, session.id, session.messageCount, session.lastActivityAt, session.status, limit]);

  useEffect(() => {
    if (!items || !shouldAutoScroll.current) return;
    shouldAutoScroll.current = false;
    if (find?.summary && !latest) {
      scrollRef.current?.scrollTo({ top: 0 });
      return;
    }
    const target = targetId
      ? scrollRef.current?.querySelector(`[data-item-id="${CSS.escape(targetId)}"]`)
      : null;
    if (target) target.scrollIntoView({ block: 'center' });
    else endRef.current?.scrollIntoView({ block: 'end' });
  }, [items]);

  const loadMore = () => {
    shouldAutoScroll.current = false;
    setLimit((current) => Math.min(MAX_LIMIT, Math.round(current * 2.5)));
  };

  const jumpToLatest = () => {
    shouldAutoScroll.current = true;
    setLatest(true);
    setLimit(INITIAL_LIMIT);
  };

  const sessionImageSignature = useMemo(() => {
    if (!items?.length) return '';
    const parts: string[] = [];
    for (const item of items) {
      if (item.kind === 'assistant' && hasReplyImageCandidates(item.text)) {
        parts.push(`${item.id}:${item.text.length}`);
      }
    }
    return parts.length ? `${session.id}|${targetId ?? ''}|${limit}|${parts.join(',')}` : '';
  }, [session.id, targetId, limit, items]);

  const replyImagesLoading =
    Boolean(sessionImageSignature) &&
    (replyImageState.sessionId !== session.id || replyImageState.settledSig !== sessionImageSignature);

  useEffect(() => {
    if (!sessionImageSignature) return;
    let cancelled = false;
    api.sessionImages(session.id, { around: targetId, limit }).then(
      (res) => {
        if (cancelled) return;
        setReplyImageState({ sessionId: session.id, settledSig: sessionImageSignature, items: res.items });
      },
      () => {
        if (cancelled) return;
        setReplyImageState((prev) => ({
          sessionId: session.id,
          settledSig: sessionImageSignature,
          items: prev.sessionId === session.id ? prev.items : {},
        }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [session.id, targetId, limit, sessionImageSignature]);

  const importSessionImage = useCallback(async (itemId: string, imageId: string, file: File) => {
    const bytes = await file.arrayBuffer();
    const updated = await api.importSessionImage(session.id, imageId, bytes);
    setReplyImageState((prev) => {
      const currentItems = prev.sessionId === session.id ? prev.items : {};
      return {
        ...prev,
        sessionId: session.id,
        items: {
          ...currentItems,
          [itemId]: (currentItems[itemId] ?? []).map((r) => (r.id === imageId ? updated : r)),
        },
      };
    });
  }, [session.id]);

  const replyImagesAdapter = useMemo<ReplyImageAdapter>(
    () => ({
      byItem: replyImageMap,
      loading: replyImagesLoading,
      imageUrl: (imageId, opts) => sessionImageUrl(session.id, imageId, opts),
      importImage: importSessionImage,
    }),
    [replyImageMap, replyImagesLoading, session.id, importSessionImage],
  );

  const maybeLive = session.status !== 'ended';

  return (
    <section className="@container/pane flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-wrap items-start gap-2 border-b border-border bg-panel px-4 py-2.5">
        <div className="min-w-0 basis-full @min-[760px]/pane:flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="min-w-0 truncate text-sm font-semibold">{sessionTitle(session)}</h1>
            {liveExternal && (
              <>
                <span
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold ${TONE_BADGE[statusTone(session)]}`}
                >
                  <StatusDot session={session} />
                  {statusLabel(session)}
                </span>
                <span
                  title={
                    session.liveSource === 'hook'
                      ? 'Live status via hooks'
                      : 'Live status inferred from transcript & running process'
                  }
                  className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-raised px-2 py-0.5 text-[11px] font-medium text-muted"
                >
                  {session.externalHost ? `External · ${session.externalHost}` : 'External'}
                  {session.liveSource === 'hook' ? ' · hooks' : ''}
                </span>
              </>
            )}
          </div>
          <p className="truncate text-xs text-muted">
            {[
              session.cwd,
              relativeTime(session.lastActivityAt),
              shortModel(session.model),
              effortText(session.effort),
              session.contextTokens != null ? `${formatContext(session)} tokens` : '',
              formatCost(session.costUsd),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
        <button
          type="button"
          aria-label="Find in transcript"
          aria-pressed={transcriptFind.open}
          title={`Find in transcript (${IS_MAC ? '⌘F' : 'Ctrl F'})`}
          onClick={() => (transcriptFind.open ? transcriptFind.closeBar() : transcriptFind.openBar())}
          className="shrink-0 rounded-md border border-border p-1.5 text-muted hover:bg-raised hover:text-text aria-pressed:bg-hover aria-pressed:text-accent"
        >
          <Icon name="search" size={15} />
        </button>
        {session.agentKind === 'claude-code' && session.contextTokens != null && (
          <button
            type="button"
            onClick={() => activate({ kind: 'session', id: session.id, view: 'context' })}
            title="Show what fills the context"
            className="shrink-0 rounded-md border border-border px-3 py-1.5 text-xs text-muted hover:bg-raised hover:text-text"
          >
            Context breakdown
          </button>
        )}
        {!chat && <ContinueInChat session={session} />}
        <SwitchAgent session={session} />
        {chat ? (
          <button type="button" onClick={() => activate({ kind: 'chat', id: chat.id })}
            className="shrink-0 rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-accent-text">Open chat</button>
        ) : liveTerminal ? (
          <button
            type="button"
            onClick={() => activate({ kind: 'terminal', id: liveTerminal.id })}
            className="shrink-0 rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90"
          >
            Go to terminal
          </button>
        ) : (
          session.cwd && (
            <button
              type="button"
              onClick={() =>
                openLauncher({
                  cwd: session.cwd ?? undefined,
                  resumeSessionId: session.id,
                  resumeTitle: sessionTitle(session),
                })
              }
              className="shrink-0 rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90"
            >
              Resume in panel
            </button>
          )
        )}
      </header>

      <FindBar find={transcriptFind} label="Find in transcript" placeholder="Find in transcript…" />

      {liveExternal && session.status === 'needs_permission' && session.attention && (
        <div className="flex items-center gap-2 border-b border-attention/30 bg-attention-soft px-4 py-2 text-xs text-attention">
          <StatusDot session={session} />
          <span className="font-semibold">{statusLabel(session)}</span>
          {session.attention.message && <span className="truncate text-text">{session.attention.message}</span>}
        </div>
      )}
      {liveExternal && session.status === 'error' && session.lastError?.message && (
        <div className="flex items-center gap-2 border-b border-error/30 bg-error-soft px-4 py-2 text-xs text-error">
          <span className="font-semibold">Error</span>
          <span className="truncate">{session.lastError.message}</span>
        </div>
      )}
      {!chat && maybeLive && !session.terminalId && (
        <p className="border-b border-border bg-raised px-4 py-2 text-xs text-muted">
          {liveExternal
            ? `Monitoring a live session running outside AgentVan${session.externalHost ? ` (${session.externalHost})` : ''}. Close it there before resuming in AgentVan to avoid mixing transcripts.`
            : 'This session may still be open outside the panel. Continuing the same session in two places mixes up the transcript.'}
        </p>
      )}
      {find && !transcriptFind.open && (
        <div className="flex items-center justify-between gap-2 border-b border-border bg-raised px-4 py-1.5 text-xs text-muted">
          <p className="truncate">
            Search: <span className="font-medium text-text">{find.query}</span>
            {targetId && items && !items.some((i) => i.id === targetId) && ' · matching entry not found in this window'}
          </p>
          <button
            type="button"
            onClick={() => transcriptFind.openBar(find.query)}
            className="shrink-0 text-accent hover:underline"
          >
            Step through ({IS_MAC ? '⌘F' : 'Ctrl F'})
          </button>
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <div className="mx-auto flex max-w-3xl flex-col gap-3 px-4 py-4">
          <EpisodeCard key={session.id} session={session} terms={episodeTerms} />
          {error && <p className="text-sm text-error">{error}</p>}
          {!items && !error && <p className="text-sm text-muted">Loading transcript…</p>}
          {items && window_.hasBefore && (
            <div className="flex justify-center">
              {limit < MAX_LIMIT ? (
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={loadMore}
                  className="rounded-md border border-border bg-panel px-3 py-1.5 text-xs font-medium text-muted hover:bg-raised hover:text-text disabled:opacity-50"
                >
                  {loadingMore ? 'Loading older messages…' : 'Load older messages'}
                </button>
              ) : (
                <p className="text-center text-xs text-faint">Showing maximum window ({MAX_LIMIT.toLocaleString()} entries).</p>
              )}
            </div>
          )}
          {items?.length === 0 && <p className="text-sm text-muted">No messages to show in this session.</p>}
          <TranscriptProject value={session.projectCwd ?? session.cwd}>
            <ReplyImagesProvider adapter={replyImagesAdapter}>
              {items?.map((item) => (
                <Item key={`${item.kind}-${item.id}`} item={item} terms={itemTerms} target={!transcriptFind.open && item.id === targetId} />
              ))}
            </ReplyImagesProvider>
          </TranscriptProject>
          {items && window_.hasAfter && (
            <div className="flex items-center justify-center gap-2">
              {limit < MAX_LIMIT && (
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={loadMore}
                  className="rounded-md border border-border bg-panel px-3 py-1.5 text-xs font-medium text-muted hover:bg-raised hover:text-text disabled:opacity-50"
                >
                  {loadingMore ? 'Loading…' : 'Load more around match'}
                </button>
              )}
              <button
                type="button"
                disabled={loadingMore}
                onClick={jumpToLatest}
                className="rounded-md border border-border bg-panel px-3 py-1.5 text-xs font-medium text-accent hover:bg-raised disabled:opacity-50"
              >
                Jump to latest
              </button>
            </div>
          )}
          <div ref={endRef} />
        </div>
      </div>
    </section>
  );
}
