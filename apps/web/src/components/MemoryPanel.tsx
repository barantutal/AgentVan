import { fold, type MemoryDTO, type MemoryProjectDTO, searchTerms } from '@agentvan/shared';
import { useEffect, useMemo, useState } from 'react';
import { IS_MAC, memoryProjectLabel, relativeTime } from '../format.ts';
import { useStore } from '../store.ts';
import { AgentVanMemorySections } from './AgentVanMemory.tsx';
import { Icon } from './Icon.tsx';
import { SearchBox, SectionTitle } from './Sidebar.tsx';

const TYPE_CLASS: Record<string, string> = {
  user: 'text-accent',
  feedback: 'text-done',
  project: 'text-working',
  reference: 'text-muted',
};

export const TYPE_LABEL: Record<string, string> = {
  user: 'user',
  feedback: 'rule',
  project: 'project',
  reference: 'reference',
};

export function TypeBadge({ type }: { type: string }) {
  return (
    <span className={`shrink-0 text-[10.5px] font-semibold uppercase tracking-wide ${TYPE_CLASS[type] ?? 'text-faint'}`}>
      {TYPE_LABEL[type] ?? type}
    </span>
  );
}

function matches(memory: MemoryDTO, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const haystack = fold(`${memory.name} ${memory.description} ${memory.body}`);
  return terms.every((t) => haystack.includes(t));
}

/** Sidebar memory view: AgentVan's store and the agent's built-in memory (read-only). */
export function MemoryPanel() {
  const memory = useStore((s) => s.memory);
  const error = useStore((s) => s.memoryError);
  const loadMemory = useStore((s) => s.loadMemory);
  const active = useStore((s) => s.active);
  const activate = useStore((s) => s.activate);
  const [query, setQuery] = useState('');

  // Files change outside the panel; reread from disk each time the view opens.
  useEffect(() => {
    void loadMemory();
  }, [loadMemory]);

  const terms = useMemo(() => searchTerms(query), [query]);
  const groups = useMemo(
    () =>
      (memory?.projects ?? [])
        .map((project): { project: MemoryProjectDTO; memories: MemoryDTO[] } => ({
          project,
          memories: project.memories
            .filter((m) => matches(m, terms))
            .sort((a, b) => (b.modifiedAt ?? '').localeCompare(a.modifiedAt ?? '')),
        }))
        .filter((g) => g.memories.length > 0 || terms.length === 0),
    [memory, terms],
  );
  const total = groups.reduce((n, g) => n + g.memories.length, 0);

  return (
    <>
      <SearchBox value={query} onChange={setQuery} placeholder="Filter memory records" />

      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3">
        {query.trim() && (
          <button
            type="button"
            onClick={() => useStore.getState().openGlobalSearch({ tab: 'all', query })}
            className="mb-2 flex w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-bg px-2.5 py-1.5 text-[11.5px] text-accent hover:bg-raised"
          >
            <Icon name="search" size={13} />
            Search all projects ({IS_MAC ? '⌘K' : 'Ctrl K'})
          </button>
        )}
        <button
          type="button"
          onClick={() => activate({ kind: 'memory', id: '' })}
          aria-current={active?.kind === 'memory' && active.id === '' ? 'true' : undefined}
          className={`mt-1 block w-full rounded-[10px] border px-2.5 py-2 text-left text-[13px] ${
            active?.kind === 'memory' && active.id === '' ? 'border-hover bg-raised font-medium' : 'border-transparent hover:bg-raised'
          }`}
        >
          Overview
        </button>

        <AgentVanMemorySections terms={terms} />

        {(error || (memory && memory.projects.length > 0)) && (
          <>
            <div className="mx-3 mt-4 border-t border-border pt-1" />
            <p className="px-3 pt-1 text-[11px] text-faint">Claude Code built-in memory (read-only)</p>
            {error && <p className="px-3 py-2 text-xs text-error">{error}</p>}
            {memory && memory.projects.length > 0 && total === 0 && (
              <p className="px-3 py-2 text-xs text-muted">No matching records in built-in memory.</p>
            )}
          </>
        )}

        {groups.map(({ project, memories }) => (
          <div key={project.dir}>
            <SectionTitle count={memories.length}>{memoryProjectLabel(project)}</SectionTitle>
            {memories.map((m) => {
              const selected = active?.kind === 'memory' && active.id === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => activate({ kind: 'memory', id: m.id })}
                  aria-current={selected ? 'true' : undefined}
                  className={`mb-0.5 block w-full rounded-[10px] border px-2.5 py-2 text-left ${
                    selected ? 'border-hover bg-raised' : 'border-transparent hover:bg-raised'
                  }`}
                >
                  <span className="block truncate text-[13px] text-text">{m.name}</span>
                  <span className="flex items-center gap-1.5 text-[11.5px] text-muted">
                    <TypeBadge type={m.type} />
                    <span className="text-faint">·</span>
                    <span className="shrink-0">{relativeTime(m.modifiedAt)}</span>
                  </span>
                  {m.description && <span className="mt-0.5 line-clamp-2 text-[11.5px] text-muted">{m.description}</span>}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </>
  );
}
