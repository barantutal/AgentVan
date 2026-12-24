import { type KeyboardEvent, type RefObject, useEffect, useRef } from 'react';
import type { ChatTaskClass, RankedChatRoute } from '../smartRouting.ts';
import type { SmartRoutingState } from '../useSmartRouting.ts';
import {
  TASK_CLASS_OPTIONS,
  buildSmartRoutingViewModel,
} from '../smartRoutingView.ts';
import { AgentLogo } from './AgentLogo.tsx';
import { Icon } from './Icon.tsx';

interface SmartRoutingPanelProps {
  id?: string;
  state: SmartRoutingState;
  applying?: boolean;
  applyError?: string;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  onOverrideTask: (task: ChatTaskClass) => void;
  onApply: (route: RankedChatRoute, revision: number) => void;
  onRefresh: () => void;
  onDismiss: () => void;
}

export function SmartRoutingPanel({
  id = 'smart-routing-panel',
  state,
  applying = false,
  applyError = '',
  triggerRef,
  onOverrideTask,
  onApply,
  onRefresh,
  onDismiss,
}: SmartRoutingPanelProps) {
  const panelRef = useRef<HTMLElement>(null);
  const previousStatus = useRef(state.status);
  const vm = buildSmartRoutingViewModel(state);

  // Move keyboard focus into the panel when results arrive only if the user stayed on the trigger button.
  useEffect(() => {
    const prev = previousStatus.current;
    previousStatus.current = state.status;
    if (
      (prev === 'idle' || prev === 'loading') &&
      state.status === 'ready' &&
      triggerRef?.current &&
      document.activeElement === triggerRef.current
    ) {
      panelRef.current?.focus();
    }
  }, [state.status, triggerRef]);

  if (!vm.visible) return null;

  const winner = state.result?.winner ?? null;

  function dismissWithFocus() {
    onDismiss();
    requestAnimationFrame(() => triggerRef?.current?.focus());
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      dismissWithFocus();
    }
  }

  const borderClass = vm.expired || applyError
    ? 'border-attention/50'
    : 'border-border';

  return (
    <section
      id={id}
      ref={panelRef}
      tabIndex={-1}
      role="region"
      aria-label="Agent suggestion"
      aria-busy={vm.loading || applying}
      onKeyDown={onKeyDown}
      className={`mb-2 rounded-xl border ${borderClass} bg-panel px-3.5 py-3 text-xs leading-snug text-text shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {vm.loading ? (
            <span aria-hidden className="size-2 shrink-0 animate-pulse rounded-full bg-accent" />
          ) : winner ? (
            <AgentLogo agent={winner.agent} size={16} />
          ) : (
            <Icon name="sessions" size={15} className="shrink-0 text-muted" />
          )}
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <h3 className="truncate text-[13px] font-semibold text-text">
              {vm.heading}
            </h3>
            {vm.keepsCurrentSelection && !vm.expired && (
              <span className="rounded-md bg-raised px-1.5 py-0.5 text-[10.5px] font-medium text-muted">
                Current choice
              </span>
            )}
            {vm.expired && (
              <span className="rounded-md bg-attention-soft px-1.5 py-0.5 text-[10.5px] font-medium text-attention">
                Expired
              </span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {!vm.loading && state.task && (
            <select
              aria-label="Task type"
              value={state.task}
              disabled={applying}
              onChange={e => onOverrideTask(e.target.value as ChatTaskClass)}
              className="rounded-md border border-border bg-bg px-2 py-1 text-[11px] text-muted hover:text-text focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-50"
            >
              {TASK_CLASS_OPTIONS.map(option => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            aria-label="Dismiss agent suggestion"
            onClick={dismissWithFocus}
            className="rounded-md p-1 text-faint hover:bg-hover hover:text-text focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      </div>

      {vm.loading ? (
        <p role="status" aria-live="polite" className="mt-1.5 text-muted">
          Checking installed models and provider usage windows. You can keep typing or send anytime.
        </p>
      ) : (
        <div className="mt-2 space-y-1.5">
          {vm.rationale && <p className="text-muted">{vm.rationale}</p>}

          {vm.alternativeText && (
            <p className="text-muted">
              <span className="font-semibold text-text">Alternative</span> · {vm.alternativeText}
            </p>
          )}

          {vm.exclusions.length > 0 && (
            <ul className="space-y-0.5 text-muted">
              {vm.exclusions.map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ul>
          )}

          {vm.retryHint && <p className="text-muted">{vm.retryHint}</p>}

          {vm.notice && (
            <p role="status" aria-live="polite" className="text-[11px] text-attention">
              {vm.notice}
            </p>
          )}

          {applyError && (
            <p role="alert" className="rounded-md bg-error-soft px-2.5 py-1.5 text-[11.5px] text-error">
              {applyError}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {vm.showApply && winner && (
              <button
                type="button"
                disabled={applying}
                onClick={() => onApply(winner, state.revision)}
                className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-50"
              >
                {applying ? 'Applying…' : 'Apply'}
              </button>
            )}

            <button
              type="button"
              disabled={applying}
              onClick={dismissWithFocus}
              className="rounded-lg border border-border bg-bg px-2.5 py-1.5 text-xs font-medium text-muted hover:bg-hover hover:text-text focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-50"
            >
              Keep current
            </button>

            <button
              type="button"
              disabled={applying}
              onClick={onRefresh}
              className={
                vm.showRefresh || applyError
                  ? 'rounded-lg border border-border bg-bg px-2.5 py-1.5 text-xs font-medium text-text hover:bg-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-50'
                  : 'ml-auto rounded-md px-2 py-1 text-xs text-muted hover:bg-hover hover:text-text focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-50'
              }
            >
              Refresh
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
