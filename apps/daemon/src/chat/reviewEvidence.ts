import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ChatFileChange, ChatReviewReasonCode } from '@agentvan/shared';
import { containsSecret } from '../summarizer.ts';

export const REVIEW_MAX_FILES = 20;
export const REVIEW_MAX_BYTES = 64 * 1024;
const EXCERPT_CONTEXT_RADIUS = 12;

const UNSAFE_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD\u202a-\u202e\u2066-\u2069]|\r(?!\n)/;
const UNSAFE_PATH_CHARS = /[\\:"\t\r\n\x00-\x1f\x7f\uFFFD\u202a-\u202e\u2066-\u2069]/;
const SENSITIVE_SEGMENT = /^(?:\.git$|\.gitmodules$|\.gitattributes$|\.env|\.ssh|\.npmrc|\.netrc|\.aws$|\.gnupg$|id_rsa|id_ed25519|credentials(?:\..+)?$|secrets?(?:\..+)?$)|\.(?:key|pem|p12|pfx|p8|jks|keystore|kdbx|env)$/i;
const PRIVATE_KEY_HEADER = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const BINARY_MARKER_RE = /^(?:GIT binary patch|Binary files .+ differ)$/;
const UNSUPPORTED_HEADER_RE = /^(?:rename from |rename to |copy from |copy to |similarity index |dissimilarity index |old mode |new mode |new file mode 120000|deleted file mode 120000|new file mode 160000|deleted file mode 160000|Subproject commit )/;

export interface ReviewPatchLine {
  lineId: string;
  kind: 'context' | 'add' | 'del';
  prefix: ' ' | '+' | '-';
  content: string;
  oldLine?: number;
  newLine?: number;
  hunkIndex: number;
}

export interface ReviewPatchHunk {
  header: string;
  lines: ReviewPatchLine[];
}

export interface ReviewPatch {
  patchId: string;
  ordinal: number;
  itemId: string;
  path: string;
  kind: 'add' | 'update' | 'delete';
  hunks: ReviewPatchHunk[];
  linesById: ReadonlyMap<string, ReviewPatchLine>;
}

export interface ResolvedReviewAnchor {
  patchId: string;
  patchOrdinal: number;
  lineId: string;
  lineNumber?: number;
  path: string;
  excerpt: string;
  highlightLine: number;
}

export interface FrozenReviewEvidence {
  readonly chatId: string;
  readonly turnId: string;
  readonly digest: string;
  readonly serialized: string;
  readonly byteLength: number;
  readonly fileCount: number;
  readonly patchCount: number;
  readonly patches: readonly ReviewPatch[];
  readContext?(files: string[]): Promise<string>;
  resolveAnchor(patchId: string, lineId: string): ResolvedReviewAnchor | null;
}

export interface RejectedReviewEvidence {
  readonly ok: false;
  readonly reasonCode: ChatReviewReasonCode;
  readonly reason: string;
}

export type ReviewEvidenceResult =
  | { readonly ok: true; readonly evidence: FrozenReviewEvidence }
  | RejectedReviewEvidence;

/** Languages where a string literal is always quoted. Config, shell and prose keep the strict check. */
export function isSourceCode(file: string): boolean {
  return /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|vue|svelte)$/i.test(file);
}

export function hasSecret(text: string, sourceCode = false): boolean {
  return PRIVATE_KEY_HEADER.test(text) || containsSecret(text, sourceCode);
}

