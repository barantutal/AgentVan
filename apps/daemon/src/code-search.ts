import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  type CodeFileHit,
  type CodeMatchHit,
  type CodeSearchResponse,
  fold,
  matchRanges,
  searchTerms,
} from '@agentvan/shared';
import { chatFiles } from './chat/changes.ts';
import type { ProjectCatalog, ProjectCatalogEntry } from './projects.ts';
import { cleanEnv, defaultBinDirs, findBin } from './util.ts';

const MIN_CODE_QUERY = 2;
const MAX_PROJECTS = 15;
const CONCURRENCY = 4;
const PER_PROJECT_TIMEOUT_MS = 750;
const GLOBAL_TIMEOUT_MS = 1600;
const MAX_FILES_RESULTS = 25;
const MAX_MATCH_RESULTS = 60;
const MAX_MATCHES_PER_PROJECT = 15;
const MAX_MATCHES_PER_FILE = 3;
const MAX_LINE_CHARS = 240;
const MAX_FS_WALK_FILES = 2000;
const MAX_FS_FILE_BYTES = 256 * 1024;
const FILE_LIST_TTL_MS = 30_000;

export interface CodeSearchOptions {
  query: string;
  project?: string;
  caseSensitive?: boolean;
  regex?: boolean;
  glob?: string;
  signal?: AbortSignal;
  /** Override engine for testing */
  forceEngine?: 'rg' | 'git-grep' | 'fs';
}

const SENSITIVE_BASENAMES = new Set(['.env', '.env.local', '.env.production', '.env.development', '.env.test']);
function isSensitivePath(relPath: string): boolean {
  const parts = relPath.split('/');
  if (parts.some((p) => p === '.git' || p === 'node_modules' || p === '..')) return true;
  const base = parts[parts.length - 1] ?? '';
  if (SENSITIVE_BASENAMES.has(base) || base.startsWith('.env.')) return true;
  if (/\.(?:pem|key|p12|pfx)$/i.test(base)) return true;
  return false;
}

function sanitizeGlob(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().slice(0, 64);
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed) || trimmed.startsWith('-')) return null;
  return trimmed;
}

function clipLine(raw: string, query: string, caseSensitive: boolean, regex: boolean): { text: string; ranges: Array<[number, number]> } {
  const line = raw.replace(/\r?\n$/, '');
  const trimmed = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
  if (regex) {
    try {
      const re = new RegExp(query, caseSensitive ? 'g' : 'gi');
      const ranges: Array<[number, number]> = [];
      let m: RegExpExecArray | null;
      while ((m = re.exec(trimmed)) !== null) {
        if (m[0].length === 0) break;
        ranges.push([m.index, m.index + m[0].length]);
        if (ranges.length >= 12) break;
      }
      return { text: trimmed, ranges };
    } catch {
      return { text: trimmed, ranges: [] };
    }
  }
  if (caseSensitive) {
    const ranges: Array<[number, number]> = [];
    let from = 0;
    while (query.length > 0) {
      const at = trimmed.indexOf(query, from);
      if (at === -1) break;
      ranges.push([at, at + query.length]);
      from = at + query.length;
      if (ranges.length >= 12) break;
    }
    return { text: trimmed, ranges };
  }
  return { text: trimmed, ranges: matchRanges(trimmed, [fold(query)]) };
}

function runProcess(
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ stdout: string; code: number | null; timedOut: boolean; aborted: boolean }> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ stdout: '', code: null, timedOut: false, aborted: true });
      return;
    }
    const child = spawn(bin, args, { cwd, env: { ...cleanEnv(), LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const maxBytes = 1024 * 1024;
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ stdout: Buffer.concat(chunks).toString('utf8'), code, timedOut, aborted });
    };

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // already exited
      }
    };

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (totalBytes >= maxBytes) {
        killChild();
        return;
      }
      chunks.push(chunk);
      totalBytes += chunk.length;
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
}

