import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import {
  clampMatchIndex,
  findQueryToTerms,
  findStepShortcut,
  isFindShortcut,
  selectionToFindQuery,
  stepMatchIndex,
} from '../conversationFind.ts';
import { IS_MAC } from '../format.ts';
import { useStore } from '../store.ts';
import { Icon } from './Icon.tsx';

function revealElement(el: HTMLElement) {
  let node: HTMLElement | null = el.parentElement;
  while (node) {
    if (node instanceof HTMLDetailsElement && !node.open) {
      node.open = true;
    }
    node = node.parentElement;
  }
}

function focusAndSelect(input: HTMLInputElement | null) {
  if (!input) return;
  input.focus();
  input.select();
}

export interface ConversationFindOptions {
  /** Whether ⌘F / Ctrl+F is enabled for the current view. */
  enabled: boolean;
  /** Container wrapping the scrollable conversation content with `mark[data-find-match]` elements. */
  containerRef: RefObject<HTMLElement | null>;
  /** Changes when switching to a different chat or session, resetting the find bar. */
  resetKey: string;
  /** Optional fallback query to pre-fill when opening (e.g. from global search). */
  initialQuery?: string;
  /** Values whose changes can add/remove rendered matches (turns, items, subagent view, etc.). */
  contentDeps: readonly unknown[];
  /** Invoked before scrolling to a match so the caller can disable stick-to-bottom auto-scroll. */
  onBeforeScroll?: () => void;
  /** Invoked when the find bar is closed. */
  onClose?: () => void;
}

export interface ConversationFindController {
  open: boolean;
  query: string;
  terms: string[];
  total: number;
  activeIndex: number;
  inputRef: RefObject<HTMLInputElement | null>;
  openBar: (seed?: string) => void;
  closeBar: () => void;
  setQuery: (value: string) => void;
  next: () => void;
  prev: () => void;
}

export function useConversationFind({
  enabled,
  containerRef,
  resetKey,
  initialQuery,
  contentDeps,
  onBeforeScroll,
  onClose,
}: ConversationFindOptions): ConversationFindController {
  const [open, setOpen] = useState(false);
  const [query, setQueryState] = useState('');
  const [total, setTotal] = useState(0);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [navSeq, setNavSeq] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const pendingNav = useRef<'none' | 'query' | 'step'>('none');
  const openRef = useRef(open);
  openRef.current = open;
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  const totalRef = useRef(total);
  totalRef.current = total;
  const initialQueryRef = useRef(initialQuery);
  initialQueryRef.current = initialQuery;
  const onBeforeScrollRef = useRef(onBeforeScroll);
  onBeforeScrollRef.current = onBeforeScroll;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Reset when switching to a different conversation/session or when disabled.
  useEffect(() => {
    setOpen(false);
    setQueryState('');
    setTotal(0);
    setActiveIndex(-1);
    pendingNav.current = 'none';
  }, [resetKey, enabled]);

  const terms = useMemo(() => (open ? findQueryToTerms(query) : []), [open, query]);

  const setQuery = useCallback((value: string) => {
    pendingNav.current = 'query';
    setQueryState(value);
    setNavSeq((n) => n + 1);
  }, []);

  const step = useCallback((delta: 1 | -1) => {
    const count = totalRef.current;
    if (count <= 0) return;
    pendingNav.current = 'step';
    setActiveIndex((current) => stepMatchIndex(current, count, delta));
    setNavSeq((n) => n + 1);
  }, []);

  const next = useCallback(() => step(1), [step]);
  const prev = useCallback(() => step(-1), [step]);

  const openBar = useCallback((seed?: string) => {
    if (!enabled) return;
    if (openRef.current) {
      if (seed !== undefined && seed !== '') {
        pendingNav.current = 'query';
        setQueryState(seed);
        setNavSeq((n) => n + 1);
      }
      requestAnimationFrame(() => focusAndSelect(inputRef.current));
      return;
    }

    let nextQuery = seed ?? '';
    if (!nextQuery) {
      const sel = window.getSelection();
      const container = containerRef.current;
      if (sel && sel.rangeCount > 0 && container && container.contains(sel.anchorNode)) {
        nextQuery = selectionToFindQuery(sel.toString());
      }
    }
    if (!nextQuery && initialQueryRef.current) {
      nextQuery = initialQueryRef.current;
    }

    setOpen(true);
    if (nextQuery) {
      pendingNav.current = 'query';
      setQueryState(nextQuery);
      setNavSeq((n) => n + 1);
    }
    requestAnimationFrame(() => focusAndSelect(inputRef.current));
  }, [enabled, containerRef]);

  const closeBar = useCallback(() => {
    if (!openRef.current) return;
    setOpen(false);
    setQueryState('');
    setTotal(0);
    setActiveIndex(-1);
    pendingNav.current = 'none';
    onCloseRef.current?.();
  }, []);

  // Global keyboard handling for ⌘F / Ctrl+F, ⌘G / ⌘⇧G, and Escape while open.
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const state = useStore.getState();
      if (
        state.globalSearch ||
        state.launcher ||
        state.settingsTab ||
        state.shortcutsOpen ||
        document.querySelector('dialog[open]') ||
        document.querySelector('[data-reply-image-lightbox]')
      ) {
        return;
      }

      if (isFindShortcut(e, IS_MAC)) {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        openBar();
        return;
      }

      if (!openRef.current) return;

      const delta = findStepShortcut(e, IS_MAC);
      if (delta) {
        e.preventDefault();
        e.stopPropagation();
        step(delta);
        return;
      }

      if (e.key === 'Escape') {
        const target = e.target as HTMLElement | null;
        if (target && target !== inputRef.current && target.getAttribute('aria-controls')) return;
        e.preventDefault();
        e.stopPropagation();
        closeBar();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [enabled, openBar, closeBar, step]);

  // Scan rendered `<mark data-find-match>` nodes, apply active marker, and scroll on explicit navigation.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const marks = Array.from(container.querySelectorAll<HTMLElement>('mark[data-find-match]'));
    for (const mark of marks) {
      if (mark.dataset.findActive) delete mark.dataset.findActive;
    }

    if (!open || terms.length === 0 || marks.length === 0) {
      pendingNav.current = 'none';
      if (totalRef.current !== 0) setTotal(0);
      if (activeIndexRef.current !== -1) setActiveIndex(-1);
      return;
    }

    const nav = pendingNav.current;
    pendingNav.current = 'none';

    let nextIndex: number;
    if (nav === 'query') {
      const box = container.getBoundingClientRect();
      const visible = marks.findIndex((mark) => {
        const rect = mark.getBoundingClientRect();
        return rect.height > 0 && rect.bottom > box.top && rect.top < box.bottom;
      });
      nextIndex = visible >= 0 ? visible : 0;
    } else {
      nextIndex = clampMatchIndex(activeIndexRef.current, marks.length);
    }

    const activeMark = marks[nextIndex];
    if (activeMark) {
      activeMark.dataset.findActive = 'true';
      if (nav === 'query' || nav === 'step') {
        onBeforeScrollRef.current?.();
        revealElement(activeMark);
        activeMark.scrollIntoView({ block: 'center', behavior: 'auto' });
      }
    }

    if (totalRef.current !== marks.length) setTotal(marks.length);
    if (activeIndexRef.current !== nextIndex) setActiveIndex(nextIndex);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, terms, activeIndex, navSeq, containerRef, ...contentDeps]);

  return {
    open,
    query,
    terms,
    total,
    activeIndex,
    inputRef,
    openBar,
    closeBar,
    setQuery,
    next,
    prev,
  };
}

