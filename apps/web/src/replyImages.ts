import {
  parseReplyImageLinks,
  type ReplyImageCandidate,
  type ReplyImageMime,
  type ReplyImageRef,
} from '@agentvan/shared';

/** Shared empty map so hosts without loaded images keep a stable identity across renders. */
export const NO_REPLY_IMAGES: Record<string, ReplyImageRef[]> = Object.freeze({});
export const PREVIEW_MAX_WIDTH = 480;
export const PREVIEW_MAX_HEIGHT = 360;

export interface PreviewBox {
  width: number;
  height: number;
  aspectRatio: string;
}

/**
 * Computes responsive preview dimensions within 480×360 CSS pixels while preserving
 * aspect ratio, keeping portrait screenshots whole, and never enlarging tiny originals.
 */
export function computePreviewBox(
  intrinsicWidth?: number,
  intrinsicHeight?: number,
  maxWidth = PREVIEW_MAX_WIDTH,
  maxHeight = PREVIEW_MAX_HEIGHT,
): PreviewBox {
  if (
    !intrinsicWidth ||
    !intrinsicHeight ||
    !Number.isFinite(intrinsicWidth) ||
    !Number.isFinite(intrinsicHeight) ||
    intrinsicWidth <= 0 ||
    intrinsicHeight <= 0
  ) {
    return { width: 320, height: 200, aspectRatio: '16 / 10' };
  }
  const scale = Math.min(1, maxWidth / intrinsicWidth, maxHeight / intrinsicHeight);
  const width = Math.max(1, Math.round(intrinsicWidth * scale));
  const height = Math.max(1, Math.round(intrinsicHeight * scale));
  return { width, height, aspectRatio: `${intrinsicWidth} / ${intrinsicHeight}` };
}

export function formatImageFormat(mime?: ReplyImageMime): string {
  switch (mime) {
    case 'image/png':
      return 'PNG';
    case 'image/jpeg':
      return 'JPEG';
    case 'image/webp':
      return 'WebP';
    default:
      return 'Image';
  }
}

export function formatImageBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function imageAccessibleLabel(caption: string, filename: string): string {
  const trimmed = caption.trim();
  return trimmed || filename || 'Image preview';
}

export interface ResolvedInlineImage {
  key: string;
  candidate: ReplyImageCandidate;
  ref?: ReplyImageRef;
  loading: boolean;
}

export type InlineImageSegment =
  | { kind: 'text'; text: string }
  | { kind: 'gallery'; images: ResolvedInlineImage[] };

/**
 * Splits a Markdown block into alternating text and grouped image gallery segments.
 * Consecutive local image links separated only by whitespace are grouped in source order.
 * Surrounding prose, code links, and external HTTP(S) links remain untouched in text segments.
 */
export function segmentTextWithReplyImages(
  source: string,
  refs: readonly ReplyImageRef[] | undefined,
  loading = false,
): InlineImageSegment[] | null {
  const candidates = parseReplyImageLinks(source);
  if (!candidates.length) return null;

  const byHref = new Map<string, ReplyImageRef>();
  for (const ref of refs ?? []) {
    if (!byHref.has(ref.href)) byHref.set(ref.href, ref);
  }

  const segments: InlineImageSegment[] = [];
  let cursor = 0;

  for (let idx = 0; idx < candidates.length; idx++) {
    const candidate = candidates[idx]!;
    const between = source.slice(cursor, candidate.start);
    const ref = byHref.get(candidate.href);
    const entry: ResolvedInlineImage = {
      key: `${ref?.id ?? candidate.href}:${idx}`,
      candidate,
      ref,
      loading: !ref && loading,
    };

    const prev = segments.at(-1);
    if (prev?.kind === 'gallery' && /^[\s]*$/.test(between)) {
      prev.images.push(entry);
    } else {
      if (between.trim().length > 0) {
        segments.push({ kind: 'text', text: between.replace(/^[ \t]*\n/, '').replace(/\n[ \t]*$/, '') });
      }
      segments.push({ kind: 'gallery', images: [entry] });
    }
    cursor = candidate.end;
  }

  const tail = source.slice(cursor);
  if (tail.trim().length > 0) {
    segments.push({ kind: 'text', text: tail.replace(/^[ \t]*\n/, '') });
  }

  return segments;
}

export function chatImageUrl(
  chatId: string,
  imageId: string,
  opts?: { variant?: 'thumb' | 'original'; download?: boolean },
): string {
  const qs = new URLSearchParams();
  if (opts?.variant) qs.set('variant', opts.variant);
  if (opts?.download) qs.set('download', '1');
  const suffix = qs.toString();
  return `/api/chats/${encodeURIComponent(chatId)}/images/${encodeURIComponent(imageId)}${suffix ? `?${suffix}` : ''}`;
}

export function sessionImageUrl(
  sessionId: string,
  imageId: string,
  opts?: { variant?: 'thumb' | 'original'; download?: boolean },
): string {
  const qs = new URLSearchParams();
  if (opts?.variant) qs.set('variant', opts.variant);
  if (opts?.download) qs.set('download', '1');
  const suffix = qs.toString();
  return `/api/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(imageId)}${suffix ? `?${suffix}` : ''}`;
}

export function hasReplyImageCandidates(text: string): boolean {
  return parseReplyImageLinks(text).length > 0;
}
