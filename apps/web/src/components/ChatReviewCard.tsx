import { useState } from 'react';
import type { ChatReviewFinding, ChatReviewRecord, ChatReviewSeverity } from '@agentvan/shared';
import {
  findingLocation,
  REVIEW_CLEAN_LABEL,
  REVIEW_SCOPE_NOTE,
  reviewHeaderSummary,
  scopeName,
  severityLabel,
} from '../chatReview.ts';
import { formatCost } from '../format.ts';
import { ChatDiff } from './ChatDiff.tsx';
import { Icon } from './Icon.tsx';

const severityStyle: Record<ChatReviewSeverity, string> = {
  high: 'bg-error-soft text-error',
  medium: 'bg-attention-soft text-attention',
  low: 'bg-raised text-muted',
};

function formatDuration(ms?: number): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function ChatReviewCard({
  review,
  isOlderTurn,
  busy,
  onCancel,
  onReviewTree,
  onDismiss,
  onAddToDraft,
}: {
  review: ChatReviewRecord;
  isOlderTurn: boolean;
  busy?: boolean;
  onReviewTree?: (review: ChatReviewRecord) => void;
  onCancel: (review: ChatReviewRecord) => void;
  onDismiss: (review: ChatReviewRecord, findingId: string, dismissed: boolean) => void;
  onAddToDraft: (findings: ChatReviewFinding[]) => void;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showDismissed, setShowDismissed] = useState(false);

  const activeFindings = review.findings.filter(f => !f.dismissed);
  const dismissedFindings = review.findings.filter(f => f.dismissed);
  const duration = formatDuration(review.durationMs);
  const cost = typeof review.costUsd === 'number' && review.costUsd > 0 ? formatCost(review.costUsd) : undefined;

  const isRunning = review.status === 'queued' || review.status === 'running';

  return (
    <section
      aria-label="Second opinion review"
      data-review-id={review.id}
      data-review-status={review.status}
      className="mx-3 rounded-xl border border-border bg-bg p-3.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {isRunning && <span className="size-2 shrink-0 animate-pulse rounded-full bg-accent" />}
          <span className="font-semibold text-text">{reviewHeaderSummary(review)}</span>
          <span className="break-all text-muted">{scopeName(review)}</span>
          {review.model && <span className="rounded bg-raised px-1.5 py-0.5 font-mono text-[10.5px] text-muted">{review.model}</span>}
          {review.effort && <span className="text-muted">{review.effort} effort</span>}
          {duration && <span className="text-faint tabular-nums">{duration}</span>}
          {cost && <span className="text-faint tabular-nums">{cost}</span>}
          {isOlderTurn && (
            <span className="rounded bg-raised px-1.5 py-0.5 text-[10.5px] text-faint">Earlier turn</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!isOlderTurn && review.status === 'skipped' && (!review.scope || review.scope === 'turn') &&
            (review.reasonCode === 'limit_files' || review.reasonCode === 'limit_bytes') && onReviewTree && (
            <button type="button" disabled={busy} onClick={() => onReviewTree(review)}
              className="rounded-md border border-border bg-panel px-2.5 py-1.5 font-medium text-accent hover:bg-raised disabled:opacity-50">
              Review working tree
            </button>
          )}
          {isRunning && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onCancel(review)}
              className="rounded-md border border-border bg-panel px-2.5 py-1 text-xs font-medium text-muted hover:bg-raised hover:text-text disabled:opacity-50"
            >
              Cancel
            </button>
          )}
          {review.status === 'completed' && activeFindings.length > 1 && (
            <button
              type="button"
              onClick={() => onAddToDraft(activeFindings)}
              className="rounded-md border border-border bg-panel px-2.5 py-1 text-xs font-medium text-text hover:bg-raised"
            >
              Add all to draft
            </button>
          )}
        </div>
      </div>

      {review.status === 'completed' && review.findings.length === 0 && (
        <p className="mt-2 text-[13px] text-done">{REVIEW_CLEAN_LABEL}</p>
      )}

      {(review.status === 'failed' || review.status === 'skipped' || review.status === 'cancelled') && (
        <p className={'mt-2 ' + (review.status === 'failed' ? 'text-error' : 'text-muted')}>
          {review.reason || (review.status === 'cancelled' ? 'Review cancelled.' : 'Review did not run.')}
        </p>
      )}

      {review.status === 'completed' && activeFindings.length > 0 && (
        <div className="mt-3 space-y-3">
          {activeFindings.map(finding => {
            const open = !!expanded[finding.id];
            const canShowPatch = Boolean(finding.excerpt) && !finding.excerptExpired;
            return (
              <div key={finding.id} className="rounded-lg border border-border bg-panel p-3 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={'rounded px-1.5 py-0.5 text-[10.5px] font-semibold ' + severityStyle[finding.severity]}>
                    {severityLabel(finding.severity)}
                  </span>
                  <span className="font-semibold text-[13px] text-text">{finding.title}</span>
                </div>
                <p className="font-mono text-[11px] text-muted">{findingLocation(finding)}</p>
                <p className="text-[13px] leading-5 text-text">{finding.impact}</p>
                <p className="text-[12.5px] leading-5 text-muted">{finding.suggestion}</p>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={!canShowPatch}
                    title={canShowPatch ? 'Show the reviewed patch excerpt' : 'Patch snapshot expired after 15 minutes'}
                    onClick={() => setExpanded(prev => ({ ...prev, [finding.id]: !prev[finding.id] }))}
                    className="rounded-md border border-border bg-bg px-2.5 py-1 text-xs font-medium text-text hover:bg-raised disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {open ? 'Hide patch' : 'Show patch'}
                  </button>
                  <button
                    type="button"
                    onClick={() => onAddToDraft([finding])}
                    className="rounded-md border border-border bg-bg px-2.5 py-1 text-xs font-medium text-accent hover:bg-raised"
                  >
                    Add to draft
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onDismiss(review, finding.id, true)}
                    className="rounded-md px-2 py-1 text-xs text-muted hover:bg-raised hover:text-text disabled:opacity-50"
                  >
                    Dismiss
                  </button>
                  {!canShowPatch && (
                    <span className="text-[11px] text-faint">Patch snapshot expired</span>
                  )}
                </div>
                {open && finding.excerpt && (
                  <div className="mt-2 overflow-x-auto rounded-lg border border-border bg-bg py-1">
                    <ChatDiff text={finding.excerpt} highlightLine={finding.highlightLine} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {review.status === 'completed' && dismissedFindings.length > 0 && (
        <div className="mt-2.5">
          <button
            type="button"
            onClick={() => setShowDismissed(v => !v)}
            className="flex items-center gap-1 text-[11px] text-faint hover:text-muted"
          >
            <Icon name="chevron" size={11} className={showDismissed ? 'rotate-90' : ''} />
            <span>{dismissedFindings.length} dismissed {dismissedFindings.length === 1 ? 'finding' : 'findings'}</span>
          </button>
          {showDismissed && (
            <div className="mt-2 space-y-2">
              {dismissedFindings.map(finding => (
                <div key={finding.id} className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-panel/60 px-3 py-2 text-muted">
                  <div className="min-w-0">
                    <span className="font-medium text-text/80">{severityLabel(finding.severity)} · {finding.title}</span>
                    <span className="ml-2 font-mono text-[11px] text-faint">{findingLocation(finding)}</span>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onDismiss(review, finding.id, false)}
                    className="shrink-0 text-xs text-accent hover:underline disabled:opacity-50"
                  >
                    Restore
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <p className="mt-2.5 text-[11px] text-faint">
        {review.scope === 'working-tree' ? 'Includes uncommitted changes and non-ignored new files at capture time.'
          : review.scope === 'branch' ? 'Committed branch changes only.'
          : review.scope === 'pr' ? 'GitHub pull request diff only.' : REVIEW_SCOPE_NOTE}
      </p>
    </section>
  );
}
