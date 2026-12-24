import { CACHE_TTL_MINUTES, type ContextWeight, MODEL_CHOICES, continuationPrompt, contextWeight, type EpisodeContent, type SessionDTO } from '@agentvan/shared';
import { useEffect, useState } from 'react';
import { ApiError, api } from '../api.ts';
import { sessionTitle } from '../format.ts';
import { useStore } from '../store.ts';

// Resume warning: shows how many tokens resuming a heavy session will rewrite, and
// suggests starting a new session from its summary instead. Design: docs/07-resume-warning.md.

const count = (n: number) => n.toLocaleString('en-US');

export function idleLabel(minutes: number): string {
  const span = (n: number, unit: string) => `for ${n} ${unit}${n === 1 ? '' : 's'}`;
  if (minutes < 1) return 'for under a minute';
  if (minutes < 60) return span(Math.floor(minutes), 'minute');
  if (minutes < 60 * 48) return span(Math.floor(minutes / 60), 'hour');
  return span(Math.floor(minutes / (60 * 24)), 'day');
}

/** Context weight, recomputed every minute; the cache can expire while waiting. */
export function useContextWeight(session: SessionDTO | null): ContextWeight | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return session ? contextWeight(session, now) : null;
}

/**
 * Starts a new session from the session's summary. If there is no summary, it is stale,
 * or it wasn't written by the model chosen in settings (Opus by default), it first has
 * that model summarize (a model call), then opens the launcher prefilled with the summary.
 */
