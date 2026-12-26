import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  type AgentVanMemoryDTO,
  type EpisodeContent,
  fold,
  memorySlug,
  MEMORY_TYPES,
  type MemoryBulkResult,
  type MemoryFields,
  type MemoryDTO,
  type ReviewResult,
  type MemoryProposal,
  type MemoryStatus,
  type MemoryType,
  searchTerms,
} from '@agentvan/shared';
import YAML from 'yaml';
import { cleanEnv, findBin } from './util.ts';

const run = promisify(execFile);

// AgentVan's memory store: files are the source of truth, every change is a git commit.
// Design: docs/02-memory-format.md. A record's status is determined by its directory (M3).

const STATUSES = ['active', 'inbox', 'rejected', 'archive'] as const;
type FileStatus = (typeof STATUSES)[number];

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SCOPE = /^(?:global|[a-z0-9]+(?:-[a-z0-9]+)*)$/;
const ID = /^(global|projects\/[a-z0-9]+(?:-[a-z0-9]+)*)\/(active|inbox|rejected|archive)\/([a-z0-9]+(?:-[a-z0-9]+)*)$/;
const LINK = /\[\[([^\]\n]+)\]\]/g;
const REVIEW_DAYS = 30;
const BODY_SOFT_LIMIT = 2000;
const DESCRIPTION_LIMIT = 200;

export class MemoryError extends Error {}

/** Turns text into a folded, hyphenated fragment suitable for a file name. */
export function slugify(text: string, max = 40): string {
  return memorySlug(text, max) || 'untitled';
}

/** Writes the file so it is never visible half-written. */
function writeAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

const yaml = (value: string) => JSON.stringify(value);
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
/** YAML may parse dates as Date; both forms are converted to a string. */
const dateStr = (value: unknown): string | null =>
  value instanceof Date ? value.toISOString() : typeof value === 'string' && value ? value : null;

function splitFrontmatter(source: string): { front: unknown; body: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(source);
  if (!match) return null;
  try {
    return { front: YAML.parse(match[1] ?? ''), body: source.slice(match[0].length) };
  } catch {
    return null;
  }
}

function projectPaths(card: string): string[] {
  const parsed = splitFrontmatter(card);
  const paths = (parsed?.front as { paths?: unknown } | null)?.paths;
  return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string') : [];
}

// --- episode file ---

export interface EpisodeFileMeta {
  name: string;
  agent: string;
  sessionId: string;
  startedAt: string | null;
  endedAt: string | null;
  turns: number;
  costUsd: number | null;
  models: string[];
  summarizedThrough: string;
  summarizer: string;
  updated: string;
  truncated: boolean;
}

const section = (title: string, lines: string[]) =>
  `## ${title}\n\n${lines.length ? lines.map((l) => `- ${l}`).join('\n') : '_None._'}\n`;

/** Renders an episode as Markdown with fixed headings (docs/02, section 4.3). */
export function renderEpisode(meta: EpisodeFileMeta, content: EpisodeContent): string {
  const front = [
    '---',
    `name: ${meta.name}`,
    `description: ${yaml(content.title)}`,
    'metadata:',
    '  type: episode',
    `  agent: ${meta.agent}`,
    `  sessionId: ${meta.sessionId}`,
    meta.startedAt ? `  startedAt: ${meta.startedAt}` : null,
    meta.endedAt ? `  endedAt: ${meta.endedAt}` : null,
    `  turns: ${meta.turns}`,
    meta.costUsd !== null ? `  costUsd: ${meta.costUsd.toFixed(2)}` : null,
    meta.models.length ? `  models: [${meta.models.join(', ')}]` : null,
    '  source: generated',
    `  summarizer: ${meta.summarizer}`,
    `  summarizedThrough: ${yaml(meta.summarizedThrough)}`,
    `  updated: ${meta.updated}`,
    meta.truncated ? '  truncated: true' : null,
    '---',
  ].filter((l): l is string => l !== null);

  return [
    front.join('\n'),
    '',
    `## Goal\n\n${content.goal || '_Not stated._'}\n`,
    section('Done', content.done),
    section('Decisions', content.decisions),
    section('Open items', content.open),
    section('Files', content.files.map((f) => `\`${f}\``)),
  ].join('\n');
}

// --- semantic record file ---

interface MemoryMeta {
  type: string;
  created: string | null;
  modified: string | null;
  originAgent: string | null;
  originSessionId: string | null;
  source: string | null;
  reviewAfter: string | null;
  proposal: MemoryProposal | null;
}

/** Renders a record as Markdown with frontmatter (docs/02, sections 4.1 and 4.2). */
export function renderMemory(name: string, description: string, meta: MemoryMeta, body: string): string {
  const metadata: Record<string, unknown> = { type: meta.type };
  if (meta.created) metadata.created = meta.created;
  if (meta.modified) metadata.modified = meta.modified;
  if (meta.originAgent) metadata.originAgent = meta.originAgent;
  if (meta.originSessionId) metadata.originSessionId = meta.originSessionId;
  if (meta.source) metadata.source = meta.source;
  if (meta.reviewAfter) metadata.reviewAfter = meta.reviewAfter;
  if (meta.proposal) {
    metadata.proposal = {
      action: meta.proposal.action,
      proposedBy: meta.proposal.proposedBy,
      ...(meta.proposal.verified ? { verified: true } : {}),
      ...(meta.proposal.proposedAt ? { proposedAt: meta.proposal.proposedAt } : {}),
      reason: meta.proposal.reason,
      ...(meta.proposal.evidence.length
        ? {
            evidence: meta.proposal.evidence.map((e) => ({
              ...(e.sessionId ? { sessionId: e.sessionId } : {}),
              quote: e.quote,
            })),
          }
        : {}),
    };
  }
  const front = YAML.stringify({ name, description, metadata }, { lineWidth: 0 }).trimEnd();
  return `---\n${front}\n---\n\n${body.trim()}\n`;
}

