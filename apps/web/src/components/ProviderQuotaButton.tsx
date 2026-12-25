import { type KeyboardEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  formatCheckedTime,
  formatQuotaStatusText,
  formatRemainingPct,
  formatResetTime,
  formatWindowDuration,
  type ProviderQuotaSlotView,
  type QuotaTone,
} from '../providerQuota.ts';
import { useProviderQuota } from '../useProviderQuota.ts';
import { Icon } from './Icon.tsx';
import { ProviderQuotaRing } from './ProviderQuotaRing.tsx';

const MARGIN = 8;
const GAP = 10;

const TONE_VALUE_TEXT: Record<QuotaTone, string> = {
  available: 'text-done',
  low: 'text-attention',
  critical: 'text-error',
  unavailable: 'text-muted',
};

const TONE_DOT: Record<QuotaTone, string> = {
  available: 'bg-done',
  low: 'bg-attention',
  critical: 'bg-error',
  unavailable: 'bg-faint',
};

function ArcCallout({
  slot,
  align = 'center',
}: {
  slot: ProviderQuotaSlotView;
  align?: 'center' | 'left' | 'right';
}) {
  const alignClass = align === 'left' ? 'text-left' : align === 'right' ? 'text-right' : 'text-center';
  return (
    <div className={`min-w-0 ${alignClass}`}>
      <div className="truncate text-[12.5px] font-semibold text-text">{slot.label}</div>
      <div className={`text-[15px] font-semibold tabular-nums leading-tight ${TONE_VALUE_TEXT[slot.tone]}`}>
        {slot.percentText ?? slot.statusText}
      </div>
      {slot.limiting && slot.limiting.remainingPct === 0 && (
        <div className="text-[11px] font-medium text-error">Limit reached</div>
      )}
    </div>
  );
}

