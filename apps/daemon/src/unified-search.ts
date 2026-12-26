import path from 'node:path';
import {
  type AgentVanMemoryDTO,
  type ChatSearchHit,
  type ChatSummary,
  fold,
  matchRanges,
  type MemoryProjectDTO,
  type MemorySearchHit,
  parseSearchQuery,
  type ProjectSearchHit,
  searchTerms,
  type SessionDTO,
  type UnifiedSearchDomain,
  type UnifiedSearchResponse,
  type UnifiedSessionSearchHit,
  type UnifiedSummarySearchHit,
} from '@agentvan/shared';
import type { EpisodeService } from './episodes.ts';
import type { MemoryStore } from './memory-store.ts';
import type { ProjectCatalog, ProjectCatalogEntry } from './projects.ts';
import { makeSnippet, type SearchIndex } from './search.ts';
import { type Store } from './store.ts';

const AGENTVAN_MEMORY_PREFIX = 'agentvan:';
const NATIVE_MEMORY_TTL_MS = 15_000;
const PROJECT_LIMIT = 15;
const CHAT_LIMIT = 25;
const SESSION_LIMIT = 25;
const SUMMARY_LIMIT = 20;
const MEMORY_LIMIT = 30;

export interface UnifiedSearchDeps {
  catalog: ProjectCatalog;
  store: Store;
  search: SearchIndex;
  episodes: Pick<EpisodeService, 'list'>;
  memory: Pick<MemoryStore, 'list' | 'scopes'>;
  chats?: { list(): ChatSummary[] };
  listNativeMemory?: () => Promise<MemoryProjectDTO[]>;
}

export interface UnifiedSearchOptions {
  query: string;
  project?: string;
  domains?: UnifiedSearchDomain[];
  includeArchived?: boolean;
}

function sessionDisplayTitle(s: SessionDTO): string {
  return (s.title || s.firstPrompt || s.lastPrompt || (s.cwd ? path.basename(s.cwd) : '') || s.id).trim();
}

function scoreMemory(record: { name: string; description: string; body: string }, terms: string[]): { matched: number; score: number } {
  const name = fold(record.name.replace(/-/g, ' '));
  const description = fold(record.description);
  const body = fold(record.body);
  let matched = 0;
  let score = 0;
  for (const term of terms) {
    const weight = (text: string) => {
      if (text.includes(term)) return 1;
      return text.split(/[^a-z0-9]+/).some((word) => word.length >= 4 && term.startsWith(word)) ? 0.5 : 0;
    };
    const s = weight(name) * 5 + weight(description) * 3 + weight(body);
    if (s > 0) matched += 1;
    score += s;
  }
  return { matched, score };
}

export class UnifiedSearchService {
  private nativeCache: { at: number; projects: MemoryProjectDTO[] } | null = null;

  constructor(private readonly deps: UnifiedSearchDeps) {}

  invalidateNativeCache(): void {
    this.nativeCache = null;
  }

  private async getNativeMemory(): Promise<MemoryProjectDTO[]> {
    if (!this.deps.listNativeMemory) return [];
    const now = Date.now();
    if (this.nativeCache && now - this.nativeCache.at < NATIVE_MEMORY_TTL_MS) {
      return this.nativeCache.projects;
    }
    try {
      const projects = await this.deps.listNativeMemory();
      this.nativeCache = { at: now, projects };
      return projects;
    } catch {
      return this.nativeCache?.projects ?? [];
    }
  }

  private resolveProjectFilter(explicitProject: string | undefined, inlineToken: string | undefined, allProjects: ProjectCatalogEntry[]): string | null {
    if (explicitProject) {
      const resolved = this.deps.catalog.resolveKnownProject(explicitProject);
      return resolved?.path ?? path.resolve(explicitProject);
    }
    if (inlineToken) {
      const needle = fold(inlineToken);
      const exact = allProjects.find((p) => fold(p.name) === needle);
      if (exact) return exact.path;
      const partial = allProjects.find((p) => fold(p.name).includes(needle) || fold(p.path).includes(needle));
      if (partial) return partial.path;
    }
    return null;
  }

