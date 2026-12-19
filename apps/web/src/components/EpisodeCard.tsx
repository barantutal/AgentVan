import type { EpisodeResponse, SessionDTO } from '@agentvan/shared';
import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { relativeTime } from '../format.ts';
import { useStore } from '../store.ts';

function List({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-faint">{title}</h3>
      <ul className="flex list-disc flex-col gap-1 pl-4 text-[13px] leading-snug marker:text-faint">
        {items.map((item, i) => (
          <li key={i} className="break-words">
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
}

const button = 'shrink-0 rounded-md border border-border px-2.5 py-1 text-xs text-muted hover:bg-raised hover:text-text disabled:opacity-50';

/**
 * A session's summary. Summaries are written automatically; one can also be requested here.
 * Live status (queued, running) comes from the event stream; content is fetched on demand.
 */
export function EpisodeCard({ session }: { session: SessionDTO }) {
  const info = useStore((s) => s.episodes[session.id]);
  const [data, setData] = useState<EpisodeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(true);

  // Refetch the content when summarizing finishes or another session is selected.
  const version = `${info?.state ?? ''}:${info?.updatedAt ?? ''}`;
  useEffect(() => {
    let cancelled = false;
    api.episode(session.id).then(
      (response) => {
        if (!cancelled) setData(response);
      },
      () => {
        if (!cancelled) setData(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [session.id, version]);

  useEffect(() => setError(null), [session.id]);

  if (!data || !data.enabled) return null;

  const episode = data.episode;
  const state = info?.state ?? episode?.state ?? null;
  const busy = state === 'queued' || state === 'running';
  const content = episode?.content ?? null;

  const summarize = () => {
    setError(null);
    api.summarize(session.id).then(setData, (err: unknown) => {
      setError(err instanceof Error ? err.message : 'Could not request a summary.');
    });
  };

  // No summary yet
  if (!content) {
    if (!data.eligible && !busy) return null;
    return (
      <div className="flex items-center gap-3 rounded-lg border border-border bg-panel px-3.5 py-2 text-xs text-muted">
        <span className="min-w-0 flex-1">
          {state === 'running'
            ? 'Summarizing session…'
            : state === 'queued'
              ? 'Summary queued…'
              : state === 'failed'
                ? `Could not summarize: ${episode?.error ?? 'unknown error'}`
                : 'This session has no summary.'}
        </span>
        {error && <span className="text-error">{error}</span>}
        <button type="button" onClick={summarize} disabled={busy} className={button}>
          {state === 'failed' ? 'Retry' : 'Summarize'}
        </button>
      </div>
    );
  }

  const stale = info?.stale ?? episode?.stale ?? false;

  return (
    <div className="rounded-lg border border-border bg-panel">
      <div className="flex items-center gap-2 px-3.5 py-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-baseline gap-2 text-left"
        >
          <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wide text-accent">Summary</span>
          <span className="truncate text-[13px] font-medium">{content.title}</span>
          <span className="shrink-0 text-xs text-faint">{relativeTime(episode?.updatedAt ?? null)}</span>
        </button>
        <span className="shrink-0 text-xs text-muted">
          {state === 'running'
            ? 'updating…'
            : state === 'queued'
              ? 'queued…'
              : state === 'failed'
                ? 'update failed'
                : stale
                  ? 'new messages since'
                  : ''}
        </span>
        {(stale || state === 'failed') && (
          <button type="button" onClick={summarize} disabled={busy} className={button}>
            Update
          </button>
        )}
      </div>

      {open && (
        <div className="flex flex-col gap-3 border-t border-border px-3.5 py-3">
          {content.goal && <p className="text-[13px] leading-snug">{content.goal}</p>}
          <List title="Done" items={content.done} />
          <List title="Decisions" items={content.decisions} />
          <List title="Open items" items={content.open} />
          {content.files.length > 0 && (
            <div>
              <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-faint">Files</h3>
              <p className="break-all font-mono text-[11.5px] leading-relaxed text-muted">{content.files.join('  ·  ')}</p>
            </div>
          )}
          {(error || state === 'failed') && (
            <p className="text-xs text-error">{error ?? `Last update failed: ${episode?.error ?? ''}`}</p>
          )}
          <p className="break-all border-t border-border pt-2 text-[11px] text-faint">
            Automatic summary; may contain errors.
            {episode?.maskedSecrets ? ` ${episode.maskedSecrets} ${episode.maskedSecrets === 1 ? 'secret' : 'secrets'} masked.` : ''}
            {episode?.path ? ` File: ${episode.path}` : ''}
          </p>
        </div>
      )}
    </div>
  );
}
