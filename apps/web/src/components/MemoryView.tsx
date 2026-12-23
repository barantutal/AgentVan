import { searchTerms, type MemoryDTO, type MemoryProjectDTO, type MemoryResponse } from '@agentvan/shared';
import { memoryProjectLabel, relativeTime } from '../format.ts';
import { type Find, useStore } from '../store.ts';
import { AGENTVAN_PREFIX, AgentVanMemoryView, AgentVanOverview } from './AgentVanMemory.tsx';
import { HighlightTerms } from './Highlight.tsx';
import { MemoryImport } from './MemoryImport.tsx';
import { Markdown } from './Markdown.tsx';
import { TYPE_LABEL, TypeBadge } from './MemoryPanel.tsx';

const number = (n: number) => n.toLocaleString('en-US');

/** Upper limit the session-start hook can carry (docs/03-injection.md, E1) */
const HOOK_LIMIT_CHARS = 10_000;

/** Renders the body as Markdown; [[name]] links to the record in the same project. */
function Body({ memory, project, terms = [] }: { memory: MemoryDTO; project: MemoryProjectDTO; terms?: string[] }) {
  const activate = useStore((s) => s.activate);
  const byName = new Map(project.memories.map((m) => [m.name, m]));

  return (
    <div className="text-[13px] leading-relaxed">
      <Markdown
        text={memory.body}
        terms={terms}
        wikiLink={(name) => {
          const target = byName.get(name);
          return target ? (
            <button
              type="button"
              onClick={() => activate({ kind: 'memory', id: target.id })}
              className="text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
            >
              {name}
            </button>
          ) : (
            <span className="text-faint" title="No record with this name">
              {name}
            </span>
          );
        }}
      />
    </div>
  );
}

function Detail({ memory, project, terms = [] }: { memory: MemoryDTO; project: MemoryProjectDTO; terms?: string[] }) {
  const activate = useStore((s) => s.activate);
  const origin = useStore((s) => (memory.originSessionId ? s.sessions[memory.originSessionId] : undefined));

  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <header className="shrink-0 border-b border-border bg-panel px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <h1 className="min-w-0 truncate font-mono text-sm font-semibold">
            <HighlightTerms text={memory.name} terms={terms} />
          </h1>
          <TypeBadge type={memory.type} />
          {origin && (
            <button
              type="button"
              onClick={() => activate({ kind: 'session', id: origin.id })}
              className="ml-auto shrink-0 rounded-md border border-border px-2.5 py-1 text-xs text-muted hover:bg-raised hover:text-text"
            >
              Source session
            </button>
          )}
        </div>
        <p className="mt-0.5 truncate text-xs text-muted">
          {[memoryProjectLabel(project), relativeTime(memory.modifiedAt), `${number(memory.body.length)} ${memory.body.length === 1 ? 'character' : 'characters'}`]
            .filter(Boolean)
            .join(' · ')}
        </p>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-4 py-4">
          {memory.description && (
            <p className="mb-4 border-l-2 border-accent pl-3 text-[13px] text-muted">
              <HighlightTerms text={memory.description} terms={terms} />
            </p>
          )}
          <MemoryImport key={memory.id} project={project} single={memory} />
          <div className="mt-4">
            <Body memory={memory} project={project} terms={terms} />
          </div>
          <p className="mt-6 border-t border-border pt-3 text-xs text-faint">
            Shown read-only from Claude Code's built-in memory.
            <span className="mt-0.5 block break-all font-mono">{memory.path}</span>
          </p>
        </div>
      </div>
    </section>
  );
}

function Meter({ value, max }: { value: number; max: number }) {
  const ratio = Math.min(1, value / max);
  const tone = value > max ? 'bg-error' : ratio > 0.8 ? 'bg-attention' : 'bg-working';
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-raised" role="img" aria-label={`${Math.round(ratio * 100)}%`}>
      <div className={`h-full rounded-full ${tone}`} style={{ width: `${Math.max(2, ratio * 100)}%` }} />
    </div>
  );
}

