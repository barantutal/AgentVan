import {
  parseSearchQuery,
  searchTerms,
  type CodeFileHit,
  type CodeFilePreviewResponse,
  type CodeMatchHit,
  type CodeSearchResponse,
  type MemorySearchHit,
  type ProjectDTO,
  type ProjectSearchHit,
  type UnifiedSearchResponse,
  type UnifiedSessionSearchHit,
  type UnifiedSummarySearchHit,
  type ChatSearchHit,
} from '@agentvan/shared';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.ts';
import { chatAgentLabel } from '../chatModels.ts';
import { IS_MAC, relativeTime } from '../format.ts';
import { newChatPane, type GlobalSearchTab, useStore } from '../store.ts';
import { Highlight, HighlightTerms } from './Highlight.tsx';
import { Icon, type IconName } from './Icon.tsx';
import { TypeBadge } from './MemoryPanel.tsx';

const RECENT_KEY = 'agentvan.recentSearches';
const FAST_DEBOUNCE_MS = 120;
const CODE_DEBOUNCE_MS = 260;
const ALL_GROUP_LIMIT = 4;

type SearchItem =
  | { kind: 'project'; key: string; hit: ProjectSearchHit }
  | { kind: 'chat'; key: string; hit: ChatSearchHit }
  | { kind: 'session'; key: string; hit: UnifiedSessionSearchHit }
  | { kind: 'summary'; key: string; hit: UnifiedSummarySearchHit }
  | { kind: 'memory'; key: string; hit: MemorySearchHit }
  | { kind: 'code-file'; key: string; hit: CodeFileHit }
  | { kind: 'code-match'; key: string; hit: CodeMatchHit };

const TABS: ReadonlyArray<{ id: GlobalSearchTab; label: string; icon: IconName }> = [
  { id: 'all', label: 'All', icon: 'search' },
  { id: 'projects', label: 'Projects', icon: 'folder' },
  { id: 'conversations', label: 'Chats & Sessions', icon: 'chat' },
  { id: 'memory', label: 'Memory', icon: 'memory' },
  { id: 'code', label: 'Code', icon: 'code' },
];

function loadRecent(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 8) : [];
  } catch {
    return [];
  }
}

function saveRecent(query: string): string[] {
  const q = query.trim().slice(0, 120);
  if (!q) return loadRecent();
  const next = [q, ...loadRecent().filter((item) => item !== q)].slice(0, 8);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Storage is optional.
  }
  return next;
}

function currentProjectPath(): string | undefined {
  const state = useStore.getState();
  const active = state.active;
  if (!active) return undefined;
  if (active.kind === 'chat') return active.cwd ?? state.chats[active.id]?.cwd;
  if (active.kind === 'terminal') return state.terminals[active.id]?.cwd;
  if (active.kind === 'session') {
    const s = state.sessions[active.id];
    return s?.projectCwd ?? s?.cwd ?? undefined;
  }
  if (active.kind === 'config') return active.id;
  if (active.kind === 'code') return active.projectPath;
  if (active.kind === 'orchestration') return active.cwd ?? state.orchestrationRuns[active.id]?.cwd;
  return undefined;
}

export function GlobalSearch() {
  const preset = useStore((s) => s.globalSearch);
  const close = useStore((s) => s.closeGlobalSearch);
  if (!preset) return null;
  return <GlobalSearchDialog preset={preset} onClose={close} />;
}

