import {
  validateHandoffDraft,
  type HandoffDestination,
  type HandoffMode,
  type HandoffPackage,
} from '@agentvan/shared';
import { useState } from 'react';
import {
  shortenDraftForDestination,
  type GeneratedDraftPayload,
  type HandoffDraftView,
} from '../handoffDraft.ts';
import { handoffCoverageSummary, handoffProvenanceLabel } from '../smartHandoff.ts';
import { Markdown } from './Markdown.tsx';

export interface HandoffDraftEditorProps {
  /** Label for the raw textarea (accessible name). */
  label: string;
  text: string;
  generatedText?: string;
  destination: HandoffDestination;
  mode?: HandoffMode;
  onModeChange?: (mode: HandoffMode) => void;
  onChange: (next: string) => void;
  pkg?: HandoffPackage | null;
  pending?: GeneratedDraftPayload | null;
  onAcceptPending?: () => void;
  onDismissPending?: () => void;
  onResetToGenerated?: () => void;
  onRefresh?: () => void;
  /** Optional explicit AI summary action. */
  canSummarize?: boolean;
  summarizing?: boolean;
  onSummarize?: () => void;
  /** Additional characters combined at send time (e.g. user composer text in Sessions -> Chat). */
  extraChars?: number;
  maxCharsOverride?: number;
  readOnly?: boolean;
  disabled?: boolean;
  rows?: number;
  placeholder?: string;
  /** Initial view ('edit' by default so keyboard users can immediately inspect/edit). */
  defaultView?: HandoffDraftView;
  /** Compact spacing for narrow panels like the Chat right drawer. */
  compact?: boolean;
  /** Show destination-fit helper button when draft exceeds destination limit. */
  allowShortenToFit?: boolean;
  /** Optional extra class on the textarea. */
  textareaClassName?: string;
}