function Overview({ memory }: { memory: MemoryResponse }) {
  const activate = useStore((s) => s.activate);
  const total = memory.projects.reduce((n, p) => n + p.memories.length, 0);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl px-4 py-5">
        <AgentVanOverview />
        {memory.projects.length > 0 && (
          <>
            <h1 className="text-base font-semibold">Claude Code built-in memory</h1>
            <p className="mt-1 text-[13px] text-muted">
              {number(total)} {total === 1 ? 'record' : 'records'} written by Claude Code itself, across {memory.projects.length}{' '}
              {memory.projects.length === 1 ? 'project' : 'projects'}. Import selected records into AgentVan without changing the original files. Each project's index file
              is loaded into context at the start of every Claude Code session in that project.
            </p>
          </>
        )}

        <div className="mt-5 flex flex-col gap-3">
          {memory.projects.map((project) => {
            const counts = new Map<string, number>();
            for (const m of project.memories) counts.set(m.type, (counts.get(m.type) ?? 0) + 1);
            const bodyChars = project.memories.reduce((n, m) => n + m.body.length, 0);
            const newest = project.memories.reduce<string | null>(
              (latest, m) => (m.modifiedAt && (!latest || m.modifiedAt > latest) ? m.modifiedAt : latest),
              null,
            );
            const index = project.index;
            const first = [...project.memories].sort((a, b) => (b.modifiedAt ?? '').localeCompare(a.modifiedAt ?? ''))[0];

            return (
              <div key={project.dir} className="rounded-lg border border-border bg-panel p-4">
                <div className="flex items-baseline gap-2">
                  <h2 className="min-w-0 truncate text-sm font-semibold">{memoryProjectLabel(project)}</h2>
                  <span className="shrink-0 text-xs text-muted">
                    {number(project.memories.length)} {project.memories.length === 1 ? 'record' : 'records'} · last changed{' '}
                    {relativeTime(newest) || 'unknown'}
                  </span>
                  {first && (
                    <button
                      type="button"
                      onClick={() => activate({ kind: 'memory', id: first.id })}
                      className="ml-auto shrink-0 text-xs text-accent hover:underline"
                    >
                      Go to records
                    </button>
                  )}
                </div>
                <p className="mt-0.5 truncate font-mono text-[11px] text-faint">{project.path ?? project.dir}</p>

                <MemoryImport project={project} />
                <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
                  <dt className="text-muted">Types</dt>
                  <dd>
                    {[...counts.entries()]
                      .sort((a, b) => b[1] - a[1])
                      .map(([type, n]) => (TYPE_LABEL[type] ? `${n} ${TYPE_LABEL[type]}${n === 1 ? '' : 's'}` : `${n} ${type}`))
                      .join(' · ') || '—'}
                  </dd>
                  <dt className="text-muted">Record bodies</dt>
                  <dd>{number(bodyChars)} characters (loaded only when the agent reads them)</dd>
                </dl>

                {index ? (
                  <div className="mt-3 border-t border-border pt-3">
                    <div className="flex items-baseline justify-between text-xs">
                      <span className="font-medium">Index: loaded into every session</span>
                      <span className="text-muted">
                        {number(index.chars)} characters · {number(index.lines)} / {number(memory.indexLimit.lines)} lines
                      </span>
                    </div>
                    <div className="mt-1.5">
                      <Meter value={index.lines} max={memory.indexLimit.lines} />
                    </div>
                    {index.chars > HOOK_LIMIT_CHARS && (
                      <p className="mt-2 text-xs text-attention">
                        The index exceeds {number(HOOK_LIMIT_CHARS)} characters and may add significant startup context or be truncated.
                      </p>
                    )}
                    {index.pointers !== project.memories.length && (
                      <p className="mt-2 text-xs text-muted">
                        The index has {number(index.pointers)} {index.pointers === 1 ? 'pointer' : 'pointers'}; the directory has{' '}
                        {number(project.memories.length)} {project.memories.length === 1 ? 'record' : 'records'}.
                        {index.pointers < project.memories.length
                          ? ' The agent can\'t find records missing from the index on its own.'
                          : ' Some pointers have no file.'}
                      </p>
                    )}
                  </div>
                ) : (
                  <p className="mt-3 border-t border-border pt-3 text-xs text-muted">
                    No index file; these records aren't loaded into sessions automatically.
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** Main-area memory view: an empty ID is the overview, otherwise a single record. */
export function MemoryView({ id, find }: { id: string; find?: Find }) {
  const memory = useStore((s) => s.memory);
  const error = useStore((s) => s.memoryError);
  const terms = find?.query ? searchTerms(find.query).filter((t) => t.length >= 2) : [];

  if (id.startsWith(AGENTVAN_PREFIX)) return <AgentVanMemoryView id={id} terms={terms} />;

  if (!memory) {
    return <div className="flex flex-1 items-center justify-center text-sm text-muted">{error ?? 'Reading memory…'}</div>;
  }
  if (!id) return <Overview memory={memory} />;

  for (const project of memory.projects) {
    const found = project.memories.find((m) => m.id === id);
    if (found) return <Detail memory={found} project={project} terms={terms} />;
  }
  return (
    <div className="flex flex-1 items-center justify-center text-sm text-muted">
      This record no longer exists; the file may have been deleted or renamed.
    </div>
  );
}