function GlobalSearchDialog({
  preset,
  onClose,
}: {
  preset: { tab?: GlobalSearchTab; project?: string; query?: string };
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const selectedRowRef = useRef<HTMLButtonElement>(null);

  const [query, setQuery] = useState(preset.query ?? '');
  const [tab, setTab] = useState<GlobalSearchTab>(preset.tab ?? 'all');
  const [projectFilter, setProjectFilter] = useState<string>(preset.project ?? '');
  const [includeArchived, setIncludeArchived] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [glob, setGlob] = useState('');
  const [projects, setProjects] = useState<ProjectDTO[]>([]);
  const [recent, setRecent] = useState<string[]>(loadRecent);

  const [unified, setUnified] = useState<UnifiedSearchResponse | null>(null);
  const [loadingFast, setLoadingFast] = useState(false);
  const [code, setCode] = useState<CodeSearchResponse | null>(null);
  const [loadingCode, setLoadingCode] = useState(false);
  const [cursorKey, setCursorKey] = useState<string | null>(null);

  // Compact code preview fetched on demand for the highlighted code result in the right pane.
  const [codePreview, setCodePreview] = useState<{ key: string; data: CodeFilePreviewResponse | null; loading: boolean }>({
    key: '',
    data: null,
    loading: false,
  });

  const activeProject = useMemo(() => currentProjectPath(), []);
  const parsed = useMemo(() => parseSearchQuery(query), [query]);
  const effectiveTab: GlobalSearchTab = useMemo(() => {
    if (parsed.domain === 'code') return 'code';
    if (parsed.domain === 'memory') return 'memory';
    if (parsed.domain === 'project') return 'projects';
    if (parsed.domain === 'chat' || parsed.domain === 'session' || parsed.domain === 'summary') return 'conversations';
    return tab;
  }, [parsed.domain, tab]);

  useLayoutEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    el.showModal();
    inputRef.current?.focus();
    inputRef.current?.select();
    return () => el.close();
  }, []);

  useEffect(() => {
    let live = true;
    api.projects().then(
      (list) => {
        if (live) setProjects(list);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);

  // Fast lane: projects, chats, sessions, summaries, memory.
  useEffect(() => {
    const q = query.trim();
    if (!q && !projectFilter) {
      setUnified(null);
      setLoadingFast(false);
      return;
    }
    const controller = new AbortController();
    setLoadingFast(true);
    const timer = setTimeout(() => {
      api
        .unifiedSearch({ q, project: projectFilter || undefined, archived: includeArchived }, controller.signal)
        .then((res) => {
          if (!controller.signal.aborted) {
            setUnified(res);
            setLoadingFast(false);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) setLoadingFast(false);
        });
    }, FAST_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, projectFilter, includeArchived]);

  // Async code lane: runs when query has >= 2 chars and either 'all' or 'code' tab is active.
  useEffect(() => {
    const codeQuery = parsed.text.trim();
    const shouldRun = (effectiveTab === 'all' || effectiveTab === 'code') && [...codeQuery].length >= 2;
    if (!shouldRun) {
      setCode(null);
      setLoadingCode(false);
      return;
    }
    const effectiveProject = projectFilter || unified?.projectFilter || undefined;
    const controller = new AbortController();
    setLoadingCode(true);
    const timer = setTimeout(() => {
      api
        .codeSearch(
          {
            q: codeQuery,
            project: effectiveProject,
            caseSensitive,
            regex,
            glob: glob.trim() || undefined,
          },
          controller.signal,
        )
        .then((res) => {
          if (!controller.signal.aborted) {
            setCode(res);
            setLoadingCode(false);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) setLoadingCode(false);
        });
    }, CODE_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [parsed.text, effectiveTab, projectFilter, unified?.projectFilter, caseSensitive, regex, glob]);

  // Quick-jump items when query is empty (projects + recent chats + pending memories).
  const storeChats = useStore((s) => s.chats);
  const storeAgentvan = useStore((s) => s.agentvan);
  const emptyQuickItems = useMemo<SearchItem[]>(() => {
    if (query.trim() || projectFilter) return [];
    const items: SearchItem[] = [];
    for (const p of projects.slice(0, 5)) {
      items.push({
        kind: 'project',
        key: `proj:${p.path}`,
        hit: {
          path: p.path,
          name: p.name,
          exists: p.exists ?? true,
          chatCount: p.chatCount ?? 0,
          sessionCount: p.sessionCount,
          memoryCount: p.memoryCount ?? 0,
          terminalCount: p.terminalCount ?? 0,
          lastActivityAt: p.lastActivityAt,
          ranges: [],
        },
      });
    }
    const recentChats = Object.values(storeChats)
      .filter((c) => !c.archived)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 5);
    for (const c of recentChats) {
      items.push({
        kind: 'chat',
        key: `chat:${c.id}`,
        hit: {
          chatId: c.id,
          title: c.title,
          cwd: c.cwd,
          agent: c.agent,
          status: c.status,
          archived: false,
          updatedAt: c.updatedAt,
          hits: 0,
          titleRanges: [],
          snippets: [],
        },
      });
    }
    const pendingMem = (storeAgentvan?.memories ?? []).filter((m) => m.status === 'inbox').slice(0, 3);
    for (const m of pendingMem) {
      items.push({
        kind: 'memory',
        key: `mem:agentvan:${m.id}`,
        hit: {
          id: `agentvan:${m.id}`,
          source: 'agentvan',
          scope: m.scope,
          scopePath: null,
          status: m.status,
          type: m.type,
          name: m.name,
          description: m.description,
          modifiedAt: m.modifiedAt,
          nameRanges: [],
          text: m.description || m.body.slice(0, 140),
          ranges: [],
          leading: false,
          trailing: false,
        },
      });
    }
    return items;
  }, [query, projectFilter, projects, storeChats, storeAgentvan]);

  const counts = useMemo(() => {
    const projCount = unified?.projects.length ?? 0;
    const convCount = (unified?.chats.length ?? 0) + (unified?.sessions.length ?? 0) + (unified?.summaries.length ?? 0);
    const memCount = unified?.memories.length ?? 0;
    const codeCount = (code?.files.length ?? 0) + (code?.matches.length ?? 0);
    return {
      all: projCount + convCount + memCount + codeCount,
      projects: projCount,
      conversations: convCount,
      memory: memCount,
      code: codeCount,
    };
  }, [unified, code]);

  const groups = useMemo(() => {
    if (!query.trim() && !projectFilter) {
      const projItems = emptyQuickItems.filter((i) => i.kind === 'project');
      const chatItems = emptyQuickItems.filter((i) => i.kind === 'chat');
      const memItems = emptyQuickItems.filter((i) => i.kind === 'memory');
      return [
        ...(projItems.length ? [{ id: 'projects', title: 'Recent projects', tab: 'projects' as GlobalSearchTab, items: projItems, total: projItems.length }] : []),
        ...(chatItems.length ? [{ id: 'chats', title: 'Recent chats', tab: 'conversations' as GlobalSearchTab, items: chatItems, total: chatItems.length }] : []),
        ...(memItems.length ? [{ id: 'memory', title: 'Pending memory proposals', tab: 'memory' as GlobalSearchTab, items: memItems, total: memItems.length }] : []),
      ];
    }

    const limit = effectiveTab === 'all' ? ALL_GROUP_LIMIT : 100;
    const out: Array<{ id: string; title: string; tab: GlobalSearchTab; items: SearchItem[]; total: number }> = [];

    if ((effectiveTab === 'all' || effectiveTab === 'projects') && unified?.projects.length) {
      const all = unified.projects.map((hit): SearchItem => ({ kind: 'project', key: `proj:${hit.path}`, hit }));
      out.push({ id: 'projects', title: 'Projects', tab: 'projects', items: all.slice(0, limit), total: all.length });
    }
    if (effectiveTab === 'all' || effectiveTab === 'conversations') {
      const chatItems = (unified?.chats ?? []).map((hit): SearchItem => ({ kind: 'chat', key: `chat:${hit.chatId}`, hit }));
      const sessItems = (unified?.sessions ?? []).map((hit): SearchItem => ({ kind: 'session', key: `sess:${hit.sessionId}`, hit }));
      const sumItems = (unified?.summaries ?? []).map((hit): SearchItem => ({ kind: 'summary', key: `sum:${hit.sessionId}`, hit }));
      if (chatItems.length) {
        out.push({ id: 'chats', title: 'Chats', tab: 'conversations', items: chatItems.slice(0, limit), total: chatItems.length });
      }
      if (sessItems.length) {
        out.push({ id: 'sessions', title: 'Sessions', tab: 'conversations', items: sessItems.slice(0, limit), total: sessItems.length });
      }
      if (sumItems.length) {
        out.push({ id: 'summaries', title: 'Session summaries', tab: 'conversations', items: sumItems.slice(0, limit), total: sumItems.length });
      }
    }
    if ((effectiveTab === 'all' || effectiveTab === 'memory') && unified?.memories.length) {
      const all = unified.memories.map((hit): SearchItem => ({ kind: 'memory', key: `mem:${hit.id}`, hit }));
      out.push({ id: 'memory', title: 'Memory', tab: 'memory', items: all.slice(0, limit), total: all.length });
    }
    if (effectiveTab === 'all' || effectiveTab === 'code') {
      const fileItems = (code?.files ?? []).map((hit): SearchItem => ({
        kind: 'code-file',
        key: `file:${hit.projectPath}:${hit.relPath}`,
        hit,
      }));
      const matchItems = (code?.matches ?? []).map((hit, idx): SearchItem => ({
        kind: 'code-match',
        key: `match:${hit.projectPath}:${hit.relPath}:${hit.line}:${idx}`,
        hit,
      }));
      if (fileItems.length) {
        out.push({ id: 'code-files', title: 'Files', tab: 'code', items: fileItems.slice(0, limit), total: fileItems.length });
      }
      if (matchItems.length) {
        out.push({ id: 'code-matches', title: 'Code matches', tab: 'code', items: matchItems.slice(0, effectiveTab === 'all' ? 6 : 100), total: matchItems.length });
      }
    }
    return out;
  }, [query, projectFilter, emptyQuickItems, effectiveTab, unified, code]);

  const flatItems = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const selected = useMemo(
    () => flatItems.find((item) => item.key === cursorKey) ?? flatItems[0] ?? null,
    [flatItems, cursorKey],
  );

  useLayoutEffect(() => {
    selectedRowRef.current?.scrollIntoView({ block: 'nearest' });
  }, [selected?.key]);

  // Fetch compact code preview in right pane when a code result is highlighted.
  useEffect(() => {
    if (!selected || (selected.kind !== 'code-match' && selected.kind !== 'code-file')) {
      setCodePreview({ key: '', data: null, loading: false });
      return;
    }
    const key = selected.key;
    const project = selected.hit.projectPath;
    const relPath = selected.hit.relPath;
    const line = selected.kind === 'code-match' ? selected.hit.line : 1;
    const controller = new AbortController();
    setCodePreview({ key, data: null, loading: true });
    const timer = setTimeout(() => {
      api
        .codeFile({ project, path: relPath, line, context: 8 }, controller.signal)
        .then((data) => {
          if (!controller.signal.aborted) setCodePreview({ key, data, loading: false });
        })
        .catch(() => {
          if (!controller.signal.aborted) setCodePreview({ key, data: null, loading: false });
        });
    }, 90);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [selected]);

  const effectiveSearchText = parsed.text.trim() || query.trim();
  const terms = useMemo(() => searchTerms(effectiveSearchText).filter((t) => t.length >= 2), [effectiveSearchText]);

  function recordSearch() {
    if (query.trim().length >= 2) setRecent(saveRecent(query));
  }

  function openItem(item: SearchItem, secondary = false) {
    recordSearch();
    const store = useStore.getState();

    if (item.kind === 'project') {
      if (secondary) {
        dialogRef.current?.close();
        onClose();
        store.activate(newChatPane(item.hit.path));
        return;
      }
      // Primary action on a project scopes the palette to this project so the user can drill in immediately.
      setProjectFilter(item.hit.path);
      if (query.trim()) setQuery('');
      inputRef.current?.focus();
      return;
    }

    dialogRef.current?.close();
    onClose();

    if (item.kind === 'chat') {
      const first = item.hit.snippets[0];
      store.activate({
        kind: 'chat',
        id: item.hit.chatId,
        ...(effectiveSearchText
          ? { find: { query: effectiveSearchText, turnId: first?.turnId, itemId: first?.itemId } }
          : {}),
      });
      return;
    }
    if (item.kind === 'session') {
      const first = item.hit.snippets[0];
      store.activate({
        kind: 'session',
        id: item.hit.sessionId,
        ...(effectiveSearchText ? { find: { query: effectiveSearchText, itemId: first?.itemId } } : {}),
      });
      return;
    }
    if (item.kind === 'summary') {
      if (item.hit.chatId) {
        store.activate({
          kind: 'chat',
          id: item.hit.chatId,
          ...(effectiveSearchText ? { find: { query: effectiveSearchText, summary: true } } : {}),
        });
      } else {
        store.activate({
          kind: 'session',
          id: item.hit.sessionId,
          ...(effectiveSearchText ? { find: { query: effectiveSearchText, summary: true } } : {}),
        });
      }
      return;
    }
    if (item.kind === 'memory') {
      store.activate({
        kind: 'memory',
        id: item.hit.id,
        ...(effectiveSearchText ? { find: { query: effectiveSearchText } } : {}),
      });
      return;
    }
    if (item.kind === 'code-file' || item.kind === 'code-match') {
      const line = item.kind === 'code-match' ? item.hit.line : undefined;
      if (secondary) {
        const prompt = line ? `@${item.hit.relPath} (line ${line}) ` : `@${item.hit.relPath} `;
        store.activate(newChatPane(item.hit.projectPath, prompt));
        return;
      }
      store.activate({
        kind: 'code',
        id: `${item.hit.projectPath}:${item.hit.relPath}:${line ?? 1}`,
        projectPath: item.hit.projectPath,
        relPath: item.hit.relPath,
        line,
        query: effectiveSearchText,
      });
    }
  }

  function move(delta: 1 | -1) {
    if (!flatItems.length) return;
    const idx = selected ? flatItems.findIndex((i) => i.key === selected.key) : -1;
    const next = flatItems[(idx + delta + flatItems.length) % flatItems.length];
    if (next) setCursorKey(next.key);
  }

  function cycleTab(delta: 1 | -1) {
    const idx = TABS.findIndex((t) => t.id === effectiveTab);
    const next = TABS[(idx + delta + TABS.length) % TABS.length];
    if (next) {
      setTab(next.id);
      setCursorKey(null);
    }
  }

  const projectNameOf = (cwd: string | null | undefined) => {
    if (!cwd) return '';
    return projects.find((p) => p.path === cwd)?.name ?? cwd.split('/').filter(Boolean).pop() ?? cwd;
  };

  return (
    <dialog
      ref={dialogRef}
      data-global-search
      aria-label="Cross-project search"
      onCancel={onClose}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      className="m-auto w-[min(900px,calc(100vw-24px))] rounded-2xl border border-border bg-panel p-0 text-text shadow-2xl backdrop:bg-black/50"
    >
      <div className="flex h-[min(78dvh,640px)] flex-col">
        {/* Top search input & project filter */}
        <div className="flex items-center gap-2.5 border-b border-border px-4 py-3">
          <Icon name="search" size={17} className="shrink-0 text-faint" />
          <input
            ref={inputRef}
            role="combobox"
            aria-label="Search across projects, chats, memory, and code"
            aria-expanded="true"
            aria-controls="global-search-list"
            aria-activedescendant={selected ? `gs-${selected.key}` : undefined}
            placeholder="Search projects, chats, memory, code… (in:code, project:name)"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setCursorKey(null);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                move(e.key === 'ArrowDown' ? 1 : -1);
              } else if (e.key === 'Tab') {
                e.preventDefault();
                cycleTab(e.shiftKey ? -1 : 1);
              } else if (e.key === 'Enter' && selected) {
                e.preventDefault();
                openItem(selected, e.metaKey || e.ctrlKey);
              }
            }}
            className="min-w-0 flex-1 bg-transparent text-sm text-text outline-none placeholder:text-faint"
          />
          {projects.length > 0 && (
            <select
              aria-label="Filter by project"
              value={projectFilter}
              onChange={(e) => {
                setProjectFilter(e.target.value);
                setCursorKey(null);
              }}
              className="max-w-[180px] shrink-0 truncate rounded-lg border border-border bg-bg px-2.5 py-1.5 text-xs text-text outline-none focus:border-accent/60"
            >
              <option value="">All projects ({projects.length})</option>
              {activeProject && projects.some((p) => p.path === activeProject) && (
                <option value={activeProject}>Current: {projectNameOf(activeProject)}</option>
              )}
              {projects.map((p) => (
                <option key={p.path} value={p.path}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            aria-label="Close search"
            onClick={onClose}
            className="rounded-md p-1 text-faint hover:bg-raised hover:text-text"
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        {/* Category tabs & contextual toggles */}
        <div className="flex flex-wrap items-center gap-1 border-b border-border px-3 py-2">
          {TABS.map((t) => {
            const active = effectiveTab === t.id;
            const count = counts[t.id];
            const spinning = t.id === 'code' && loadingCode;
            return (
              <button
                key={t.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setTab(t.id);
                  setCursorKey(null);
                  inputRef.current?.focus();
                }}
                className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                  active ? 'bg-working-soft text-accent' : 'text-muted hover:bg-hover hover:text-text'
                }`}
              >
                <Icon name={t.icon} size={13} />
                <span>{t.label}</span>
                {spinning ? (
                  <span className="size-1.5 animate-pulse rounded-full bg-accent" />
                ) : (query.trim() || projectFilter) && count > 0 ? (
                  <span className="tabular-nums opacity-75">{count}</span>
                ) : null}
              </button>
            );
          })}

          <div className="ml-auto flex items-center gap-1.5">
            {effectiveTab === 'code' ? (
              <>
                <button
                  type="button"
                  aria-pressed={caseSensitive}
                  title="Case sensitive"
                  onClick={() => setCaseSensitive((v) => !v)}
                  className={`rounded-md border px-1.5 py-0.5 font-mono text-[11px] ${
                    caseSensitive ? 'border-accent bg-working-soft text-accent' : 'border-border text-muted hover:text-text'
                  }`}
                >
                  Aa
                </button>
                <button
                  type="button"
                  aria-pressed={regex}
                  title="Regular expression"
                  onClick={() => setRegex((v) => !v)}
                  className={`rounded-md border px-1.5 py-0.5 font-mono text-[11px] ${
                    regex ? 'border-accent bg-working-soft text-accent' : 'border-border text-muted hover:text-text'
                  }`}
                >
                  .*
                </button>
                <input
                  type="text"
                  aria-label="File glob filter"
                  placeholder="*.ts"
                  value={glob}
                  onChange={(e) => setGlob(e.target.value)}
                  className="w-20 rounded-md border border-border bg-bg px-2 py-0.5 font-mono text-[11px] text-text outline-none placeholder:text-faint focus:border-accent/60"
                />
              </>
            ) : (
              <label className="flex cursor-pointer items-center gap-1.5 px-1 text-[11.5px] text-muted select-none">
                <input
                  type="checkbox"
                  checked={includeArchived}
                  onChange={(e) => setIncludeArchived(e.target.checked)}
                  className="accent-accent"
                />
                Archived
              </label>
            )}
          </div>
        </div>

        {/* Active project filter pill */}
        {(projectFilter || unified?.projectFilter) && (
          <div className="flex items-center gap-2 border-b border-border bg-raised/50 px-4 py-1.5 text-xs">
            <Icon name="folder" size={13} className="text-accent" />
            <span className="text-muted">Scoped to</span>
            <span className="font-medium text-text">{projectNameOf(projectFilter || unified?.projectFilter)}</span>
            <span className="truncate font-mono text-[11px] text-faint">{projectFilter || unified?.projectFilter}</span>
            {projectFilter && (
              <button
                type="button"
                onClick={() => setProjectFilter('')}
                className="ml-auto text-accent hover:underline"
              >
                Clear scope
              </button>
            )}
          </div>
        )}

        {/* Two-column body: results list + live preview */}
        <div className="flex min-h-0 flex-1">
          <div
            role="listbox"
            id="global-search-list"
            aria-label="Search results"
            className="min-h-0 flex-1 overflow-y-auto px-2 py-2"
          >
            {!query.trim() && !projectFilter && recent.length > 0 && (
              <div className="mb-3 px-2">
                <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-faint">Recent searches</div>
                <div className="flex flex-wrap gap-1.5">
                  {recent.map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => {
                        setQuery(q);
                        inputRef.current?.focus();
                      }}
                      className="rounded-md border border-border bg-bg px-2 py-1 text-xs text-muted hover:bg-raised hover:text-text"
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {groups.map((group) => (
              <div key={group.id} className="mb-3">
                <div className="flex items-center justify-between px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-faint">
                  <span>
                    {group.title} <span className="tabular-nums text-muted">{group.total}</span>
                  </span>
                  {effectiveTab === 'all' && group.total > group.items.length && (
                    <button
                      type="button"
                      onClick={() => setTab(group.tab)}
                      className="text-[11px] font-medium normal-case tracking-normal text-accent hover:underline"
                    >
                      Show all ({group.total}) →
                    </button>
                  )}
                </div>
                {group.items.map((item) => {
                  const chosen = selected?.key === item.key;
                  return (
                    <button
                      key={item.key}
                      id={`gs-${item.key}`}
                      ref={chosen ? selectedRowRef : undefined}
                      type="button"
                      role="option"
                      aria-selected={chosen}
                      onPointerMove={() => {
                        if (!chosen) setCursorKey(item.key);
                      }}
                      onClick={() => openItem(item, false)}
                      className={`mb-0.5 flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
                        chosen ? 'bg-hover' : 'hover:bg-raised'
                      }`}
                    >
                      <ResultRow item={item} projectNameOf={projectNameOf} />
                    </button>
                  );
                })}
              </div>
            ))}

            {(loadingFast || (effectiveTab === 'code' && loadingCode)) && flatItems.length === 0 && (
              <p className="px-4 py-8 text-center text-xs text-muted">Searching across projects…</p>
            )}

            {!loadingFast && !loadingCode && flatItems.length === 0 && (query.trim() || projectFilter) && (
              <div className="px-4 py-10 text-center text-xs text-muted">
                {unified?.tooShort && effectiveTab !== 'code' ? (
                  <p>Type at least 3 characters to search message contents and summaries.</p>
                ) : (
                  <p>No matching results{projectFilter ? ` in ${projectNameOf(projectFilter)}` : ''}.</p>
                )}
              </div>
            )}
          </div>

          {/* Right live preview pane */}
          <aside className="hidden min-h-0 w-[360px] shrink-0 flex-col border-l border-border bg-bg/50 md:flex">
            {selected ? (
              <PreviewPane
                item={selected}
                terms={terms}
                codePreview={codePreview}
                projectNameOf={projectNameOf}
                onOpen={(secondary) => openItem(selected, secondary)}
                onAction={(fn) => {
                  recordSearch();
                  dialogRef.current?.close();
                  onClose();
                  fn();
                }}
              />
            ) : (
              <div className="m-auto p-6 text-center text-xs text-faint">
                Select a result to preview its context, code lines, or actions.
              </div>
            )}
          </aside>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border bg-raised px-4 py-2 text-[11px] text-muted">
          <span>↑ ↓ Navigate</span>
          <span>Tab Category</span>
          <span>↵ {selected?.kind === 'project' ? 'Filter project' : 'Open'}</span>
          <span>
            {IS_MAC ? '⌘↵' : 'Ctrl ↵'}{' '}
            {selected?.kind === 'project'
              ? 'New chat'
              : selected?.kind === 'code-file' || selected?.kind === 'code-match'
                ? 'Ask in chat'
                : 'Open'}
          </span>
          <span>Esc Close</span>
          <span className="ml-auto tabular-nums text-faint">
            {effectiveTab === 'code' && code
              ? `${code.engine} · ${code.searchedProjects} ${code.searchedProjects === 1 ? 'project' : 'projects'} · ${code.tookMs}ms${code.timedOut ? ' · partial' : ''}`
              : unified
                ? `${unified.tookMs}ms`
                : ''}
          </span>
        </div>
      </div>
    </dialog>
  );
}

function ResultRow({ item, projectNameOf }: { item: SearchItem; projectNameOf: (cwd: string | null | undefined) => string }) {
  switch (item.kind) {
    case 'project':
      return (
        <>
          <Icon name="folder" size={15} className="mt-0.5 text-accent" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[13px] font-medium">
              <span className="truncate">
                <Highlight text={item.hit.name} ranges={item.hit.ranges} />
              </span>
              {!item.hit.exists && <span className="rounded bg-raised px-1.5 text-[10px] text-faint">Missing</span>}
            </div>
            <div className="truncate text-[11px] text-muted">
              {[
                item.hit.chatCount ? `${item.hit.chatCount} chats` : '',
                item.hit.sessionCount ? `${item.hit.sessionCount} sessions` : '',
                item.hit.memoryCount ? `${item.hit.memoryCount} memories` : '',
                relativeTime(item.hit.lastActivityAt),
              ]
                .filter(Boolean)
                .join(' · ') || item.hit.path}
            </div>
          </div>
        </>
      );

    case 'chat': {
      const snip = item.hit.snippets[0];
      return (
        <>
          <Icon name="chat" size={15} className="mt-0.5 text-muted" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[13px] font-medium">
              <span className="truncate">
                <Highlight text={item.hit.title} ranges={item.hit.titleRanges} />
              </span>
              {item.hit.archived && <span className="shrink-0 rounded bg-raised px-1 text-[10px] text-faint">Archived</span>}
            </div>
            <div className="truncate text-[11px] text-muted">
              {[projectNameOf(item.hit.cwd), chatAgentLabel(item.hit.agent), relativeTime(item.hit.updatedAt)].filter(Boolean).join(' · ')}
            </div>
            {snip && (
              <div className="mt-0.5 line-clamp-1 break-words text-[11.5px] text-faint">
                {snip.leading && '…'}
                <Highlight text={snip.text} ranges={snip.ranges} />
                {snip.trailing && '…'}
              </div>
            )}
          </div>
        </>
      );
    }

    case 'session': {
      const snip = item.hit.snippets[0];
      return (
        <>
          <Icon name="sessions" size={15} className="mt-0.5 text-muted" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium">
              <Highlight text={item.hit.title} ranges={item.hit.titleRanges} />
            </div>
            <div className="truncate text-[11px] text-muted">
              {[projectNameOf(item.hit.cwd), item.hit.agentKind, relativeTime(item.hit.lastActivityAt)].filter(Boolean).join(' · ')}
            </div>
            {snip && (
              <div className="mt-0.5 line-clamp-1 break-words text-[11.5px] text-faint">
                {snip.leading && '…'}
                <Highlight text={snip.text} ranges={snip.ranges} />
                {snip.trailing && '…'}
              </div>
            )}
          </div>
        </>
      );
    }

    case 'summary':
      return (
        <>
          <Icon name="activity" size={15} className="mt-0.5 text-muted" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium">{item.hit.title}</div>
            <div className="truncate text-[11px] text-muted">
              {[projectNameOf(item.hit.cwd), 'Summary', relativeTime(item.hit.at)].filter(Boolean).join(' · ')}
            </div>
            <div className="mt-0.5 line-clamp-1 break-words text-[11.5px] text-faint">
              {item.hit.leading && '…'}
              <Highlight text={item.hit.text} ranges={item.hit.ranges} />
              {item.hit.trailing && '…'}
            </div>
          </div>
        </>
      );

    case 'memory':
      return (
        <>
          <Icon name="memory" size={15} className="mt-0.5 text-muted" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[13px] font-medium">
              <span className="truncate font-mono text-[12.5px]">
                <Highlight text={item.hit.name} ranges={item.hit.nameRanges} />
              </span>
              <TypeBadge type={item.hit.type} />
              {item.hit.status === 'inbox' && (
                <span className="shrink-0 rounded border border-attention/50 px-1 text-[10px] text-attention">Inbox</span>
              )}
            </div>
            <div className="truncate text-[11px] text-muted">
              {[item.hit.scope === 'global' ? 'Global' : item.hit.scope, item.hit.source === 'claude-native' ? 'Built-in' : '', relativeTime(item.hit.modifiedAt)]
                .filter(Boolean)
                .join(' · ')}
            </div>
            <div className="mt-0.5 line-clamp-1 break-words text-[11.5px] text-faint">
              {item.hit.leading && '…'}
              <Highlight text={item.hit.text} ranges={item.hit.ranges} />
              {item.hit.trailing && '…'}
            </div>
          </div>
        </>
      );

    case 'code-file':
      return (
        <>
          <Icon name="file" size={15} className="mt-0.5 text-muted" />
          <div className="min-w-0 flex-1">
            <div className="truncate font-mono text-[12.5px] text-text">
              <Highlight text={item.hit.relPath} ranges={item.hit.ranges} />
            </div>
            <div className="truncate text-[11px] text-muted">{item.hit.projectName}</div>
          </div>
        </>
      );

    case 'code-match':
      return (
        <>
          <Icon name="code" size={15} className="mt-0.5 text-accent" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-[11.5px] text-muted">
              <span className="shrink-0 font-medium text-text">{item.hit.projectName}</span>
              <span className="text-faint">/</span>
              <span className="truncate font-mono">{item.hit.relPath}</span>
              <span className="shrink-0 font-mono text-accent">:{item.hit.line}</span>
            </div>
            <div className="mt-0.5 truncate font-mono text-[11.5px] text-text">
              <Highlight text={item.hit.text} ranges={item.hit.ranges} />
            </div>
          </div>
        </>
      );
  }
}

function PreviewPane({
  item,
  terms,
  codePreview,
  projectNameOf,
  onOpen,
  onAction,
}: {
  item: SearchItem;
  terms: string[];
  codePreview: { key: string; data: CodeFilePreviewResponse | null; loading: boolean };
  projectNameOf: (cwd: string | null | undefined) => string;
  onOpen: (secondary?: boolean) => void;
  onAction: (fn: () => void) => void;
}) {
  const btn = 'rounded-md border border-border bg-panel px-2.5 py-1.5 text-xs text-text hover:bg-raised';
  const primaryBtn = 'rounded-md bg-accent px-2.5 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90';

  if (item.kind === 'project') {
    const p = item.hit;
    return (
      <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
        <div>
          <div className="text-sm font-semibold text-text">{p.name}</div>
          <div className="mt-0.5 break-all font-mono text-[11px] text-faint">{p.path}</div>
        </div>
        <dl className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-panel p-3">
          <div>
            <dt className="text-faint">Chats</dt>
            <dd className="text-sm font-semibold tabular-nums">{p.chatCount}</dd>
          </div>
          <div>
            <dt className="text-faint">Sessions</dt>
            <dd className="text-sm font-semibold tabular-nums">{p.sessionCount}</dd>
          </div>
          <div>
            <dt className="text-faint">Memories</dt>
            <dd className="text-sm font-semibold tabular-nums">{p.memoryCount}</dd>
          </div>
          <div>
            <dt className="text-faint">Open terminals</dt>
            <dd className="text-sm font-semibold tabular-nums">{p.terminalCount}</dd>
          </div>
        </dl>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => onOpen(false)} className={primaryBtn}>
            Filter search to project
          </button>
          {p.exists && (
            <>
              <button
                type="button"
                onClick={() => onAction(() => useStore.getState().activate(newChatPane(p.path)))}
                className={btn}
              >
                New chat
              </button>
              <button
                type="button"
                onClick={() => onAction(() => useStore.getState().openLauncher({ cwd: p.path }))}
                className={btn}
              >
                New session
              </button>
              <button
                type="button"
                onClick={() => onAction(() => useStore.getState().openConfig(p.path))}
                className={btn}
              >
                Project settings
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  if (item.kind === 'chat') {
    return (
      <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
        <div>
          <div className="text-sm font-semibold text-text">{item.hit.title}</div>
          <div className="mt-0.5 text-muted">
            {[projectNameOf(item.hit.cwd), chatAgentLabel(item.hit.agent), relativeTime(item.hit.updatedAt)].filter(Boolean).join(' · ')}
          </div>
        </div>
        {item.hit.snippets.length > 0 ? (
          <div className="space-y-2">
            {item.hit.snippets.map((s) => (
              <div key={`${s.turnId}-${s.itemId}-${s.kind}`} className="rounded-lg border border-border bg-panel p-2.5 leading-relaxed text-muted">
                <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-wide text-faint">{s.kind}</div>
                <p className="break-words text-text">
                  {s.leading && '…'}
                  <Highlight text={s.text} ranges={s.ranges} />
                  {s.trailing && '…'}
                </p>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-muted">Matched by title or folder.</p>
        )}
        <div className="mt-auto pt-2">
          <button type="button" onClick={() => onOpen(false)} className={primaryBtn}>
            Open chat
          </button>
        </div>
      </div>
    );
  }

  if (item.kind === 'session') {
    return (
      <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
        <div>
          <div className="text-sm font-semibold text-text">{item.hit.title}</div>
          <div className="mt-0.5 text-muted">
            {[projectNameOf(item.hit.cwd), item.hit.agentKind, relativeTime(item.hit.lastActivityAt)].filter(Boolean).join(' · ')}
          </div>
        </div>
        {item.hit.snippets.length > 0 ? (
          <div className="space-y-2">
            {item.hit.snippets.map((s) => (
              <div key={`${s.kind}-${s.itemId}`} className="rounded-lg border border-border bg-panel p-2.5 leading-relaxed text-muted">
                <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-wide text-faint">{s.kind}</div>
                <p className="break-words text-text">
                  {s.leading && '…'}
                  <Highlight text={s.text} ranges={s.ranges} />
                  {s.trailing && '…'}
                </p>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-muted">Matched by session title or prompt.</p>
        )}
        <div className="mt-auto pt-2">
          <button type="button" onClick={() => onOpen(false)} className={primaryBtn}>
            Open transcript
          </button>
        </div>
      </div>
    );
  }

  if (item.kind === 'summary') {
    return (
      <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
        <div>
          <div className="text-sm font-semibold text-text">{item.hit.title}</div>
          <div className="mt-0.5 text-muted">
            {[projectNameOf(item.hit.cwd), 'Session summary', relativeTime(item.hit.at)].filter(Boolean).join(' · ')}
          </div>
        </div>
        <div className="rounded-lg border border-border bg-panel p-3 leading-relaxed text-text">
          {item.hit.leading && '…'}
          <Highlight text={item.hit.text} ranges={item.hit.ranges} />
          {item.hit.trailing && '…'}
        </div>
        <div className="mt-auto pt-2">
          <button type="button" onClick={() => onOpen(false)} className={primaryBtn}>
            {item.hit.chatId ? 'Open chat' : 'Open summary'}
          </button>
        </div>
      </div>
    );
  }

  if (item.kind === 'memory') {
    const m = item.hit;
    return (
      <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs">
        <div>
          <div className="flex items-center gap-2">
            <span className="font-mono text-sm font-semibold text-text">{m.name}</span>
            <TypeBadge type={m.type} />
          </div>
          <div className="mt-0.5 text-muted">
            {[m.scope === 'global' ? 'Global' : m.scope, m.status, relativeTime(m.modifiedAt)].filter(Boolean).join(' · ')}
          </div>
        </div>
        {m.description && <p className="border-l-2 border-accent pl-2.5 text-muted">{m.description}</p>}
        <div className="rounded-lg border border-border bg-panel p-3 leading-relaxed text-text">
          {m.leading && '…'}
          <Highlight text={m.text} ranges={m.ranges} />
          {m.trailing && '…'}
        </div>
        <div className="mt-auto pt-2">
          <button type="button" onClick={() => onOpen(false)} className={primaryBtn}>
            Open memory record
          </button>
        </div>
      </div>
    );
  }

  // Code file or code match preview
  const targetLine = item.kind === 'code-match' ? item.hit.line : undefined;
  const preview = codePreview.key === item.key ? codePreview.data : null;
  const loading = codePreview.key === item.key && codePreview.loading;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 p-4 text-xs">
      <div>
        <div className="truncate font-mono text-[12.5px] font-semibold text-text" title={item.hit.relPath}>
          {item.hit.relPath}
          {targetLine != null && <span className="text-accent">:{targetLine}</span>}
        </div>
        <div className="mt-0.5 truncate text-muted">{item.hit.projectName}</div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-bg font-mono text-[11px] leading-relaxed">
        {loading && <p className="p-3 font-sans text-faint">Loading preview…</p>}
        {!loading && preview?.notice && <p className="p-3 font-sans text-muted">{preview.notice}</p>}
        {!loading && preview && preview.lines.length > 0 && (
          <div className="min-w-max py-2">
            {preview.lines.map((lineText, idx) => {
              const lineNo = preview.startLine + idx;
              const isHit = targetLine === lineNo;
              return (
                <div key={lineNo} className={`flex px-2.5 ${isHit ? 'bg-attention/15' : ''}`}>
                  <span className={`mr-2.5 w-8 shrink-0 select-none text-right tabular-nums ${isHit ? 'font-semibold text-attention' : 'text-faint'}`}>
                    {lineNo}
                  </span>
                  <span className="whitespace-pre text-text">
                    {terms.length ? <HighlightTerms text={lineText} terms={terms} /> : lineText || ' '}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex flex-wrap gap-2 pt-1">
        <button type="button" onClick={() => onOpen(false)} className={primaryBtn}>
          Open file preview
        </button>
        <button type="button" onClick={() => onOpen(true)} className={btn}>
          Ask in new chat
        </button>
      </div>
    </div>
  );
}