export function FindBar({
  find,
  label = 'Find in chat',
  placeholder = 'Find in chat…',
}: {
  find: ConversationFindController;
  label?: string;
  placeholder?: string;
}) {
  if (!find.open) return null;
  const hasQuery = find.query.trim().length > 0;

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) find.prev();
      else find.next();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      find.closeBar();
    }
  };

  return (
    <div
      role="search"
      aria-label={label}
      className="flex shrink-0 items-center gap-1.5 border-b border-border bg-raised/90 px-4 py-1.5 text-xs"
    >
      <div className="relative flex min-w-0 max-w-md flex-1 items-center">
        <Icon name="search" size={14} className="pointer-events-none absolute left-2.5 text-faint" />
        <input
          ref={find.inputRef}
          type="text"
          value={find.query}
          onChange={(e) => find.setQuery(e.target.value)}
          onKeyDown={onInputKeyDown}
          placeholder={placeholder}
          aria-label={label}
          spellCheck={false}
          className="w-full rounded-md border border-border bg-bg py-1 pl-8 pr-20 text-xs text-text placeholder:text-faint focus:border-accent focus:outline-none"
        />
        {hasQuery && (
          <span
            aria-live="polite"
            className={`pointer-events-none absolute right-2.5 tabular-nums text-[11px] ${
              find.total === 0 ? 'text-error' : 'text-muted'
            }`}
          >
            {find.total === 0 ? 'No matches' : `${find.activeIndex + 1} / ${find.total}`}
          </span>
        )}
      </div>
      <button
        type="button"
        onClick={find.prev}
        disabled={find.total === 0}
        aria-label="Previous match"
        title={`Previous match (${IS_MAC ? '⇧↵ or ⌘⇧G' : 'Shift+Enter or Ctrl+Shift+G'})`}
        className="flex size-7 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-text disabled:opacity-40 disabled:hover:bg-transparent"
      >
        <Icon name="chevron" size={14} className="-rotate-90" />
      </button>
      <button
        type="button"
        onClick={find.next}
        disabled={find.total === 0}
        aria-label="Next match"
        title={`Next match (${IS_MAC ? '↵ or ⌘G' : 'Enter or Ctrl+G'})`}
        className="flex size-7 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-text disabled:opacity-40 disabled:hover:bg-transparent"
      >
        <Icon name="chevron" size={14} className="rotate-90" />
      </button>
      <button
        type="button"
        onClick={find.closeBar}
        aria-label="Close find bar"
        title="Close (Esc)"
        className="flex size-7 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-text"
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}
