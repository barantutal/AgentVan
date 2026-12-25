import type { ReplyImageRef } from '@agentvan/shared';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  computePreviewBox,
  formatImageBytes,
  formatImageFormat,
  imageAccessibleLabel,
  type ResolvedInlineImage,
} from '../replyImages.ts';
import { HighlightTerms } from './Highlight.tsx';

export interface ReplyImageAdapter {
  byItem: Record<string, ReplyImageRef[]>;
  loading: boolean;
  /** Builds an authenticated URL for thumbnail, original, or download delivery. */
  imageUrl: (imageId: string, opts?: { variant?: 'thumb' | 'original'; download?: boolean }) => string;
  /** Optional explicit local file import for unavailable/unregistered references. */
  importImage?: (itemId: string, imageId: string, file: File) => Promise<void>;
  /** Optional custom download handler (used by paired remote desktop clients). */
  downloadImage?: (ref: ReplyImageRef) => Promise<void>;
  /** Optional custom async loader returning an object URL or data URL (used by paired remote desktop clients). */
  loadImageSrc?: (imageId: string, variant: 'thumb' | 'original') => Promise<string>;
}

export interface ReplyImagesContextValue extends ReplyImageAdapter {
  openViewer: (images: ReplyImageRef[], index: number, trigger: HTMLElement | null) => void;
}

export const ReplyImagesContext = createContext<ReplyImagesContextValue | null>(null);

export interface ItemReplyImages {
  itemId: string;
  refs?: readonly ReplyImageRef[];
  loading: boolean;
  adapter: ReplyImagesContextValue;
}