function hasSafePathComponents(cwd: string, parts: string[]): boolean {
  try {
    // ChatService supplies a canonical root. Reject aliases, including dangling
    // links and links to sensitive files inside the project. Deleted files may be absent.
    if (fs.realpathSync(cwd) !== cwd || !fs.statSync(cwd).isDirectory()) return false;
    let current = cwd;
    for (const part of parts) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!stat) break;
      if (stat.isSymbolicLink()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function normalizeReviewPath(
  cwd: string,
  rawPath: string,
): { ok: true; path: string } | { ok: false; reasonCode: ChatReviewReasonCode; reason: string } {
  if (typeof rawPath !== 'string' || !rawPath || UNSAFE_PATH_CHARS.test(rawPath) || rawPath.split('/').includes('..')) {
    return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because a changed file path is unsafe.' };
  }
  const abs = path.resolve(cwd, rawPath);
  const relRaw = path.relative(cwd, abs);
  const rel = relRaw.split(path.sep).join('/');
  if (!rel || rel === '.' || rel.startsWith('../') || rel === '..' || path.isAbsolute(relRaw)) {
    return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because a changed file escapes the project directory.' };
  }
  const parts = rel.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[. ]$/.test(part)) {
      return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because a changed file path has an unsafe segment.' };
    }
    if (SENSITIVE_SEGMENT.test(part)) {
      return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because a changed file is a sensitive path.' };
    }
  }
  if (!hasSafePathComponents(cwd, parts)) {
    return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because a changed file path could not be verified.' };
  }
  if (hasSecret(rel)) {
    return { ok: false, reasonCode: 'secret_detected', reason: 'Skipped review because a file path matched a secret pattern.' };
  }
  return { ok: true, path: rel };
}

export function parseCodexPatch(
  rawDiff: string,
  kind: ChatFileChange['kind'],
  sourceCode = false,
): { ok: true; hunks: ReviewPatchHunk[]; linesById: Map<string, ReviewPatchLine> } | { ok: false; reasonCode: ChatReviewReasonCode; reason: string } {
  if (!['add', 'update', 'delete'].includes(kind)) {
    return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because the patch operation is unsupported.' };
  }
  // Add and delete carry literal file bodies, so an empty file such as __init__.py is valid.
  if (typeof rawDiff !== 'string' || (kind === 'update' && !rawDiff.trim())) {
    return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because an applied patch was empty.' };
  }
  if (UNSAFE_TEXT.test(rawDiff)) {
    return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because an applied patch contains binary or unsafe control characters.' };
  }
  // Hunk headers can contain source context and are sent to the reviewer too.
  if (hasSecret(rawDiff, sourceCode)) {
    return { ok: false, reasonCode: 'secret_detected', reason: 'Skipped review because an applied patch matched a secret pattern.' };
  }
  const normalized = rawDiff.replace(/\r\n/g, '\n');
  const lines = normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n');
  // Codex sends the entire file as literal text for add/delete. Only updates
  // carry a diff. Prefix every content line before interpreting any headers.
  const rawLines = kind === 'update' ? lines : [
    kind === 'add' ? '@@ -0,0 +1,' + lines.length + ' @@' : '@@ -1,' + lines.length + ' +0,0 @@',
    ...lines.map(line => (kind === 'add' ? '+' : '-') + line),
  ];

  const hunks: ReviewPatchHunk[] = [];
  const linesById = new Map<string, ReviewPatchLine>();
  let currentHunk: ReviewPatchHunk | null = null;
  let oldLine: number | undefined;
  let newLine: number | undefined;
  let sawHeaderBlock = false;
  let inHeaders = true;
  let diffGitCount = 0;
  let lineCounter = 0;
  let changeLineCount = 0;

  const ensureHunk = (header: string) => {
    const hunk: ReviewPatchHunk = { header, lines: [] };
    hunks.push(hunk);
    currentHunk = hunk;
  };

  for (const line of rawLines) {
    if (BINARY_MARKER_RE.test(line)) {
      return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because an applied patch is binary.' };
    }
    if (UNSUPPORTED_HEADER_RE.test(line)) {
      return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because an applied patch contains an unsupported mode or move.' };
    }
    if (line.startsWith('diff --git ')) {
      diffGitCount += 1;
      if (diffGitCount > 1 || !inHeaders) {
        return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because an applied patch has an ambiguous multi-file format.' };
      }
      sawHeaderBlock = true;
      continue;
    }
    if (inHeaders) {
      if (
        /^index [0-9a-f]{4,64}\.\.[0-9a-f]{4,64}( 100(?:644|755))?$/.test(line) ||
        line === 'new file mode 100644' ||
        line === 'new file mode 100755' ||
        line === 'deleted file mode 100644' ||
        line === 'deleted file mode 100755'
      ) {
        sawHeaderBlock = true;
        continue;
      }
      if (line.startsWith('--- ') || line.startsWith('+++ ')) {
        sawHeaderBlock = true;
        continue;
      }
    }

    if (line.startsWith('@@')) {
      inHeaders = false;
      const match = HUNK_HEADER_RE.exec(line);
      if (match) {
        oldLine = Number(match[1]);
        newLine = Number(match[3]);
      } else if (line === '@@' || /^@@\s+.*$/.test(line)) {
        // Codex apply_patch style contextless hunk header without line numbers.
        oldLine = undefined;
        newLine = undefined;
      } else {
        return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because a patch hunk header is malformed.' };
      }
      ensureHunk(line);
      continue;
    }

    if (line === '\\ No newline at end of file') {
      if (!currentHunk) {
        return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because a patch format is ambiguous.' };
      }
      continue;
    }

    const prefix = line[0];
    if (prefix === '+' || prefix === '-' || prefix === ' ') {
      if (inHeaders && sawHeaderBlock) {
        // A unified header block (diff --git / --- / +++) must transition via @@ before diff lines.
        return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because a patch with file headers is missing a hunk header.' };
      }
      inHeaders = false;
      if (!currentHunk) {
        oldLine = undefined;
        newLine = undefined;
        ensureHunk('@@');
      }
      lineCounter += 1;
      const lineId = `L${lineCounter}`;
      const content = line.slice(1);
      let entry: ReviewPatchLine;
      if (prefix === '+') {
        changeLineCount += 1;
        entry = {
          lineId,
          kind: 'add',
          prefix: '+',
          content,
          ...(newLine !== undefined ? { newLine } : {}),
          hunkIndex: hunks.length - 1,
        };
        if (newLine !== undefined) newLine += 1;
      } else if (prefix === '-') {
        changeLineCount += 1;
        entry = {
          lineId,
          kind: 'del',
          prefix: '-',
          content,
          ...(oldLine !== undefined ? { oldLine } : {}),
          hunkIndex: hunks.length - 1,
        };
        if (oldLine !== undefined) oldLine += 1;
      } else {
        entry = {
          lineId,
          kind: 'context',
          prefix: ' ',
          content,
          ...(oldLine !== undefined ? { oldLine } : {}),
          ...(newLine !== undefined ? { newLine } : {}),
          hunkIndex: hunks.length - 1,
        };
        if (oldLine !== undefined) oldLine += 1;
        if (newLine !== undefined) newLine += 1;
      }
      currentHunk!.lines.push(entry);
      linesById.set(lineId, entry);
      continue;
    }

    return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because an applied patch contains an unrecognized line format.' };
  }

  if (hunks.length === 0 || changeLineCount === 0) {
    return { ok: false, reasonCode: 'unsupported_patch', reason: 'Skipped review because an applied patch had no changed lines.' };
  }
  return { ok: true, hunks, linesById };
}

