import type { AgentKind, MemoryStatus, SearchSnippet, SessionStatus } from './index.ts';
import type { ChatAgent, ChatStatus } from './chat.ts';

export type UnifiedSearchDomain = 'project' | 'chat' | 'session' | 'summary' | 'memory' | 'code';

export const ALL_SEARCH_DOMAINS: readonly UnifiedSearchDomain[] = [
  'project',
  'chat',
  'session',
  'summary',
  'memory',
  'code',
];

export interface ParsedSearchQuery {
  raw: string;
  /** Remaining search text after stripping inline `in:` / `project:` operators */
  text: string;
  /** Explicit domain filter from `in:<domain>` */
  domain?: UnifiedSearchDomain;
  /** Explicit project filter token from `project:<name>` or `p:<name>` */
  projectFilter?: string;
}

const DOMAIN_ALIASES: Record<string, UnifiedSearchDomain> = {
  project: 'project',
  projects: 'project',
  proj: 'project',
  chat: 'chat',
  chats: 'chat',
  session: 'session',
  sessions: 'session',
  summary: 'summary',
  summaries: 'summary',
  episode: 'summary',
  episodes: 'summary',
  memory: 'memory',
  memories: 'memory',
  mem: 'memory',
  code: 'code',
  file: 'code',
  files: 'code',
};

/**
 * Extracts lightweight inline operators (`in:code`, `in:memory`, `project:agentvan`) from a query.
 * Unknown tokens remain part of the search text so normal queries containing colons still work.
 */
export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const trimmed = raw.trim().slice(0, 200);
  if (!trimmed) return { raw: trimmed, text: '' };

  let domain: UnifiedSearchDomain | undefined;
  let projectFilter: string | undefined;
  const kept: string[] = [];

  for (const token of trimmed.split(/\s+/)) {
    const inMatch = /^in:([a-z]+)$/i.exec(token);
    if (inMatch) {
      const mapped = DOMAIN_ALIASES[inMatch[1]!.toLowerCase()];
      if (mapped) {
        domain = mapped;
        continue;
      }
    }
    const projMatch = /^(?:project|proj|p):([^\s]+)$/i.exec(token);
    if (projMatch && projMatch[1]) {
      projectFilter = projMatch[1];
      continue;
    }
    kept.push(token);
  }

  return {
    raw: trimmed,
    text: kept.join(' ').trim(),
    ...(domain ? { domain } : {}),
    ...(projectFilter ? { projectFilter } : {}),
  };
}

export interface ProjectSearchHit {
  path: string;
  name: string;
  exists: boolean;
  chatCount: number;
  sessionCount: number;
  memoryCount: number;
  terminalCount: number;
  lastActivityAt: string | null;
  ranges: Array<[number, number]>;
}

export interface ChatSearchSnippet {
  turnId: string;
  itemId: string;
  kind: 'user' | 'assistant' | 'tool';
  at: string | null;
  text: string;
  ranges: Array<[number, number]>;
  leading: boolean;
  trailing: boolean;
}

export interface ChatSearchHit {
  chatId: string;
  title: string;
  cwd: string;
  agent: ChatAgent;
  status: ChatStatus;
  archived: boolean;
  updatedAt: string;
  hits: number;
  titleRanges: Array<[number, number]>;
  snippets: ChatSearchSnippet[];
}

export interface UnifiedSessionSearchHit {
  sessionId: string;
  title: string;
  cwd: string | null;
  agentKind: AgentKind;
  status: SessionStatus;
  lastActivityAt: string | null;
  hits: number;
  titleRanges: Array<[number, number]>;
  snippets: SearchSnippet[];
}

export interface UnifiedSummarySearchHit {
  sessionId: string;
  chatId?: string;
  title: string;
  cwd: string | null;
  at: string | null;
  text: string;
  ranges: Array<[number, number]>;
  leading: boolean;
  trailing: boolean;
}

export interface MemorySearchHit {
  /** View ID usable directly in Pane { kind: 'memory', id } */
  id: string;
  source: 'agentvan' | 'claude-native';
  scope: string;
  scopePath: string | null;
  status: MemoryStatus | 'native';
  type: string;
  name: string;
  description: string;
  modifiedAt: string | null;
  nameRanges: Array<[number, number]>;
  text: string;
  ranges: Array<[number, number]>;
  leading: boolean;
  trailing: boolean;
}

export interface UnifiedSearchResponse {
  query: string;
  effectiveQuery: string;
  tooShort: boolean;
  tookMs: number;
  projectFilter: string | null;
  projects: ProjectSearchHit[];
  chats: ChatSearchHit[];
  sessions: UnifiedSessionSearchHit[];
  summaries: UnifiedSummarySearchHit[];
  memories: MemorySearchHit[];
  truncated: {
    chats: boolean;
    sessions: boolean;
    summaries: boolean;
    memories: boolean;
  };
}

export interface CodeFileHit {
  projectPath: string;
  projectName: string;
  relPath: string;
  ranges: Array<[number, number]>;
}

export interface CodeMatchHit {
  projectPath: string;
  projectName: string;
  relPath: string;
  line: number;
  column: number;
  text: string;
  ranges: Array<[number, number]>;
}

export interface CodeSearchResponse {
  query: string;
  tooShort: boolean;
  engine: 'rg' | 'git-grep' | 'fs' | 'none';
  tookMs: number;
  searchedProjects: number;
  skippedProjects: number;
  truncated: boolean;
  timedOut: boolean;
  files: CodeFileHit[];
  matches: CodeMatchHit[];
}

export interface CodeFilePreviewResponse {
  projectPath: string;
  projectName: string;
  relPath: string;
  startLine: number;
  totalLines: number;
  lines: string[];
  truncated: boolean;
  notice?: string;
}