export function useFreshStart(session: SessionDTO, onSummary?: (content: EpisodeContent) => void) {
  const openLauncher = useStore((s) => s.openLauncher);
  const info = useStore((s) => s.episodes[session.id]);
  const [phase, setPhase] = useState<'idle' | 'checking' | 'summarizing'>('idle');
  const [error, setError] = useState<string | null>(null);
  /** Model asked to write the summary (null when using non-Claude provider default) */
  const [model, setModel] = useState<string | null>(null);
  const [beforeUpdatedAt, setBeforeUpdatedAt] = useState<string | null>(null);

  const open = (content: EpisodeContent) => {
    setPhase('idle');
    if (onSummary) return onSummary(content);
    openLauncher({
      cwd: session.cwd ?? undefined,
      prompt: continuationPrompt(content),
      note: `Continuing from the summary of "${sessionTitle(session)}"`,
    });
  };

  // Summarizing finishes in the background; status is tracked via the event stream.
  useEffect(() => {
    if (phase !== 'summarizing' || !info) return;
    if (info.state === 'failed') {
      setPhase('idle');
      setError(info.error ?? 'Could not summarize.');
      return;
    }
    if (info.state !== 'ready' || info.stale) return;
    let cancelled = false;
    api.episode(session.id).then(
      (response) => {
        if (cancelled) return;
        const episode = response.episode;
        const matchesRequested =
          !model ||
          episode?.model === model ||
          (episode?.updatedAt !== beforeUpdatedAt && Boolean(episode?.model?.includes(':')));
        // If the previous model's summary is still there, wait for the requested model's one.
        if (episode && (episode.state !== 'ready' || episode.stale || !matchesRequested)) return;
        if (episode?.content) open(episode.content);
        else {
          setPhase('idle');
          setError('Could not read the summary.');
        }
      },
      () => {
        if (!cancelled) {
          setPhase('idle');
          setError('Could not read the summary.');
        }
      },
    );
    return () => {
      cancelled = true;
    };
    // `open` is recreated on every render; only react to status changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, info?.state, info?.stale, info?.updatedAt, session.id, model, beforeUpdatedAt]);

  const start = async () => {
    if (phase !== 'idle') return;
    setError(null);
    setPhase('checking');
    try {
      const [current, settings] = await Promise.all([api.episode(session.id), api.settings()]);
      if (!current.enabled) {
        throw new Error(
          'Summarizing is off; install a supported coding agent CLI (claude, codex, gemini, or agy) or pick an installed CLI in Settings.',
        );
      }
      const useClaudeHandoff = settings.summaryProvider === 'auto' || settings.summaryProvider === 'claude-code';
      const requestedModel = useClaudeHandoff ? settings.handoffModel : null;
      setModel(requestedModel);
      const episode = current.episode;
      setBeforeUpdatedAt(episode?.updatedAt ?? null);
      if (episode?.content && episode.state === 'ready' && !episode.stale && (!requestedModel || episode.model === requestedModel)) {
        open(episode.content);
        return;
      }
      if (!current.eligible) throw new Error(current.reason ?? 'This session can\'t be summarized.');
      const requested = await api.summarize(
        session.id,
        requestedModel ? { model: requestedModel, effort: settings.handoffEffort } : undefined,
      );
      const ready = requested.episode;
      if (
        ready?.content &&
        ready.state === 'ready' &&
        !ready.stale &&
        (!requestedModel || ready.model === requestedModel)
      ) {
        open(ready.content);
      } else {
        setPhase('summarizing');
      }
    } catch (err) {
      setPhase('idle');
      setError(err instanceof ApiError || err instanceof Error ? err.message : 'Could not request a summary.');
    }
  };

  return { start, phase, error, model };
}

interface Props {
  session: SessionDTO;
  /** `resume`: in the launcher, before resuming. `terminal`: above an open terminal. `chat`: above an open chat. */
  variant: 'resume' | 'terminal' | 'chat';
  onDismiss?(): void;
  /** Overrides opening the terminal launcher when starting fresh from the summary (used in Chat). */
  onSummary?(content: EpisodeContent): void;
  /** Types or inserts the compact command; sending is left to the user. */
  onCompact?(command: string): void;
}

export function ContextNotice({ session, variant, onDismiss, onSummary, onCompact }: Props) {
  const weight = useContextWeight(session);
  const fresh = useFreshStart(session, onSummary);
  if (!weight || weight.level === 'none') return null;

  const warn = weight.level === 'warn';
  const isChat = variant === 'chat';
  const unit = isChat ? 'chat' : 'session';
  const size = `about ${count(Math.round(weight.tokens / 1000) * 1000)} tokens`;
  const next = variant === 'resume' ? 'If you resume, your first message' : 'Your next message';

  const message = weight.cacheExpired
    ? `This ${unit} carries ${size} of context and has been idle ${idleLabel(weight.idleMinutes)}; its cache has expired. ${next} will rewrite all of it.`
    : `This ${unit} carries ${size} of context, reread on every message. Its cache is still valid; after an hour idle, all of it gets rewritten.`;

  return (
    <div
      role={warn ? 'alert' : 'note'}
      className={`rounded-lg border px-3.5 py-2.5 text-xs leading-snug ${
        warn ? 'border-attention/60 bg-raised text-text' : 'border-border bg-raised text-muted'
      }`}
    >
      <p>{message}</p>
      <p className="mt-1 text-muted">
        Start a new {unit} from the summary and work picks up from its open items without carrying this context.
        {onCompact && (
          <>
            {' '}
            If you're mid-task and want to stay in this {unit}, <code>/compact</code> keeps more detail; it rewrites the
            whole context once, then every later message reads a smaller one.
          </>
        )}
      </p>
      {fresh.error && <p className="mt-1 text-error">{fresh.error}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void fresh.start()}
          disabled={fresh.phase !== 'idle'}
          className="rounded-md border border-border bg-panel px-2.5 py-1 text-xs font-medium text-text hover:bg-hover disabled:opacity-60"
        >
          {fresh.phase === 'summarizing'
            ? 'Summarizing…'
            : fresh.phase === 'checking'
              ? 'Checking summary…'
              : isChat
                ? 'New chat from summary'
                : 'New session from summary'}
        </button>
        {onCompact && (
          <button
            type="button"
            onClick={() => onCompact(COMPACT_COMMAND)}
            title={
              isChat
                ? 'Fills the command into the message box; you can edit it before sending.'
                : 'Types the command into the terminal prompt; you can edit it before pressing Enter.'
            }
            className="rounded-md px-2 py-1 text-xs text-muted hover:bg-hover hover:text-text"
          >
            {isChat ? 'Insert' : 'Type'} <code>/compact</code>
          </button>
        )}
        {onDismiss && (
          <button type="button" onClick={onDismiss} className="rounded-md px-2 py-1 text-xs text-muted hover:bg-hover hover:text-text">
            Hide
          </button>
        )}
        {fresh.phase === 'summarizing' && (
          <span className="text-faint">
            Summarizing the {unit}
            {fresh.model ? ` with ${MODEL_CHOICES.find((m) => m.value === fresh.model)?.label ?? fresh.model}` : ''}; this makes a
            model call.
          </span>
        )}
      </div>
    </div>
  );
}

/** Compact command typed into the terminal; the focus instruction says what the summary should keep. */
export const COMPACT_COMMAND = '/compact Keep open tasks, decisions made and changed files.';

interface CompactProps {
  weight: ContextWeight;
  variant?: 'terminal' | 'chat';
  /** Types or inserts the command; sending is left to the user. */
  onCompact(command: string): void;
  onDismiss(): void;
}

/**
 * Compact suggestion: shown above the terminal or chat when the turn is over, the cache is valid and the context is large.
 * Once the cache expires, the resume warning takes its place. Design: docs/07-resume-warning.md, section 5.
 */
export function CompactNotice({ weight, variant = 'terminal', onCompact, onDismiss }: CompactProps) {
  if (weight.compact === 'none') return null;
  const isChat = variant === 'chat';
  const unit = isChat ? 'chat' : 'session';
  const size = `about ${count(Math.round(weight.tokens / 1000) * 1000)} tokens`;
  const closing = weight.compact === 'closing';
  const message = closing
    ? `This ${unit} carries ${size} of context and its cache expires in about ${weight.cacheMinutesLeft} ${weight.cacheMinutesLeft === 1 ? 'minute' : 'minutes'}. Compacting is cheap now; after expiry, the whole context gets rewritten.`
    : `This ${unit} carries ${size} of context and the turn is over; a good moment to compact. Compacting is cheap while the cache is valid, and every later call reads a smaller context.`;

  return (
    <div
      role="note"
      className={`rounded-lg border px-3.5 py-2.5 text-xs leading-snug ${
        closing ? 'border-attention/60 bg-raised text-text' : 'border-border bg-raised text-muted'
      }`}
    >
      <p>{message}</p>
      <p className="mt-1 text-muted">
        If you're mid-task, wait; compacting drops details. If the next task is unrelated, start a new {unit} instead.
        {!closing && ` The cache expires after ${CACHE_TTL_MINUTES} minutes idle.`}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => onCompact(COMPACT_COMMAND)}
          title={
            isChat
              ? 'Fills the command into the message box; you can edit it before sending.'
              : 'Types the command into the terminal prompt; you can edit it before pressing Enter.'
          }
          className="rounded-md border border-border bg-panel px-2.5 py-1 text-xs font-medium text-text hover:bg-hover"
        >
          {isChat ? 'Insert' : 'Type'} <code>/compact</code>
        </button>
        <button type="button" onClick={onDismiss} className="rounded-md px-2 py-1 text-xs text-muted hover:bg-hover hover:text-text">
          Hide
        </button>
        <span className="text-faint">{isChat ? 'The command is added to the message box, not sent.' : 'The command is typed, not sent.'}</span>
      </div>
    </div>
  );
}
