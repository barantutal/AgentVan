import { parseAssistantDirectives } from './directives.ts';

export type ReplyImageMime = 'image/png' | 'image/jpeg' | 'image/webp';
export type ReplyImageStatus = 'ready' | 'missing' | 'unsupported' | 'denied' | 'oversized' | 'invalid';
export type ReplyImageScope = 'chat' | 'session';

export const REPLY_IMAGE_LIMITS = {
  maxBytes: 16 * 1024 * 1024, // 16 MiB per image
  maxWidth: 8192,
  maxHeight: 8192,
  maxPixels: 33_554_432, // 33.5 MP ceiling against decompression bombs
  maxPerMessage: 24,
  thumbMaxWidth: 960,
  thumbMaxHeight: 720,
  artifactTotalBytes: 512 * 1024 * 1024, // 512 MiB soft cap for managed artifacts
} as const;

export interface ReplyImageRef {
  /** Opaque server-assigned identifier bound to a single conversation. */
  id: string;
  /** Original link href as it appeared in the assistant Markdown. */
  href: string;
  /** Preserved link label or image alt text (empty string when omitted). */
  caption: string;
  /** Safe basename for display and downloads (never a full host path). */
  filename: string;
  /** Verified MIME type from file bytes (never inferred from extension). */
  mime?: ReplyImageMime;
  /** Intrinsic width in pixels when verified. */
  width?: number;
  /** Intrinsic height in pixels when verified. */
  height?: number;
  /** Verified byte length when available. */
  bytes?: number;
  /** Authorization and availability status computed on the daemon. */
  status: ReplyImageStatus;
  /** Local-only copyable path, omitted when denied or on mobile/remote clients. */
  displayPath?: string;
  /** Whether the local user may explicitly import a local file for this reference. */
  canImport?: boolean;
  /** Human-readable explanation when status !== 'ready'. */
  reason?: string;
}

export interface ReplyImageCandidate {
  syntax: 'link' | 'image';
  caption: string;
  /** Original href inside parentheses (excluding optional title/angle brackets). */
  href: string;
  /** Decoded local path (leading `./` normalized away for relative paths). */
  path: string;
  /** Safe basename derived from the decoded path. */
  filename: string;
  /** Start offset in source string (includes `!` for image syntax only). */
  start: number;
  /** End offset (exclusive) in source string. */
  end: number;
}

export interface ReplyImageMapResponse {
  items: Record<string, ReplyImageRef[]>;
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
const REMOTE_OR_UNSAFE_SCHEME_RE = /^(?:https?|mailto|data|javascript|vbscript|blob|about):/i;
const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})/;

function validateDecodedLocalImagePath(decoded: string): { path: string; filename: string } | null {
  if (!decoded || /[\x00-\x1f\x7f\\]/.test(decoded)) return null;
  // Keep line-numbered code links (e.g. file.png:42 or file.png:42:8) as code links, not images.
  if (/:\d+(?::\d+)?$/.test(decoded)) return null;
  // Reject non-local drive/scheme colons.
  if (decoded.includes(':')) return null;
  if (!IMAGE_EXT_RE.test(decoded)) return null;

  const normalized = decoded.startsWith('./') ? decoded.slice(2) : decoded;
  const segments = normalized.split('/').filter(Boolean);
  const filename = segments.at(-1);
  if (!filename || filename === '.' || filename === '..') return null;

  return { path: normalized, filename };
}

/**
 * Checks whether a raw Markdown link destination refers to a local PNG/JPEG/WebP image candidate.
 * Leaves HTTP(S), data:, javascript:, remote file:// hosts, and line-anchored code links untouched.
 */
export function parseLocalImageHref(rawHref: string): { path: string; filename: string } | null {
  const href = rawHref.trim();
  if (!href) return null;
  if (REMOTE_OR_UNSAFE_SCHEME_RE.test(href)) return null;
  if (href.startsWith('//')) return null;

  let stripped = href;
  if (/^file:/i.test(stripped)) {
    // Only local absolute file:///path URLs are accepted; reject file://host/path.
    if (!/^file:\/\/\//i.test(stripped)) return null;
    stripped = stripped.slice('file://'.length);
  }

  // Reject raw query or fragment delimiters before URI decoding so literal %23/%3F remain valid filenames,
  // while #L12 anchors and ?raw=1 query strings stay excluded.
  if (/[?#]/.test(stripped)) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    return null;
  }

  return validateDecodedLocalImagePath(decoded);
}

function parseLocalImageDirectivePath(rawPath: string): { path: string; filename: string } | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (REMOTE_OR_UNSAFE_SCHEME_RE.test(trimmed)) return null;
  if (trimmed.startsWith('//') || /^file:/i.test(trimmed)) return null;
  return validateDecodedLocalImagePath(trimmed);
}

function isEscaped(source: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === '\\'; i--) slashes++;
  return slashes % 2 === 1;
}

