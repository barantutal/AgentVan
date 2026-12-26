import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  parseReplyImageLinks,
  REPLY_IMAGE_LIMITS,
  type ChatSummary,
  type ChatTurn,
  type ReplyImageMime,
  type ReplyImageRef,
  type ReplyImageScope,
  type ReplyImageStatus,
  type TranscriptItem,
} from '@agentvan/shared';
import type { DB } from '../db.ts';
import type { ProjectCatalog } from '../projects.ts';
import type { Store } from '../store.ts';
import { extensionForMime, inspectImageBytes, matchesImageSignature, sanitizeDownloadFilename } from './imageInspect.ts';

export class ReplyImageError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface ReplyImageRow {
  id: string;
  scope: ReplyImageScope;
  conversation_id: string;
  turn_id: string;
  item_id: string;
  href: string;
  caption: string;
  filename: string;
  source_kind: 'project' | 'turn-output' | 'imported' | 'external';
  source_path: string | null;
  blob_digest: string | null;
  mime: ReplyImageMime | null;
  width: number | null;
  height: number | null;
  bytes: number | null;
  status: ReplyImageStatus;
  reason: string | null;
  can_import: number;
  created_at: string;
  updated_at: string;
}

interface ChatAccessor {
  get(id: string): ChatSummary;
  turns(id: string): ChatTurn[];
}

export interface ReplyImageServiceDeps {
  db: DB;
  home: string;
  catalog?: ProjectCatalog;
  store?: Store;
  chats?: ChatAccessor;
  maxArtifactBytes?: number;
}

export interface ServedReplyImage {
  bytes: Buffer;
  mime: ReplyImageMime;
  filename: string;
  downloadName: string;
  width: number;
  height: number;
}

const IMAGE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const TURN_DIR_RE = /^turn-[A-Za-z0-9_-]{6,}$/;
const SENSITIVE_FILE_RE = /^(?:\.env(?:\..+)?|.+\.(?:pem|key|p12|pfx))$/i;

function nowIso(): string {
  return new Date().toISOString();
}

function removeTreeNoFollow(target: string): void {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fs.unlinkSync(target);
    return;
  }
  for (const entry of fs.readdirSync(target)) {
    const child = path.join(target, entry);
    const childStat = fs.lstatSync(child, { throwIfNoEntry: false });
    if (!childStat) continue;
    if (childStat.isDirectory() && !childStat.isSymbolicLink()) {
      removeTreeNoFollow(child);
    } else {
      fs.unlinkSync(child);
    }
  }
  fs.rmdirSync(target);
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function hasDisallowedSegments(rawPath: string): boolean {
  if (!rawPath || /[\x00-\x1f\x7f\\]/.test(rawPath)) return true;
  const trimmed = rawPath.replace(/^\/+/, '');
  const parts = trimmed.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p === '.git')) return true;
  const base = parts[parts.length - 1] ?? '';
  return SENSITIVE_FILE_RE.test(base);
}

function safeRealDir(raw: string | null | undefined): string | null {
  if (!raw || !path.isAbsolute(raw)) return null;
  try {
    const real = fs.realpathSync.native(raw);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

// A fresh catalog can follow a replacement symlink too. Never let a recorded
// project path silently grant preview access to its new destination.
function projectRoot(raw: string | null | undefined): string | null {
  const real = safeRealDir(raw);
  return real && raw && real === path.resolve(raw) ? real : null;
}

function readRawRegularFile(realPath: string):
  | { ok: true; bytes: Buffer }
  | { ok: false; status: ReplyImageStatus; reason: string } {
  let fd: number;
  try {
    // Opening a FIFO synchronously without a writer would block the daemon before fstat.
    fd = fs.openSync(realPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, status: 'missing', reason: 'Image file could not be found.' };
    }
    if (code === 'ELOOP') {
      return { ok: false, status: 'denied', reason: 'Symbolic link target cannot be read.' };
    }
    return { ok: false, status: 'denied', reason: 'Image file cannot be opened.' };
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, status: 'denied', reason: 'Target is not a regular file.' };
    }
    if (stat.size === 0) {
      return { ok: false, status: 'invalid', reason: 'Image file is empty.' };
    }
    if (stat.size > REPLY_IMAGE_LIMITS.maxBytes) {
      return {
        ok: false,
        status: 'oversized',
        reason: `Image exceeds the ${Math.round(REPLY_IMAGE_LIMITS.maxBytes / (1024 * 1024))} MiB size limit.`,
      };
    }

    const cap = REPLY_IMAGE_LIMITS.maxBytes + 1;
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(stat.size + 1, 64 * 1024));
    while (true) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, cap - total), null);
      if (n <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      total += n;
      if (total > REPLY_IMAGE_LIMITS.maxBytes) {
        return {
          ok: false,
          status: 'oversized',
          reason: `Image exceeds the ${Math.round(REPLY_IMAGE_LIMITS.maxBytes / (1024 * 1024))} MiB size limit.`,
        };
      }
    }

    const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    return { ok: true, bytes };
  } finally {
    fs.closeSync(fd);
  }
}