async function searchWithRipgrep(
  rgBin: string,
  project: ProjectCatalogEntry,
  query: string,
  opts: { caseSensitive: boolean; regex: boolean; glob: string | null; timeoutMs: number; signal?: AbortSignal },
): Promise<{ matches: CodeMatchHit[]; timedOut: boolean; truncated: boolean }> {
  const args = [
    '--json',
    '--no-messages',
    '--max-count', String(MAX_MATCHES_PER_FILE),
    '--max-filesize', '512K',
    '--max-columns', String(MAX_LINE_CHARS),
    '--max-columns-preview',
    '--glob', '!.git',
    '--glob', '!node_modules',
    '--glob', '!.env',
    '--glob', '!.env.*',
    '--glob', '!*.pem',
    '--glob', '!*.key',
    opts.caseSensitive ? '--case-sensitive' : '--ignore-case',
  ];
  if (!opts.regex) args.push('--fixed-strings');
  if (opts.glob) args.push('--glob', opts.glob);
  args.push('--', query, '.');

  const res = await runProcess(rgBin, args, project.path, opts.timeoutMs, opts.signal);
  if (res.aborted) return { matches: [], timedOut: false, truncated: false };

  const matches: CodeMatchHit[] = [];
  let truncated = false;
  for (const rawLine of res.stdout.split('\n')) {
    if (!rawLine.trim()) continue;
    let parsed: {
      type?: string;
      data?: {
        path?: { text?: string };
        lines?: { text?: string };
        line_number?: number;
        submatches?: Array<{ start?: number; end?: number }>;
      };
    };
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      continue;
    }
    if (parsed.type !== 'match' || !parsed.data) continue;
    const relPath = (parsed.data.path?.text ?? '').replace(/^\.\//, '');
    if (!relPath || isSensitivePath(relPath)) continue;
    const lineNum = parsed.data.line_number ?? 1;
    const lineText = parsed.data.lines?.text ?? '';
    const firstSub = parsed.data.submatches?.[0];
    const { text, ranges } = clipLine(lineText, query, opts.caseSensitive, opts.regex);
    matches.push({
      projectPath: project.path,
      projectName: project.name,
      relPath,
      line: lineNum,
      column: (firstSub?.start ?? 0) + 1,
      text,
      ranges,
    });
    if (matches.length >= MAX_MATCHES_PER_PROJECT) {
      truncated = true;
      break;
    }
  }
  return { matches, timedOut: res.timedOut, truncated };
}

async function searchWithGitGrep(
  gitBin: string,
  project: ProjectCatalogEntry,
  query: string,
  opts: { caseSensitive: boolean; regex: boolean; glob: string | null; timeoutMs: number; signal?: AbortSignal },
): Promise<{ matches: CodeMatchHit[]; timedOut: boolean; truncated: boolean; notGit: boolean }> {
  const args = [
    '--no-optional-locks',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.quotePath=false',
    'grep',
    '-n',
    '-I',
    '--max-count', String(MAX_MATCHES_PER_FILE),
    opts.caseSensitive ? '--no-ignore-case' : '-i',
    opts.regex ? '-E' : '-F',
    '-e', query,
    '--',
    opts.glob ? `:!node_modules` : '.',
  ];
  if (opts.glob) args.push(opts.glob);

  const res = await runProcess(gitBin, args, project.path, opts.timeoutMs, opts.signal);
  if (res.aborted) return { matches: [], timedOut: false, truncated: false, notGit: false };
  // git grep exits 128 when not a git repo, 1 when no matches, 0 on match.
  if (res.code === 128) return { matches: [], timedOut: false, truncated: false, notGit: true };

  const matches: CodeMatchHit[] = [];
  let truncated = false;
  for (const row of res.stdout.split('\n')) {
    if (!row) continue;
    const first = row.indexOf(':');
    if (first <= 0) continue;
    const second = row.indexOf(':', first + 1);
    if (second <= first) continue;
    const relPath = row.slice(0, first);
    if (isSensitivePath(relPath)) continue;
    const lineNum = Number(row.slice(first + 1, second));
    if (!Number.isFinite(lineNum)) continue;
    const rawText = row.slice(second + 1);
    const { text, ranges } = clipLine(rawText, query, opts.caseSensitive, opts.regex);
    matches.push({
      projectPath: project.path,
      projectName: project.name,
      relPath,
      line: lineNum,
      column: (ranges[0]?.[0] ?? 0) + 1,
      text,
      ranges,
    });
    if (matches.length >= MAX_MATCHES_PER_PROJECT) {
      truncated = true;
      break;
    }
  }
  return { matches, timedOut: res.timedOut, truncated, notGit: false };
}

function globToRegex(glob: string): RegExp | null {
  try {
    const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp(`(?:^|/)${escaped}$`, 'i');
  } catch {
    return null;
  }
}

