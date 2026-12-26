import { useEffect, useRef, useState } from 'react';
import { MODEL_CHOICES, type AgentModelChoice, type ChatReviewMode } from '@agentvan/shared';
import { REVIEW_DISCLOSURE, reviewModeBadge } from '../chatReview.ts';
import { Icon } from './Icon.tsx';

export function SecondOpinionControl({
  mode,
  model,
  available,
  unavailableReason,
  claudeModels,
  disabled,
  onOpen,
  onSelectMode,
  onSelectModel,
}: {
  mode: ChatReviewMode;
  model: string;
  available: boolean;
  unavailableReason?: string;
  claudeModels?: readonly AgentModelChoice[];
  disabled?: boolean;
  onOpen?: () => void;
  onSelectMode: (mode: ChatReviewMode) => void;
  onSelectModel: (model: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pendingMode, setPendingMode] = useState<'next-turn' | 'auto' | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
        setPendingMode(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        setPendingMode(null);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const choices = (claudeModels?.length ? claudeModels : MODEL_CHOICES).filter(m => !('legacy' in m && m.legacy));
  const activeModelLabel = choices.find(c => c.value === model)?.label ?? (model || 'Sonnet');

  function choose(next: ChatReviewMode) {
    if (next === 'off') {
      setPendingMode(null);
      onSelectMode('off');
      setOpen(false);
      return;
    }
    if (!available) return;
    // Show disclosure before enabling either review mode when currently off.
    if (mode === 'off') {
      setPendingMode(next);
      return;
    }
    setPendingMode(null);
    onSelectMode(next);
    setOpen(false);
  }

  function confirmEnable() {
    if (!pendingMode) return;
    const target = pendingMode;
    setPendingMode(null);
    onSelectMode(target);
    setOpen(false);
  }

  const active = mode !== 'off';

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="Ask Claude Code for an independent second opinion on applied Codex patches"
        onClick={() => {
          const next = !open;
          setOpen(next);
          setPendingMode(null);
          if (next) onOpen?.();
        }}
        className={
          'flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs transition-colors disabled:opacity-50 ' +
          (active
            ? 'bg-accent/12 font-medium text-accent hover:bg-accent/20'
            : 'text-muted hover:bg-hover hover:text-text')
        }
      >
        <Icon name="shield" size={13} className="shrink-0" />
        <span>{reviewModeBadge(mode, active ? activeModelLabel : undefined)}</span>
        <Icon name="chevron" size={11} className="shrink-0 rotate-90" />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Second opinion settings"
          className="absolute right-0 bottom-full z-30 mb-2 w-80 rounded-xl border border-border bg-panel p-3.5 text-xs shadow-lg"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-text">Second opinion · Claude Code</span>
            <button
              type="button"
              aria-label="Close"
              onClick={() => {
                setOpen(false);
                setPendingMode(null);
              }}
              className="rounded p-1 text-muted hover:bg-raised hover:text-text"
            >
              <Icon name="close" size={13} />
            </button>
          </div>

          {!available && (
            <p role="alert" className="mt-2 rounded-lg bg-error-soft px-2.5 py-2 text-error">
              {unavailableReason || 'Claude Code is unavailable. Install and sign in to enable reviews.'}
            </p>
          )}

          <div className="mt-2.5 space-y-1">
            {([
              { id: 'off', title: 'Off', desc: 'Do not send patches for second-opinion review.' },
              { id: 'next-turn', title: 'Review next turn', desc: 'Review applied Codex patches once for your next local send.' },
              { id: 'auto', title: 'Auto-review this chat', desc: 'Review applied Codex patches after each direct local send in this chat.' },
            ] as const).map(option => {
              const selected = (pendingMode ?? mode) === option.id;
              const optionDisabled = option.id !== 'off' && !available;
              return (
                <button
                  key={option.id}
                  type="button"
                  disabled={optionDisabled}
                  onClick={() => choose(option.id)}
                  className={
                    'flex w-full flex-col rounded-lg border px-2.5 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 ' +
                    (selected
                      ? 'border-accent bg-accent/10 text-text'
                      : 'border-border bg-bg text-muted hover:bg-raised hover:text-text')
                  }
                >
                  <span className="font-medium text-text">{option.title}</span>
                  <span className="mt-0.5 text-[11px] text-muted">{option.desc}</span>
                </button>
              );
            })}
          </div>

          <div className="mt-3">
            <label className="block text-[11px] font-medium text-muted" htmlFor="second-opinion-model">
              Claude reviewer model
            </label>
            <select
              id="second-opinion-model"
              value={model}
              disabled={!available}
              onChange={e => onSelectModel(e.target.value)}
              className="mt-1 w-full rounded-lg border border-border bg-bg px-2.5 py-1.5 text-xs text-text focus:border-accent focus:outline-none disabled:opacity-50"
            >
              {choices.map(c => (
                <option key={c.value} value={c.value}>{c.label}</option>
              ))}
            </select>
          </div>

          <div className="mt-3 rounded-lg border border-border bg-bg p-2.5 text-[11px] leading-4 text-muted">
            {REVIEW_DISCLOSURE}
          </div>

          {pendingMode && (
            <div className="mt-3 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingMode(null)}
                className="rounded-lg border border-border bg-bg px-2.5 py-1.5 text-xs font-medium text-muted hover:bg-raised hover:text-text"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={confirmEnable}
                className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90"
              >
                {pendingMode === 'next-turn' ? 'Enable for next turn' : 'Enable auto-review'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
