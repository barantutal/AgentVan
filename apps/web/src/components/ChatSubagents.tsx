import type { ChatSubagent, ChatSubagentStatus, ChatSubagentTranscript, TranscriptItem } from '@agentvan/shared';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import { activityLabel, groupActivity, toolTitle } from '../chatActivity.ts';
import { formatSubagentDuration, formatSubagentTokens, subagentSummaryLabel, visibleBarSubagents } from '../chatSubagents.ts';
import { shortModel } from '../format.ts';
import { HighlightTerms } from './Highlight.tsx';
import { Icon } from './Icon.tsx';
import { ReplyImagesContext } from './ReplyImageCard.tsx';
import { Item } from './TranscriptView.tsx';

function useLiveClock(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

function statusMeta(status: ChatSubagentStatus) {
  switch (status) {
    case 'running':
      return { label: 'Running', dot: 'text-accent', badge: 'bg-accent/15 text-accent' };
    case 'completed':
      return { label: 'Completed', dot: 'text-done', badge: 'bg-done-soft text-done' };
    case 'failed':
      return { label: 'Failed', dot: 'text-error', badge: 'bg-error-soft text-error' };
    case 'stopped':
      return { label: 'Stopped', dot: 'text-muted', badge: 'bg-raised text-muted' };
  }
}

export function ChatSubagentBar({
  subagents,
  selectedId,
  onSelect,
}: {
  subagents: readonly ChatSubagent[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const visible = visibleBarSubagents(subagents, selectedId);
  const hasRunning = visible.some(s => s.status === 'running');
  const [expanded, setExpanded] = useState(true);
  const prevRunning = useRef(0);
  const now = useLiveClock(hasRunning);

  // Auto-expand when a new subagent starts running so live tasks surface immediately.
  useEffect(() => {
    const runningCount = visible.filter(s => s.status === 'running').length;
    if (runningCount > prevRunning.current) setExpanded(true);
    prevRunning.current = runningCount;
  }, [visible]);

  if (!visible.length) return null;

  const selected = selectedId ? visible.find(s => s.id === selectedId || s.childId === selectedId) : undefined;

  return (
    <section
      aria-label="Background subagents"
      className="mb-2.5 overflow-hidden rounded-xl border border-border bg-bg/90 text-xs"
    >
      <div className="flex items-center gap-2 px-3 py-2 text-[11.5px]">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(open => !open)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left hover:text-text"
        >
          <span aria-hidden className={'font-mono text-[11px] ' + (hasRunning ? 'text-accent' : 'text-muted')}>
            ▸▸
          </span>
          <span className={'font-medium ' + (hasRunning ? 'text-accent' : 'text-muted')}>
            {subagentSummaryLabel(visible)}
          </span>
          {!expanded && selected && (
            <span className="truncate text-faint">· Viewing {selected.role}</span>
          )}
          <span className="ml-auto flex shrink-0 items-center gap-1 text-[11px] text-faint">
            <span>{expanded ? 'Hide' : 'Show'}</span>
            <Icon name="chevron" size={12} className={'transition-transform ' + (expanded ? 'rotate-90' : '')} />
          </span>
        </button>
        {!expanded && selected && (
          <button
            type="button"
            onClick={() => onSelect(null)}
            className="shrink-0 rounded-md border border-border bg-panel px-2 py-0.5 text-[11px] font-medium text-text hover:bg-raised"
          >
            Back to main
          </button>
        )}
      </div>

      {expanded && (
        <div
          role="listbox"
          aria-label="Switch chat context"
          className="max-h-44 divide-y divide-border/50 overflow-y-auto border-t border-border/80 font-mono text-[12px]"
        >
          <button
            type="button"
            role="option"
            aria-selected={selectedId === null}
            onClick={() => onSelect(null)}
            className={
              'flex w-full items-center gap-2.5 px-3 py-1.5 text-left transition-colors ' +
              (selectedId === null
                ? 'bg-raised/90 font-semibold text-text'
                : 'text-muted hover:bg-hover/60 hover:text-text')
            }
          >
            <span aria-hidden className="w-3 shrink-0 text-center text-[11px]">
              {selectedId === null ? '●' : '○'}
            </span>
            <span>main</span>
          </button>

          {visible.map(sub => {
            const isSelected = selected?.id === sub.id;
            const meta = statusMeta(sub.status);
            const duration = formatSubagentDuration(sub.startedAt, sub.endedAt, now);
            const tokens = formatSubagentTokens(sub.tokens);
            const activity = sub.activity || sub.description || (sub.status === 'running' ? 'Working…' : meta.label);
            return (
              <button
                key={sub.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                onClick={() => onSelect(sub.id)}
                title={`${sub.role} · ${activity}`}
                className={
                  'flex w-full items-center gap-2.5 px-3 py-1.5 text-left transition-colors ' +
                  (isSelected
                    ? 'bg-raised/90 text-text'
                    : 'text-muted hover:bg-hover/60 hover:text-text')
                }
              >
                <span
                  aria-hidden
                  className={
                    'w-3 shrink-0 text-center text-[11px] ' +
                    meta.dot +
                    (sub.status === 'running' && !isSelected ? ' animate-pulse' : '')
                  }
                >
                  {isSelected ? '●' : '○'}
                </span>
                <span className={'w-28 shrink-0 truncate @min-[560px]/chat:w-36 ' + (isSelected ? 'font-semibold text-text' : '')}>
                  {sub.role}
                </span>
                <span className={'min-w-0 flex-1 truncate font-sans ' + (isSelected ? 'text-text' : 'text-muted')}>
                  {activity}
                </span>
                <span className="ml-2 flex shrink-0 items-center gap-1.5 tabular-nums text-[11px] text-faint">
                  {duration && <span>{duration}</span>}
                  {tokens && (
                    <>
                      <span aria-hidden>·</span>
                      <span>↓ {tokens}</span>
                    </>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}

function SubagentToolCard({ item, terms = [] }: { item: Extract<TranscriptItem, { kind: 'tool' }>; terms?: string[] }) {
  return (
    <details className="mx-3 rounded-lg border border-border bg-bg text-xs text-muted">
      <summary className="cursor-pointer truncate px-3 py-2 font-medium">
        {item.status && (
          <span className={'mr-2 ' + (['Completed', 'Applied'].includes(item.status) ? 'text-done' : 'text-attention')}>
            {item.status}
          </span>
        )}
        <HighlightTerms text={item.name} terms={terms} />{' '}
        <span className="ml-2 font-mono font-normal text-faint">
          <HighlightTerms text={toolTitle(item) ?? ''} terms={terms} />
        </span>
      </summary>
      <pre className="overflow-x-auto whitespace-pre-wrap break-all border-t border-border p-3">
        <HighlightTerms text={item.files?.join('\n') || item.summary || item.name} terms={terms} />
      </pre>
    </details>
  );
}

export function SubagentContextView({
  chatId,
  subagent,
  columnClass,
  onBack,
  terms = [],
  onContentChange,
  scrollSeq = 0,
}: {
  chatId: string;
  subagent: ChatSubagent;
  columnClass: string;
  onBack: () => void;
  terms?: string[];
  onContentChange?: () => void;
  scrollSeq?: number;
}) {
  const [transcript, setTranscript] = useState<ChatSubagentTranscript>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const requestSeq = useRef(0);
  const running = subagent.status === 'running';
  const now = useLiveClock(running);

  const load = useCallback(async (silent = false) => {
    const seq = ++requestSeq.current;
    if (!silent) {
      setLoading(true);
      setError('');
    }
    try {
      const next = await api.chatSubagent(chatId, subagent.id);
      if (seq !== requestSeq.current) return;
      setTranscript(next);
      setError('');
    } catch (e) {
      if (seq !== requestSeq.current) return;
      if (!silent) setError(e instanceof Error ? e.message : 'Subagent context unavailable.');
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [chatId, subagent.id]);

  // Initial fetch when switching subagents.
  useEffect(() => {
    pinned.current = true;
    setTranscript(undefined);
    void load(false);
  }, [load]);

  // Throttled live refresh whenever subagent progress arrives on the chat WebSocket.
  useEffect(() => {
    const timer = window.setTimeout(() => void load(true), 250);
    return () => clearTimeout(timer);
  }, [load, subagent.itemCount, subagent.activity, subagent.status, subagent.childId]);

  // Light fallback poll while running so disk-flushed text (e.g. Antigravity assistant turns) stays fresh.
  useEffect(() => {
    if (!running) return;
    const interval = window.setInterval(() => void load(true), 2000);
    return () => clearInterval(interval);
  }, [load, running]);

  useLayoutEffect(() => {
    pinned.current = true;
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [scrollSeq]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [transcript]);

  useEffect(() => {
    onContentChange?.();
  }, [transcript, onContentChange]);

  const status = statusMeta(subagent.status);
  const duration = formatSubagentDuration(subagent.startedAt, subagent.endedAt, now);
  const tokens = formatSubagentTokens(Math.max(subagent.tokens ?? 0, transcript?.tokens ?? 0) || undefined);
  const model = shortModel(subagent.model ?? transcript?.model ?? null);
  const items = transcript?.items ?? [];
  const hasUserPrompt = items.some(i => i.kind === 'user');

  return (
    <div
      ref={scroller}
      onScroll={e => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 56;
      }}
      className="min-h-0 flex-1 overflow-y-auto"
    >
      <div className="sticky top-0 z-10 border-b border-border bg-panel/95 backdrop-blur-sm">
        <div className={columnClass + ' flex flex-wrap items-center gap-2 py-2.5 text-xs'}>
          <button
            type="button"
            onClick={onBack}
            className="flex items-center gap-1 rounded-md border border-border bg-bg px-2.5 py-1 font-medium text-text hover:bg-raised"
          >
            <span aria-hidden>←</span>
            <span>main</span>
          </button>
          <span className="font-mono font-semibold text-text">{subagent.role}</span>
          <span className={'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ' + status.badge}>
            {running && <span className="size-1.5 animate-pulse rounded-full bg-current" />}
            {status.label}
          </span>
          <span className="ml-auto flex items-center gap-2 font-mono tabular-nums text-[11px] text-faint">
            {model && <span className="font-sans text-muted">{model}</span>}
            {duration && <span>{duration}</span>}
            {tokens && <span>↓ {tokens}</span>}
            <button
              type="button"
              disabled={loading}
              onClick={() => void load(false)}
              className="rounded px-1.5 py-0.5 font-sans text-accent hover:bg-raised disabled:opacity-50"
            >
              {loading ? 'Loading…' : 'Refresh'}
            </button>
          </span>
        </div>
      </div>

      <div className={columnClass + ' space-y-4 py-6'}>
        {!hasUserPrompt && subagent.description && (
          <div className="mx-3 rounded-xl border border-border bg-raised/60 px-4 py-3 text-xs">
            <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted">Task</div>
            <p className="whitespace-pre-wrap text-text">
              <HighlightTerms text={subagent.description} terms={terms} />
            </p>
          </div>
        )}

        {error && !items.length && (
          <p role="alert" className="mx-3 rounded-lg bg-error-soft px-3 py-2 text-xs text-error">
            {error}
          </p>
        )}

        {!error && !items.length && (
          <div role="status" className="flex items-center gap-2 px-3 text-xs text-muted">
            {running && <span className="size-2 animate-pulse rounded-full bg-accent" />}
            <span>
              {loading
                ? 'Loading subagent context…'
                : running
                  ? (subagent.activity || 'Subagent is running…')
                  : 'No recorded steps for this subagent.'}
            </span>
          </div>
        )}

        {items.length > 0 && (
          <ReplyImagesContext.Provider value={null}>
            <article className="space-y-3">
              {groupActivity(items).filter(i => i.kind !== 'user' || i.text.trim()).map(item =>
                item.kind === 'activity' ? (
                  <details key={item.id} className="group mx-3 text-xs text-muted">
                    <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md py-1 hover:text-text">
                      <Icon name="chevron" size={14} className="shrink-0 transition-transform group-open:rotate-90" />
                      <span className="shrink-0 font-medium">{activityLabel(item)}</span>
                      <span className="truncate font-mono text-faint">{item.tools.at(-1)?.summary.split('/').pop()}</span>
                    </summary>
                    <ol className="mt-1 ml-1.5 max-h-44 space-y-1.5 overflow-y-auto overscroll-contain border-l border-border py-1 pl-4">
                      {item.tools.map(tool => (
                        <li key={tool.id} className="flex gap-3 leading-5">
                          <span className="w-9 shrink-0 font-medium"><HighlightTerms text={tool.name} terms={terms} /></span>
                          <span className="min-w-0 font-mono break-all text-faint"><HighlightTerms text={tool.summary} terms={terms} /></span>
                        </li>
                      ))}
                    </ol>
                  </details>
                ) : item.kind === 'tool' ? (
                  <SubagentToolCard key={item.id} item={item} terms={terms} />
                ) : (
                  <Item key={item.id} item={item} terms={terms} target={false} />
                ),
              )}
            </article>
          </ReplyImagesContext.Provider>
        )}

        {running && items.length > 0 && (
          <div role="status" className="flex items-center gap-2 px-3 text-xs text-muted">
            <span className="size-2 animate-pulse rounded-full bg-accent" />
            <span className="truncate">{subagent.activity || 'Working…'}</span>
          </div>
        )}
      </div>
    </div>
  );
}