function serializePatch(patch: ReviewPatch): string {
  const out: string[] = [
    `PATCH ${patch.patchId} (ordinal ${patch.ordinal}) ${patch.kind.toUpperCase()} ${patch.path}`,
  ];
  for (const hunk of patch.hunks) {
    out.push(hunk.header);
    for (const line of hunk.lines) {
      const coord = line.kind === 'del'
        ? (line.oldLine !== undefined ? ` old:${line.oldLine}` : '')
        : (line.newLine !== undefined ? ` line:${line.newLine}` : '');
      out.push(`[${line.lineId}${coord}] ${line.prefix}${line.content}`);
    }
  }
  return out.join('\n');
}

function formatHunkExcerpt(hunk: ReviewPatchHunk, targetLineId: string): { excerpt: string; highlightLine: number } {
  const targetIdx = hunk.lines.findIndex(l => l.lineId === targetLineId);
  const start = Math.max(0, targetIdx - EXCERPT_CONTEXT_RADIUS);
  const end = Math.min(hunk.lines.length, targetIdx + EXCERPT_CONTEXT_RADIUS + 1);
  const slice = hunk.lines.slice(start, end);
  const lines: string[] = [hunk.header];
  for (const l of slice) {
    lines.push(`${l.prefix}${l.content}`);
  }
  // Header is line 1; target line is 1 + (targetIdx - start) + 1.
  const highlightLine = 2 + (targetIdx - start);
  return { excerpt: lines.join('\n'), highlightLine };
}