export function HandoffDraftEditor({
  label,
  text,
  generatedText,
  destination,
  mode,
  onModeChange,
  onChange,
  pkg,
  pending,
  onAcceptPending,
  onDismissPending,
  onResetToGenerated,
  onRefresh,
  canSummarize = false,
  summarizing = false,
  onSummarize,
  extraChars = 0,
  maxCharsOverride,
  readOnly = false,
  disabled = false,
  rows = 9,
  placeholder,
  defaultView = 'edit',
  compact = false,
  allowShortenToFit = false,
  textareaClassName,
}: HandoffDraftEditorProps) {
  const [view, setView] = useState<HandoffDraftView>(defaultView);
  const edited = generatedText !== undefined && text !== generatedText;
  const validation = validateHandoffDraft(text, destination, { extraChars, maxCharsOverride });
  const provenance = pkg ? handoffProvenanceLabel(pkg) : null;
  const coverage = handoffCoverageSummary(pkg);
  const partialWarning =
    pkg?.summaryPartial || pkg?.coverage?.sourceCoverage === 'partial' || pkg?.coverage?.sourceCoverage === 'unknown'
      ? pkg.coverage?.partialReason ?? 'Partial source history — review carefully before sending.'
      : null;

  const canShorten =
    allowShortenToFit && !readOnly && !disabled && !validation.valid && text.trim().length > 0 && destination !== 'machine';

  const tabButton = (active: boolean) =>
    `rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
      active ? 'bg-hover text-text' : 'text-muted hover:bg-raised hover:text-text'
    }`;

  return (
    <div className="space-y-2">
      {/* Toolbar: Mode selector (Smart / Detailed), View toggle (Preview / Edit), AI Summary & Refresh */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-1.5">
          {mode && onModeChange && (
            <div role="group" aria-label="Handoff detail level" className="inline-flex rounded-md border border-border bg-bg p-0.5">
              <button
                type="button"
                aria-pressed={mode === 'smart'}
                disabled={disabled || readOnly}
                onClick={() => onModeChange('smart')}
                className={tabButton(mode === 'smart')}
              >
                Smart
              </button>
              <button
                type="button"
                aria-pressed={mode === 'detailed'}
                disabled={disabled || readOnly}
                onClick={() => onModeChange('detailed')}
                className={tabButton(mode === 'detailed')}
              >
                Detailed
              </button>
            </div>
          )}

          <div role="tablist" aria-label="Draft view" className="inline-flex rounded-md border border-border bg-bg p-0.5">
            <button
              type="button"
              role="tab"
              aria-selected={view === 'preview'}
              onClick={() => setView('preview')}
              className={tabButton(view === 'preview')}
            >
              Preview
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'edit'}
              onClick={() => setView('edit')}
              className={tabButton(view === 'edit')}
            >
              Edit
            </button>
          </div>

          {edited && (
            <span className="inline-flex items-center gap-1 rounded bg-attention/15 px-1.5 py-0.5 text-[10.5px] font-medium text-attention">
              Edited
              {onResetToGenerated && !readOnly && !disabled && (
                <button
                  type="button"
                  onClick={onResetToGenerated}
                  className="ml-1 underline hover:opacity-80"
                >
                  Reset
                </button>
              )}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onRefresh && (
            <button
              type="button"
              disabled={disabled || readOnly || summarizing}
              onClick={onRefresh}
              className="text-muted hover:text-text hover:underline disabled:opacity-50"
            >
              Refresh
            </button>
          )}
          {canSummarize && onSummarize && (
            <button
              type="button"
              disabled={disabled || readOnly || summarizing}
              onClick={onSummarize}
              className="font-medium text-accent hover:underline disabled:opacity-50"
            >
              {summarizing ? 'Summarizing…' : pkg?.aiSummarized ? 'Refresh AI summary' : 'Generate AI summary'}
            </button>
          )}
        </div>
      </div>

      {/* Metadata strip: provenance, coverage, destination capacity */}
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] text-muted">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          {provenance && <span className="font-medium text-text">{provenance}</span>}
          {coverage && <span>{coverage}</span>}
          {pkg?.aiSummarized && pkg.summaryProvider && (
            <span className="text-faint">via {pkg.summaryProvider}</span>
          )}
        </div>
        <span
          className={`tabular-nums ${!validation.valid && text.trim() ? 'font-medium text-error' : 'text-faint'}`}
        >
          {validation.chars.toLocaleString()} / {validation.maxChars.toLocaleString()} chars
          {validation.shellBytes !== undefined && validation.maxShellBytes !== undefined && (
            <> · {validation.shellBytes.toLocaleString()} / {validation.maxShellBytes.toLocaleString()} B</>
          )}
        </span>
      </div>

      {/* Partial history / stale summary notice */}
      {partialWarning && (
        <p role="status" className="rounded-md border border-attention/40 bg-attention/10 px-2.5 py-1.5 text-[11px] text-attention">
          {partialWarning}
        </p>
      )}

      {/* Unsaved-edit protection banner when a newer generated draft arrives */}
      {pending && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-accent/40 bg-accent/10 px-2.5 py-2 text-[11.5px] text-text"
        >
          <span>A newer generated draft is ready. Your manual edits were preserved.</span>
          <div className="flex items-center gap-2">
            {onAcceptPending && (
              <button
                type="button"
                disabled={disabled || readOnly}
                onClick={onAcceptPending}
                className="rounded bg-accent px-2 py-0.5 text-[11px] font-medium text-accent-text hover:opacity-90 disabled:opacity-50"
              >
                Replace my edits
              </button>
            )}
            {onDismissPending && (
              <button
                type="button"
                onClick={onDismissPending}
                className="rounded border border-border bg-panel px-2 py-0.5 text-[11px] text-muted hover:text-text"
              >
                Keep my edits
              </button>
            )}
          </div>
        </div>
      )}

      {/* Single-draft Preview / Edit surface */}
      {view === 'preview' ? (
        <div
          role="region"
          aria-label={`${label} preview`}
          tabIndex={0}
          className={`overflow-auto rounded-lg border border-border bg-bg p-3 text-[13px] leading-relaxed text-text ${
            compact ? 'max-h-72 min-h-32' : 'max-h-[45vh] min-h-36'
          }`}
        >
          {text.trim() ? (
            <Markdown text={text} />
          ) : (
            <p className="text-xs text-faint">{placeholder || 'Nothing to preview yet.'}</p>
          )}
        </div>
      ) : (
        <textarea
          aria-label={label}
          value={text}
          readOnly={readOnly || summarizing}
          disabled={disabled}
          rows={rows}
          placeholder={placeholder}
          onChange={e => onChange(e.target.value)}
          className={
            textareaClassName ??
            `w-full resize-y rounded-lg border border-border bg-bg p-3 text-[13px] leading-relaxed text-text placeholder:text-faint focus:border-accent/60 focus:outline-none ${
              compact ? 'min-h-36' : 'max-h-[45vh] min-h-36'
            }`
          }
        />
      )}

      {/* Destination-aware validation error & optional shorter-draft review action */}
      {!validation.valid && text.trim().length > 0 && validation.error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-error/40 bg-error/10 px-2.5 py-1.5 text-[11.5px] text-error">
          <span>{validation.error}</span>
          {canShorten && (
            <button
              type="button"
              onClick={() => onChange(shortenDraftForDestination(text, destination, mode ?? 'smart'))}
              className="shrink-0 rounded border border-error/50 bg-panel px-2 py-0.5 text-[11px] font-medium text-text hover:bg-raised"
            >
              Shorten to fit {destination}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