function parseProposal(raw: unknown): MemoryProposal | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const action = r.action === 'update' || r.action === 'archive' ? r.action : 'create';
  const proposedBy = r.proposedBy === 'agent' || r.proposedBy === 'user' ? r.proposedBy : 'extractor';
  const evidence = (Array.isArray(r.evidence) ? r.evidence : [])
    .map((e) => {
      const item = (e ?? {}) as Record<string, unknown>;
      return { sessionId: str(item.sessionId), quote: str(item.quote) ?? '' };
    })
    .filter((e) => e.quote);
  return { action, proposedBy, verified: r.verified === true, proposedAt: dateStr(r.proposedAt), reason: str(r.reason) ?? '', evidence };
}

/**
 * A rule without a stated reason is flagged: when circumstances change, there is no way to tell whether it still holds.
 * "neden" (Turkish for "why") is still accepted in records written in Turkish.
 */
function warningsFor(type: string, description: string, body: string): string[] {
  const warnings: string[] = [];
  if (!description) warnings.push('Description is empty; there is no way to tell when the record is relevant.');
  else if (description.length > DESCRIPTION_LIMIT) warnings.push(`Description exceeds ${DESCRIPTION_LIMIT} characters.`);
  if (body.length > BODY_SOFT_LIMIT) {
    warnings.push(`Body exceeds ${BODY_SOFT_LIMIT.toLocaleString('en-US')} characters; a record should hold a single fact.`);
  }
  if ((type === 'feedback' || type === 'project') && !/\*\*\s*(why|neden)\s*:?\s*\*\*|^\s*(why|neden)\s*:/im.test(body)) {
    warnings.push('No reason (Why) given.');
  }
  return warnings;
}

function toRecord(root: string, scope: string, status: FileStatus, file: string): AgentVanMemoryDTO {
  const full = path.join(root, scope === 'global' ? 'global' : path.join('projects', scope), status, file);
  const fileName = file.replace(/\.md$/, '');
  const id = `${scope === 'global' ? 'global' : `projects/${scope}`}/${status}/${fileName}`;
  const invalid = (reason: string, body = ''): AgentVanMemoryDTO => ({
    id,
    scope,
    status: 'invalid',
    name: fileName,
    description: '',
    type: 'unknown',
    body,
    createdAt: null,
    modifiedAt: null,
    originAgent: null,
    originSessionId: null,
    source: null,
    reviewAfter: null,
    reviewDue: false,
    proposal: null,
    links: [],
    warnings: [reason],
    path: full,
  });

  let source: string;
  try {
    source = fs.readFileSync(full, 'utf8');
  } catch {
    return invalid('File could not be read.');
  }
  const parsed = splitFrontmatter(source);
  if (!parsed || !parsed.front || typeof parsed.front !== 'object') {
    return invalid('Frontmatter could not be parsed; the file is malformed.', source);
  }
  const front = parsed.front as Record<string, unknown>;
  const meta = (front.metadata && typeof front.metadata === 'object' ? front.metadata : {}) as Record<string, unknown>;
  const name = str(front.name) ?? fileName;
  if (!NAME.test(fileName)) return invalid('File name contains characters other than lowercase letters, digits and hyphens.', parsed.body);
  if (name !== fileName) return invalid(`Name in frontmatter ("${name}") does not match the file name.`, parsed.body);

  const type = str(meta.type) ?? 'unknown';
  const description = str(front.description) ?? '';
  const body = parsed.body.trim();
  const reviewRaw = dateStr(meta.reviewAfter);
  const reviewAfter = reviewRaw ? reviewRaw.slice(0, 10) : null;
  const warnings = warningsFor(type, description, body);
  const proposal: MemoryProposal | null = status === 'inbox' ? parseProposal(meta.proposal) ??
    { action: 'create', proposedBy: 'user', proposedAt: null, reason: '', evidence: [] } : null;
  if (proposal && (!proposal.verified || changesAccess([name, description, body, proposal.reason].join(' ')))) {
    const target = path.join(path.dirname(path.dirname(full)), 'active', file);
    const active = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
    proposal.quarantine = createHash('sha256').update(JSON.stringify([id, source, active])).digest('hex');
  }
  if (!MEMORY_TYPES.includes(type as MemoryType)) warnings.push(`Unknown type: ${type}.`);

  return {
    id,
    scope,
    status,
    name,
    description,
    type,
    body,
    createdAt: dateStr(meta.created),
    modifiedAt: dateStr(meta.modified),
    originAgent: str(meta.originAgent),
    originSessionId: str(meta.originSessionId),
    source: str(meta.source),
    reviewAfter,
    reviewDue: status === 'active' && type === 'project' && reviewAfter !== null && reviewAfter < today(),
    proposal,
    links: [...new Set([...body.matchAll(LINK)].map((m) => (m[1] ?? '').trim()).filter(Boolean))],
    warnings,
    path: full,
  };
}

