import { useEffect, useRef, useState } from 'react';
import type { ChatAgent, ProjectReviewScope, ChatReviewerConfig, ChatReviewMode, ChatReviewSelection } from '@agentvan/shared';
import { agents, effortChoices, effortLabel, findModelChoice, useAgentModels } from '../chatModels.ts';
import { projectDisclosure, reviewDisclosure, reviewModeBadge } from '../chatReview.ts';
import { Icon } from './Icon.tsx';

const selectClass = 'mt-1 w-full rounded-lg border border-border bg-bg px-2 py-1.5 text-xs text-text focus:border-accent focus:outline-none disabled:opacity-50';

export function SecondOpinionControl({
  author, mode, selection, reviewers, disabled, onOpen, onSave, onReviewNow,
}: {
  author: ChatAgent;
  mode: ChatReviewMode;
  selection: ChatReviewSelection;
  reviewers: ChatReviewerConfig[];
  disabled?: boolean;
  onOpen: () => void;
  onReviewNow?: (scope: ProjectReviewScope, selection: ChatReviewSelection) => void;
  onSave: (mode: ChatReviewMode, selection: ChatReviewSelection) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pendingMode, setPendingMode] = useState<ChatReviewMode>();
  const [pending, setPending] = useState<ChatReviewSelection>();
  const [scope, setScope] = useState<NonNullable<ChatReviewSelection['scope']>>('auto');
  const [allowTree, setAllowTree] = useState(false);
  const [target, setTarget] = useState('');
  const [instructions, setInstructions] = useState('');
  const manual = scope === 'working-tree' || scope === 'branch' || scope === 'pr';
  const needsTarget = scope === 'branch' || scope === 'pr';
  const containerRef = useRef<HTMLDivElement>(null);
  const { reviewer, model, effort } = pending ?? selection;
  const nextMode = pendingMode ?? mode;
  const config = reviewers.find(r => r.reviewer === reviewer);
  const models = useAgentModels(reviewer, open && !!config?.available);
  const choices = models.filter(m => !m.legacy || m.value === model);
  const efforts = effortChoices(reviewer, models, model);
  const selectedModel = findModelChoice(choices, model);
  const active = mode !== 'off';

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={active ? [agents[selection.reviewer], selection.model, selection.effort].filter(Boolean).join(' · ') : 'Review this turn or a Git comparison'}
        onClick={() => {
          if (!open) onOpen();
          setScope(selection.scope ?? 'auto');
          setAllowTree(selection.allowWorkingTree === true);
          setInstructions(selection.instructions ?? '');
          setTarget('');
          setPendingMode(mode);
          setPending(selection);
          setOpen(!open);
        }}
        className={
          'flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs transition-colors disabled:opacity-50 ' +
          (active ? 'bg-accent/12 font-medium text-accent hover:bg-accent/20' : 'text-muted hover:bg-hover hover:text-text')
        }
      >
        <Icon name="shield" size={13} className="shrink-0" />
        <span>{reviewModeBadge(mode, agents[selection.reviewer])}</span>
        <Icon name="chevron" size={11} className="shrink-0 rotate-90" />
      </button>

      {open && (
        <div role="dialog" aria-label="Second opinion settings"
          className="absolute right-0 bottom-full z-30 mb-2 max-h-[min(70vh,40rem)] w-[22rem] max-w-[90vw] overflow-y-auto rounded-xl border border-border bg-panel p-3.5 text-xs shadow-lg">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-text">Second opinion · {agents[author]} → {agents[reviewer]}</span>
            <button type="button" aria-label="Close" onClick={() => setOpen(false)}
              className="rounded p-1 text-muted hover:bg-raised hover:text-text">
              <Icon name="close" size={13} />
            </button>
          </div>

          <label className="mt-2 block text-[11px] font-medium text-muted">
            Review scope
            <select value={scope} className={selectClass} onChange={e => {
              const next = e.target.value as typeof scope;
              setScope(next);
              setTarget(next === 'branch' ? 'main' : '');
              setAllowTree(false);
            }}>
              <option value="auto">Auto · Start with this turn</option>
              <option value="turn">This turn only</option>
              <optgroup label="Review now">
                <option value="working-tree">Working tree</option>
                <option value="branch">Current branch</option>
                <option value="pr">Pull request</option>
              </optgroup>
            </select>
          </label>
          {needsTarget && (
            <label className="mt-2 block text-[11px] text-muted">
              {scope === 'branch' ? 'Base branch' : 'GitHub pull request number'}
              <input className={selectClass} value={target} maxLength={180}
                placeholder={scope === 'branch' ? 'origin/main' : '123'}
                onChange={e => setTarget(e.target.value)} />
            </label>
          )}
          {manual && <p className="mt-2 text-[11px] text-muted">
            {onReviewNow ? 'Run once now. Chat review settings stay unchanged.' : 'Finish a chat turn to review this project.'}
          </p>}
          {!manual && <div className="mt-2.5 space-y-1">
            {([
              ['off', 'Off', 'Do not send patches for review.'],
              ['next-turn', 'Review next turn', 'Once, after your next local send.'],
              ['auto', 'Auto-review this chat', 'After each direct local send in this chat.'],
            ] as const).map(([value, title, desc]) => (
              <button key={value} type="button" aria-pressed={nextMode === value}
                onClick={() => setPendingMode(value)}
                className={'flex w-full flex-col rounded-lg border px-2.5 py-1.5 text-left transition-colors ' +
                  (nextMode === value ? 'border-accent bg-accent/10 text-text' : 'border-border bg-bg text-muted hover:bg-raised hover:text-text')}>
                <span className="font-medium text-text">{title}</span>
                <span className="mt-0.5 text-[11px] text-muted">{desc}</span>
              </button>
            ))}
          </div>}
          {scope === 'auto' && nextMode !== 'off' && (
            <label className="mt-2 flex items-start gap-2 text-[11px] leading-4 text-muted">
              <input type="checkbox" className="mt-0.5 shrink-0 accent-accent" checked={allowTree}
                onChange={e => setAllowTree(e.target.checked)} />
              Allow working tree review when this turn exceeds 20 files or 64 KiB. Includes other edits, non-ignored new files and related tracked source. May use multiple calls.
            </label>
          )}

          <label className="mt-3 block text-[11px] font-medium text-muted">
            Reviewer
            <select value={reviewer} className={selectClass} onChange={e => {
              const target = reviewers.find(r => r.reviewer === e.target.value);
              setAllowTree(false);
              if (target) setPending({ reviewer: target.reviewer, model: target.defaultModel });
            }}>
              {reviewers.map(r => (
                <option key={r.reviewer} value={r.reviewer} disabled={!r.available}>
                  {agents[r.reviewer]}{r.available ? '' : ' (unavailable)'}
                </option>
              ))}
            </select>
          </label>
          {!config?.available && (
            <p role="alert" className="mt-2 rounded-lg bg-error-soft px-2.5 py-2 text-error">
              {config?.unavailableReason ?? 'Reviewer unavailable.'}
            </p>
          )}
          <div className="mt-2 grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-2 text-[11px] font-medium text-muted">
            <label>
              Model
              <select value={selectedModel?.value ?? model} disabled={!config?.available} className={selectClass}
                onChange={e => setPending({ reviewer, model: e.target.value })}>
                {!config?.defaultModel && <option value="">CLI default</option>}
                {model && !selectedModel && <option value={model}>{model}</option>}
                {choices.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
              </select>
            </label>
            <label>
              Effort
              <select value={effort ?? ''} disabled={!config?.available || !efforts.length} className={selectClass}
                onChange={e => setPending({ reviewer, model, effort: e.target.value })}>
                <option value="">Default</option>
                {effort && !efforts.includes(effort) && <option value={effort}>{effortLabel(effort)}</option>}
                {efforts.map(value => <option key={value} value={value}>{effortLabel(value)}</option>)}
              </select>
            </label>
          </div>

          {!efforts.length && config?.available && (
            <p className="mt-1.5 text-[11px] text-muted">
              {!model && reviewer !== 'gemini' && choices.length
                ? 'Select a model to see its effort options.'
                : 'This selection uses the CLI’s default effort.'}
            </p>
          )}

          <label className="mt-2 block text-[11px] font-medium text-muted">
            Custom instructions (optional)
            <textarea className={selectClass} rows={2} maxLength={2000} value={instructions}
              placeholder="Focus on regressions and missing tests" onChange={e => setInstructions(e.target.value)} />
          </label>
          <div className="mt-3 rounded-lg border border-border bg-bg p-2.5 text-[11px] leading-4 text-muted">
            {manual ? projectDisclosure(reviewer, scope) : reviewDisclosure(reviewer)}
          </div>
          <div className="sticky -bottom-3.5 mt-2 flex items-center justify-end gap-2 bg-panel py-3">
            <button type="button" onClick={() => setOpen(false)}
              className="rounded-lg border border-border bg-bg px-2.5 py-1.5 font-medium text-muted hover:bg-raised hover:text-text">
              Cancel
            </button>
            <button type="button" disabled={disabled || ((manual || nextMode !== 'off') && !config?.available)
              || (manual && !onReviewNow) || (needsTarget && !target.trim())}
              onClick={() => {
                const choice = { reviewer, model, effort, instructions: instructions.trim() };
                if (manual) onReviewNow?.(scope, { ...choice, target: needsTarget ? target.trim() : undefined });
                else onSave(nextMode, { ...choice, scope, allowWorkingTree: nextMode !== 'off' && scope === 'auto' && allowTree });
                setOpen(false);
              }}
              className="rounded-lg bg-accent px-3 py-1.5 font-semibold text-accent-text hover:opacity-90 disabled:opacity-50">
              {manual ? 'Review now' : nextMode === 'off' ? 'Save' : nextMode === 'next-turn' ? 'Review next turn' : 'Save auto-review'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
