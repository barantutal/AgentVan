import fs from 'node:fs';
import path from 'node:path';

export interface GitProjectInfo {
  /** Canonical path of the checkout's own working-tree root (where its `.git` lives). */
  checkoutRoot: string;
  /** Canonical path of the main repository root (equals `checkoutRoot` unless this is a linked worktree). */
  repoRoot: string;
  /** True when `folder` belongs to a linked Git worktree distinct from the main repository root. */
  isWorktree: boolean;
  /** True when the shared Git directory is a bare repository without a non-bare main worktree. */
  bareMain: boolean;
  /** Current branch name or short detached HEAD description, when readable. */
  branch?: string;
}

const CACHE_TTL_MS = 5_000;
const CACHE_MAX = 512;
const cache = new Map<string, { at: number; value: GitProjectInfo | null }>();

export function clearGitProjectCache(): void {
  cache.clear();
}

function readShortText(file: string, maxBytes = 4096): string | null {
  try {
    // Metadata reads run on the daemon's event loop. Never block on pipes or follow file links.
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) return null;
      const buf = Buffer.alloc(maxBytes);
      const read = fs.readSync(fd, buf, 0, maxBytes, 0);
      return buf.toString('utf8', 0, read);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function readHeadBranch(gitDir: string): string | undefined {
  const raw = readShortText(path.join(gitDir, 'HEAD'), 512)?.trim();
  if (!raw) return undefined;
  if (raw.startsWith('ref:')) {
    const ref = raw.slice(4).trim();
    return ref.replace(/^refs\/heads\//, '') || undefined;
  }
  if (/^[0-9a-f]{7,64}$/i.test(raw)) return 'Detached · ' + raw.slice(0, 8);
  return undefined;
}

function isBareGitDir(gitDir: string): boolean {
  const raw = readShortText(path.join(gitDir, 'config'), 32 * 1024);
  if (!raw) return false;
  let inCore = false;
  let bare = false;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.replace(/[;#].*$/, '').trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('[')) {
      inCore = /^\[core\]$/i.test(trimmed);
      continue;
    }
    if (!inCore) continue;
    const match = trimmed.match(/^bare\s*=\s*(.+)$/i);
    if (match?.[1]) {
      const val = match[1].trim().toLowerCase();
      bare = val === 'true' || val === 'yes' || val === 'on' || val === '1';
    }
  }
  return bare;
}

function safeRealpathDir(target: string): string | null {
  try {
    const real = fs.realpathSync(target);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function inspectGitProject(folder: string): GitProjectInfo | null {
  if (!folder || !path.isAbsolute(folder)) return null;
  const start = safeRealpathDir(folder);
  if (!start) return null;

  let dir = start;
  for (;;) {
    const dotGit = path.join(dir, '.git');
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(dotGit);
    } catch {
      stat = undefined;
    }

    if (stat?.isDirectory()) {
      return {
        checkoutRoot: dir,
        repoRoot: dir,
        isWorktree: false,
        bareMain: false,
        branch: readHeadBranch(dotGit),
      };
    }

    if (stat?.isFile()) {
      const content = readShortText(dotGit);
      const match = content?.trimEnd().match(/^gitdir: (.+)$/);
      if (!match?.[1]) return null;
      const gitDir = safeRealpathDir(path.resolve(dir, match[1]));
      if (!gitDir) return null;
      const commonRaw = readShortText(path.join(gitDir, 'commondir'))?.trim();
      if (!commonRaw) {
        // Git submodules use a `.git` file pointing to `.git/modules/<name>` without a `commondir` file.
        return {
          checkoutRoot: dir,
          repoRoot: dir,
          isWorktree: false,
          bareMain: false,
          branch: readHeadBranch(gitDir),
        };
      }

      const commonDir = safeRealpathDir(path.resolve(gitDir, commonRaw));
      // Only the repository's own worktree registration can establish shared identity.
      // A copied checkout can retain a perfectly valid forward pointer to someone else's entry.
      if (!commonDir || path.dirname(gitDir) !== path.join(commonDir, 'worktrees')) return null;
      const backlink = readShortText(path.join(gitDir, 'gitdir'))?.trimEnd();
      if (!backlink || path.resolve(gitDir, backlink) !== dotGit) return null;
      const branch = readHeadBranch(gitDir);

      if (path.basename(commonDir) === '.git' && !isBareGitDir(commonDir)) {
        const mainRoot = safeRealpathDir(path.dirname(commonDir));
        if (mainRoot) {
          return {
            checkoutRoot: dir,
            repoRoot: mainRoot,
            isWorktree: mainRoot !== dir,
            bareMain: false,
            branch,
          };
        }
      }

      return {
        checkoutRoot: dir,
        repoRoot: commonDir,
        isWorktree: commonDir !== dir,
        bareMain: true,
        branch,
      };
    }

    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Resolves the Git repository and linked-worktree metadata for an existing directory
 * by reading `.git` / `commondir` directly without spawning Git subprocesses.
 */
export function resolveGitProject(folder: string | null | undefined, fresh = false): GitProjectInfo | null {
  if (!folder || !path.isAbsolute(folder)) return null;
  const key = path.resolve(folder);
  const now = Date.now();
  const hit = cache.get(key);
  if (!fresh && hit && now - hit.at < CACHE_TTL_MS) return hit.value;

  const value = inspectGitProject(key);
  if (cache.has(key)) cache.delete(key);
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { at: now, value });
  return value;
}

/**
 * Returns the parent repository root if `folder` is inside a linked Git worktree
 * of a non-bare main repository; otherwise returns null so standalone projects,
 * bare repositories, and monorepo subdirectories stay distinct.
 */
export function resolveLinkedRepoRoot(folder: string | null | undefined, fresh = false): string | null {
  const info = resolveGitProject(folder, fresh);
  return info?.isWorktree && !info.bareMain ? info.repoRoot : null;
}

/**
 * Returns the directory used to store project-wide defaults (such as default chat permission mode).
 * For linked worktrees of a non-bare main repository, resolves to the main repository root; otherwise returns `cwd`.
 */
export function defaultProjectRoot(cwd: string): string {
  // Permission reads and writes must not use a cached worktree association.
  return resolveLinkedRepoRoot(cwd, true) ?? cwd;
}