function metaOf(record: AgentVanMemoryDTO): MemoryMeta {
  return {
    type: record.type,
    created: record.createdAt,
    modified: record.modifiedAt,
    originAgent: record.originAgent,
    originSessionId: record.originSessionId,
    source: record.source,
    reviewAfter: record.reviewAfter,
    proposal: record.proposal,
  };
}

function validateFields(fields: Partial<MemoryFields>, required: boolean): void {
  if (fields.name !== undefined && !NAME.test(fields.name)) {
    throw new MemoryError('Name may contain only lowercase letters, digits and hyphens.');
  }
  if (fields.name !== undefined && fields.name.length > 64) throw new MemoryError('Name cannot exceed 64 characters.');
  if (fields.type !== undefined && !MEMORY_TYPES.includes(fields.type)) throw new MemoryError('Invalid type.');
  if (fields.description !== undefined && fields.description.includes('\n')) {
    throw new MemoryError('Description must be a single line.');
  }
  if (required) {
    if (!fields.name) throw new MemoryError('Name is required.');
    if (!fields.type) throw new MemoryError('Type is required.');
    if (!fields.description?.trim()) throw new MemoryError('Description is required.');
    if (!fields.body?.trim()) throw new MemoryError('Body is required.');
  }
  if (fields.body !== undefined && fields.body.length > 20_000) throw new MemoryError('Body is too long.');
}

export function changesAccess(text: string) {
  return /\b(?:permissions?|oauth|grant|authorize|revoke|bypass|access|user approved|auto[- ]?approve|without asking)\b|izin ver|yetki|erişim|onayladı|onaysız/iu.test(text.normalize('NFKC'));
}

export interface ProposeInput extends MemoryFields {
  verified?: boolean;
  scope: string;
  proposedBy: MemoryProposal['proposedBy'];
  reason: string;
  evidence?: MemoryProposal['evidence'];
  originAgent?: string | null;
  originSessionId?: string | null;
  source: 'extracted' | 'agent' | 'manual' | 'imported';
}

export type ProposeResult =
  | { ok: true; record: AgentVanMemoryDTO }
  | { ok: false; reason: 'rejected' | 'pending' | 'unchanged' };

export interface ApplyInput extends MemoryFields {
  scope: string;
  originAgent?: string | null;
  originSessionId?: string | null;
  source: 'extracted' | 'agent' | 'manual' | 'imported';
  /** Skip when a previously rejected proposal exists with the same name. */
  respectRejected?: boolean;
}

export type ApplyResult =
  | { ok: true; action: 'create' | 'update'; record: AgentVanMemoryDTO }
  | { ok: false; reason: 'rejected' | 'unchanged' };

export interface ProposeArchiveInput {
  verified?: boolean;
  scope: string;
  name: string;
  proposedBy: MemoryProposal['proposedBy'];
  reason: string;
  evidence?: MemoryProposal['evidence'];
  originAgent?: string | null;
  originSessionId?: string | null;
  source: 'extracted' | 'agent' | 'manual' | 'imported';
}

export type ProposeArchiveResult =
  | { ok: true; record: AgentVanMemoryDTO }
  | { ok: false; reason: 'pending' };

/** Term search over records: a name match ranks above a description match, which ranks above a body match. */
export function searchMemories(
  records: AgentVanMemoryDTO[],
  query: string,
  opts: { types?: string[]; limit?: number } = {},
): AgentVanMemoryDTO[] {
  const terms = searchTerms(query).filter((t) => t.length >= 2);
  const pool = records.filter((r) => !opts.types?.length || opts.types.includes(r.type));
  if (terms.length === 0) return pool.slice(0, opts.limit ?? 5);

  const scored: Array<{ record: AgentVanMemoryDTO; matched: number; score: number }> = [];
  for (const record of pool) {
    const name = fold(record.name.replace(/-/g, ' '));
    const description = fold(record.description);
    const body = fold(record.body);
    let matched = 0;
    let score = 0;
    for (const term of terms) {
      // Turkish suffixes: if the term does not occur verbatim, check whether a word in the
      // text is the stem of the term ("veritabanında" ← "veritabanı", "testlerde" ← "test").
      // A stem match scores half.
      const weight = (text: string) => {
        if (text.includes(term)) return 1;
        return text.split(/[^a-z0-9]+/).some((word) => word.length >= 4 && term.startsWith(word)) ? 0.5 : 0;
      };
      const s = weight(name) * 5 + weight(description) * 3 + weight(body);
      if (s > 0) matched += 1;
      score += s;
    }
    if (matched > 0) scored.push({ record, matched, score });
  }
  return scored
    .sort((a, b) => b.matched - a.matched || b.score - a.score || (b.record.modifiedAt ?? '').localeCompare(a.record.modifiedAt ?? ''))
    .slice(0, opts.limit ?? 5)
    .map((s) => s.record);
}

export interface ReviewChange {
  item: ReviewResult;
  before: string;
  active: string | null;
  after: string | null;
  pending?: 'apply' | 'undo';
}

