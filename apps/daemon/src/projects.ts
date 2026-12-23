import fs from 'node:fs';
import path from 'node:path';
import type { ChatSummary, OrchestrationRunSummary, ProjectDTO } from '@agentvan/shared';
import type { MemoryStore } from './memory-store.ts';
import type { Store } from './store.ts';
import { toSessionDTO } from './store.ts';

export interface ProjectCatalogEntry extends ProjectDTO {
  chatCount: number;
  memoryCount: number;
  terminalCount: number;
  exists: boolean;
  /** Non-canonical paths that map to this canonical project entry */
  aliases: string[];
}

export interface ProjectCatalogDeps {
  store: Store;
  chats?: { list(): ChatSummary[] };
  memory?: Pick<MemoryStore, 'scopes' | 'list'>;
  orchestration?: { summaries(): OrchestrationRunSummary[] };
}

const CACHE_TTL_MS = 5000;

function canonicalize(raw: string): { path: string; exists: boolean } {
  const normalized = path.resolve(raw);
  try {
    const real = fs.realpathSync(normalized);
    if (fs.statSync(real).isDirectory()) return { path: real, exists: true };
  } catch {
    // Missing or inaccessible directory still appears for historical filters, flagged exists=false.
  }
  return { path: normalized, exists: false };
}

function newer(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return b > a ? b : a;
}

/**
 * Aggregates known projects across sessions, chats, live terminals, memory scopes, and orchestration runs.
 * Also serves as the strict project root allowlist for cross-project code search and file preview.
 */
export class ProjectCatalog {
  private cache: { at: number; entries: ProjectCatalogEntry[]; byPath: Map<string, ProjectCatalogEntry> } | null = null;

  constructor(private readonly deps: ProjectCatalogDeps) {}

  invalidate(): void {
    this.cache = null;
  }

  private build(): { entries: ProjectCatalogEntry[]; byPath: Map<string, ProjectCatalogEntry> } {
    const entriesByCanonical = new Map<string, ProjectCatalogEntry>();
    const byPath = new Map<string, ProjectCatalogEntry>();

    const touch = (rawPath: string | null | undefined, activityAt: string | null): ProjectCatalogEntry | null => {
      if (!rawPath || !path.isAbsolute(rawPath)) return null;
      const { path: canonical, exists } = canonicalize(rawPath);
      let entry = entriesByCanonical.get(canonical);
      if (!entry) {
        entry = {
          path: canonical,
          name: path.basename(canonical) || canonical,
          exists,
          sessionCount: 0,
          chatCount: 0,
          memoryCount: 0,
          terminalCount: 0,
          lastActivityAt: activityAt,
          aliases: [],
        };
        entriesByCanonical.set(canonical, entry);
        byPath.set(canonical, entry);
      } else {
        entry.lastActivityAt = newer(entry.lastActivityAt, activityAt);
      }
      const normalized = path.resolve(rawPath);
      if (normalized !== canonical && !entry.aliases.includes(normalized)) {
        entry.aliases.push(normalized);
        byPath.set(normalized, entry);
      }
      return entry;
    };

    const removed = new Set(this.deps.store.listRemovedHistory());
    for (const row of this.deps.store.listSessions()) {
      if (removed.has(row.id)) continue;
      const dto = toSessionDTO(row);
      const entry = touch(dto.projectCwd ?? dto.cwd, dto.lastActivityAt);
      if (entry) entry.sessionCount += 1;
    }

    for (const terminal of this.deps.store.listTerminals({ openOnly: true })) {
      const entry = touch(terminal.cwd, terminal.createdAt);
      if (entry) entry.terminalCount += 1;
    }

    for (const chat of this.deps.chats?.list() ?? []) {
      const entry = touch(chat.checkoutRoot ?? chat.cwd, chat.updatedAt);
      if (entry) entry.chatCount += 1;
      if (chat.checkoutRoot && chat.cwd !== chat.checkoutRoot) {
        touch(chat.cwd, chat.updatedAt);
      }
    }

    if (this.deps.memory) {
      const countsByScope = new Map<string, number>();
      const latestByScope = new Map<string, string | null>();
      for (const record of this.deps.memory.list()) {
        if (record.status !== 'active' && record.status !== 'inbox') continue;
        countsByScope.set(record.scope, (countsByScope.get(record.scope) ?? 0) + 1);
        latestByScope.set(record.scope, newer(latestByScope.get(record.scope) ?? null, record.modifiedAt ?? record.createdAt));
      }
      for (const scope of this.deps.memory.scopes()) {
        if (scope.name === 'global') continue;
        const count = countsByScope.get(scope.name) ?? 0;
        const latest = latestByScope.get(scope.name) ?? null;
        for (const p of scope.paths) {
          const entry = touch(p, latest);
          if (entry) entry.memoryCount += count;
        }
      }
    }

    for (const run of this.deps.orchestration?.summaries() ?? []) {
      touch(run.cwd, run.updatedAt || run.createdAt);
    }

    const entries = [...entriesByCanonical.values()].sort(
      (a, b) =>
        Number(b.exists) - Number(a.exists) ||
        (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? '') ||
        a.name.localeCompare(b.name),
    );
    return { entries, byPath };
  }

  private getCache() {
    const now = Date.now();
    if (!this.cache || now - this.cache.at > CACHE_TTL_MS) {
      const built = this.build();
      this.cache = { at: now, ...built };
    }
    return this.cache;
  }

  list(opts: { existingOnly?: boolean } = {}): ProjectCatalogEntry[] {
    const { entries } = this.getCache();
    return opts.existingOnly ? entries.filter((e) => e.exists) : entries;
  }

  /**
   * Resolves a user- or client-supplied path strictly against known projects.
   * Returns null if the path is not a known project root (prevents arbitrary filesystem access).
   */
  resolveKnownProject(rawPath: string): ProjectCatalogEntry | null {
    if (!rawPath || !path.isAbsolute(rawPath)) return null;
    const { byPath } = this.getCache();
    const direct = byPath.get(path.resolve(rawPath));
    if (direct) return direct;
    try {
      const real = fs.realpathSync(rawPath);
      return byPath.get(real) ?? null;
    } catch {
      return null;
    }
  }

  /** Checks whether a given cwd belongs to (equals or is nested under) a canonical project path. */
  matchesProject(cwd: string | null | undefined, projectPath: string): boolean {
    if (!cwd || !path.isAbsolute(cwd)) return false;
    const canonicalFilter = this.resolveKnownProject(projectPath)?.path ?? path.resolve(projectPath);
    const resolved = this.resolveKnownProject(cwd)?.path ?? path.resolve(cwd);
    return resolved === canonicalFilter || resolved.startsWith(`${canonicalFilter}${path.sep}`);
  }
}
