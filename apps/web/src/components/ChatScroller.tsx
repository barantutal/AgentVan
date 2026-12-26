import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { chatScrollTarget, chatThumbSize, followsLatest } from '../chatScroll.ts';
import { Icon } from './Icon.tsx';

interface Props {
  scroller: RefObject<HTMLDivElement | null>;
  pinned: RefObject<boolean>;
  children: ReactNode;
}

export function ChatScroller({ scroller, pinned, children }: Props) {
  const id = useId();
  const content = useRef<HTMLDivElement>(null);
  const range = useRef<HTMLInputElement>(null);
  const [{ top, max }, setPosition] = useState({ top: 0, max: 0 });

  function sync(el: HTMLDivElement, scrolled: boolean) {
    const max = el.scrollHeight - el.clientHeight;
    const top = Math.max(0, Math.min(max, el.scrollTop));
    if (scrolled) pinned.current = followsLatest(top, max);
    setPosition({ top, max });
  }

  useLayoutEffect(() => {
    const el = scroller.current!;
    const slider = range.current!;
    const observer = new ResizeObserver(() => {
      slider.style.setProperty('--thumb-size', chatThumbSize(slider.clientHeight, el.clientHeight, el.scrollHeight) + 'px');
      sync(el, false);
    });
    observer.observe(el);
    observer.observe(content.current!);
    return () => observer.disconnect();
  }, [scroller, pinned]);

  function seek(top: number) {
    const el = scroller.current!;
    el.scrollTop = top;
    sync(el, true);
  }

  const button = 'grid size-6 place-items-center rounded-md text-muted hover:bg-hover hover:text-accent disabled:pointer-events-none disabled:opacity-35';
  return (
    <div className="flex min-h-0 flex-1">
      <div id={id} ref={scroller} className="chat-scroll-viewport min-w-0 flex-1 overflow-y-auto"
        onScroll={e => sync(e.currentTarget, true)}>
        <div ref={content}>{children}</div>
      </div>
      <div className={'flex w-6 shrink-0 flex-col items-center gap-1 py-1' + (max ? '' : ' invisible')}
        onWheel={e => {
          if (e.ctrlKey) return;
          const el = scroller.current!;
          const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
          el.scrollTop += e.deltaY * unit;
        }}>
        <button disabled={top <= 0} type="button" title="Jump to top" aria-label="Jump to top" aria-controls={id}
          className={button} onClick={() => seek(0)}>
          <Icon name="chevron" size={18} className="-rotate-90" />
        </button>
        <input ref={range} type="range" min="0" max={max} step="any" value={top} aria-label="Chat scroll position"
          aria-valuetext={Math.round(max ? 100 * top / max : 0) + '%'}
          aria-orientation="vertical" aria-controls={id} title="Click or drag to scroll through the chat"
          className="chat-scroll-range min-h-0 w-full flex-1"
          onChange={e => seek(e.currentTarget.valueAsNumber)}
          onKeyDown={e => {
            const el = scroller.current!;
            const top = chatScrollTarget(e.key, el.scrollTop, el.clientHeight, el.scrollHeight - el.clientHeight);
            if (top === undefined) return;
            e.preventDefault();
            seek(top);
          }} />
        <button disabled={max - top < 1} type="button" title="Jump to latest" aria-label="Jump to latest" aria-controls={id}
          className={button} onClick={() => seek(scroller.current!.scrollHeight)}>
          <Icon name="chevron" size={18} className="rotate-90" />
        </button>
      </div>
    </div>
  );
}