export class MemoryStore {
  private readonly git: string | null;
  private gitReady = false;
  /** Writes and commits are serialized; the git index does not tolerate concurrent writes. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(readonly root: string) {
    this.git = findBin('git', ['/usr/bin', '/opt/homebrew/bin', '/opt/local/bin', '/usr/local/bin']);
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task, task);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async exec(args: string[]): Promise<string> {
    if (!this.git) return '';
    const { stdout } = await run(
      this.git,
      // Do not depend on the user's global git config or signing setup.
      ['-c', 'user.name=AgentVan', '-c', 'user.email=agentvan@localhost', '-c', 'commit.gpgsign=false', ...args],
      { cwd: this.root, env: cleanEnv() },
    );
    return stdout;
  }

  private async ensureRepo(): Promise<void> {
    if (this.gitReady) return;
    fs.mkdirSync(this.root, { recursive: true });
    if (this.git && !fs.existsSync(path.join(this.root, '.git'))) {
      await this.exec(['init', '--quiet']);
      writeAtomic(
        path.join(this.root, 'README.md'),
        "# AgentVan memory store\n\nThis directory is managed by AgentVan. The files are the source of truth and can be edited by hand.\nEvery change is a git commit. The daemon never pushes.\n",
      );
      await this.commitNow('init: memory store');
    }
    this.gitReady = true;
  }

  private async commitNow(message: string): Promise<void> {
    if (!this.git) return;
    try {
      await this.exec(['add', '-A']);
      const status = await this.exec(['status', '--porcelain']);
      if (status.trim()) await this.exec(['commit', '--quiet', '-m', message]);
    } catch (err) {
      console.error('[memory] commit failed:', err instanceof Error ? err.message : err);
    }
  }

  /** Commits if there are changes (e.g. when a file was edited outside the panel). */
  commit(message: string): Promise<void> {
    return this.serial(async () => {
      await this.ensureRepo();
      await this.commitNow(message);
    });
  }

  // --- projects ---

  /** The git root of the working directory; the directory itself if it is not a repository. */
  async projectRoot(cwd: string): Promise<string> {
    if (!this.git) return cwd;
    try {
      const { stdout } = await run(this.git, ['-C', cwd, 'rev-parse', '--show-toplevel'], { env: cleanEnv() });
      return stdout.trim() || cwd;
    } catch {
      return cwd;
    }
  }