async function searchWithFs(
  project: ProjectCatalogEntry,
  query: string,
  opts: { caseSensitive: boolean; regex: boolean; glob: string | null; deadline: number; signal?: AbortSignal },
): Promise<{ matches: CodeMatchHit[]; timedOut: boolean; truncated: boolean }> {
  let matcher: ((line: string) => boolean) | null = null;
  if (opts.regex) {
    try {
      const re = new RegExp(query, opts.caseSensitive ? '' : 'i');
      matcher = (line) => re.test(line);
    } catch {
      return { matches: [], timedOut: false, truncated: false };
    }
  } else {
    const needle = opts.caseSensitive ? query : fold(query);
    matcher = (line) => (opts.caseSensitive ? line : fold(line)).includes(needle);
  }

  const globRe = opts.glob ? globToRegex(opts.glob) : null;
  const matches: CodeMatchHit[] = [];
  const dirs = [''];
  let visitedFiles = 0;
  let truncated = false;

  for (let i = 0; i < dirs.length && i < 200; i += 1) {
    if (opts.signal?.aborted) return { matches, timedOut: false, truncated: false };
    if (Date.now() > opts.deadline) return { matches, timedOut: true, truncated };
    const dir = dirs[i]!;
    const entries = await fs.promises.readdir(path.join(project.path, dir), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (opts.signal?.aborted) return { matches, timedOut: false, truncated: false };
      if (Date.now() > opts.deadline) return { matches, timedOut: true, truncated };
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink() || isSensitivePath(rel)) continue;
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && dirs.length < 200) dirs.push(rel);
        continue;
      }
      if (!entry.isFile()) continue;
      if (globRe && !globRe.test(rel)) continue;
      visitedFiles += 1;
      if (visitedFiles > MAX_FS_WALK_FILES) {
        truncated = true;
        return { matches, timedOut: false, truncated };
      }

      const full = path.join(project.path, rel);
      let buf: Buffer;
      try {
        const stat = await fs.promises.stat(full);
        if (stat.size > MAX_FS_FILE_BYTES) continue;
        buf = await fs.promises.readFile(full);
      } catch {
        continue;
      }
      if (buf.includes(0)) continue; // binary
      const lines = buf.toString('utf8').split('\n');
      let fileHits = 0;
      for (let idx = 0; idx < lines.length; idx += 1) {
        const line = lines[idx]!;
        if (!matcher(line)) continue;
        const { text, ranges } = clipLine(line, query, opts.caseSensitive, opts.regex);
        matches.push({
          projectPath: project.path,
          projectName: project.name,
          relPath: rel,
          line: idx + 1,
          column: (ranges[0]?.[0] ?? 0) + 1,
          text,
          ranges,
        });
        fileHits += 1;
        if (matches.length >= MAX_MATCHES_PER_PROJECT) {
          truncated = true;
          return { matches, timedOut: false, truncated };
        }
        if (fileHits >= MAX_MATCHES_PER_FILE) break;
      }
    }
  }
  return { matches, timedOut: false, truncated };
}

/** Cross-project code & file name search scoped strictly to known AgentVan projects. */
export class CodeSearchService {
  private readonly rgBin: string | null;
  private readonly gitBin: string | null;
  private readonly fileCache = new Map<string, { at: number; files: string[] }>();

  constructor(private readonly catalog: ProjectCatalog) {
    const extraDirs = defaultBinDirs();
    this.rgBin = findBin('rg', extraDirs);
    this.gitBin = findBin('git', ['/usr/bin', ...extraDirs]);
  }

  private async listProjectFiles(project: ProjectCatalogEntry): Promise<string[]> {
    const now = Date.now();
    const cached = this.fileCache.get(project.path);
    if (cached && now - cached.at < FILE_LIST_TTL_MS) return cached.files;
    try {
      const files = (await chatFiles(project.path)).filter((f) => !isSensitivePath(f));
      if (this.fileCache.size > 40) this.fileCache.clear();
      this.fileCache.set(project.path, { at: now, files });
      return files;
    } catch {
      return [];
    }
  }