function readRegularImageFile(realPath: string):
  | { ok: true; bytes: Buffer; mime: ReplyImageMime; width: number; height: number; byteLength: number }
  | { ok: false; status: ReplyImageStatus; reason: string } {
  const raw = readRawRegularFile(realPath);
  if (!raw.ok) return raw;
  const inspected = inspectImageBytes(raw.bytes);
  if (!inspected.ok) {
    return { ok: false, status: inspected.status, reason: inspected.reason };
  }
  return {
    ok: true,
    bytes: raw.bytes,
    mime: inspected.mime,
    width: inspected.width,
    height: inspected.height,
    byteLength: inspected.bytes,
  };
}

export class ReplyImageService {
  private readonly db: DB;
  private readonly home: string;
  private readonly turnOutputsRoot: string;
  private readonly artifactsRoot: string;
  private readonly blobsRoot: string;
  private readonly maxArtifactBytes: number;
  private readonly catalog?: ProjectCatalog;
  private readonly store?: Store;
  private chats?: ChatAccessor;
  private readonly activeTurnDirs = new Map<string, string>();
  private readonly activeTurnOutputs = new Map<string, Set<string>>();

  constructor(deps: ReplyImageServiceDeps) {
    this.db = deps.db;
    this.home = deps.home;
    this.turnOutputsRoot = path.join(deps.home, 'turn-outputs');
    this.artifactsRoot = path.join(deps.home, 'artifacts');
    this.blobsRoot = path.join(this.artifactsRoot, 'blobs');
    this.maxArtifactBytes = deps.maxArtifactBytes ?? REPLY_IMAGE_LIMITS.artifactTotalBytes;
    this.catalog = deps.catalog;
    this.store = deps.store;
    this.chats = deps.chats;
  }

  bindChats(chats: ChatAccessor): void {
    this.chats = chats;
  }

  // The configured home may itself be an alias. Nothing below it may redirect
  // cleanup or blob reads to a different directory.
  private managedDir(dir: string): string | null {
    const home = safeRealDir(this.home);
    if (!home) return null;
    const expected = path.join(home, path.relative(this.home, dir));
    return safeRealDir(dir) === expected ? expected : null;
  }