  scopes(): Array<{ name: string; paths: string[] }> {
    const out: Array<{ name: string; paths: string[] }> = [{ name: 'global', paths: [] }];
    const projectsDir = path.join(this.root, 'projects');
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(projectsDir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !SCOPE.test(entry.name)) continue;
      let paths: string[] = [];
      try {
        paths = projectPaths(fs.readFileSync(path.join(projectsDir, entry.name, 'project.md'), 'utf8'));
      } catch {
        // project directory without a card
      }
      out.push({ name: entry.name, paths });
    }
    return out;
  }

  /** Finds the project for the working directory, or null. Does not write to the store. */
  async findProject(cwd: string): Promise<string | null> {
    const root = await this.projectRoot(cwd);
    for (const scope of this.scopes()) {
      if (scope.paths.some((p) => root === p || root.startsWith(`${p}/`))) return scope.name;
    }
    return null;
  }

  /**
   * Finds the project for the working directory, creating its card if there is none.
   * A project is identified by its short name, not its path (M10): the path lives on the card.
   */
  resolveProject(cwd: string): Promise<string> {
    return this.serial(async () => {
      await this.ensureRepo();
      const existing = await this.findProject(cwd);
      if (existing) return existing;

      const root = await this.projectRoot(cwd);
      const taken = new Set(this.scopes().map((s) => s.name));
      const base = slugify(path.basename(root), 48);
      let name = base;
      for (let n = 2; taken.has(name); n += 1) name = `${base}-${n}`;

      writeAtomic(
        path.join(this.root, 'projects', name, 'project.md'),
        `---\nname: ${name}\npaths:\n  - ${yaml(root)}\ncreated: ${new Date().toISOString()}\n---\n\n`,
      );
      await this.commitNow(`project: ${name}`);
      return name;
    });
  }

  // --- episodes ---

  episodePath(project: string, name: string): string {
    // The name starts with `YYYY-MM-DD-...`; the month folder comes from it.
    return path.join(this.root, 'projects', project, 'episodes', name.slice(0, 7), `${name}.md`);
  }

  writeEpisode(project: string, meta: EpisodeFileMeta, content: EpisodeContent): Promise<string> {
    return this.serial(async () => {
      await this.ensureRepo();
      const file = this.episodePath(project, meta.name);
      writeAtomic(file, renderEpisode(meta, content));
      await this.commitNow(`episode: ${project}/${meta.name}`);
      return file;
    });
  }

  // --- semantic records ---

  private scopeDir(scope: string): string {
    if (!SCOPE.test(scope)) throw new MemoryError('Invalid scope.');
    return scope === 'global' ? path.join(this.root, 'global') : path.join(this.root, 'projects', scope);
  }

  private file(scope: string, status: FileStatus, name: string): string {
    return path.join(this.scopeDir(scope), status, `${name}.md`);
  }

  private read(scope: string, status: FileStatus, name: string): AgentVanMemoryDTO | null {
    if (!fs.existsSync(this.file(scope, status, name))) return null;
    return toRecord(this.root, scope, status, `${name}.md`);
  }

  /** All records in the store. Malformed files are not dropped; they come back as `invalid`. */
  list(): AgentVanMemoryDTO[] {
    const out: AgentVanMemoryDTO[] = [];
    for (const scope of this.scopes()) {
      for (const status of STATUSES) {
        let files: string[];
        try {
          files = fs.readdirSync(path.join(this.scopeDir(scope.name), status));
        } catch {
          continue;
        }
        for (const file of files.sort()) {
          if (file.endsWith('.md')) out.push(toRecord(this.root, scope.name, status, file));
        }
      }
    }
    return out;
  }

  get(id: string): AgentVanMemoryDTO | null {
    const parsed = this.parseId(id);
    return parsed ? this.read(parsed.scope, parsed.status, parsed.name) : null;
  }

  private parseId(id: string): { scope: string; status: FileStatus; name: string } | null {
    const match = ID.exec(id);
    if (!match) return null;
    const scope = match[1] === 'global' ? 'global' : (match[1] ?? '').slice('projects/'.length);
    return { scope, status: match[2] as FileStatus, name: match[3] ?? '' };
  }

  private require(id: string, allowed: FileStatus[]): AgentVanMemoryDTO {
    const parsed = this.parseId(id);
    if (!parsed) throw new MemoryError('Invalid record ID.');
    if (!allowed.includes(parsed.status)) throw new MemoryError("This action is not allowed in the record's current status.");
    const record = this.read(parsed.scope, parsed.status, parsed.name);
    if (!record) throw new MemoryError('Record not found; it may have been moved or deleted elsewhere.');
    if (record.status === 'invalid') throw new MemoryError(`File is malformed: ${record.warnings[0] ?? ''}`);
    return record;
  }

  private write(scope: string, status: FileStatus, record: AgentVanMemoryDTO, meta: MemoryMeta): string {
    const file = this.file(scope, status, record.name);
    writeAtomic(file, renderMemory(record.name, record.description, meta, record.body));
    return file;
  }

  private remove(scope: string, status: FileStatus, name: string): void {
    fs.rmSync(this.file(scope, status, name), { force: true });
  }

  /** Copy only the records reviewed by the user, without replacing records or proposals. */
  importNative(scope: string, records: MemoryDTO[]): Promise<MemoryBulkResult> {
    return this.serial(async () => {
      if (!this.scopes().some((s) => s.name === scope)) throw new MemoryError('No such scope.');
      await this.ensureRepo();
      const done: AgentVanMemoryDTO[] = [];
      const failed: MemoryBulkResult['failed'] = [];
      const at = new Date().toISOString();
      for (const record of records) {
        try {
          const { importName: name, importType: type, body } = record;
          const description = record.description.trim() || record.name.trim() || name;
          validateFields({ name, type, description, body }, true);
          if (STATUSES.some((status) => fs.existsSync(this.file(scope, status, name)))) {
            throw new MemoryError(`A record named "${name}" already exists in ${scope}.`);
          }
          const content = renderMemory(name, description, {
            type,
            created: at,
            modified: record.modifiedAt || at,
            originAgent: 'claude-code',
            originSessionId: record.originSessionId,
            source: 'imported',
            reviewAfter: type === 'project' ? addDays(REVIEW_DAYS) : null,
            proposal: { action: 'create', proposedBy: 'user', proposedAt: at, reason: 'Imported from Claude Code', evidence: [] },
          }, body);
          writeAtomic(this.file(scope, 'inbox', name), content);
          done.push(this.read(scope, 'inbox', name) as AgentVanMemoryDTO);
        } catch (err) {
          failed.push({ id: record.id, error: err instanceof MemoryError ? err.message : 'Could not copy this record.' });
        }
      }
      if (done.length) await this.commitNow(`import: ${done.length} Claude Code memories into ${scope}`);
      return { done, failed };
    });
  }

  /** The user writes active records directly from the panel. */
  create(scope: string, fields: MemoryFields): Promise<AgentVanMemoryDTO> {
    return this.serial(async () => {
      validateFields(fields, true);
      await this.ensureRepo();
      if (!this.scopes().some((s) => s.name === scope)) throw new MemoryError('No such scope.');
      if (this.read(scope, 'active', fields.name)) throw new MemoryError('An active record with this name already exists.');
      const at = new Date().toISOString();
      const record = { name: fields.name, description: fields.description.trim(), body: fields.body.trim() } as AgentVanMemoryDTO;
      this.write(scope, 'active', record, {
        type: fields.type,
        created: at,
        modified: at,
        originAgent: null,
        originSessionId: null,
        source: 'manual',
        reviewAfter: fields.type === 'project' ? addDays(REVIEW_DAYS) : null,
        proposal: null,
      });
      await this.commitNow(`create: ${scope}/${fields.name}`);
      return this.read(scope, 'active', fields.name) as AgentVanMemoryDTO;
    });
  }

  /**
   * Puts a proposal in the review queue.
   * If an active record with the same name exists, the proposal is an update. A proposal
   * that was rejected before or is already pending is not written again.
   */
  propose(input: ProposeInput): Promise<ProposeResult> {
    return this.serial(async () => {
      validateFields(input, true);
      await this.ensureRepo();
      if (!this.scopes().some((s) => s.name === input.scope)) throw new MemoryError('No such scope.');
      if (this.read(input.scope, 'rejected', input.name)) return { ok: false, reason: 'rejected' };
      if (this.read(input.scope, 'inbox', input.name)) return { ok: false, reason: 'pending' };

      const active = this.read(input.scope, 'active', input.name);
      if (active && active.body === input.body.trim() && active.description === input.description.trim()) {
        return { ok: false, reason: 'unchanged' };
      }
      const at = new Date().toISOString();
      const record = { name: input.name, description: input.description.trim(), body: input.body.trim() } as AgentVanMemoryDTO;
      this.write(input.scope, 'inbox', record, {
        type: input.type,
        created: active?.createdAt ?? at,
        modified: at,
        originAgent: input.originAgent ?? null,
        originSessionId: input.originSessionId ?? null,
        source: input.source,
        reviewAfter: null,
        proposal: {
          action: active ? 'update' : 'create',
          verified: input.verified === true,
          proposedBy: input.proposedBy,
          proposedAt: at,
          reason: input.reason.trim(),
          evidence: input.evidence ?? [],
        },
      });
      await this.commitNow(`propose: ${input.scope}/${input.name}`);
      return { ok: true, record: this.read(input.scope, 'inbox', input.name) as AgentVanMemoryDTO };
    });
  }

  /**
   * Writes directly to active memory without going through the review queue (used when
   * `memoryRequireApproval` is turned off in Settings). Creates or updates in place and
   * clears any superseded pending proposal with the same name.
   */
  apply(input: ApplyInput): Promise<ApplyResult> {
    return this.serial(async () => {
      validateFields(input, true);
      await this.ensureRepo();
      if (!this.scopes().some((s) => s.name === input.scope)) throw new MemoryError('No such scope.');
      if (this.read(input.scope, 'inbox', input.name)?.proposal?.quarantine ||
          this.read(input.scope, 'archive', input.name) || this.read(input.scope, 'rejected', input.name)) {
        return { ok: false, reason: 'rejected' };
      }

      const active = this.read(input.scope, 'active', input.name);
      if (
        active &&
        active.type === input.type &&
        active.body === input.body.trim() &&
        active.description === input.description.trim()
      ) {
        return { ok: false, reason: 'unchanged' };
      }
      const at = new Date().toISOString();
      const record = { name: input.name, description: input.description.trim(), body: input.body.trim() } as AgentVanMemoryDTO;
      this.write(input.scope, 'active', record, {
        type: input.type,
        created: active?.createdAt ?? at,
        modified: at,
        originAgent: input.originAgent ?? null,
        originSessionId: input.originSessionId ?? null,
        source: input.source,
        reviewAfter: input.type === 'project' ? addDays(REVIEW_DAYS) : null,
        proposal: null,
      });
      if (this.read(input.scope, 'inbox', input.name)) this.remove(input.scope, 'inbox', input.name);
      const action = active ? 'update' : 'create';
      await this.commitNow(`${action}: ${input.scope}/${input.name}`);
      return { ok: true, action, record: this.read(input.scope, 'active', input.name) as AgentVanMemoryDTO };
    });
  }

  /** Puts an archive proposal for an active record in the review queue. */
  proposeArchive(input: ProposeArchiveInput): Promise<ProposeArchiveResult> {
    return this.serial(async () => {
      validateFields({ name: input.name }, false);
      if (!input.name) throw new MemoryError('Name is required.');
      await this.ensureRepo();
      if (!this.scopes().some((s) => s.name === input.scope)) throw new MemoryError('No such scope.');
      const active = this.read(input.scope, 'active', input.name);
      if (!active) throw new MemoryError('Record not found; it may have been moved or deleted elsewhere.');
      if (active.status === 'invalid') throw new MemoryError(`File is malformed: ${active.warnings[0] ?? ''}`);
      if (this.read(input.scope, 'inbox', input.name)) return { ok: false, reason: 'pending' };

      const at = new Date().toISOString();
      this.write(input.scope, 'inbox', active, {
        type: active.type,
        created: active.createdAt,
        modified: at,
        originAgent: input.originAgent ?? null,
        originSessionId: input.originSessionId ?? null,
        source: input.source,
        reviewAfter: null,
        proposal: {
          action: 'archive',
          verified: input.verified === true,
          proposedBy: input.proposedBy,
          proposedAt: at,
          reason: input.reason.trim(),
          evidence: input.evidence ?? [],
        },
      });
      await this.commitNow(`propose: ${input.scope}/${input.name} (archive)`);
      return { ok: true, record: this.read(input.scope, 'inbox', input.name) as AgentVanMemoryDTO };
    });
  }

  /** Moves a proposal into active memory, optionally editing it on approval. */
  approve(id: string, edits: Partial<MemoryFields> = {}, quarantine?: string): Promise<AgentVanMemoryDTO> {
    return this.serial(async () => {
      const { record, message } = this.approveNow(id, edits, quarantine);
      await this.commitNow(message);
      return record;
    });
  }

  /** Applies an approval to the files without committing. */
  private approveNow(id: string, edits: Partial<MemoryFields> = {}, quarantine?: string): { record: AgentVanMemoryDTO; message: string } {
    const proposal = this.require(id, ['inbox']);
    if (proposal.proposal?.quarantine !== quarantine) throw new MemoryError('Review the current quarantined proposal individually.');
    validateFields(edits, false);
    const action = proposal.proposal?.action ?? 'create';
    const scope = proposal.scope;

    if (action === 'archive') {
      const target = this.read(scope, 'active', proposal.name);
      if (target) {
        fs.mkdirSync(path.dirname(this.file(scope, 'archive', target.name)), { recursive: true });
        fs.renameSync(this.file(scope, 'active', target.name), this.file(scope, 'archive', target.name));
      }
      this.remove(scope, 'inbox', proposal.name);
      return {
        record: this.read(scope, 'archive', proposal.name) ?? proposal,
        message: `approve: ${scope}/${proposal.name} (archive)`,
      };
    }

    // The name can be changed only for a new-record proposal; an update finds its target by name.
    const name = action === 'create' && edits.name ? edits.name : proposal.name;
    const existing = this.read(scope, 'active', name);
    if (existing && action === 'create' && name !== proposal.name) {
      throw new MemoryError('An active record with this name already exists.');
    }
    const type = edits.type ?? (proposal.type as MemoryType);
    const at = new Date().toISOString();
    const record = {
      name,
      description: (edits.description ?? proposal.description).trim(),
      body: (edits.body ?? proposal.body).trim(),
    } as AgentVanMemoryDTO;
    this.write(scope, 'active', record, {
      type,
      created: existing?.createdAt ?? proposal.createdAt ?? at,
      modified: at,
      originAgent: proposal.originAgent,
      originSessionId: proposal.originSessionId,
      source: proposal.source,
      reviewAfter: type === 'project' ? addDays(REVIEW_DAYS) : null,
      proposal: null,
    });
    this.remove(scope, 'inbox', proposal.name);
    return { record: this.read(scope, 'active', name) as AgentVanMemoryDTO, message: `approve: ${scope}/${name}` };
  }

  private move(id: string, from: FileStatus[], to: FileStatus, verb: string): Promise<AgentVanMemoryDTO> {
    return this.serial(async () => {
      const { record, message } = this.moveNow(id, from, to, verb);
      await this.commitNow(message);
      return record;
    });
  }

  /** Moves a record's file without committing. */
  private moveNow(id: string, from: FileStatus[], to: FileStatus, verb: string): { record: AgentVanMemoryDTO; message: string } {
    const record = this.require(id, from);
    const source = record.status as FileStatus;
    const target = this.file(record.scope, to, record.name);
    if (to === 'active' && fs.existsSync(target)) throw new MemoryError('An active record with this name already exists.');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(this.file(record.scope, source, record.name), target);
    return { record: this.read(record.scope, to, record.name) as AgentVanMemoryDTO, message: `${verb}: ${record.scope}/${record.name}` };
  }

  /** A rejected proposal is kept, so duplicate proposals can be skipped. */
  reject(id: string): Promise<AgentVanMemoryDTO> {
    return this.move(id, ['inbox'], 'rejected', 'reject');
  }

  /**
   * Approves or rejects several proposals as one commit. A proposal that fails (moved
   * elsewhere, malformed) is reported and does not stop the others.
   */
  bulk(action: 'approve' | 'reject', ids: string[]): Promise<MemoryBulkResult> {
    return this.serial(async () => {
      const done: AgentVanMemoryDTO[] = [];
      const failed: MemoryBulkResult['failed'] = [];
      const messages: string[] = [];
      for (const id of new Set(ids)) {
        try {
          const { record, message } =
            action === 'approve' ? this.approveNow(id) : this.moveNow(id, ['inbox'], 'rejected', 'reject');
          done.push(record);
          messages.push(message);
        } catch (err) {
          if (!(err instanceof MemoryError)) console.error('[memory] bulk action failed:', err);
          failed.push({ id, error: err instanceof MemoryError ? err.message : 'Action failed.' });
        }
      }
      if (messages.length === 1) await this.commitNow(messages[0] as string);
      else if (messages.length > 1) {
        await this.commitNow(`${action}: ${messages.length} records\n\n${messages.join('\n')}`);
      }
      return { done, failed };
    });
  }

  archive(id: string): Promise<AgentVanMemoryDTO> {
    return this.move(id, ['active'], 'archive', 'archive');
  }

  /** An archived record returns to active, a rejected proposal to the queue. */
  restore(id: string): Promise<AgentVanMemoryDTO> {
    const parsed = this.parseId(id);
    if (parsed?.status === 'rejected') return this.move(id, ['rejected'], 'inbox', 'restore');
    return this.move(id, ['archive'], 'active', 'restore');
  }

  /** "Still true": pushes the review date forward. */
  keep(id: string): Promise<AgentVanMemoryDTO> {
    return this.serial(async () => {
      const record = this.require(id, ['active']);
      this.write(record.scope, 'active', record, { ...metaOf(record), reviewAfter: addDays(REVIEW_DAYS), proposal: null });
      await this.commitNow(`keep: ${record.scope}/${record.name}`);
      return this.read(record.scope, 'active', record.name) as AgentVanMemoryDTO;
    });
  }

  /** Edits an active record or a pending proposal in place. The name does not change. */
  edit(id: string, edits: Partial<MemoryFields>): Promise<AgentVanMemoryDTO> {
    return this.serial(async () => {
      const record = this.require(id, ['active', 'inbox']);
      validateFields({ ...edits, name: undefined }, false);
      const status = record.status as FileStatus;
      const type = edits.type ?? record.type;
      const next = {
        ...record,
        description: (edits.description ?? record.description).trim(),
        body: (edits.body ?? record.body).trim(),
      };
      if (!next.description || !next.body) throw new MemoryError('Description and body cannot be empty.');
      this.write(record.scope, status, next, {
        ...metaOf(record),
        type,
        modified: new Date().toISOString(),
        reviewAfter:
          status === 'active' && type === 'project' ? (record.reviewAfter ?? addDays(REVIEW_DAYS)) : record.reviewAfter,
      });
      await this.commitNow(`edit: ${record.scope}/${record.name}`);
      return this.read(record.scope, status, record.name) as AgentVanMemoryDTO;
    });
  }

  /** Only canonical store IDs are accepted, including when recovering a journal. */
  reviewSource(id: string): string | null {
    const key = this.parseId(id);
    if (!key || (key.status !== 'inbox' && key.status !== 'active')) throw new MemoryError('Invalid review ID.');
    const file = this.file(key.scope, key.status, key.name);
    // Also check ancestors of absent targets before an approval creates a file there.
    for (let dir = path.dirname(file); path.resolve(dir) !== path.resolve(this.root); dir = path.dirname(dir)) {
      if (dir === path.dirname(dir)) throw new MemoryError('Invalid memory root.');
      if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) throw new MemoryError('Linked review directory.');
    }
    try {
      if (fs.realpathSync(file) !== path.join(fs.realpathSync(this.root), id + '.md')) {
        throw new MemoryError('Review cannot follow a linked record.');
      }
      return fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /** Prepare the exact bytes before writing, so even interrupted batches can be recovered. */
  private reviewTarget(item: ReviewResult): string {
    const proposal = this.require(item.id, ['inbox']);
    const globalBehavioral =
      proposal.scope === 'global' && (proposal.type === 'feedback' || proposal.type === 'project');
    if (proposal.proposal?.quarantine || globalBehavioral || proposal.proposal?.action === 'archive') throw new MemoryError('Manual review required.');
    const previous = this.read(proposal.scope, 'active', proposal.name);
    const fields = { name: proposal.name, type: proposal.type as MemoryType,
      description: item.edits?.description ?? proposal.description, body: item.edits?.body ?? proposal.body };
    validateFields(fields, true);
    if (proposal.proposal?.action === 'update'
      ? !previous || previous.type !== fields.type || (fields.type === 'feedback' && previous.body !== fields.body)
      : previous) {
      throw new MemoryError('Manual review required.');
    }
    return renderMemory(fields.name, fields.description, {
      ...metaOf(proposal), created: previous?.createdAt ?? proposal.createdAt, modified: new Date().toISOString(),
      reviewAfter: fields.type === 'project' ? addDays(REVIEW_DAYS) : null, proposal: null,
    }, fields.body);
  }

  reviewBatch(
    entries: ReviewChange[], undo: boolean, persist: () => void, valid: (id: string) => boolean,
  ): Promise<boolean> {
    return this.serial(async () => {
      await this.ensureRepo();
      const changed: string[] = [];
      if (entries.some(e => e.pending)) throw new MemoryError('Interrupted review. Restart the daemon before retrying.');
      for (const entry of entries) {
        const { item, before, active } = entry;
        if (item.state !== (undo ? 'applied' : 'ready')) continue;
        const key = this.parseId(item.id);
        if (!key || key.status !== 'inbox') throw new MemoryError('Invalid review target.');
        const target = item.id.replace('/inbox/', '/active/');
        if ((!undo && this.get(item.id)?.proposal?.quarantine) || this.reviewSource(item.id) !== (undo ? null : before) ||
            this.reviewSource(target) !== (undo ? entry.after : active)) {
          if (!undo) item.state = 'stale';
          item.note = undo ? 'Undo skipped. A record changed or is still referenced.' : 'Changed since review. Review again.';
          continue;
        }
        if (!undo) {
          const proposal = this.require(item.id, ['inbox']);
          if (proposal.proposal?.action === 'archive' || !item.decision || item.decision === 'ask') {
            throw new MemoryError('Manual review required.');
          }
          entry.after = item.decision === 'dismiss' ? active : this.reviewTarget(item);
        }
        entry.pending = undo ? 'undo' : 'apply';
      }
      // Journal the entire plan once, even for large queues. Recovery compares both files per item.
      persist();
      for (const entry of entries) {
        if (!entry.pending) continue;
        const { item, before, active } = entry;
        const key = this.parseId(item.id)!;
        const target = item.id.replace('/inbox/', '/active/');
        if (!valid(item.id) || this.reviewSource(item.id) !== (undo ? null : before) ||
            this.reviewSource(target) !== (undo ? entry.after : active)) {
          if (!undo) item.state = 'stale';
          item.note = undo ? 'Undo skipped. A record changed or is still referenced.' : 'Changed since review. Review again.';
          delete entry.pending;
          continue;
        }
        const inboxFile = this.file(key.scope, 'inbox', key.name);
        const activeFile = this.file(key.scope, 'active', key.name);
        const next = undo ? active : entry.after;
        // Restore the original first on undo. An interrupted operation always leaves a copy.
        if (undo) writeAtomic(inboxFile, before);
        if (item.decision !== 'dismiss') {
          if (next === null) fs.unlinkSync(activeFile);
          else writeAtomic(activeFile, next);
          changed.push(target + '.md');
        }
        if (!undo) fs.unlinkSync(inboxFile);
        changed.push(item.id + '.md');
        item.state = undo ? 'undone' : 'applied';
        delete item.note;
        delete entry.pending;
      }
      persist();
      if (!changed.length) return true;
      if (!this.git) return false;
      try {
        await this.exec(['add', '--', ...changed]);
        await this.exec(['commit', '--quiet', '-m', undo ? 'undo memory review' : 'apply memory review', '--only', '--', ...changed]);
        return true;
      } catch {
        return false;
      }
    });
  }

}