export class ReviewEvidenceCollector {
  private readonly seenItems = new Set<string>();
  private readonly files = new Set<string>();
  private readonly patches: ReviewPatch[] = [];
  private readonly serializedBlocks: string[] = [];
  private byteLength = 0;
  private rejected: RejectedReviewEvidence | null = null;
  private frozen = false;

  constructor(
    readonly chatId: string,
    readonly turnId: string,
    private readonly cwd: string,
    private readonly maxFiles = REVIEW_MAX_FILES,
    private readonly maxBytes = REVIEW_MAX_BYTES,
  ) {}

  get isRejected(): boolean {
    return this.rejected !== null;
  }

  get rejection(): RejectedReviewEvidence | null {
    return this.rejected;
  }

  get patchCount(): number {
    return this.patches.length;
  }

  get fileCount(): number {
    return this.files.size;
  }

  private fail(reasonCode: ChatReviewReasonCode, reason: string): void {
    if (this.rejected) return;
    this.rejected = { ok: false, reasonCode, reason };
    // Discard buffered patch text immediately on rejection or overflow.
    this.patches.length = 0;
    this.serializedBlocks.length = 0;
    this.files.clear();
    this.byteLength = 0;
  }

  recordInvalidEvidence(reason = 'Skipped review because the applied patch could not be verified.'): void {
    if (this.frozen) return;
    this.fail('invalid_evidence', reason);
  }

  record(itemId: string | undefined, changes: readonly ChatFileChange[] | undefined): void {
    if (this.frozen || this.rejected) return;
    if (!itemId || typeof itemId !== 'string') {
      this.fail('invalid_evidence', 'Skipped review because an applied patch is missing its item identifier.');
      return;
    }
    if (this.seenItems.has(itemId)) {
      // Deduplicate repeated completion events for the same item.
      return;
    }
    this.seenItems.add(itemId);
    if (!Array.isArray(changes) || changes.length === 0) {
      this.fail('invalid_evidence', 'Skipped review because an applied patch has no change details.');
      return;
    }

    for (const change of changes) {
      if (change.moveTo !== undefined) {
        this.fail('unsupported_patch', 'Skipped review because moved or renamed files are not supported.');
        return;
      }
      const norm = normalizeReviewPath(this.cwd, change.path);
      if (!norm.ok) {
        this.fail(norm.reasonCode, norm.reason);
        return;
      }
      if (Buffer.byteLength(change.diff, 'utf8') > this.maxBytes) {
        this.fail('limit_bytes', `Skipped review because an applied patch exceeds ${Math.round(this.maxBytes / 1024)} KiB.`);
        return;
      }
      const parsed = parseCodexPatch(change.diff, change.kind, isSourceCode(norm.path));
      if (!parsed.ok) {
        // A comparison can span 128 files. Name the one that stopped it.
        this.fail(parsed.reasonCode, parsed.reason.replace(/\.$/, '') + ' (' + norm.path + ').');
        return;
      }

      if (!this.files.has(norm.path) && this.files.size + 1 > this.maxFiles) {
        this.fail('limit_files', `Skipped review because the turn edited more than ${this.maxFiles} files.`);
        return;
      }

      const ordinal = this.patches.length + 1;
      const patchObj: ReviewPatch = {
        patchId: `p${ordinal}`,
        ordinal,
        itemId,
        path: norm.path,
        kind: change.kind,
        hunks: parsed.hunks,
        linesById: parsed.linesById,
      };
      const block = serializePatch(patchObj);
      const sepBytes = this.serializedBlocks.length > 0 ? 2 : 0; // "\n\n"
      const blockBytes = Buffer.byteLength(block, 'utf8');
      if (this.byteLength + sepBytes + blockBytes > this.maxBytes) {
        this.fail('limit_bytes', `Skipped review because the applied patches exceed ${Math.round(this.maxBytes / 1024)} KiB.`);
        return;
      }

      this.files.add(norm.path);
      this.patches.push(patchObj);
      this.serializedBlocks.push(block);
      this.byteLength += sepBytes + blockBytes;
    }
  }