  private async searchFileNames(projects: ProjectCatalogEntry[], query: string, glob: string | null, signal?: AbortSignal): Promise<CodeFileHit[]> {
    const terms = searchTerms(query);
    if (terms.length === 0) return [];
    const globRe = glob ? globToRegex(glob) : null;
    const scored: Array<{ hit: CodeFileHit; score: number }> = [];

    for (const project of projects) {
      if (signal?.aborted) break;
      const files = await this.listProjectFiles(project);
      for (const relPath of files) {
        if (globRe && !globRe.test(relPath)) continue;
        const folded = fold(relPath);
        if (!terms.every((t) => folded.includes(t))) continue;
        const base = fold(path.basename(relPath));
        const baseMatches = terms.filter((t) => base.includes(t)).length;
        const exactBase = base === fold(query) ? 20 : 0;
        scored.push({
          score: exactBase + baseMatches * 4 - relPath.length * 0.01,
          hit: {
            projectPath: project.path,
            projectName: project.name,
            relPath,
            ranges: matchRanges(relPath, terms),
          },
        });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.hit.relPath.localeCompare(b.hit.relPath));
    return scored.slice(0, MAX_FILES_RESULTS).map((s) => s.hit);
  }

  async search(opts: CodeSearchOptions): Promise<CodeSearchResponse> {
    const started = Date.now();
    const query = opts.query.trim().slice(0, 200);
    const engine: CodeSearchResponse['engine'] =
      opts.forceEngine ?? (this.rgBin ? 'rg' : this.gitBin ? 'git-grep' : 'fs');

    if ([...query].length < MIN_CODE_QUERY) {
      return {
        query,
        tooShort: query.length > 0,
        engine,
        tookMs: Date.now() - started,
        searchedProjects: 0,
        skippedProjects: 0,
        truncated: false,
        timedOut: false,
        files: [],
        matches: [],
      };
    }

    let targets: ProjectCatalogEntry[];
    let skippedProjects = 0;
    if (opts.project) {
      const resolved = this.catalog.resolveKnownProject(opts.project);
      targets = resolved && resolved.exists ? [resolved] : [];
    } else {
      const existing = this.catalog.list({ existingOnly: true });
      if (existing.length > MAX_PROJECTS) {
        skippedProjects = existing.length - MAX_PROJECTS;
        targets = existing.slice(0, MAX_PROJECTS);
      } else {
        targets = existing;
      }
    }

    if (targets.length === 0) {
      return {
        query,
        tooShort: false,
        engine: 'none',
        tookMs: Date.now() - started,
        searchedProjects: 0,
        skippedProjects,
        truncated: false,
        timedOut: false,
        files: [],
        matches: [],
      };
    }

    const glob = sanitizeGlob(opts.glob);
    const caseSensitive = opts.caseSensitive === true;
    const regex = opts.regex === true;
    const deadline = started + GLOBAL_TIMEOUT_MS;

    const filesPromise = regex ? Promise.resolve([]) : this.searchFileNames(targets, query, glob, opts.signal);

    const allMatches: CodeMatchHit[] = [];
    let timedOut = false;
    let truncated = false;
    let searchedProjects = 0;
    let cursor = 0;

    const worker = async () => {
      for (;;) {
        if (opts.signal?.aborted || allMatches.length >= MAX_MATCH_RESULTS) break;
        const remaining = deadline - Date.now();
        if (remaining <= 20) {
          timedOut = true;
          break;
        }
        const idx = cursor;
        cursor += 1;
        const project = targets[idx];
        if (!project) break;
        searchedProjects += 1;

        const timeoutMs = Math.min(PER_PROJECT_TIMEOUT_MS, remaining);
        let res: { matches: CodeMatchHit[]; timedOut: boolean; truncated: boolean };
        if (engine === 'rg' && this.rgBin) {
          res = await searchWithRipgrep(this.rgBin, project, query, { caseSensitive, regex, glob, timeoutMs, signal: opts.signal });
        } else if (engine === 'git-grep' && this.gitBin) {
          const gitRes = await searchWithGitGrep(this.gitBin, project, query, { caseSensitive, regex, glob, timeoutMs, signal: opts.signal });
          if (gitRes.notGit) {
            res = await searchWithFs(project, query, { caseSensitive, regex, glob, deadline: Date.now() + timeoutMs, signal: opts.signal });
          } else {
            res = gitRes;
          }
        } else {
          res = await searchWithFs(project, query, { caseSensitive, regex, glob, deadline: Date.now() + timeoutMs, signal: opts.signal });
        }

        if (res.timedOut) timedOut = true;
        if (res.truncated) truncated = true;
        for (const m of res.matches) {
          if (allMatches.length >= MAX_MATCH_RESULTS) {
            truncated = true;
            break;
          }
          allMatches.push(m);
        }
      }
    };

    const workers = Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => worker());
    const [files] = await Promise.all([filesPromise, ...workers]);

    return {
      query,
      tooShort: false,
      engine,
      tookMs: Date.now() - started,
      searchedProjects,
      skippedProjects,
      truncated,
      timedOut,
      files,
      matches: allMatches,
    };
  }
}
