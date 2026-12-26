import type { ReplyImageRef } from '@agentvan/shared';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  clampPan,
  computeFitScale,
  isDeliberateBackdropClick,
  pinchScale,
  stepZoom,
  touchDistance,
  type Point,
  type ViewportSize,
} from '../lightboxLogic.ts';
import { formatImageBytes, formatImageFormat, imageAccessibleLabel } from '../replyImages.ts';
import type { ReplyImageAdapter } from './ReplyImageCard.tsx';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"]), input:not([disabled])';

export interface ReplyImageLightboxProps {
  images: ReplyImageRef[];
  initialIndex: number;
  imageUrl: ReplyImageAdapter['imageUrl'];
  loadImageSrc?: ReplyImageAdapter['loadImageSrc'];
  downloadImage?: ReplyImageAdapter['downloadImage'];
  onClose: () => void;
}

export function ReplyImageLightbox({
  images,
  initialIndex,
  imageUrl,
  loadImageSrc,
  downloadImage,
  onClose,
}: ReplyImageLightboxProps) {
  const titleId = useId();
  const [index, setIndex] = useState(() => Math.max(0, Math.min(initialIndex, images.length - 1)));
  const current = images[index] ?? images[0];

  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  const [stageSize, setStageSize] = useState<ViewportSize>(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1024,
    height: typeof window !== 'undefined' ? Math.max(200, window.innerHeight - 64) : 700,
  }));
  const [naturalSize, setNaturalSize] = useState<ViewportSize>(() => ({
    width: current?.width ?? 0,
    height: current?.height ?? 0,
  }));
  const [mode, setMode] = useState<'fit' | 'custom'>('fit');
  const [customScale, setCustomScale] = useState(1);
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);

  const [src, setSrc] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);

  const dragStartRef = useRef<{ pointerId: number; start: Point; origin: Point } | null>(null);
  const backdropDownRef = useRef<{ onBackdrop: boolean; point: Point } | null>(null);
  const pinchRef = useRef<{ startDist: number; startScale: number } | null>(null);
  const touchPanRef = useRef<{ start: Point; origin: Point; single: boolean } | null>(null);

  const fitScale = useMemo(() => computeFitScale(stageSize, naturalSize), [stageSize, naturalSize]);
  const activeScale = mode === 'fit' ? fitScale : customScale;
  const isZoomed =
    naturalSize.width * activeScale > stageSize.width + 1 ||
    naturalSize.height * activeScale > stageSize.height + 1 ||
    (mode === 'custom' && activeScale > fitScale + 0.01);

  const resetView = useCallback(() => {
    setMode('fit');
    setCustomScale(1);
    setPan({ x: 0, y: 0 });
    setDragging(false);
    dragStartRef.current = null;
    pinchRef.current = null;
    touchPanRef.current = null;
  }, []);

  const goTo = useCallback(
    (nextIndex: number) => {
      const bounded = Math.max(0, Math.min(nextIndex, images.length - 1));
      if (bounded === index) return;
      setIndex(bounded);
      resetView();
    },
    [images.length, index, resetView],
  );

  const goPrev = useCallback(() => goTo(index - 1), [goTo, index]);
  const goNext = useCallback(() => goTo(index + 1), [goTo, index]);

  const zoomTo = useCallback(
    (nextScale: number) => {
      setMode('custom');
      setCustomScale(nextScale);
      setPan((prev) => clampPan(prev, stageSize, naturalSize, nextScale));
    },
    [stageSize, naturalSize],
  );

  const zoomIn = useCallback(() => zoomTo(stepZoom(activeScale, 'in')), [activeScale, zoomTo]);
  const zoomOut = useCallback(() => zoomTo(stepZoom(activeScale, 'out')), [activeScale, zoomTo]);
  const zoomActual = useCallback(() => {
    setMode('custom');
    setCustomScale(1);
    setPan({ x: 0, y: 0 });
  }, []);

  // Measure stage viewport so 90% fit sizing stays accurate across resizes.
  useEffect(() => {
    const measure = () => {
      const el = stageRef.current;
      if (el) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          setStageSize({ width: rect.width, height: rect.height });
          return;
        }
      }
      if (typeof window !== 'undefined') {
        setStageSize({ width: window.innerWidth, height: Math.max(200, window.innerHeight - 64) });
      }
    };
    measure();
    window.addEventListener('resize', measure);
    const observer =
      typeof ResizeObserver !== 'undefined' && stageRef.current
        ? new ResizeObserver(() => measure())
        : null;
    if (observer && stageRef.current) observer.observe(stageRef.current);
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, []);

  // Hosts rebuild imageUrl while a reply streams. Depend on the resulting URL, because
  // restarting the load with an unchanged src never fires onLoad again.
  const directUrl = current && !loadImageSrc ? imageUrl(current.id, { variant: 'original' }) : null;

  // Load full-resolution image (supporting both direct cookie-auth URLs and async object URL loaders).
  useEffect(() => {
    if (!current) return;
    setNaturalSize({ width: current.width ?? 0, height: current.height ?? 0 });
    setFailed(false);
    setLoading(true);

    if (!loadImageSrc) {
      const url = directUrl ?? '';
      setSrc(retrySeq > 0 ? `${url}${url.includes('?') ? '&' : '?'}r=${retrySeq}` : url);
      return;
    }

    let active = true;
    let ownedObjectUrl: string | null = null;
    setSrc(null);
    loadImageSrc(current.id, 'original').then(
      (url) => {
        if (!active) {
          if (url.startsWith('blob:')) URL.revokeObjectURL(url);
          return;
        }
        if (url.startsWith('blob:')) ownedObjectUrl = url;
        setSrc(url);
      },
      () => {
        if (active) {
          setLoading(false);
          setFailed(true);
        }
      },
    );
    return () => {
      active = false;
      if (ownedObjectUrl) URL.revokeObjectURL(ownedObjectUrl);
    };
  }, [current?.id, directUrl, loadImageSrc, retrySeq]);

  // Lock background scroll while dialog is open.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  // Move initial focus inside dialog on open.
  useEffect(() => {
    const target = closeBtnRef.current ?? dialogRef.current;
    target?.focus({ preventScroll: true });
  }, []);

  // Suspend conflicting chat/global shortcuts and trap keyboard focus inside the modal.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
        return;
      }

      if (e.key === 'Tab') {
        const container = dialogRef.current;
        if (!container) return;
        const focusable = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
          (el) => el.offsetParent !== null || el === document.activeElement,
        );
        if (!focusable.length) {
          e.preventDefault();
          container.focus({ preventScroll: true });
          return;
        }
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || active === first || !container.contains(active)) {
            e.preventDefault();
            e.stopImmediatePropagation();
            last.focus({ preventScroll: true });
          }
        } else if (!active || active === last || !container.contains(active)) {
          e.preventDefault();
          e.stopImmediatePropagation();
          first.focus({ preventScroll: true });
        }
        return;
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopImmediatePropagation();
        goPrev();
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopImmediatePropagation();
        goNext();
        return;
      }
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        e.stopImmediatePropagation();
        zoomIn();
        return;
      }
      if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        e.stopImmediatePropagation();
        zoomOut();
        return;
      }
      if (e.key === '0') {
        e.preventDefault();
        e.stopImmediatePropagation();
        resetView();
        return;
      }
      if (e.key === '1') {
        e.preventDefault();
        e.stopImmediatePropagation();
        zoomActual();
        return;
      }
      // Suspend global app shortcuts (e.g. Cmd/Ctrl+F, Cmd/Ctrl+K) while modal is open.
      if ((e.metaKey || e.ctrlKey) && ['f', 'k', 'n', 'w'].includes(e.key.toLowerCase())) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };

    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [onClose, goPrev, goNext, zoomIn, zoomOut, resetView, zoomActual]);

  // Non-passive wheel zoom on the stage so background conversation never scrolls.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (Math.abs(e.deltaY) < 0.01) return;
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      zoomTo(stepZoom(activeScale, e.deltaY < 0 ? 'in' : 'out', e.deltaY < 0 ? factor : 1 / factor));
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [activeScale, zoomTo]);

  if (!current) return null;

  const label = imageAccessibleLabel(current.caption, current.filename);
  const downloadUrl = imageUrl(current.id, { variant: 'original', download: true });
  const percent = Math.round(activeScale * 100);
  const multiple = images.length > 1;
  const meta = [
    formatImageFormat(current.mime),
    naturalSize.width && naturalSize.height ? `${naturalSize.width} × ${naturalSize.height}` : '',
    formatImageBytes(current.bytes),
  ]
    .filter(Boolean)
    .join(' · ');

  const displayWidth = naturalSize.width > 0 ? Math.round(naturalSize.width * activeScale) : undefined;
  const displayHeight = naturalSize.height > 0 ? Math.round(naturalSize.height * activeScale) : undefined;

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') return; // Handled by dedicated touch listeners for pinch + pan.
    if (e.button !== 0) return;
    const onBackdrop = e.target === stageRef.current;
    backdropDownRef.current = { onBackdrop, point: { x: e.clientX, y: e.clientY } };
    if (!isZoomed || onBackdrop) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDragging(true);
    dragStartRef.current = {
      pointerId: e.pointerId,
      start: { x: e.clientX, y: e.clientY },
      origin: pan,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStartRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.preventDefault();
    const dx = e.clientX - drag.start.x;
    const dy = e.clientY - drag.start.y;
    setPan(clampPan({ x: drag.origin.x + dx, y: drag.origin.y + dy }, stageSize, naturalSize, activeScale));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartRef.current?.pointerId === e.pointerId) {
      dragStartRef.current = null;
      setDragging(false);
    }
    const down = backdropDownRef.current;
    backdropDownRef.current = null;
    if (
      down &&
      isDeliberateBackdropClick(
        down.onBackdrop,
        e.target === stageRef.current,
        down.point,
        { x: e.clientX, y: e.clientY },
      )
    ) {
      onClose();
    }
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2) {
      const a = { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY };
      const b = { x: e.touches[1]!.clientX, y: e.touches[1]!.clientY };
      pinchRef.current = { startDist: touchDistance(a, b), startScale: activeScale };
      touchPanRef.current = null;
    } else if (e.touches.length === 1) {
      const pt = { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY };
      touchPanRef.current = { start: pt, origin: pan, single: true };
      pinchRef.current = null;
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2 && pinchRef.current) {
      const a = { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY };
      const b = { x: e.touches[1]!.clientX, y: e.touches[1]!.clientY };
      const next = pinchScale(pinchRef.current.startScale, pinchRef.current.startDist, touchDistance(a, b));
      zoomTo(next);
    } else if (e.touches.length === 1 && touchPanRef.current && isZoomed) {
      const dx = e.touches[0]!.clientX - touchPanRef.current.start.x;
      const dy = e.touches[0]!.clientY - touchPanRef.current.start.y;
      setPan(
        clampPan(
          { x: touchPanRef.current.origin.x + dx, y: touchPanRef.current.origin.y + dy },
          stageSize,
          naturalSize,
          activeScale,
        ),
      );
    }
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 0 && touchPanRef.current?.single && !isZoomed && multiple && e.changedTouches.length === 1) {
      const dx = e.changedTouches[0]!.clientX - touchPanRef.current.start.x;
      const dy = e.changedTouches[0]!.clientY - touchPanRef.current.start.y;
      if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        if (dx < 0) goNext();
        else goPrev();
      }
    }
    if (e.touches.length < 2) pinchRef.current = null;
    if (e.touches.length === 0) touchPanRef.current = null;
  };

  const content = (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      data-reply-image-lightbox=""
      className="fixed inset-0 z-50 flex flex-col bg-black/85 text-text backdrop-blur-xs outline-none"
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-panel/95 px-3 py-2 text-xs shadow-sm sm:px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          {multiple && (
            <span
              data-lightbox-position=""
              aria-live="polite"
              className="shrink-0 rounded-md border border-border bg-raised px-2 py-0.5 font-mono text-[11px] font-medium text-text tabular-nums"
            >
              {index + 1} / {images.length}
            </span>
          )}
          <div className="min-w-0">
            <h2 id={titleId} className="truncate font-semibold text-text">
              {label}
            </h2>
            {meta && <p className="truncate text-[11px] text-faint">{meta}</p>}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={zoomOut}
            aria-label="Zoom out"
            title="Zoom out (-)"
            className="rounded-md border border-border bg-bg px-2 py-1 font-medium text-text hover:bg-raised focus-visible:outline-2 focus-visible:outline-accent"
          >
            −
          </button>
          <span
            data-lightbox-zoom=""
            aria-live="polite"
            className="min-w-[3.25rem] text-center font-mono text-[11px] text-muted tabular-nums"
          >
            {percent}%
          </span>
          <button
            type="button"
            onClick={zoomIn}
            aria-label="Zoom in"
            title="Zoom in (+)"
            className="rounded-md border border-border bg-bg px-2 py-1 font-medium text-text hover:bg-raised focus-visible:outline-2 focus-visible:outline-accent"
          >
            +
          </button>
          <button
            type="button"
            onClick={resetView}
            aria-pressed={mode === 'fit'}
            title="Fit to screen (0)"
            className="rounded-md border border-border bg-bg px-2.5 py-1 font-medium text-text hover:bg-raised aria-pressed:border-accent aria-pressed:text-accent focus-visible:outline-2 focus-visible:outline-accent"
          >
            Fit
          </button>
          <button
            type="button"
            onClick={zoomActual}
            aria-pressed={mode === 'custom' && Math.abs(customScale - 1) < 0.01}
            title="Original size (1)"
            className="rounded-md border border-border bg-bg px-2.5 py-1 font-medium text-text hover:bg-raised aria-pressed:border-accent aria-pressed:text-accent focus-visible:outline-2 focus-visible:outline-accent"
          >
            100%
          </button>
          {downloadImage ? (
            <button
              type="button"
              onClick={() => {
                void downloadImage(current).catch(() => setFailed(true));
              }}
              aria-label={`Download ${label}`}
              className="rounded-md border border-border bg-bg px-2.5 py-1 font-medium text-muted hover:bg-raised hover:text-text focus-visible:outline-2 focus-visible:outline-accent"
            >
              Download
            </button>
          ) : (
            <a
              href={downloadUrl}
              download={current.filename}
              aria-label={`Download ${label}`}
              className="rounded-md border border-border bg-bg px-2.5 py-1 font-medium text-muted hover:bg-raised hover:text-text focus-visible:outline-2 focus-visible:outline-accent"
            >
              Download
            </a>
          )}
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            aria-label="Close image viewer"
            title="Close (Escape)"
            className="rounded-md border border-border bg-bg px-2.5 py-1 font-semibold text-text hover:bg-raised focus-visible:outline-2 focus-visible:outline-accent"
          >
            Close
          </button>
        </div>
      </header>

      <div
        ref={stageRef}
        data-lightbox-stage=""
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onDoubleClick={() => (mode === 'fit' ? zoomTo(Math.max(1, fitScale * 2)) : resetView())}
        className={`relative flex min-h-0 flex-1 select-none items-center justify-center overflow-hidden touch-none ${
          isZoomed ? (dragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-default'
        }`}
      >
        {multiple && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              goPrev();
            }}
            disabled={index <= 0}
            aria-label="Previous image"
            title="Previous image (←)"
            className="absolute left-3 top-1/2 z-10 -translate-y-1/2 rounded-full border border-border bg-panel/90 px-3 py-2 text-base font-semibold text-text shadow-md hover:bg-raised disabled:cursor-not-allowed disabled:opacity-35 focus-visible:outline-2 focus-visible:outline-accent"
          >
            ‹
          </button>
        )}

        {failed ? (
          <div
            role="alert"
            data-lightbox-error=""
            className="mx-4 max-w-sm rounded-xl border border-border bg-panel p-5 text-center text-xs shadow-xl"
          >
            <p className="font-semibold text-text">Could not load full-size image</p>
            <p className="mt-1 text-muted">
              The file may have been removed or is temporarily unreachable.
            </p>
            <div className="mt-4 flex justify-center gap-2">
              <button
                type="button"
                onClick={() => setRetrySeq((n) => n + 1)}
                className="rounded-md border border-border bg-bg px-3 py-1.5 font-medium text-text hover:bg-raised"
              >
                Retry
              </button>
              {!downloadImage && (
                <a
                  href={downloadUrl}
                  download={current.filename}
                  className="rounded-md border border-border bg-bg px-3 py-1.5 font-medium text-muted hover:bg-raised hover:text-text"
                >
                  Download
                </a>
              )}
            </div>
          </div>
        ) : (
          <div
            data-lightbox-canvas=""
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0)`,
            }}
            className="relative flex items-center justify-center will-change-transform"
          >
            {loading && (
              <div
                role="status"
                aria-label={`Loading full-size ${label}`}
                className="pointer-events-none absolute rounded-lg border border-border bg-panel/90 px-3 py-1.5 text-xs text-muted shadow"
              >
                Loading full resolution…
              </div>
            )}
            {src && (
              <img
                src={src}
                alt={label}
                draggable={false}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
                  }
                  setLoading(false);
                }}
                onError={() => {
                  setLoading(false);
                  setFailed(true);
                }}
                style={
                  displayWidth && displayHeight
                    ? { width: `${displayWidth}px`, height: `${displayHeight}px`, maxWidth: 'none', maxHeight: 'none' }
                    : { maxWidth: '90vw', maxHeight: '90vh' }
                }
                className="block rounded bg-bg/20 object-contain shadow-2xl"
              />
            )}
          </div>
        )}

        {multiple && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              goNext();
            }}
            disabled={index >= images.length - 1}
            aria-label="Next image"
            title="Next image (→)"
            className="absolute right-3 top-1/2 z-10 -translate-y-1/2 rounded-full border border-border bg-panel/90 px-3 py-2 text-base font-semibold text-text shadow-md hover:bg-raised disabled:cursor-not-allowed disabled:opacity-35 focus-visible:outline-2 focus-visible:outline-accent"
          >
            ›
          </button>
        )}
      </div>
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(content, document.body);
  }
  return content;
}