  discard(): void {
    this.patches.length = 0;
    this.serializedBlocks.length = 0;
    this.files.clear();
    this.byteLength = 0;
    this.frozen = true;
  }

  freeze(): ReviewEvidenceResult {
    this.frozen = true;
    if (this.rejected) return this.rejected;
    if (this.patches.length === 0) {
      return { ok: false, reasonCode: 'no_patches', reason: 'No applied patches to review in this turn.' };
    }

    const serialized = this.serializedBlocks.join('\n\n');
    const byteLength = Buffer.byteLength(serialized, 'utf8');
    if (byteLength > this.maxBytes) {
      this.fail('limit_bytes', `Skipped review because the applied patches exceed ${Math.round(this.maxBytes / 1024)} KiB.`);
      return this.rejected!;
    }
    const digest = createHash('sha256').update(serialized, 'utf8').digest('hex');
    const frozenPatches = Object.freeze([...this.patches]);
    const byPatchId = new Map(frozenPatches.map(p => [p.patchId, p]));
    const fileCount = this.files.size;
    const patchCount = frozenPatches.length;

    const evidence: FrozenReviewEvidence = {
      chatId: this.chatId,
      turnId: this.turnId,
      digest,
      serialized,
      byteLength,
      fileCount,
      patchCount,
      patches: frozenPatches,
      resolveAnchor(patchId: string, lineId: string): ResolvedReviewAnchor | null {
        const patchObj = byPatchId.get(patchId);
        if (!patchObj) return null;
        const line = patchObj.linesById.get(lineId);
        if (!line) return null;
        const hunk = patchObj.hunks[line.hunkIndex];
        if (!hunk) return null;
        const { excerpt, highlightLine } = formatHunkExcerpt(hunk, lineId);
        const lineNumber = line.kind === 'del' ? line.oldLine : line.newLine;
        return {
          patchId: patchObj.patchId,
          patchOrdinal: patchObj.ordinal,
          lineId: line.lineId,
          ...(lineNumber !== undefined ? { lineNumber } : {}),
          path: patchObj.path,
          excerpt,
          highlightLine,
        };
      },
    };
    return { ok: true, evidence };
  }
}

/** Split large project comparisons at line boundaries without renumbering citations. */
export function reviewBatches(evidence: FrozenReviewEvidence, limit = 192 * 1024): FrozenReviewEvidence[] {
  if (evidence.byteLength <= limit) return [evidence];
  const batches: FrozenReviewEvidence[] = [];
  let lines: string[] = [];
  let keys = new Set<string>();
  let size = 0;
  function flush() {
    if (!keys.size) return;
    const serialized = lines.join('\n');
    const visible = keys;
    batches.push({
      ...evidence, serialized, byteLength: Buffer.byteLength(serialized),
      resolveAnchor: (patchId, lineId) => visible.has(patchId + ':' + lineId)
        ? evidence.resolveAnchor(patchId, lineId) : null,
    });
    lines = [];
    keys = new Set();
    size = 0;
  }
  function append(line: string) {
    lines.push(line);
    size += Buffer.byteLength(line) + 1;
  }
  for (const patch of evidence.patches) {
    const block = serializePatch(patch);
    if (size + Buffer.byteLength(block) + 2 > limit) flush();
    const [header, ...body] = block.split('\n');
    if (lines.length) append('');
    append(header!);
    let hunk = '';
    let pendingHeader = false;
    for (const line of body) {
      if (line.startsWith('@@')) {
        hunk = line;
        pendingHeader = true;
        continue;
      }
      const id = /^\[(L\d+)[\] ]/.exec(line)?.[1];
      if (!id || Buffer.byteLength(line) + Buffer.byteLength(header!) + Buffer.byteLength(hunk) + 3 > limit) {
        throw new Error('Review line too large.');
      }
      if (size + Buffer.byteLength(line) + (pendingHeader ? Buffer.byteLength(hunk) + 1 : 0) + 1 > limit) {
        flush();
        append(header!);
        pendingHeader = true;
      }
      if (pendingHeader) append(hunk);
      pendingHeader = false;
      append(line);
      keys.add(patch.patchId + ':' + id);
    }
  }
  flush();
  return batches;
}