/**
 * Computes character ranges occupied by fenced code blocks so links inside code examples are ignored.
 */
function fencedCodeRanges(source: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let offset = 0;
  let fenceChar = '';
  let fenceLen = 0;
  let blockStart = -1;

  while (offset <= source.length) {
    const nl = source.indexOf('\n', offset);
    const lineEnd = nl === -1 ? source.length : nl;
    const line = source.slice(offset, lineEnd).replace(/\r$/, '');

    if (blockStart === -1) {
      const m = FENCE_OPEN_RE.exec(line);
      if (m) {
        const marker = m[1]!;
        const rest = line.slice(m[0].length);
        // Backtick fences cannot contain backticks in the info string (CommonMark rule).
        if (marker[0] !== '`' || !rest.includes('`')) {
          fenceChar = marker[0]!;
          fenceLen = marker.length;
          blockStart = offset;
        }
      }
    } else {
      const trimmed = line.trim();
      if (
        trimmed.length >= fenceLen &&
        trimmed[0] === fenceChar &&
        [...trimmed].every((ch) => ch === fenceChar)
      ) {
        ranges.push([blockStart, nl === -1 ? source.length : nl + 1]);
        blockStart = -1;
      }
    }

    if (nl === -1) break;
    offset = nl + 1;
  }

  // Unclosed fence (e.g. during streaming) still suppresses everything until EOF.
  if (blockStart !== -1) {
    ranges.push([blockStart, source.length]);
  }
  return ranges;
}

// Distinguish a stream ending inside a link from malformed Markdown. Paired
// clients must withhold a partial destination until we can classify it.
function parseLinkDestination(source: string, openParen: number): { href: string; closeParen: number } | 'pending' | null {
  let i = openParen + 1;
  while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i++;
  if (i >= source.length) return 'pending';

  let href = '';
  if (source[i] === '<') {
    i++;
    const start = i;
    while (i < source.length && source[i] !== '>' && source[i] !== '\n' && source[i] !== '\r') i++;
    if (i >= source.length) return 'pending';
    if (source[i] !== '>') return null;
    href = source.slice(start, i);
    i++;
  } else {
    const start = i;
    let depth = 0;
    while (i < source.length) {
      const ch = source[i]!;
      if (ch === '\n' || ch === '\r') return null;
      if (ch === ' ' || ch === '\t') {
        if (depth === 0) break;
        return null;
      }
      if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        if (depth === 0) break;
        depth--;
      }
      i++;
    }
    if (i >= source.length) return 'pending';
    if (depth !== 0) return null;
    href = source.slice(start, i);
  }

  if (!href) return null;
  while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i++;

  // Optional quoted title: ("title" or 'title')
  if (i < source.length && (source[i] === '"' || source[i] === "'")) {
    const quote = source[i]!;
    i++;
    while (i < source.length && source[i] !== quote && source[i] !== '\n' && source[i] !== '\r') {
      if (source[i] === '\\' && i + 1 < source.length) i += 2;
      else i++;
    }
    if (i >= source.length) return 'pending';
    if (source[i] !== quote) return null;
    i++;
    while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i++;
  }

  if (i >= source.length) return 'pending';
  if (source[i] !== ')') return null;
  return { href, closeParen: i };
}

/**
 * Extracts local image candidates from assistant Markdown.
 * Recognizes both ordinary links (`[label](path)`) and Markdown image syntax (`![alt](path)`),
 * consuming the leading `!` only for image syntax.
 * Ignores fenced code blocks, inline code spans, incomplete streaming fragments, HTTP(S) URLs,
 * and line-anchored code links. When supplied, onPendingLink receives the
 * start of an unfinished trailing link or path label for paired-client redaction.
 */