export function ProviderQuotaButton() {
  const { snapshot, onPopoverOpen, refresh } = useProviderQuota();
  const popoverId = useId();
  const titleId = useId();
  const subtitleId = useId();
  const allLimitsId = useId();

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const refreshRef = useRef<HTMLButtonElement>(null);
  const openedByKeyboard = useRef(false);
  const closeRestoresFocus = useRef(false);

  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [clockTick, setClockTick] = useState(() => Date.now());

  const onPopoverOpenRef = useRef(onPopoverOpen);
  onPopoverOpenRef.current = onPopoverOpen;

  const positionPopover = useCallback(() => {
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover) return;
    const rect = trigger.getBoundingClientRect();
    const width = popover.offsetWidth || 376;
    const height = popover.offsetHeight || 380;

    const preferredLeft = rect.right + GAP;
    const left = Math.max(MARGIN, Math.min(preferredLeft, window.innerWidth - width - MARGIN));
    const preferredTop = rect.bottom - height;
    const top = Math.max(MARGIN, Math.min(preferredTop, window.innerHeight - height - MARGIN));

    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
  }, []);

  useEffect(() => {
    const popover = popoverRef.current;
    if (!popover) return;

    const onToggle = (event: Event) => {
      const nextOpen = (event as ToggleEvent).newState === 'open';
      setOpen(nextOpen);
      if (nextOpen) {
        setClockTick(Date.now());
        positionPopover();
        onPopoverOpenRef.current();
        if (openedByKeyboard.current) {
          openedByKeyboard.current = false;
          refreshRef.current?.focus();
        }
      } else {
        if (closeRestoresFocus.current) {
          closeRestoresFocus.current = false;
          triggerRef.current?.focus();
        }
      }
    };

    popover.addEventListener('toggle', onToggle);
    return () => popover.removeEventListener('toggle', onToggle);
  }, [positionPopover]);

  useEffect(() => {
    if (!open) return;
    positionPopover();
    const onResize = () => positionPopover();
    window.addEventListener('resize', onResize);
    const timer = window.setInterval(() => setClockTick(Date.now()), 30_000);
    return () => {
      window.removeEventListener('resize', onResize);
      window.clearInterval(timer);
    };
  }, [open, showAll, snapshot, positionPopover]);

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      openedByKeyboard.current = true;
    }
  };

  const onPopoverKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      closeRestoresFocus.current = true;
    }
  };

  const [codexSlot, antigravitySlot, claudeSlot] = snapshot.slots;
  const now = Math.max(clockTick, snapshot.sharedCheckedAt ?? 0);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        popoverTarget={popoverId}
        aria-expanded={open}
        aria-controls={popoverId}
        aria-haspopup="dialog"
        aria-label={snapshot.ariaLabel}
        data-tip={snapshot.summaryText}
        onKeyDown={onTriggerKeyDown}
        onClick={(e) => {
          openedByKeyboard.current = e.detail === 0;
        }}
        className={`relative flex size-10 shrink-0 items-center justify-center rounded-[10px] text-muted transition-colors hover:bg-raised hover:text-text ${
          open ? 'bg-raised text-text' : ''
        }`}
      >
        <ProviderQuotaRing slots={snapshot.slots} size={22} />
      </button>

      <div
        id={popoverId}
        ref={popoverRef}
        popover="auto"
        role="dialog"
        aria-labelledby={titleId}
        aria-describedby={subtitleId}
        onKeyDown={onPopoverKeyDown}
        className="@container fixed inset-auto m-0 max-h-[calc(100vh-16px)] w-[min(388px,calc(100vw-72px))] overflow-y-auto rounded-[14px] border border-border bg-panel p-4 text-text shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id={titleId} className="text-[15px] font-semibold leading-tight text-text">
              Provider limits
            </h2>
            <p id={subtitleId} className="mt-0.5 text-[12px] text-muted">
              This computer · Lowest remaining limit
            </p>
          </div>
          <button
            ref={refreshRef}
            type="button"
            disabled={!snapshot.connected || snapshot.anyLoading}
            onClick={refresh}
            className="shrink-0 rounded-lg border border-border bg-raised px-2.5 py-1.5 text-[12px] font-medium text-text transition-colors hover:bg-hover disabled:opacity-50"
          >
            {snapshot.anyLoading ? 'Checking…' : 'Refresh'}
          </button>
        </div>

        {/* Enlarged ring with matching positions; stacks into position-labelled rows on narrow screens. */}
        <div className="mt-4 hidden @[320px]:block">
          <div className="flex justify-center">
            <ArcCallout slot={codexSlot} />
          </div>
          <div className="mt-2 grid grid-cols-[1fr_auto_1fr] items-center gap-2">
            <div className="self-end pb-1">
              <ArcCallout slot={claudeSlot} align="right" />
            </div>
            <ProviderQuotaRing slots={snapshot.slots} size={116} />
            <div className="self-end pb-1">
              <ArcCallout slot={antigravitySlot} align="left" />
            </div>
          </div>
        </div>

        <div className="mt-4 flex flex-col items-center gap-3 @[320px]:hidden">
          <ProviderQuotaRing slots={snapshot.slots} size={96} />
          <div className="w-full space-y-1.5">
            {snapshot.slots.map((slot) => (
              <div key={slot.agent} className="flex items-center justify-between gap-2 text-[12px]">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span aria-hidden className={`size-2 shrink-0 rounded-full ${TONE_DOT[slot.tone]}`} />
                  <span className="text-faint">{slot.position}</span>
                  <span className="truncate font-medium text-text">{slot.label}</span>
                </span>
                <span className={`shrink-0 font-semibold tabular-nums ${TONE_VALUE_TEXT[slot.tone]}`}>
                  {slot.percentText ?? slot.statusText}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* Limiting window, reset and error/staleness notes per provider */}
        <div className="mt-4 divide-y divide-border border-t border-border">
          {snapshot.slots.map((slot) => (
            <div key={slot.agent} className="py-2.5 text-[12px]">
              <div className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 truncate text-muted">
                  <span className="font-medium text-text">{slot.label}</span>
                  {' · '}
                  {slot.detailText}
                </span>
                <span className="shrink-0 tabular-nums text-muted">
                  {slot.resetText ?? slot.statusText}
                </span>
              </div>
              {slot.partial && (
                <p className="mt-0.5 text-[11px] text-attention">
                  Some reported groups could not be read.
                </p>
              )}
              {slot.error && slot.limiting && (
                <p className="mt-0.5 text-[11px] text-attention">
                  Last refresh failed; showing earlier reading
                  {slot.fetchedAt !== null ? ` (${formatCheckedTime(slot.fetchedAt, now).toLowerCase()})` : ''}.
                </p>
              )}
              {snapshot.sharedCheckedAt === null && slot.fetchedAt !== null && !slot.error && (
                <p className="mt-0.5 text-[11px] text-faint">
                  {formatCheckedTime(slot.fetchedAt, now)}
                </p>
              )}
            </div>
          ))}
        </div>

        {/* Footer: shared check timestamp and expandable All limits breakdown */}
        <div className="mt-1 flex items-center justify-between gap-2 border-t border-border pt-2.5 text-[12px]">
          <span className="text-faint">
            {snapshot.sharedCheckedAt !== null
              ? formatCheckedTime(snapshot.sharedCheckedAt, now)
              : snapshot.connected
                ? 'Checked per provider'
                : 'Daemon offline'}
          </span>
          <button
            type="button"
            aria-expanded={showAll}
            aria-controls={allLimitsId}
            onClick={() => setShowAll((prev) => !prev)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium text-accent hover:bg-raised"
          >
            <span>All limits</span>
            <Icon name="chevron" size={12} className={`transition-transform ${showAll ? 'rotate-90' : ''}`} />
          </button>
        </div>

        {showAll && (
          <div id={allLimitsId} className="mt-2.5 space-y-2.5 border-t border-border pt-2.5 text-[12px]">
            {snapshot.slots.map((slot) => (
              <div key={slot.agent} className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-medium text-text">
                    <span aria-hidden className={`size-2 rounded-full ${TONE_DOT[slot.tone]}`} />
                    {slot.label}
                    <span className="font-normal text-faint">({slot.position})</span>
                  </span>
                  <span className="text-[11px] text-faint">
                    {slot.fetchedAt !== null ? formatCheckedTime(slot.fetchedAt, now) : slot.statusText}
                  </span>
                </div>
                {slot.limits.length > 0 ? (
                  <ul className="space-y-1 pl-3.5">
                    {slot.limits.map((limit, idx) => (
                      <li key={`${limit.group ?? ''}-${limit.minutes}-${idx}`} className="flex items-baseline justify-between gap-2 text-[11.5px]">
                        <span className="min-w-0 truncate text-muted">
                          {limit.group ? `${limit.group} · ` : ''}
                          {formatWindowDuration(limit.minutes)}
                        </span>
                        <span className="shrink-0 tabular-nums text-text">
                          {formatRemainingPct(limit.remainingPct)}
                          <span className="text-faint">
                            {' · '}
                            {formatQuotaStatusText(limit.remainingPct)}
                            {' · '}
                            {formatResetTime(limit.resetsAt, now)}
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="pl-3.5 text-[11.5px] text-faint">{slot.detailText}</p>
                )}
              </div>
            ))}
          </div>
        )}

        <p className="mt-2.5 text-[11px] leading-snug text-faint">
          Checking runs local provider CLIs, which may contact their services.
        </p>
      </div>
    </>
  );
}
