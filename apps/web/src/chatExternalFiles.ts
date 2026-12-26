import {
  CHAT_BYTE_LIMIT,
  CHAT_FILE_LIMIT,
  CHAT_TEXT_LIMIT,
  CHAT_UPLOAD_COMBINED_LIMIT,
  CHAT_UPLOAD_FILE_LIMIT,
  nativeChatCommand,
  type ChatAgent,
  type ChatUploadResponse,
} from '@agentvan/shared';
import type { DraftFile } from './components/AnswerFiles.tsx';
import type { ChatDraft } from './chatDrafts.ts';
import { chatDrop, isPdf, type ComposerFileOptions } from './chatTools.ts';

// Resolve every path before reading any attachments. Commit the entire selection together.
export async function prepareComposerFiles(draft: ChatDraft, source: DataTransfer | FileList,
  options: ComposerFileOptions & { allowLargeText: boolean; pathForFile?: (file: File) => string }) {
  const incoming = chatDrop(source, draft.text, options.pathForFile, options);
  const next = { ...draft, text: incoming.text };
  if (incoming.pathTokens?.length) {
    next.pathTokens = [...new Set([...(draft.pathTokens ?? []), ...incoming.pathTokens])];
  }
  if (incoming.files.length) {
    const added = await validateAndPartitionChatFiles(draft.files, draft.uploads ?? [], incoming.files, options);
    next.files = [...draft.files, ...added.inline];
    next.uploads = [...(draft.uploads ?? []), ...added.uploads];
  }
  return { next, caret: incoming.caret };
}

export interface StagedDraftUpload {
  name: string;
  file: File;
  bytes: number;
  mime: string;
}

export interface ExternalPathHint {
  start: number;
  end: number;
  raw: string;
  displayPath: string;
  expectedName: string;
}

export interface UploadProgress {
  index: number;
  count: number;
  name: string;
  loaded: number;
  total: number;
  percent: number;
}

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const SAFE_TEXT_MIME: Record<string, string> = {
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.ndjson': 'application/x-ndjson',
  '.xml': 'text/xml',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
};

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function inferTextMime(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return 'text/plain';
  return SAFE_TEXT_MIME[name.slice(dot).toLowerCase()] ?? 'text/plain';
}

function sniffImageMime(bytes: Uint8Array, declaredType: string): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp';
  if (IMAGE_MIMES.has(declaredType)) return declaredType;
  return undefined;
}

function validateUtf8Bytes(bytes: Uint8Array): void {
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b <= 0x08 || b === 0x0b || (b >= 0x0e && b <= 0x1f)) {
      throw new Error('Attach a UTF-8 text file (such as TXT, CSV or log) or a PNG, JPEG or WebP image.');
    }
  }
  try {
    utf8Decoder.decode(bytes);
  } catch {
    throw new Error('Attach a UTF-8 text file (such as TXT, CSV or log) or a PNG, JPEG or WebP image.');
  }
}

function encodeBase64(bytes: Uint8Array): string {
  let raw = '';
  for (let i = 0; i < bytes.length; i += 16384) {
    raw += String.fromCharCode(...bytes.subarray(i, i + 16384));
  }
  return btoa(raw);
}

