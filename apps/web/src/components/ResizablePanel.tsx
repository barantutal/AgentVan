import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';

export function ResizablePanel({ side, label, open = true, className, children, storageKey: key }: {
  side: 'left' | 'right';
  label: string;
  open?: boolean;
  storageKey?: string;
  className: string;
  children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const left = side === 'left';
  const defaultWidth = left ? 300 : 420;
  const storageKey = key ?? (left ? 'agentvan.sidebarWidth' : 'agentvan.terminalPanelWidth');
  const [preferred, setPreferred] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(storageKey));
      if (Number.isFinite(saved) && saved > 0) return saved;
    } catch { /* Storage is optional. */ }
    return defaultWidth;
  });
  const [available, setAvailable] = useState(window.innerWidth);
  useLayoutEffect(() => {
    const parent = panel.current?.parentElement;
    if (!parent) return;
    const measure = () => setAvailable(parent.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);

  const max = left
    ? Math.max(240, Math.min(640, available < 700 ? available - 64 : available - 520))
    : available < 460 ? available : available - Math.min(360, Math.floor(available / 2));
  const min = Math.min(max, left ? 240 : 220);
  const clamp = (value: number) => Math.max(min, Math.min(max, Math.round(value)));
  const width = clamp(preferred);
  const direction = left ? 1 : -1;
  const save = (value: number) => {
    try { localStorage.setItem(storageKey, String(value)); } catch { /* Storage is optional. */ }
  };

  return (
    <aside ref={panel} aria-label={label} className={open ? `relative flex min-w-0 shrink-0 flex-col ${className}` : 'hidden'} style={{ width }}>
      {children}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={`Resize ${label}`}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={width}
        aria-valuetext={`${width} pixels`}
        tabIndex={0}
        className={`absolute inset-y-0 z-10 w-2 cursor-col-resize touch-none select-none hover:bg-accent/30 focus-visible:bg-accent/30 active:bg-accent/40 ${left ? '-right-1' : '-left-1'}`}
        onPointerDown={(e) => {
          if (!e.isPrimary || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, width };
        }}
        onPointerMove={(e) => {
          if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
          setPreferred(clamp(drag.current.width + direction * (e.clientX - drag.current.x)));
        }}
        onLostPointerCapture={() => {
          if (drag.current) save(width);
          drag.current = null;
        }}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.preventDefault();
          const next = clamp(width + direction * (e.key === 'ArrowLeft' ? -16 : 16));
          setPreferred(next);
          save(next);
        }}
      />
    </aside>
  );
}