  private ensurePrivateDir(dir: string): string {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new ReplyImageError(500, 'Image storage directory is unavailable.');
    }
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore on restricted filesystems.
    }
    const real = this.managedDir(dir);
    if (!real) throw new ReplyImageError(500, 'Image storage directory is unavailable.');
    return real;
  }

  /**
   * Creates a private, owner-only per-turn output directory under `<home>/turn-outputs/turn-<id>`.
   * Agents and tools spawned for this turn receive its path in `AGENTVAN_TURN_OUTPUT_DIR`.
   */
  prepareTurnOutput(turnId: string): string {
    const safeId = turnId.replace(/[^A-Za-z0-9_-]/g, '');
    if (safeId.length < 6) throw new ReplyImageError(400, 'Invalid turn ID.');
    const root = this.ensurePrivateDir(this.turnOutputsRoot);
    const dir = path.join(root, `turn-${safeId}`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new ReplyImageError(500, 'Turn output directory is unavailable.');
    }
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
    const realDir = fs.realpathSync.native(dir);
    this.activeTurnDirs.set(turnId, realDir);
    return realDir;
  }

  registerTurnOutput(turnId: string, filePath: string): void {
    if (!path.isAbsolute(filePath)) return;
    let set = this.activeTurnOutputs.get(turnId);
    if (!set) {
      set = new Set<string>();
      this.activeTurnOutputs.set(turnId, set);
    }
    set.add(path.resolve(filePath));
  }

  releaseTurnOutput(turnId: string): void {
    const dir = this.activeTurnDirs.get(turnId);
    this.activeTurnDirs.delete(turnId);
    this.activeTurnOutputs.delete(turnId);
    if (!dir) return;
    const root = this.managedDir(this.turnOutputsRoot);
    if (!root || path.dirname(dir) !== root || !TURN_DIR_RE.test(path.basename(dir))) return;
    try {
      removeTreeNoFollow(dir);
    } catch {
      // Startup recovery sweeps any remaining directories.
    }
  }

  /**
   * Salvages any surviving turn-output screenshots and prunes partial streaming references
   * for a turn that was interrupted by a daemon restart before `recover()` sweeps `turn-outputs/`.
   */
  reconcileInterruptedTurn(chat: ChatSummary, turn: ChatTurn): void {
    let survivingTurnDir: string | undefined;
    const safeId = turn.id.replace(/[^A-Za-z0-9_-]/g, '');
    const root = this.managedDir(this.turnOutputsRoot);
    if (root && safeId.length >= 6) {
      const candidate = path.join(root, `turn-${safeId}`);
      const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (stat && stat.isDirectory() && !stat.isSymbolicLink()) {
        const real = safeRealDir(candidate);
        if (real && path.dirname(real) === root) survivingTurnDir = real;
      }
    }
    this.captureTurn(chat, turn, survivingTurnDir);
  }

  /** Removes abandoned per-turn output directories, stale staging files and orphan blobs on startup. */
  recover(): void {
    const root = this.managedDir(this.turnOutputsRoot);
    if (root) {
      for (const entry of fs.readdirSync(root)) {
        if (!TURN_DIR_RE.test(entry)) continue;
        try {
          removeTreeNoFollow(path.join(root, entry));
        } catch {
          // ignore
        }
      }
    }
    this.pruneOrphans();
  }

  /**
   * Garbage-collects unreferenced managed blobs in SQLite and on disk, plus stale `.tmp` staging files.
   * Never touches source files outside `<home>/artifacts/blobs`.
   */
  pruneOrphans(): { removedDbBlobs: number; removedFiles: number; removedTempFiles: number } {
    const orphanRows = this.db
      .prepare<[], { digest: string; ext: string }>(
        `SELECT b.digest, b.ext FROM reply_image_blobs b
         WHERE NOT EXISTS (SELECT 1 FROM reply_images r WHERE r.blob_digest = b.digest)`,
      )
      .all();

    let removedDbBlobs = 0;
    if (orphanRows.length) {
      const del = this.db.prepare('DELETE FROM reply_image_blobs WHERE digest = ?');
      this.db.transaction(() => {
        for (const row of orphanRows) {
          removedDbBlobs += del.run(row.digest).changes;
        }
      })();
    }

    let removedFiles = 0;
    let removedTempFiles = 0;
    const blobsDir = this.managedDir(this.blobsRoot);
    if (blobsDir) {
      const activeFiles = new Set(
        this.db
          .prepare<[], { digest: string; ext: string }>('SELECT digest, ext FROM reply_image_blobs')
          .all()
          .map((row) => `${row.digest}${row.ext}`),
      );

      for (const entry of fs.readdirSync(blobsDir)) {
        const full = path.join(blobsDir, entry);
        const stat = fs.lstatSync(full, { throwIfNoEntry: false });
        if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
        if (entry.endsWith('.tmp')) {
          try {
            fs.unlinkSync(full);
            removedTempFiles++;
          } catch {
            // ignore
          }
          continue;
        }
        if (/^[a-f0-9]{64}\.(?:png|jpg|webp)$/.test(entry) && !activeFiles.has(entry)) {
          try {
            fs.unlinkSync(full);
            removedFiles++;
          } catch {
            // ignore
          }
        }
      }
    }

    return { removedDbBlobs, removedFiles, removedTempFiles };
  }

  /**
   * Permanently removes all image references owned by a conversation and cleans up
   * any managed artifact blobs that are no longer referenced by any other conversation.
   * Source files in project directories are never modified or deleted.
   */
  deleteConversation(scope: ReplyImageScope, conversationId: string): { removedRefs: number; removedBlobs: number } {
    const res = this.db
      .prepare('DELETE FROM reply_images WHERE scope = ? AND conversation_id = ?')
      .run(scope, conversationId);
    const gc = this.pruneOrphans();
    return { removedRefs: res.changes, removedBlobs: gc.removedDbBlobs };
  }

  private managedArtifactBytes(): number {
    const row = this.db
      .prepare<[], { total: number }>('SELECT COALESCE(SUM(bytes), 0) AS total FROM reply_image_blobs')
      .get();
    return row?.total ?? 0;
  }

  private storeBlob(
    bytes: Buffer,
    meta: { mime: ReplyImageMime; width: number; height: number; byteLength: number },
  ): string {
    const digest = createHash('sha256').update(bytes).digest('hex');
    const ext = extensionForMime(meta.mime);
    this.ensurePrivateDir(this.artifactsRoot);
    const root = this.ensurePrivateDir(this.blobsRoot);
    const finalPath = path.join(root, `${digest}${ext}`);

    const existingDb = this.db
      .prepare<[string], { digest: string }>('SELECT digest FROM reply_image_blobs WHERE digest = ?')
      .get(digest);

    if (!fs.existsSync(finalPath)) {
      if (!existingDb && this.managedArtifactBytes() + meta.byteLength > this.maxArtifactBytes) {
        this.pruneOrphans();
        if (this.managedArtifactBytes() + meta.byteLength > this.maxArtifactBytes) {
          throw new ReplyImageError(507, 'Managed image artifact storage limit reached.');
        }
      }
      const tmpPath = path.join(root, `.${digest}-${randomBytes(8).toString('hex')}.tmp`);
      try {
        fs.writeFileSync(tmpPath, bytes, { flag: 'wx', mode: 0o600 });
        fs.renameSync(tmpPath, finalPath);
        try {
          fs.chmodSync(finalPath, 0o600);
        } catch {
          // ignore
        }
      } catch (err) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        if (!fs.existsSync(finalPath)) throw err;
      }
    }

    this.db
      .prepare(
        `INSERT OR IGNORE INTO reply_image_blobs (digest, mime, width, height, bytes, ext, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(digest, meta.mime, meta.width, meta.height, meta.byteLength, ext, nowIso());

    return digest;
  }

  private readBlobBytes(digest: string): { bytes: Buffer; mime: ReplyImageMime; width: number; height: number } | null {
    if (!/^[a-f0-9]{64}$/.test(digest)) return null;
    const blob = this.db
      .prepare<[string], { digest: string; mime: ReplyImageMime; width: number; height: number; ext: string }>(
        'SELECT digest, mime, width, height, ext FROM reply_image_blobs WHERE digest = ?',
      )
      .get(digest);
    if (!blob) return null;
    const root = this.managedDir(this.blobsRoot);
    if (!root) return null;
    const target = path.join(root, `${blob.digest}${blob.ext}`);
    if (!isInsideRoot(root, target)) return null;
    const read = readRawRegularFile(target);
    if (
      !read.ok ||
      !matchesImageSignature(read.bytes, blob.mime) ||
      createHash('sha256').update(read.bytes).digest('hex') !== digest
    ) {
      return null;
    }
    return { bytes: read.bytes, mime: blob.mime, width: blob.width, height: blob.height };
  }

  private resolveConversationRoots(scope: ReplyImageScope, conversationId: string): { primary: string; roots: string[] } | null {
    if (scope === 'chat') {
      if (!this.chats) return null;
      let chat: ChatSummary;
      try {
        chat = this.chats.get(conversationId);
      } catch {
        return null;
      }
      const primary = projectRoot(chat.cwd);
      if (!primary) return null;
      const roots = [primary];
      const checkoutRoot = projectRoot(chat.checkoutRoot);
      if (checkoutRoot && checkoutRoot !== primary && isInsideRoot(checkoutRoot, primary)) {
        // Only allow the parent checkout root if it is also recognized as a known project.
        const known = this.catalog ? this.catalog.resolveKnownProject(checkoutRoot) : { path: checkoutRoot, exists: true };
        if (known && known.exists && known.path === checkoutRoot) {
          roots.push(checkoutRoot);
        }
      }
      return { primary, roots };
    }

    if (!this.store) return null;
    const session = this.store.getSession(conversationId);
    if (!session) return null;
    const removed = new Set(this.store.listRemovedHistory());
    if (removed.has(session.id)) return null;
    const rawCwd = session.projectCwd ?? session.summary?.cwd ?? session.cwd;
    const primary = projectRoot(rawCwd);
    if (!primary) return null;
    if (this.catalog) {
      const known = this.catalog.resolveKnownProject(primary);
      if (!known || !known.exists) return null;
      const roots = [primary];
      if (known.path !== primary && isInsideRoot(known.path, primary)) roots.push(known.path);
      return { primary, roots };
    }
    return { primary, roots: [primary] };
  }

  // A finished chat often outlives its folder (a removed worktree, for example).
  // Captured and imported images live in private storage and stay viewable locally.
  private chatFolderGone(scope: ReplyImageScope, conversationId: string): boolean {
    if (scope !== 'chat' || !this.chats) return false;
    try {
      return !projectRoot(this.chats.get(conversationId).cwd);
    } catch {
      return false;
    }
  }

  private listStored(chatId: string, turns: readonly ChatTurn[]): Record<string, ReplyImageRef[]> {
    const stmt = this.db.prepare<[string, string, string], ReplyImageRow>(
      `SELECT * FROM reply_images
       WHERE scope = 'chat' AND conversation_id = ? AND item_id = ? AND href = ?`,
    );
    const items: Record<string, ReplyImageRef[]> = {};
    for (const turn of turns) {
      for (const item of turn.items) {
        if (item.kind !== 'assistant' || !item.text) continue;
        const refs: ReplyImageRef[] = [];
        const seen = new Set<string>();
        for (const candidate of parseReplyImageLinks(item.text)) {
          if (seen.has(candidate.href)) continue;
          seen.add(candidate.href);
          const row = stmt.get(chatId, item.id, candidate.href);
          if (!row) continue;
          const stored = row.blob_digest && row.status === 'ready';
          refs.push(this.toRef(
            stored || row.status !== 'ready'
              ? { ...row, can_import: 0 }
              : { ...row, can_import: 0, status: 'missing', reason: 'The conversation folder is no longer available.' },
            { includeLocalPaths: false },
          ));
        }
        if (refs.length) items[item.id] = refs;
      }
    }
    return items;
  }

  private isProjectFile(root: string, file: string): boolean {
    if (!isInsideRoot(root, file) || hasDisallowedSegments(path.relative(root, file))) return false;
    // A broad project (e.g. the user's home) must not turn private artifacts
    // or another turn's output into ordinary project files.
    const home = safeRealDir(this.home);
    if (!home) return false;
    const first = path.relative(home, file).split(path.sep)[0];
    return first !== 'artifacts' && first !== 'turn-outputs' && first !== 'answer-images' && first !== 'chat-uploads';
  }

  private evaluatePath(
    candidatePath: string,
    roots: { primary: string; roots: string[] },
    turnOutputDir?: string,
    registeredPaths?: ReadonlySet<string>,
  ): {
    sourceKind: 'project' | 'turn-output' | 'external';
    sourcePath: string | null;
    status: ReplyImageStatus;
    reason?: string;
    canImport: boolean;
    file?: { bytes: Buffer; mime: ReplyImageMime; width: number; height: number; byteLength: number };
  } {
    if (hasDisallowedSegments(candidatePath)) {
      return {
        sourceKind: 'external',
        sourcePath: null,
        status: 'denied',
        reason: 'Path is outside the conversation’s authorized project scope.',
        canImport: false,
      };
    }

    const isAbs = path.isAbsolute(candidatePath);

    // 1. Check private per-turn output directory or explicitly adapter-registered output.
    if (isAbs && turnOutputDir) {
      const realTurnDir = safeRealDir(turnOutputDir);
      if (realTurnDir === turnOutputDir && isInsideRoot(realTurnDir, path.resolve(candidatePath))) {
        let realTarget: string;
        try {
          realTarget = fs.realpathSync.native(path.resolve(candidatePath));
        } catch {
          return {
            sourceKind: 'turn-output',
            sourcePath: null,
            status: 'missing',
            reason: 'Temporary screenshot was removed before it could be captured.',
            canImport: true,
          };
        }
        if (!isInsideRoot(realTurnDir, realTarget)) {
          return {
            sourceKind: 'external',
            sourcePath: null,
            status: 'denied',
            reason: 'Symbolic link escapes the turn output directory.',
            canImport: false,
          };
        }
        const read = readRegularImageFile(realTarget);
        if (!read.ok) {
          return {
            sourceKind: 'turn-output',
            sourcePath: null,
            status: read.status,
            reason: read.reason,
            canImport: read.status === 'missing',
          };
        }
        return {
          sourceKind: 'turn-output',
          sourcePath: null,
          status: 'ready',
          canImport: false,
          file: read,
        };
      }
    }

    if (isAbs && registeredPaths?.size) {
      const resolved = path.resolve(candidatePath);
      if (registeredPaths.has(resolved)) {
        let realTarget: string;
        try {
          realTarget = fs.realpathSync.native(resolved);
        } catch {
          return {
            sourceKind: 'turn-output',
            sourcePath: null,
            status: 'missing',
            reason: 'Registered screenshot was removed before it could be captured.',
            canImport: true,
          };
        }
        if (realTarget !== resolved) {
          return {
            sourceKind: 'external',
            sourcePath: null,
            status: 'denied',
            reason: 'Registered screenshot cannot be a symbolic link.',
            canImport: false,
          };
        }
        const read = readRegularImageFile(realTarget);
        if (!read.ok) {
          return {
            sourceKind: 'turn-output',
            sourcePath: null,
            status: read.status,
            reason: read.reason,
            canImport: read.status === 'missing',
          };
        }
        return {
          sourceKind: 'turn-output',
          sourcePath: null,
          status: 'ready',
          canImport: false,
          file: read,
        };
      }
    }

    // 2. Resolve within authorized conversation project root(s).
    let matchedRoot: string | null = null;
    let lexicalTarget: string;

    if (!isAbs) {
      lexicalTarget = path.resolve(roots.primary, candidatePath);
      if (isInsideRoot(roots.primary, lexicalTarget)) {
        matchedRoot = roots.primary;
      }
    } else {
      lexicalTarget = path.resolve(candidatePath);
      for (const root of roots.roots) {
        if (isInsideRoot(root, lexicalTarget)) {
          if (!matchedRoot || root.length > matchedRoot.length) matchedRoot = root;
        }
      }
    }

    if (!matchedRoot) {
      return {
        sourceKind: 'external',
        sourcePath: null,
        status: 'denied',
        reason: 'This image path is outside the conversation folder and was not registered by this turn. You can import the file explicitly.',
        canImport: true,
      };
    }

    let realFile: string;
    try {
      realFile = fs.realpathSync.native(lexicalTarget);
    } catch {
      return {
        sourceKind: 'project',
        sourcePath: lexicalTarget,
        status: 'missing',
        reason: 'Image file is no longer available on disk and was not captured before removal. You can import a replacement file explicitly.',
        canImport: true,
      };
    }

    if (!this.isProjectFile(matchedRoot, realFile)) {
      return {
        sourceKind: 'external',
        sourcePath: null,
        status: 'denied',
        reason: 'Image target is outside the authorized project scope.',
        canImport: false,
      };
    }

    const read = readRegularImageFile(realFile);
    if (!read.ok) {
      return {
        sourceKind: 'project',
        sourcePath: realFile,
        status: read.status,
        reason: read.reason,
        canImport: read.status === 'missing',
      };
    }

    return {
      sourceKind: 'project',
      sourcePath: realFile,
      status: 'ready',
      canImport: false,
      file: read,
    };
  }

  private mergeRegisteredOutputs(turnId: string, extra?: ReadonlySet<string>): ReadonlySet<string> | undefined {
    const tracked = this.activeTurnOutputs.get(turnId);
    if (!tracked?.size) return extra;
    if (!extra?.size) return tracked;
    return new Set([...tracked, ...extra]);
  }

  /**
   * Eagerly captures authorized screenshots during an active turn as soon as links appear,
   * before temporary producer files can be deleted or overwritten.
   */
  captureTurnIncremental(
    chat: ChatSummary,
    turn: ChatTurn,
    turnOutputDir?: string,
    registeredPaths?: ReadonlySet<string>,
  ): void {
    const roots = this.resolveConversationRoots('chat', chat.id);
    if (!roots) return;
    const mergedRegistered = this.mergeRegisteredOutputs(turn.id, registeredPaths);
    for (const item of turn.items) {
      if (item.kind !== 'assistant' || !item.text) continue;
      this.syncAssistantItem({
        scope: 'chat',
        conversationId: chat.id,
        turnId: turn.id,
        itemId: item.id,
        text: item.text,
        roots,
        turnOutputDir,
        registeredPaths: mergedRegistered,
        snapshotAuthorized: true,
      });
    }
  }

  /**
   * Captures authorized temporary and project screenshots for a completed/stopped/errored turn,
   * reconciles stale partial references from streaming, and prunes unreferenced blobs before
   * per-turn output cleanup.
   */
  captureTurn(
    chat: ChatSummary,
    turn: ChatTurn,
    turnOutputDir?: string,
    registeredPaths?: ReadonlySet<string>,
  ): void {
    const roots = this.resolveConversationRoots('chat', chat.id);
    if (!roots) return;
    const mergedRegistered = this.mergeRegisteredOutputs(turn.id, registeredPaths);
    const activeKeys = new Set<string>();
    for (const item of turn.items) {
      if (item.kind !== 'assistant' || !item.text) continue;
      const rows = this.syncAssistantItem({
        scope: 'chat',
        conversationId: chat.id,
        turnId: turn.id,
        itemId: item.id,
        text: item.text,
        roots,
        turnOutputDir,
        registeredPaths: mergedRegistered,
        snapshotAuthorized: true,
      });
      for (const row of rows) activeKeys.add(`${row.item_id}\0${row.href}`);
    }

    // Reconcile partial or superseded streaming references for this turn.
    const existingForTurn = this.db
      .prepare<[string, string], { id: string; item_id: string; href: string }>(
        "SELECT id, item_id, href FROM reply_images WHERE scope = 'chat' AND conversation_id = ? AND turn_id = ?",
      )
      .all(chat.id, turn.id);
    let removedAny = false;
    for (const row of existingForTurn) {
      if (!activeKeys.has(`${row.item_id}\0${row.href}`)) {
        this.db.prepare('DELETE FROM reply_images WHERE id = ?').run(row.id);
        removedAny = true;
      }
    }
    if (removedAny) this.pruneOrphans();
  }

  private syncAssistantItem(opts: {
    scope: ReplyImageScope;
    conversationId: string;
    turnId: string;
    itemId: string;
    text: string;
    roots: { primary: string; roots: string[] };
    turnOutputDir?: string;
    registeredPaths?: ReadonlySet<string>;
    snapshotAuthorized?: boolean;
    requireRoot?: string;
  }): ReplyImageRow[] {
    const candidates = parseReplyImageLinks(opts.text);
    if (!candidates.length) return [];

    const existingStmt = this.db.prepare<[string, string, string, string], ReplyImageRow>(
      `SELECT * FROM reply_images
       WHERE scope = ? AND conversation_id = ? AND item_id = ? AND href = ?`,
    );
    const upsertStmt = this.db.prepare(
      `INSERT INTO reply_images (
        id, scope, conversation_id, turn_id, item_id, href, caption, filename,
        source_kind, source_path, blob_digest, mime, width, height, bytes,
        status, reason, can_import, created_at, updated_at
      ) VALUES (
        @id, @scope, @conversation_id, @turn_id, @item_id, @href, @caption, @filename,
        @source_kind, @source_path, @blob_digest, @mime, @width, @height, @bytes,
        @status, @reason, @can_import, @created_at, @updated_at
      )
      ON CONFLICT(scope, conversation_id, item_id, href) DO UPDATE SET
        caption = excluded.caption,
        filename = excluded.filename,
        source_kind = excluded.source_kind,
        source_path = excluded.source_path,
        blob_digest = COALESCE(reply_images.blob_digest, excluded.blob_digest),
        mime = excluded.mime,
        width = excluded.width,
        height = excluded.height,
        bytes = excluded.bytes,
        status = excluded.status,
        reason = excluded.reason,
        can_import = excluded.can_import,
        updated_at = excluded.updated_at`,
    );

    const rows: ReplyImageRow[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (seen.has(candidate.href)) continue;
      seen.add(candidate.href);

      const existing = existingStmt.get(opts.scope, opts.conversationId, opts.itemId, candidate.href);
      // Preserve previously captured or explicitly imported blobs without overwriting,
      // even if the source filename is later reused or removed.
      if (existing && existing.blob_digest && existing.status === 'ready') {
        // Metadata requests and streaming updates must not decode every earlier
        // screenshot. Only readImage opens and validates captured bytes.
        rows.push(existing);
        continue;
      }
      // Once a turn has finished and released its private output directory, retain the
      // turn-time diagnosis (e.g. oversized, missing, invalid) rather than reclassifying as denied.
      if (existing && existing.source_kind === 'turn-output' && !opts.turnOutputDir && !opts.registeredPaths?.size) {
        rows.push(existing);
        continue;
      }
      // A restricted folder-grant viewer (e.g. paired phone in a nested folder) must neither
      // touch disk outside its grant nor overwrite a broader project reference in SQLite.
      if (opts.requireRoot && existing && !this.withinGrant(existing, opts.requireRoot)) {
        rows.push(existing);
        continue;
      }

      const evaluated = this.evaluatePath(candidate.path, opts.roots, opts.turnOutputDir, opts.registeredPaths);
      let blobDigest: string | null = null;
      let status = evaluated.status;
      let reason = evaluated.reason;
      let canImport = evaluated.canImport;

      const shouldPersistBlob =
        evaluated.status === 'ready' &&
        Boolean(evaluated.file) &&
        (evaluated.sourceKind === 'turn-output' || (opts.snapshotAuthorized === true && evaluated.sourceKind === 'project'));

      if (shouldPersistBlob && evaluated.file) {
        try {
          blobDigest = this.storeBlob(evaluated.file.bytes, evaluated.file);
        } catch (err) {
          // A failed snapshot must not interrupt the provider or lose the reply.
          // Project files can still be read on demand.
          if (evaluated.sourceKind === 'turn-output') {
            const full = err instanceof ReplyImageError && err.status === 507;
            status = full ? 'oversized' : 'missing';
            reason = full ? err.message : 'Temporary image could not be saved.';
            canImport = true;
          }
        }
      }

      const ts = nowIso();
      const row: ReplyImageRow = {
        id: existing?.id ?? randomBytes(18).toString('base64url'),
        scope: opts.scope,
        conversation_id: opts.conversationId,
        turn_id: opts.turnId,
        item_id: opts.itemId,
        href: candidate.href,
        caption: candidate.caption,
        filename: candidate.filename,
        source_kind: evaluated.sourceKind,
        source_path: evaluated.sourcePath,
        blob_digest: blobDigest,
        mime: status === 'ready' ? evaluated.file?.mime ?? null : null,
        width: status === 'ready' ? evaluated.file?.width ?? null : null,
        height: status === 'ready' ? evaluated.file?.height ?? null : null,
        bytes: status === 'ready' ? evaluated.file?.byteLength ?? null : null,
        status,
        reason: reason ?? null,
        can_import: canImport ? 1 : 0,
        created_at: existing?.created_at ?? ts,
        updated_at: ts,
      };
      upsertStmt.run(row);
      rows.push(row);
    }
    return rows;
  }

  private withinGrant(row: ReplyImageRow, root: string): boolean {
    // Capturing a project file does not expand a device's folder grant.
    // Turn outputs and explicit imports are owned by the conversation itself.
    if (row.source_kind !== 'project') return true;
    return !!row.source_path && this.isProjectFile(root, row.source_path);
  }

  private toRef(row: ReplyImageRow, opts: { includeLocalPaths: boolean; requireRoot?: string }): ReplyImageRef {
    let status = row.status;
    let reason = row.reason ?? undefined;
    const mime = row.mime ?? undefined;
    const width = row.width ?? undefined;
    const height = row.height ?? undefined;
    const bytes = row.bytes ?? undefined;

    if (opts.requireRoot && !this.withinGrant(row, opts.requireRoot)) {
      status = 'denied';
      reason = 'This image is outside the shared folder.';
    }

    const ref: ReplyImageRef = {
      id: row.id,
      href: row.href,
      caption: row.caption,
      filename: row.filename,
      status,
    };
    if (status === 'ready' && mime && width && height) {
      ref.mime = mime;
      ref.width = width;
      ref.height = height;
      if (bytes !== undefined) ref.bytes = bytes;
    }
    if (reason && status !== 'ready') ref.reason = reason;
    if (opts.includeLocalPaths) {
      if (row.source_kind === 'project' && row.source_path && status !== 'denied') {
        ref.displayPath = row.source_path;
      }
      if (row.can_import === 1 && status !== 'ready') {
        ref.canImport = true;
      }
    }
    return ref;
  }

  listForChat(
    chatId: string,
    opts: { includeLocalPaths?: boolean; requireRoot?: string; turns?: readonly ChatTurn[] } = {},
  ): Record<string, ReplyImageRef[]> {
    const includeLocalPaths = !opts.requireRoot && (opts.includeLocalPaths ?? true);
    const roots = this.resolveConversationRoots('chat', chatId);
    if (!roots && this.chats && !opts.requireRoot && this.chatFolderGone('chat', chatId)) {
      return this.listStored(chatId, opts.turns ?? this.chats.turns(chatId));
    }
    if (!roots || !this.chats) throw new ReplyImageError(404, 'Chat unavailable.');
    let realGrant: string | undefined;
    if (opts.requireRoot) {
      realGrant = safeRealDir(opts.requireRoot) ?? undefined;
      if (!realGrant || roots.primary !== realGrant) {
        throw new ReplyImageError(403, 'Chat folder is not authorized.');
      }
    }

    const items: Record<string, ReplyImageRef[]> = {};
    for (const turn of opts.turns ?? this.chats.turns(chatId)) {
      const turnOutputDir = this.activeTurnDirs.get(turn.id);
      const registeredPaths = this.activeTurnOutputs.get(turn.id);
      for (const item of turn.items) {
        if (item.kind !== 'assistant' || !item.text) continue;
        const rows = this.syncAssistantItem({
          scope: 'chat',
          conversationId: chatId,
          turnId: turn.id,
          itemId: item.id,
          text: realGrant ? item.text.slice(0, 4000) : item.text,
          roots: realGrant ? { primary: roots.primary, roots: [roots.primary] } : roots,
          turnOutputDir,
          registeredPaths,
          requireRoot: realGrant,
        });
        if (rows.length) {
          items[item.id] = rows.map((row) => this.toRef(row, { includeLocalPaths, requireRoot: realGrant }));
        }
      }
    }
    return items;
  }

  listForSession(sessionId: string, transcriptItems: readonly TranscriptItem[]): Record<string, ReplyImageRef[]> {
    const roots = this.resolveConversationRoots('session', sessionId);
    if (!roots) throw new ReplyImageError(404, 'Session unavailable.');
    const items: Record<string, ReplyImageRef[]> = {};
    for (const item of transcriptItems) {
      if (item.kind !== 'assistant' || !item.text) continue;
      const rows = this.syncAssistantItem({
        scope: 'session',
        conversationId: sessionId,
        turnId: sessionId,
        itemId: item.id,
        text: item.text,
        roots,
      });
      if (rows.length) {
        items[item.id] = rows.map((row) => this.toRef(row, { includeLocalPaths: true }));
      }
    }
    return items;
  }

  /**
   * Authorizes and reads verified image bytes bound strictly to `(scope, conversationId, imageId)`.
   * Re-verifies permissions, realpath containment, O_NOFOLLOW, and binary signatures on every read.
   */
  readImage(opts: {
    scope: ReplyImageScope;
    conversationId: string;
    imageId: string;
    requireRoot?: string;
  }): ServedReplyImage {
    if (!IMAGE_ID_RE.test(opts.imageId)) {
      throw new ReplyImageError(404, 'Image not found.');
    }
    const roots = this.resolveConversationRoots(opts.scope, opts.conversationId);
    // Without its folder a chat can still serve stored images to the local user.
    if (!roots && (opts.requireRoot || !this.chatFolderGone(opts.scope, opts.conversationId))) {
      throw new ReplyImageError(404, 'Conversation not found.');
    }

    if (opts.requireRoot) {
      const realGrant = safeRealDir(opts.requireRoot);
      if (!realGrant || roots?.primary !== realGrant) {
        throw new ReplyImageError(403, 'Folder access is not authorized.');
      }
    }

    const row = this.db
      .prepare<[string, string, string], ReplyImageRow>(
        'SELECT * FROM reply_images WHERE id = ? AND scope = ? AND conversation_id = ?',
      )
      .get(opts.imageId, opts.scope, opts.conversationId);

    if (!row) throw new ReplyImageError(404, 'Image not found.');
    if (row.status === 'denied') throw new ReplyImageError(403, row.reason ?? 'Access to this image is denied.');

    if (opts.requireRoot && (!roots || !this.withinGrant(row, roots.primary))) {
      throw new ReplyImageError(403, 'This image is outside the shared folder.');
    }

    if (row.blob_digest) {
      const blob = this.readBlobBytes(row.blob_digest);
      if (!blob) throw new ReplyImageError(404, 'Stored image artifact is no longer available.');
      return {
        bytes: blob.bytes,
        mime: blob.mime,
        filename: row.filename,
        downloadName: sanitizeDownloadFilename(row.filename, blob.mime),
        width: blob.width,
        height: blob.height,
      };
    }

    if (!roots) throw new ReplyImageError(404, 'Image file is unavailable.');

    if (row.status !== 'ready') {
      const code =
        row.status === 'oversized' ? 413 : row.status === 'unsupported' ? 415 : row.status === 'invalid' ? 422 : 404;
      throw new ReplyImageError(code, row.reason ?? 'Image is unavailable.');
    }

    if (row.source_kind !== 'project' || !row.source_path) {
      throw new ReplyImageError(404, 'Image file is unavailable.');
    }

    const allowedRoots = opts.requireRoot ? [safeRealDir(opts.requireRoot)!].filter(Boolean) : roots.roots;
    let realFile: string;
    try {
      realFile = fs.realpathSync.native(row.source_path);
    } catch {
      throw new ReplyImageError(404, 'Image file no longer exists.');
    }
    if (!allowedRoots.some((root) => this.isProjectFile(root, realFile))) {
      throw new ReplyImageError(403, 'Image path escapes the authorized directory.');
    }

    const read = readRegularImageFile(realFile);
    if (!read.ok) {
      const code =
        read.status === 'denied'
          ? 403
          : read.status === 'oversized'
            ? 413
            : read.status === 'unsupported'
              ? 415
              : read.status === 'invalid'
                ? 422
                : 404;
      throw new ReplyImageError(code, read.reason);
    }

    return {
      bytes: read.bytes,
      mime: read.mime,
      filename: row.filename,
      downloadName: sanitizeDownloadFilename(row.filename, read.mime),
      width: read.width,
      height: read.height,
    };
  }

  /**
   * Explicitly imports user-selected raw image bytes for an unavailable or unregistered local reference.
   * Accepts bytes only (never reads a client-supplied path on the user's behalf).
   */
  importImage(opts: {
    scope: ReplyImageScope;
    conversationId: string;
    imageId: string;
    bytes: Buffer;
  }): ReplyImageRef {
    if (!IMAGE_ID_RE.test(opts.imageId)) {
      throw new ReplyImageError(404, 'Image reference not found.');
    }
    const roots = this.resolveConversationRoots(opts.scope, opts.conversationId);
    if (!roots) throw new ReplyImageError(404, 'Conversation not found.');

    const row = this.db
      .prepare<[string, string, string], ReplyImageRow>(
        'SELECT * FROM reply_images WHERE id = ? AND scope = ? AND conversation_id = ?',
      )
      .get(opts.imageId, opts.scope, opts.conversationId);

    if (!row) throw new ReplyImageError(404, 'Image reference not found.');
    if (row.status === 'ready') {
      throw new ReplyImageError(409, 'Image is already available.');
    }
    if (row.can_import !== 1) {
      throw new ReplyImageError(403, 'This image reference cannot be imported.');
    }

    const inspected = inspectImageBytes(opts.bytes);
    if (!inspected.ok) {
      const code = inspected.status === 'oversized' ? 413 : inspected.status === 'unsupported' ? 415 : 400;
      throw new ReplyImageError(code, inspected.reason);
    }

    const digest = this.storeBlob(opts.bytes, {
      mime: inspected.mime,
      width: inspected.width,
      height: inspected.height,
      byteLength: inspected.bytes,
    });

    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE reply_images
         SET source_kind = 'imported',
             source_path = NULL,
             blob_digest = ?,
             mime = ?,
             width = ?,
             height = ?,
             bytes = ?,
             status = 'ready',
             reason = NULL,
             can_import = 0,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(digest, inspected.mime, inspected.width, inspected.height, inspected.bytes, ts, row.id);

    const updated = this.db
      .prepare<[string], ReplyImageRow>('SELECT * FROM reply_images WHERE id = ?')
      .get(row.id)!;

    return this.toRef(updated, { includeLocalPaths: true });
  }
}