function BasicImageDialog({
  images,
  index,
  imageUrl,
  onClose,
}: {
  images: ReplyImageRef[];
  index: number;
  imageUrl: ReplyImageAdapter['imageUrl'];
  onClose: () => void;
}) {
  const current = images[index];
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (!current) return null;
  const label = imageAccessibleLabel(current.caption, current.filename);
  const fullUrl = imageUrl(current.id, { variant: 'original' });
  const downloadUrl = imageUrl(current.id, { variant: 'original', download: true });

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Image preview: ${label}`}
      className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/80 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[90vh] max-w-[90vw] flex-col overflow-hidden rounded-xl border border-border bg-panel shadow-2xl">
        <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5 text-xs">
          <div className="min-w-0 truncate">
            <span className="font-medium text-text">{label}</span>
            {current.width && current.height && (
              <span className="ml-2 text-faint">
                {formatImageFormat(current.mime)} · {current.width} × {current.height}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <a
              href={downloadUrl}
              download={current.filename}
              aria-label={`Download ${label}`}
              className="rounded-md border border-border px-2.5 py-1 font-medium text-muted hover:bg-raised hover:text-text"
            >
              Download
            </a>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close image viewer"
              className="rounded-md border border-border px-2.5 py-1 font-medium text-text hover:bg-raised"
            >
              Close
            </button>
          </div>
        </header>
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-bg p-3">
          <img
            src={fullUrl}
            alt={label}
            className="max-h-[80vh] max-w-[85vw] object-contain"
          />
        </div>
      </div>
    </div>
  );
}

export function ReplyImagesProvider({
  adapter,
  children,
}: {
  adapter: ReplyImageAdapter;
  children: ReactNode;
}) {
  const [viewer, setViewer] = useState<{ images: ReplyImageRef[]; index: number; trigger: HTMLElement | null } | null>(null);

  const openViewer = useCallback((images: ReplyImageRef[], index: number, trigger: HTMLElement | null) => {
    if (!images.length) return;
    setViewer({ images, index: Math.max(0, Math.min(index, images.length - 1)), trigger });
  }, []);

  const closeViewer = useCallback(() => {
    setViewer((prev) => {
      prev?.trigger?.focus?.();
      return null;
    });
  }, []);

  return (
    <ReplyImagesContext.Provider value={{ ...adapter, openViewer }}>
      {children}
      {viewer && (
        <BasicImageDialog
          images={viewer.images}
          index={viewer.index}
          imageUrl={adapter.imageUrl}
          onClose={closeViewer}
        />
      )}
    </ReplyImagesContext.Provider>
  );
}

function statusHeading(status: ReplyImageRef['status']): string {
  switch (status) {
    case 'missing':
      return 'Image unavailable';
    case 'denied':
      return 'Access not authorized';
    case 'unsupported':
      return 'Unsupported image format';
    case 'oversized':
      return 'Image exceeds size limit';
    case 'invalid':
      return 'Image could not be decoded';
    default:
      return 'Image preview';
  }
}

function RemoteOrDirectImage({
  refItem,
  label,
  thumbUrl,
  loadImageSrc,
  onFailed,
}: {
  refItem: ReplyImageRef;
  label: string;
  thumbUrl: string;
  loadImageSrc?: ReplyImageAdapter['loadImageSrc'];
  onFailed: () => void;
}) {
  const [src, setSrc] = useState<string | null>(loadImageSrc ? null : thumbUrl);

  useEffect(() => {
    if (!loadImageSrc) {
      setSrc(thumbUrl);
      return;
    }
    let active = true;
    let ownedObjectUrl: string | null = null;
    loadImageSrc(refItem.id, 'thumb').then(
      (url) => {
        if (!active) {
          if (url.startsWith('blob:')) URL.revokeObjectURL(url);
          return;
        }
        if (url.startsWith('blob:')) ownedObjectUrl = url;
        setSrc(url);
      },
      () => {
        if (active) onFailed();
      },
    );
    return () => {
      active = false;
      if (ownedObjectUrl) URL.revokeObjectURL(ownedObjectUrl);
    };
  }, [loadImageSrc, refItem.id, thumbUrl, onFailed]);

  if (!src) {
    return (
      <div
        role="status"
        aria-label={`Loading ${label}`}
        className="flex h-full w-full items-center justify-center bg-raised/60 text-xs text-faint"
      >
        Loading image…
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={label}
      width={refItem.width}
      height={refItem.height}
      loading="lazy"
      decoding="async"
      onError={onFailed}
      className="block h-full w-full object-contain"
    />
  );
}

export function ReplyImageCard({
  entry,
  itemId,
  galleryRefs,
  terms = [],
  adapter,
  compact = false,
}: {
  entry: ResolvedInlineImage;
  itemId: string;
  galleryRefs: ReplyImageRef[];
  terms?: string[];
  adapter: ReplyImagesContextValue;
  compact?: boolean;
}) {
  const ref = entry.ref;
  const caption = ref?.caption ?? entry.candidate.caption;
  const filename = ref?.filename ?? entry.candidate.filename;
  const label = imageAccessibleLabel(caption, filename);
  const [loadError, setLoadError] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  const [copiedPath, setCopiedPath] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setLoadError(false);
  }, [ref?.id, ref?.status]);

  const handleImport = async (file: File | undefined) => {
    if (!file || !ref || !adapter.importImage) return;
    setImporting(true);
    setImportError('');
    try {
      await adapter.importImage(itemId, ref.id, file);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Could not import image.');
    } finally {
      setImporting(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const copyPath = async () => {
    if (!ref?.displayPath || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(ref.displayPath);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1600);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  // Loading placeholder before metadata arrives (never render a broken <img>).
  if (entry.loading || !ref) {
    return (
      <figure
        data-reply-image-card=""
        data-image-status="loading"
        className="w-full max-w-[480px] overflow-hidden rounded-xl border border-border bg-panel"
      >
        <div
          role="status"
          aria-label={`Loading ${label}`}
          style={{ aspectRatio: '16 / 10' }}
          className="flex w-full items-center justify-center bg-raised/60 px-3 text-xs text-faint"
        >
          Loading preview…
        </div>
        <figcaption className="flex items-center justify-between gap-2 border-t border-border/80 px-3 py-2 text-xs text-muted">
          <span className="min-w-0 truncate">
            <HighlightTerms text={label} terms={terms} />
          </span>
        </figcaption>
      </figure>
    );
  }

  // Fallback card for missing, denied, unsupported, oversized, invalid, or runtime load failure.
  if (ref.status !== 'ready' || loadError) {
    const effectiveStatus = loadError ? 'missing' : ref.status;
    const reason = loadError
      ? 'The image could not be loaded. It may have been moved or removed.'
      : ref.reason ?? statusHeading(ref.status);

    return (
      <figure
        data-reply-image-card=""
        data-image-status={effectiveStatus}
        className="w-full max-w-[480px] overflow-hidden rounded-xl border border-border bg-panel p-3 text-xs"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <figcaption className="truncate font-medium text-text">
              <HighlightTerms text={label} terms={terms} />
            </figcaption>
            <p className="font-medium text-muted">{statusHeading(effectiveStatus)}</p>
            <p className="leading-relaxed text-faint">{reason}</p>
            {ref.displayPath && (
              <p className="truncate font-mono text-[11px] text-faint" title={ref.displayPath}>
                {ref.displayPath}
              </p>
            )}
            {importError && <p role="alert" className="text-error">{importError}</p>}
          </div>
          <span className="shrink-0 rounded bg-raised px-1.5 py-0.5 font-mono text-[10.5px] text-faint">
            {filename}
          </span>
        </div>
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          {ref.canImport && adapter.importImage && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="sr-only"
                aria-label={`Import local image for ${label}`}
                onChange={(e) => void handleImport(e.target.files?.[0])}
              />
              <button
                type="button"
                disabled={importing}
                onClick={() => fileInputRef.current?.click()}
                className="rounded-md border border-border bg-bg px-2.5 py-1 font-medium text-text hover:bg-raised disabled:opacity-50"
              >
                {importing ? 'Importing…' : 'Import image…'}
              </button>
            </>
          )}
          {ref.displayPath && (
            <button
              type="button"
              onClick={() => void copyPath()}
              className="rounded-md border border-border bg-bg px-2.5 py-1 font-medium text-muted hover:bg-raised hover:text-text"
            >
              {copiedPath ? 'Path copied' : 'Copy path'}
            </button>
          )}
          {loadError && (
            <button
              type="button"
              onClick={() => setLoadError(false)}
              className="rounded-md border border-border bg-bg px-2.5 py-1 font-medium text-muted hover:bg-raised hover:text-text"
            >
              Retry
            </button>
          )}
        </div>
      </figure>
    );
  }

  const maxW = compact ? 360 : 480;
  const maxH = compact ? 280 : 360;
  const box = computePreviewBox(ref.width, ref.height, maxW, maxH);
  const thumbUrl = adapter.imageUrl(ref.id, { variant: 'thumb' });
  const downloadUrl = adapter.imageUrl(ref.id, { variant: 'original', download: true });
  const galleryIndex = Math.max(0, galleryRefs.findIndex((item) => item.id === ref.id));
  const metaParts = [
    formatImageFormat(ref.mime),
    ref.width && ref.height ? `${ref.width} × ${ref.height}` : '',
    formatImageBytes(ref.bytes),
  ].filter(Boolean);

  return (
    <figure
      data-reply-image-card=""
      data-image-status="ready"
      data-image-id={ref.id}
      style={{ maxWidth: `min(100%, ${Math.max(box.width, 240)}px)` }}
      className="group/img w-full overflow-hidden rounded-xl border border-border bg-panel shadow-xs"
    >
      <div className="flex w-full justify-center bg-raised/40 p-1.5">
        <button
          type="button"
          aria-label={`Expand ${label}`}
          onClick={(e) => adapter.openViewer(galleryRefs, galleryIndex, e.currentTarget)}
          style={{
            width: `min(100%, ${box.width}px)`,
            aspectRatio: box.aspectRatio,
            maxHeight: `${maxH}px`,
          }}
          className="relative block cursor-zoom-in overflow-hidden rounded-lg bg-bg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          <RemoteOrDirectImage
            refItem={ref}
            label={label}
            thumbUrl={thumbUrl}
            loadImageSrc={adapter.loadImageSrc}
            onFailed={() => setLoadError(true)}
          />
        </button>
      </div>
      <figcaption className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-border/80 px-3 py-2 text-xs">
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium text-text" title={label}>
            <HighlightTerms text={label} terms={terms} />
          </p>
          <p className="truncate text-[11px] text-faint">{metaParts.join(' · ')}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            aria-label={`Expand ${label}`}
            onClick={(e) => adapter.openViewer(galleryRefs, galleryIndex, e.currentTarget)}
            className="rounded-md border border-border bg-bg px-2 py-1 text-[11px] font-medium text-text hover:bg-raised focus-visible:outline-2 focus-visible:outline-accent"
          >
            Expand
          </button>
          {adapter.downloadImage ? (
            <button
              type="button"
              aria-label={`Download ${label}`}
              onClick={() => void adapter.downloadImage!(ref)}
              className="rounded-md border border-border bg-bg px-2 py-1 text-[11px] font-medium text-muted hover:bg-raised hover:text-text focus-visible:outline-2 focus-visible:outline-accent"
            >
              Download
            </button>
          ) : (
            <a
              href={downloadUrl}
              download={ref.filename}
              aria-label={`Download ${label}`}
              className="rounded-md border border-border bg-bg px-2 py-1 text-[11px] font-medium text-muted hover:bg-raised hover:text-text focus-visible:outline-2 focus-visible:outline-accent"
            >
              Download
            </a>
          )}
          {ref.displayPath && (
            <button
              type="button"
              aria-label={`Copy path for ${label}`}
              title={ref.displayPath}
              onClick={() => void copyPath()}
              className="rounded-md border border-border bg-bg px-2 py-1 text-[11px] font-medium text-muted hover:bg-raised hover:text-text focus-visible:outline-2 focus-visible:outline-accent"
            >
              {copiedPath ? 'Copied' : 'Copy path'}
            </button>
          )}
        </div>
      </figcaption>
    </figure>
  );
}

export function ReplyImageGallery({
  images,
  itemId,
  allMessageRefs,
  terms = [],
  adapter,
}: {
  images: ResolvedInlineImage[];
  itemId: string;
  allMessageRefs: ReplyImageRef[];
  terms?: string[];
  adapter: ReplyImagesContextValue;
}) {
  const readyGallery = allMessageRefs.filter((r) => r.status === 'ready');
  const multiple = images.length > 1;
  return (
    <div
      data-reply-image-gallery=""
      data-image-count={images.length}
      className={
        multiple
          ? 'grid grid-cols-1 gap-3 @min-[520px]/chat:grid-cols-2'
          : 'flex flex-col gap-2'
      }
    >
      {images.map((entry) => (
        <ReplyImageCard
          key={entry.key}
          entry={entry}
          itemId={itemId}
          galleryRefs={readyGallery.length ? readyGallery : entry.ref ? [entry.ref] : []}
          terms={terms}
          adapter={adapter}
          compact={multiple}
        />
      ))}
    </div>
  );
}
