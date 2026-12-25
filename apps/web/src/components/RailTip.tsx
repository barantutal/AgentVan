import { type FocusEvent, type PointerEvent, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface Tip {
  text: string;
  top: number;
  left: number;
}

/** Gap between a rail button and its label, enough to clear the rail's edge. */
const GAP = 14;

/**
 * Labels for the icon rail, shown as soon as the pointer or keyboard focus reaches a `data-tip` element.
 * Native `title` tooltips open too slowly to teach what an icon means, and the rail scrolls, so a bubble
 * positioned inside it would be clipped. The label only repeats what `aria-label` already says.
 */
export function useRailTips() {
  const [tip, setTip] = useState<Tip | null>(null);
  /** The element under the pointer, kept after a click so its label stays hidden until the pointer leaves. */
  const current = useRef<Element | null>(null);

  const show = (target: EventTarget) => {
    const el = target instanceof Element ? target.closest<HTMLElement>('[data-tip]') : null;
    if (el === current.current) return;
    current.current = el;
    // An open popover already explains its trigger. View buttons also carry aria-expanded, for the sidebar.
    const popoverOpen = el?.hasAttribute('aria-haspopup') && el.getAttribute('aria-expanded') === 'true';
    if (!el?.dataset.tip || popoverOpen) {
      setTip(null);
      return;
    }
    const rect = el.getBoundingClientRect();
    setTip({ text: el.dataset.tip, top: rect.top + rect.height / 2, left: rect.right + GAP });
  };

  const clear = () => {
    current.current = null;
    setTip(null);
  };

  const handlers = {
    onPointerOver: (e: PointerEvent) => {
      // A touch has no hover to end, so its label would stay on screen.
      if (e.pointerType !== 'touch') show(e.target);
    },
    onPointerLeave: clear,
    onPointerDown: () => setTip(null),
    onFocus: (e: FocusEvent) => {
      if (e.target.matches(':focus-visible')) show(e.target);
    },
    onBlur: clear,
    onScroll: clear,
  };

  const element = tip
    ? createPortal(
        <div
          aria-hidden
          style={{ top: tip.top, left: tip.left }}
          className="pointer-events-none fixed z-50 -translate-y-1/2 whitespace-nowrap rounded-[7px] border border-white/15 bg-ink px-2.5 py-1 text-xs font-medium text-white shadow-xl"
        >
          {tip.text}
        </div>,
        document.body,
      )
    : null;

  return { handlers, element };
}