export function formatAttachmentSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${Math.max(1, Math.ceil(bytes / 1024))} KiB`;
}

export function supportsExternalUploads(opts: {
  agent: ChatAgent;
  isOrigin: boolean;
  text: string;
}): boolean {
  if (opts.agent !== 'claude-code') return false;
  if (opts.isOrigin) return false;
  if (nativeChatCommand(opts.agent, opts.text)) return false;
  return true;
}

/**
 * Validates picker, dropped, or pasted files through a single path.
 * Preserves legacy inline attachments (images and small UTF-8 text up to 128 KiB / 4 MiB total)
 * and stages larger UTF-8 text files (up to 20 MiB combined) when `allowLargeText` is true.
 */
export async function validateAndPartitionChatFiles(
  existingInline: readonly DraftFile[],
  existingUploads: readonly StagedDraftUpload[],
  incoming: readonly File[],
  opts: { allowLargeText: boolean },
): Promise<{ inline: DraftFile[]; uploads: StagedDraftUpload[] }> {
  const existingCount = existingInline.length + existingUploads.length;
  if (existingCount + incoming.length > CHAT_FILE_LIMIT) {
    throw new Error('Attach up to four files in total.');
  }

  let inlineBytes = existingInline.reduce((sum, f) => sum + f.bytes, 0);
  let inlineTextBytes = existingInline.reduce((sum, f) => sum + (f.image ? 0 : f.bytes), 0);
  let combinedBytes = inlineBytes + existingUploads.reduce((sum, f) => sum + f.bytes, 0);

  const addedInline: DraftFile[] = [];
  const addedUploads: StagedDraftUpload[] = [];

  for (const file of incoming) {
    if (isPdf(file)) throw new Error('PDFs can be shared as paths. Drop the PDF into desktop Chat or paste its full path.');
    if (!file.name || !file.name.trim() || file.name.length > 255 || /[\x00-\x1f/\\\x7f]/.test(file.name)) {
      throw new Error('Invalid file name.');
    }
    if (!file.size) {
      throw new Error('Empty files cannot be attached. Remove ' + file.name + ' and try again.');
    }
    const maxAllowed = opts.allowLargeText ? CHAT_UPLOAD_FILE_LIMIT : CHAT_BYTE_LIMIT;
    if (file.size > maxAllowed) {
      throw new Error(
        opts.allowLargeText
          ? `${file.name} exceeds the 20 MiB file limit.`
          : 'Attachments exceed 4 MiB.',
      );
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    const image = sniffImageMime(bytes, file.type);

    if (image) {
      if (inlineBytes + bytes.length > CHAT_BYTE_LIMIT) {
        throw new Error('Image and inline attachments exceed 4 MiB.');
      }
      if (combinedBytes + bytes.length > CHAT_UPLOAD_COMBINED_LIMIT) {
        throw new Error('Attachments exceed 20 MiB.');
      }
      inlineBytes += bytes.length;
      combinedBytes += bytes.length;
      addedInline.push({ name: file.name, data: encodeBase64(bytes), bytes: bytes.length, image });
      continue;
    }

    // Text file validation.
    if (!opts.allowLargeText && (bytes.length > CHAT_TEXT_LIMIT || inlineTextBytes + bytes.length > CHAT_TEXT_LIMIT)) {
      throw new Error('Large text files (up to 20 MiB) are supported in local Claude Chat only. Use UTF-8 text up to 128 KiB here.');
    }
    if (combinedBytes + bytes.length > (opts.allowLargeText ? CHAT_UPLOAD_COMBINED_LIMIT : CHAT_BYTE_LIMIT)) {
      throw new Error(opts.allowLargeText ? 'Attachments exceed 20 MiB.' : 'Attachments exceed 4 MiB.');
    }
    try { validateUtf8Bytes(bytes); }
    catch (error) {
      if (error instanceof Error) throw new Error(file.name + ' · ' + error.message);
      throw error;
    }

    const fitsInline =
      inlineTextBytes + bytes.length <= CHAT_TEXT_LIMIT &&
      inlineBytes + bytes.length <= CHAT_BYTE_LIMIT;

    if (fitsInline) {
      inlineBytes += bytes.length;
      inlineTextBytes += bytes.length;
      combinedBytes += bytes.length;
      addedInline.push({ name: file.name, data: encodeBase64(bytes), bytes: bytes.length });
    } else {
      combinedBytes += bytes.length;
      addedUploads.push({
        name: file.name,
        file,
        bytes: bytes.length,
        mime: inferTextMime(file.name),
      });
    }
  }

  return { inline: addedInline, uploads: addedUploads };
}

function normalizePathForCompare(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/\/+$/, '');
}

function isInsideProject(candidatePath: string, projectCwd: string): boolean {
  const trimmedCwd = projectCwd.trim();
  if (!trimmedCwd) return false;
  const normCandidate = normalizePathForCompare(candidatePath);
  const normCwd = normalizePathForCompare(trimmedCwd);
  if (!normCwd) return false;
  return normCandidate === normCwd || normCandidate.startsWith(normCwd + '/');
}

function unescapeShellPath(raw: string): string {
  return raw.replace(/\\([ ()[\]{}'"&;!#$*?~])/g, '$1');
}

function extractBaseName(displayPath: string): string {
  const normalized = displayPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function trimTrailingPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0 && /[.,;:!?)}\]]/.test(raw[end - 1]!)) {
    end--;
  }
  return raw.slice(0, end);
}

function isLikelyFileCandidate(displayPath: string): boolean {
  if (!displayPath || /[\/\\]$/.test(displayPath)) return false;
  if (/^\/\//.test(displayPath)) return false;
  const base = extractBaseName(displayPath);
  if (!base || base === '.' || base === '..' || /\.pdf$/i.test(base)) return false;
  // Require at least two segments for POSIX root paths to avoid matching slash commands or short tokens.
  if (displayPath.startsWith('/')) {
    const parts = displayPath.split('/').filter(Boolean);
    if (parts.length < 2) return false;
    // Ignore obvious local API route paths.
    if (parts[0] === 'api' || parts[0] === 'ws') return false;
  } else if (displayPath.startsWith('~/')) {
    const parts = displayPath.slice(2).split('/').filter(Boolean);
    if (parts.length < 1) return false;
  } else if (/^[A-Za-z]:[\\/]/.test(displayPath)) {
    const parts = displayPath.slice(3).split(/[\\/]/).filter(Boolean);
    if (parts.length < 1) return false;
  } else {
    return false;
  }
  // Must have a plausible filename extension (prevents false positives on folders or prose like /a/b).
  return /\.[A-Za-z0-9]{1,12}$/.test(base);
}

function findPathInLine(line: string, lineOffset: number, projectCwd: string): ExternalPathHint | null {
  // Never trigger on quoted assistant/tool passages (e.g., via Quote button).
  if (/^\s*>/.test(line)) return null;

  // 1. Quoted absolute or home path (supports arbitrary spaces and Unicode).
  const quotedRe = /(?:^|[\s(\[])(["'])((?:\/|~\/|[A-Za-z]:[\\/])[^"'\r\n]+?)\1(?=$|[\s.,;:!?)\]])/g;
  for (const match of line.matchAll(quotedRe)) {
    const full = match[0]!;
    const quote = match[1]!;
    const inner = match[2]!;
    const quoteOffset = full.indexOf(quote);
    const start = lineOffset + (match.index ?? 0) + quoteOffset;
    const raw = quote + inner + quote;
    const displayPath = inner.trim();
    if (!isLikelyFileCandidate(displayPath)) continue;
    if (isInsideProject(displayPath, projectCwd)) continue;
    return {
      start,
      end: start + raw.length,
      raw,
      displayPath,
      expectedName: extractBaseName(displayPath),
    };
  }

  // 2. Unquoted path with spaces and Unicode ending in a file extension (e.g. pasted directly from Finder/Explorer).
  // Matches from start-of-line or whitespace up to a file extension followed by whitespace/punctuation/end.
  const spacedRe = /(?:^|[\s(\[])((?:\/|~\/|[A-Za-z]:[\\/])(?:[^\r\n"'<>|]*?)\.[A-Za-z0-9]{1,12})(?=$|[\s.,;:!?)\]])/g;
  for (const match of line.matchAll(spacedRe)) {
    const full = match[0]!;
    const candidateRaw = match[1]!;
    const innerOffset = full.indexOf(candidateRaw);
    const absoluteStart = (match.index ?? 0) + innerOffset;
    // Skip URLs (https://..., file://...) or @mentions (@/path/...).
    const before = line.slice(0, absoluteStart);
    if (/(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*|@)$/.test(before)) continue;
    const trimmed = trimTrailingPunctuation(candidateRaw);
    const unescaped = unescapeShellPath(trimmed);
    // Avoid swallowing earlier prose before a second path or unrelated text containing multiple slashes:
    // if the candidate has spaces without backslash escapes, reject if it contains obvious prompt-clause separators
    // like newlines or multiple consecutive spaces, or starts with a segment containing a colon/question mark.
    if (/\s{2,}/.test(unescaped)) continue;
    if (!isLikelyFileCandidate(unescaped)) continue;
    if (isInsideProject(unescaped, projectCwd)) continue;
    const start = lineOffset + absoluteStart;
    return {
      start,
      end: start + trimmed.length,
      raw: trimmed,
      displayPath: unescaped,
      expectedName: extractBaseName(unescaped),
    };
  }

  return null;
}

/**
 * Recognizes a likely standalone external file path in the user's draft text using string analysis only.
 * Never accesses the filesystem or makes network/IPC calls.
 */
export function detectExternalPathHint(draftText: string, projectCwd: string, pathTokens?: string[]): ExternalPathHint | null {
  if (!draftText || !draftText.trim()) return null;
  // Preserve offsets for any other hints while skipping explicit Insert file path selections.
  if (pathTokens?.length) {
    const inserted = new Set(pathTokens);
    draftText = draftText.replace(/"(?:[^"\\\n]|\\.)*"/g, token => inserted.has(token) ? ' '.repeat(token.length) : token);
  }
  // Never trigger on leading slash commands.
  if (/^\s*\/\S+/.test(draftText) && !/^\s*\/[^\s/]+\/[^\s/]/.test(draftText)) return null;

  const lines = draftText.split('\n');
  let offset = 0;
  for (const line of lines) {
    const hint = findPathInLine(line, offset, projectCwd);
    if (hint) return hint;
    offset += line.length + 1;
  }
  return null;
}

export function isPathMismatch(expectedName: string, selectedName: string): boolean {
  return expectedName.normalize('NFC') !== selectedName.normalize('NFC');
}

export function replacePathWithAttachmentLabel(
  draftText: string,
  hint: ExternalPathHint,
  selectedName: string,
): string {
  const label = `[attached file: ${selectedName}]`;
  if (draftText.slice(hint.start, hint.end) === hint.raw) {
    return draftText.slice(0, hint.start) + label + draftText.slice(hint.end);
  }
  const idx = draftText.indexOf(hint.raw);
  if (idx >= 0) {
    return draftText.slice(0, idx) + label + draftText.slice(idx + hint.raw.length);
  }
  return draftText;
}

export interface UploadTurnClient {
  uploadChatFile(params: {
    file: File;
    name: string;
    turnId: string;
    target: { action: 'create'; cwd: string } | { action: 'send'; chatId: string };
    signal?: AbortSignal;
    onProgress?: (loaded: number, total: number) => void;
  }): Promise<ChatUploadResponse>;
  cancelChatUpload(id: string): Promise<{ ok: true; cancelled: boolean }>;
}

/**
 * Uploads all staged large text files for a single turn on Send.
 * Cancels any already-uploaded references if a later upload fails or the user aborts.
 */
export async function uploadDraftFilesForTurn(params: {
  client: UploadTurnClient;
  uploads: readonly StagedDraftUpload[];
  turnId: string;
  target: { action: 'create'; cwd: string } | { action: 'send'; chatId: string };
  signal: AbortSignal;
  onProgress?: (progress: UploadProgress) => void;
}): Promise<string[]> {
  const { client, uploads, turnId, target, signal, onProgress } = params;
  const uploadedIds: string[] = [];
  const totalBytes = uploads.reduce((sum, u) => sum + u.bytes, 0) || 1;
  let completedBytes = 0;

  try {
    for (let i = 0; i < uploads.length; i++) {
      if (signal.aborted) {
        throw new DOMException('Upload cancelled.', 'AbortError');
      }
      const item = uploads[i]!;
      onProgress?.({
        index: i + 1,
        count: uploads.length,
        name: item.name,
        loaded: completedBytes,
        total: totalBytes,
        percent: Math.min(99, Math.round((completedBytes / totalBytes) * 100)),
      });

      const response = await client.uploadChatFile({
        file: item.file,
        name: item.name,
        turnId,
        target,
        signal,
        onProgress: (loaded) => {
          const aggregate = Math.min(totalBytes, completedBytes + loaded);
          onProgress?.({
            index: i + 1,
            count: uploads.length,
            name: item.name,
            loaded: aggregate,
            total: totalBytes,
            percent: Math.min(100, Math.round((aggregate / totalBytes) * 100)),
          });
        },
      });
      uploadedIds.push(response.id);
      completedBytes += item.bytes;
    }
    return uploadedIds;
  } catch (err) {
    await Promise.allSettled(uploadedIds.map(id => client.cancelChatUpload(id)));
    throw err;
  }
}