  async search(opts: UnifiedSearchOptions): Promise<UnifiedSearchResponse> {
    const started = Date.now();
    const parsed = parseSearchQuery(opts.query);
    const effectiveQuery = parsed.text;
    const terms = searchTerms(effectiveQuery);
    const hasSearchableFtsTerm = terms.some((t) => [...t].length >= 3);

    const allProjects = this.deps.catalog.list();
    const projectFilter = this.resolveProjectFilter(opts.project, parsed.projectFilter, allProjects);

    const requestedDomains = new Set<UnifiedSearchDomain>(
      opts.domains?.length
        ? opts.domains
        : parsed.domain
          ? [parsed.domain]
          : ['project', 'chat', 'session', 'summary', 'memory'],
    );
    const want = (d: UnifiedSearchDomain) => requestedDomains.has(d);
    const matchesFilter = (cwd: string | null | undefined) => !projectFilter || this.deps.catalog.matchesProject(cwd, projectFilter);

    // --- 1. Projects ---
    const projects: ProjectSearchHit[] = [];
    if (want('project')) {
      for (const entry of allProjects) {
        if (projectFilter && entry.path !== projectFilter) continue;
        if (terms.length > 0) {
          const hay = fold(`${entry.name} ${entry.path}`);
          if (!terms.every((t) => hay.includes(t))) continue;
        }
        projects.push({
          path: entry.path,
          name: entry.name,
          exists: entry.exists,
          chatCount: entry.chatCount,
          sessionCount: entry.sessionCount,
          memoryCount: entry.memoryCount,
          terminalCount: entry.terminalCount,
          lastActivityAt: entry.lastActivityAt,
          ranges: terms.length ? matchRanges(entry.name, terms) : [],
        });
        if (projects.length >= PROJECT_LIMIT) break;
      }
    }

    // Prepare chats & chat->session ownership map for deduplication.
    const allChats = this.deps.chats?.list() ?? [];
    const includeArchived = opts.includeArchived === true;
    const chatBySessionId = new Map<string, ChatSummary>();
    const scopedChats: ChatSummary[] = [];
    for (const chat of allChats) {
      chatBySessionId.set(chat.id, chat);
      if (chat.sessionId) chatBySessionId.set(chat.sessionId, chat);
      if (!includeArchived && chat.archived) continue;
      if (matchesFilter(chat.repoRoot ?? chat.checkoutRoot ?? chat.cwd) || matchesFilter(chat.cwd)) {
        scopedChats.push(chat);
      }
    }
    const scopedChatIds = new Set(scopedChats.map((c) => c.id));
    const ownedSessionIds = new Set(chatBySessionId.keys());

    // --- 2. Chats ---
    const chats: ChatSearchHit[] = [];
    let chatsTruncated = false;
    if (want('chat') && (terms.length > 0 || projectFilter)) {
      const fts = hasSearchableFtsTerm
        ? this.deps.search.searchChatMessages(effectiveQuery, { allowChatIds: scopedChatIds, chatLimit: CHAT_LIMIT * 2 })
        : null;
      chatsTruncated = fts?.truncated ?? false;

      const byId = new Map<string, { chat: ChatSummary; score: number; hits: number; titleRanges: Array<[number, number]>; snippets: ChatSearchHit['snippets'] }>();
      for (const chat of scopedChats) {
        const titleHay = fold(`${chat.title} ${chat.repoRoot ?? ''} ${chat.cwd} ${chat.worktreeBranch ?? ''} ${chat.agent}`);
        const titleMatch = terms.length === 0 || terms.every((t) => titleHay.includes(t));
        const contentHit = fts?.byChat.get(chat.id);
        if (!titleMatch && !contentHit) continue;

        const titleRanges = terms.length ? matchRanges(chat.title, terms) : [];
        const score = (titleRanges.length > 0 ? 10 : titleMatch ? 4 : 0) + Math.min(5, contentHit?.hits ?? 0);
        byId.set(chat.id, {
          chat,
          score,
          hits: (contentHit?.hits ?? 0) + (titleRanges.length > 0 ? 1 : 0),
          titleRanges,
          snippets: contentHit?.snippets ?? [],
        });
      }

      const sortedChats = [...byId.values()].sort(
        (a, b) => b.score - a.score || b.chat.updatedAt.localeCompare(a.chat.updatedAt),
      );
      if (sortedChats.length > CHAT_LIMIT) chatsTruncated = true;
      for (const item of sortedChats.slice(0, CHAT_LIMIT)) {
        chats.push({
          chatId: item.chat.id,
          title: item.chat.title,
          cwd: item.chat.cwd,
          agent: item.chat.agent,
          status: item.chat.status,
          archived: Boolean(item.chat.archived),
          updatedAt: item.chat.updatedAt,
          hits: item.hits,
          titleRanges: item.titleRanges,
          snippets: item.snippets,
        });
      }
    }

    // --- 3. Sessions & Summaries ---
    const removed = new Set(this.deps.store.listRemovedHistory());
    const allSessions = this.deps.store
      .listSessions()
      .filter((r) => !removed.has(r.id))
      .map((r) => this.deps.store.toDTO(r));
    const sessionMap = new Map(allSessions.map((s) => [s.id, s]));
    const scopedSessionIds = projectFilter
      ? new Set(allSessions.filter((s) => matchesFilter(s.repoRoot ?? s.projectCwd ?? s.cwd)).map((s) => s.id))
      : undefined;

    const sessions: UnifiedSessionSearchHit[] = [];
    const summaries: UnifiedSummarySearchHit[] = [];
    let sessionsTruncated = false;
    let summariesTruncated = false;

    const needSessions = want('session');
    const needSummaries = want('summary');
    if ((needSessions || needSummaries) && (terms.length > 0 || projectFilter)) {
      const fts = hasSearchableFtsTerm
        ? this.deps.search.search(effectiveQuery, {
            allowSessionIds: scopedSessionIds,
            // Sessions that belong to a Chat are already surfaced under Chats.
            excludeSessionIds: ownedSessionIds,
            sessionLimit: SESSION_LIMIT,
          })
        : null;

      if (needSessions) {
        sessionsTruncated = fts?.truncated ?? false;
        const ftsBySession = new Map((fts?.sessions ?? []).map((h) => [h.sessionId, h]));
        const combined = new Map<string, { dto: SessionDTO; score: number; hits: number; titleRanges: Array<[number, number]>; snippets: UnifiedSessionSearchHit['snippets'] }>();

        for (const dto of allSessions) {
          if (ownedSessionIds.has(dto.id)) continue;
          if (scopedSessionIds && !scopedSessionIds.has(dto.id)) continue;
          if (dto.messageCount === 0 && !dto.terminalId) continue;

          const display = sessionDisplayTitle(dto);
          const hay = fold(`${display} ${dto.firstPrompt ?? ''} ${dto.lastPrompt ?? ''} ${dto.repoRoot ?? ''} ${dto.projectCwd ?? ''} ${dto.cwd ?? ''} ${dto.gitBranch ?? ''}`);
          const titleMatch = terms.length === 0 || terms.every((t) => hay.includes(t));
          const contentHit = ftsBySession.get(dto.id);
          if (!titleMatch && !contentHit) continue;

          const titleRanges = terms.length ? matchRanges(display, terms) : [];
          const score = (titleRanges.length > 0 ? 10 : titleMatch ? 4 : 0) + Math.min(5, contentHit?.hits ?? 0);
          combined.set(dto.id, {
            dto,
            score,
            hits: (contentHit?.hits ?? 0) + (titleRanges.length > 0 ? 1 : 0),
            titleRanges,
            snippets: contentHit?.snippets ?? [],
          });
        }

        const sortedSessions = [...combined.values()].sort(
          (a, b) => b.score - a.score || (b.dto.lastActivityAt ?? '').localeCompare(a.dto.lastActivityAt ?? ''),
        );
        if (sortedSessions.length > SESSION_LIMIT) sessionsTruncated = true;
        for (const item of sortedSessions.slice(0, SESSION_LIMIT)) {
          sessions.push({
            sessionId: item.dto.id,
            title: sessionDisplayTitle(item.dto),
            cwd: item.dto.projectCwd ?? item.dto.cwd,
            agentKind: item.dto.agentKind,
            status: item.dto.status,
            lastActivityAt: item.dto.lastActivityAt,
            hits: item.hits,
            titleRanges: item.titleRanges,
            snippets: item.snippets,
          });
        }
      }

      if (needSummaries && fts) {
        summariesTruncated = fts.summariesTruncated;
        const episodeTitles = new Map(this.deps.episodes.list().map((e) => [e.sessionId, e.title]));
        for (const hit of fts.summaries.slice(0, SUMMARY_LIMIT)) {
          const dto = sessionMap.get(hit.sessionId);
          const ownedChat = chatBySessionId.get(hit.sessionId);
          const cwd = ownedChat?.cwd ?? dto?.projectCwd ?? dto?.cwd ?? null;
          const groupCwd = ownedChat?.repoRoot ?? ownedChat?.checkoutRoot ?? dto?.repoRoot ?? cwd;
          if (!matchesFilter(groupCwd) && !matchesFilter(cwd)) continue;
          summaries.push({
            sessionId: hit.sessionId,
            ...(ownedChat ? { chatId: ownedChat.id } : {}),
            title: episodeTitles.get(hit.sessionId) || ownedChat?.title || (dto ? sessionDisplayTitle(dto) : hit.sessionId),
            cwd,
            at: hit.at,
            text: hit.text,
            ranges: hit.ranges,
            leading: hit.leading,
            trailing: hit.trailing,
          });
        }
      }
    }

    // --- 4. Memory (AgentVan + Claude Built-in) ---
    const memories: MemorySearchHit[] = [];
    let memoriesTruncated = false;
    if (want('memory') && (terms.length > 0 || projectFilter)) {
      const scopePaths = new Map<string, string[]>();
      for (const s of this.deps.memory.scopes()) scopePaths.set(s.name, s.paths);

      const allowedStatuses = new Set<AgentVanMemoryDTO['status']>(
        includeArchived ? ['active', 'inbox', 'archive'] : ['active', 'inbox'],
      );
      const candidates: Array<{ hit: MemorySearchHit; matched: number; score: number }> = [];

      for (const record of this.deps.memory.list()) {
        if (!allowedStatuses.has(record.status)) continue;
        const paths = scopePaths.get(record.scope) ?? [];
        const scopePath = paths[0] ?? null;
        const inScope =
          !projectFilter ||
          record.scope === 'global' ||
          paths.some((p) => this.deps.catalog.matchesProject(p, projectFilter));
        if (!inScope) continue;

        const { matched, score } = terms.length > 0 ? scoreMemory(record, terms) : { matched: 1, score: 1 };
        if (terms.length > 0 && matched === 0) continue;

        const bodyForSnippet = record.description && matchRanges(record.description, terms).length > 0
          ? record.description
          : record.body || record.description;
        const snippet = makeSnippet(bodyForSnippet, terms, 80);
        const projectBoost = projectFilter && record.scope !== 'global' ? 2 : 0;
        const activeBoost = record.status === 'active' ? 1 : 0;
        candidates.push({
          matched,
          score: score + projectBoost + activeBoost,
          hit: {
            id: `${AGENTVAN_MEMORY_PREFIX}${record.id}`,
            source: 'agentvan',
            scope: record.scope,
            scopePath,
            status: record.status,
            type: record.type,
            name: record.name,
            description: record.description,
            modifiedAt: record.modifiedAt ?? record.createdAt,
            nameRanges: terms.length ? matchRanges(record.name, terms) : [],
            ...snippet,
          },
        });
      }

      const nativeProjects = await this.getNativeMemory();
      for (const proj of nativeProjects) {
        if (projectFilter && (!proj.path || !this.deps.catalog.matchesProject(proj.path, projectFilter))) continue;
        for (const m of proj.memories) {
          const { matched, score } = terms.length > 0 ? scoreMemory(m, terms) : { matched: 1, score: 0.5 };
          if (terms.length > 0 && matched === 0) continue;
          const bodyForSnippet = m.description && matchRanges(m.description, terms).length > 0
            ? m.description
            : m.body || m.description;
          const snippet = makeSnippet(bodyForSnippet, terms, 80);
          candidates.push({
            matched,
            score: score * 0.9,
            hit: {
              id: m.id,
              source: 'claude-native',
              scope: proj.path ? path.basename(proj.path) : proj.dir,
              scopePath: proj.path,
              status: 'native',
              type: m.type,
              name: m.name,
              description: m.description,
              modifiedAt: m.modifiedAt,
              nameRanges: terms.length ? matchRanges(m.name, terms) : [],
              ...snippet,
            },
          });
        }
      }

      candidates.sort(
        (a, b) =>
          b.matched - a.matched ||
          b.score - a.score ||
          (b.hit.modifiedAt ?? '').localeCompare(a.hit.modifiedAt ?? ''),
      );
      if (candidates.length > MEMORY_LIMIT) memoriesTruncated = true;
      for (const c of candidates.slice(0, MEMORY_LIMIT)) memories.push(c.hit);
    }

    return {
      query: opts.query.trim().slice(0, 200),
      effectiveQuery,
      tooShort: terms.length > 0 && !hasSearchableFtsTerm && projects.length === 0 && chats.length === 0 && sessions.length === 0 && memories.length === 0,
      tookMs: Date.now() - started,
      projectFilter,
      projects,
      chats,
      sessions,
      summaries,
      memories,
      truncated: {
        chats: chatsTruncated,
        sessions: sessionsTruncated,
        summaries: summariesTruncated,
        memories: memoriesTruncated,
      },
    };
  }
}