export function parseReplyImageLinks(
  source: string,
  maxResults: number = REPLY_IMAGE_LIMITS.maxPerMessage,
  onPendingLink?: (start: number) => void,
): ReplyImageCandidate[] {
  if (!source || maxResults <= 0 || (!onPendingLink && !source.includes('](') && !source.includes(':codex-'))) return [];
  const results: ReplyImageCandidate[] = [];
  let pendingStart: number | undefined;
  const markPending = (start: number) => {
    if (pendingStart === undefined || start < pendingStart) pendingStart = start;
  };
  const fences = fencedCodeRanges(source);
  let fenceIdx = 0;
  let i = 0;

  while (i < source.length) {
    while (fenceIdx < fences.length && fences[fenceIdx]![1] <= i) fenceIdx++;
    if (fenceIdx < fences.length && i >= fences[fenceIdx]![0] && i < fences[fenceIdx]![1]) {
      i = fences[fenceIdx]![1];
      continue;
    }

    const ch = source[i]!;

    // Inline code span: `...` or ``...`` (single line, matching Markdown.tsx and CommonMark).
    if (ch === '`' && !isEscaped(source, i)) {
      let ticks = 1;
      while (i + ticks < source.length && source[i + ticks] === '`') ticks++;
      const marker = '`'.repeat(ticks);
      const nl = source.indexOf('\n', i + ticks);
      const searchEnd = nl === -1 ? source.length : nl;
      const close = source.indexOf(marker, i + ticks);
      if (close !== -1 && close < searchEnd) {
        i = close + ticks;
        continue;
      }
      i += ticks;
      continue;
    }

    if ((ch === '!' && source[i + 1] === '[' && !isEscaped(source, i)) || (ch === '[' && !isEscaped(source, i))) {
      const isImage = ch === '!';
      const bracketStart = isImage ? i + 1 : i;
      // Avoid matching wiki links `[[entry]]`.
      if (!isImage && source[bracketStart + 1] === '[') {
        i += 2;
        continue;
      }

      // Find closing `]` on the same line (supporting nested `[...]` minimally).
      let j = bracketStart + 1;
      let bracketDepth = 0;
      let closeBracket = -1;
      while (j < source.length && source[j] !== '\n' && source[j] !== '\r') {
        if (source[j] === '\\' && j + 1 < source.length) {
          j += 2;
          continue;
        }
        if (source[j] === '[') {
          bracketDepth++;
        } else if (source[j] === ']') {
          if (bracketDepth === 0) {
            closeBracket = j;
            break;
          }
          bracketDepth--;
        }
        j++;
      }

      // An absolute path can also be the label, before the destination arrives.
      if (onPendingLink && (j === source.length || closeBracket === source.length - 1) &&
          /^\s*(?:\/|file:|%2f)/i.test(source.slice(bracketStart + 1))) {
        markPending(i);
        break;
      }
      if (closeBracket !== -1 && source[closeBracket + 1] === '(') {
        const label = source.slice(bracketStart + 1, closeBracket);
        // Ordinary links require non-empty label; Markdown images allow empty alt text `![](...)`.
        if (isImage || label.length > 0) {
          const dest = parseLinkDestination(source, closeBracket + 1);
          if (dest === 'pending') {
            if (onPendingLink) {
              markPending(i);
              break;
            }
          } else if (dest) {
            const parsed = parseLocalImageHref(dest.href);
            if (parsed) {
              results.push({
                syntax: isImage ? 'image' : 'link',
                caption: label,
                href: dest.href,
                path: parsed.path,
                filename: parsed.filename,
                start: i,
                end: dest.closeParen + 1,
              });
            }
            i = dest.closeParen + 1;
            continue;
          }
        }
      }
    }

    i++;
  }

  // Also extract local image citations from Codex directives (e.g. `:codex-file-citation{path="chart.png" purpose="output"}`).
  if (source.includes(':')) {
    const directives = parseAssistantDirectives(source, onPendingLink ? markPending : undefined);
    for (const directive of directives) {
      if (directive.kind !== 'file-citation' || directive.line !== undefined || directive.endLine !== undefined) continue;
      if (results.some((r) => directive.start < r.end && directive.end > r.start)) continue;
      const parsed = parseLocalImageDirectivePath(directive.path);
      if (!parsed) continue;
      results.push({
        syntax: 'link',
        caption: directive.label ?? '',
        href: directive.path,
        path: parsed.path,
        filename: parsed.filename,
        start: directive.start,
        end: directive.end,
      });
    }
  }

  if (results.length > 1) results.sort((a, b) => a.start - b.start);
  if (pendingStart !== undefined) onPendingLink?.(pendingStart);
  return results.slice(0, maxResults);
}
