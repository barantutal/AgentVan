import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useId, useRef, useState } from 'react';
import { Icon } from './Icon.tsx';

// A trigger button with a menu shown in the top layer (popover API), so it also floats above modal dialogs.
// Escape and clicks outside close it; arrow keys move between items.

const ITEM_SELECTOR = '[data-menu-item]:not(:disabled)';
const GAP = 6;
const MARGIN = 8;

export function Dropdown({
  label,
  trigger,
  triggerRef: externalTrigger,
  triggerClassName,
  menuClassName = '',
  matchWidth = false,
  autoFocus = false,
  onOpenChange,
  children,
}: {
  /** Accessible name of the trigger and menu */
  label: string;
  trigger: ReactNode;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  triggerClassName: string;
  menuClassName?: string;
  /** The menu is at least as wide as the trigger */
  matchWidth?: boolean;
  autoFocus?: boolean;
  /** Called after the menu opens (and has taken focus) or closes */
  onOpenChange?: (open: boolean) => void;
  children: (close: () => void) => ReactNode;
}) {
  const id = useId();
  const ownTrigger = useRef<HTMLButtonElement>(null);
  const triggerRef = externalTrigger ?? ownTrigger;
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const close = () => menuRef.current?.hidePopover();
  const notify = useRef(onOpenChange);
  notify.current = onOpenChange;

  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const onToggle = (event: Event) => {
      const opened = (event as ToggleEvent).newState === 'open';
      setOpen(opened);
      if (!opened || !triggerRef.current) return notify.current?.(opened);
      // Placed below the trigger; flipped above when there is no room, and kept inside the window.
      const t = triggerRef.current.getBoundingClientRect();
      if (matchWidth) menu.style.minWidth = `${t.width}px`;
      const { offsetWidth: w, offsetHeight: h } = menu;
      const below = window.innerHeight - t.bottom - GAP - MARGIN;
      const top = h <= below || t.top < h + GAP + MARGIN ? t.bottom + GAP : t.top - GAP - h;
      const left = Math.max(MARGIN, Math.min(t.left, window.innerWidth - w - MARGIN));
      menu.style.top = `${Math.max(MARGIN, top)}px`;
      menu.style.left = `${left}px`;
      const items = [...menu.querySelectorAll<HTMLElement>(ITEM_SELECTOR)];
      (items.find((i) => i.getAttribute('aria-checked') === 'true') ?? items[0])?.focus();
      notify.current?.(true);
    };
    menu.addEventListener('toggle', onToggle);
    return () => menu.removeEventListener('toggle', onToggle);
  }, [matchWidth, triggerRef]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    if (event.target instanceof HTMLInputElement) return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>(ITEM_SELECTOR)];
    if (!items.length) return;
    event.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = event.key === 'ArrowDown' ? (at + 1) % items.length : (at - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        popoverTarget={id}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        data-autofocus={autoFocus || undefined}
        className={triggerClassName}
      >
        {trigger}
      </button>
      <div
        id={id}
        ref={menuRef}
        popover="auto"
        role="menu"
        aria-label={label}
        onKeyDown={onKeyDown}
        className={`fixed inset-auto m-0 max-h-[min(420px,calc(100vh-16px))] overflow-y-auto rounded-lg border border-border bg-panel p-1 text-text shadow-2xl dark:bg-raised ${menuClassName}`}
      >
        {children(close)}
      </div>
    </>
  );
}

/** A selectable menu row with an optional description and a right-aligned note. */
export function MenuOption({
  selected,
  label,
  hint,
  meta,
  icon,
  onSelect,
}: {
  selected?: boolean;
  label: ReactNode;
  hint?: ReactNode;
  meta?: ReactNode;
  icon?: ReactNode;
  onSelect(): void;
}) {
  return (
    <button
      type="button"
      role={selected === undefined ? 'menuitem' : 'menuitemradio'}
      aria-checked={selected}
      data-menu-item
      onClick={onSelect}
      className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
    >
      <span className="flex size-4 shrink-0 items-center justify-center pt-0.5 text-accent">
        {icon ?? (selected ? <Icon name="check" size={14} /> : null)}
      </span>
      <span className="min-w-0 flex-1">
        <span className={`block text-[13px] ${selected ? 'font-medium text-text' : 'text-text'}`}>{label}</span>
        {hint && <span className="mt-0.5 block text-[11.5px] leading-snug text-faint">{hint}</span>}
      </span>
      {meta && <span className="shrink-0 pt-0.5 text-[11.5px] tabular-nums text-faint">{meta}</span>}
    </button>
  );
}

export function MenuHeading({ children }: { children: ReactNode }) {
  return <div className="px-2 pt-1.5 pb-1 text-[10.5px] font-semibold uppercase tracking-wider text-faint">{children}</div>;
}

export function MenuSeparator() {
  return <div role="separator" className="my-1 h-px bg-border" />;
}
