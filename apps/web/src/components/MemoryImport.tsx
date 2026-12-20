import type { MemoryBulkResult, MemoryDTO, MemoryProjectDTO } from '@agentvan/shared';
import { useState } from 'react';
import { api } from '../api.ts';
import { useStore } from '../store.ts';
import { AGENTVAN_PREFIX } from './AgentVanMemory.tsx';
import { TypeBadge } from './MemoryPanel.tsx';

const button = 'rounded-md border border-border px-2.5 py-1 text-xs text-muted hover:bg-raised hover:text-text disabled:opacity-50';

export function MemoryImport({ project, single }: { project: MemoryProjectDTO; single?: MemoryDTO }) {
  const [open, setOpen] = useState(false);
  if (!project.memories.length) return null;
  return (
    <div className="mt-3">
      {open ? (
        <Review project={project} single={single} close={() => setOpen(false)} />
      ) : (
        <button type="button" className={button} onClick={() => setOpen(true)}>Import to AgentVan</button>
      )}
    </div>
  );
}

function Review({ project, single, close }: { project: MemoryProjectDTO; single?: MemoryDTO; close(): void }) {
  const agentvan = useStore((s) => s.agentvan);
  const activate = useStore((s) => s.activate);
  const [scope, setScope] = useState(project.path ? '@project' : '');
  const [selection, setSelection] = useState(new Set(single ? [single.id] : []));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<MemoryBulkResult | null>(null);
  const records = single ? [single] : project.memories;
  const selected = records.filter((m) => selection.has(m.id));

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      const response = await api.importMemory({
        projectDir: project.dir,
        scope: scope === '@project' ? null : scope,
        records: selected.map(({ id, revision }) => ({ id, revision })),
      });
      setResult(response);
      await useStore.getState().loadAgentVan();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import failed.');
    } finally {
      setBusy(false);
    }
  };

  if (result) {
    const first = result.done[0];
    return (
      <div role="status" className="space-y-2 rounded-lg border border-border p-3 text-xs">
        <p>Imported {result.done.length}{first && ` into ${first.scope}`}. Skipped {result.failed.length}.</p>
        {result.failed.map(({ id, error }) => (
          <p className="break-words text-attention" key={id}>{id.split('/').pop()} — {error}</p>
        ))}
        <div className="flex items-center gap-3">
          <button type="button" className={button} onClick={close}>Done</button>
          {first && (
            <button type="button" className="text-accent hover:underline"
              onClick={() => activate({ kind: 'memory', id: AGENTVAN_PREFIX + first.id })}>
              Open {first.name}
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <fieldset disabled={busy} className="min-w-0 space-y-3 rounded-lg border border-border bg-bg p-3 text-xs">
      <label className="block font-medium">
        Import to AgentVan
        <select className="mt-2 block w-full rounded-md border border-border bg-panel px-2 py-1.5"
          value={scope} onChange={(e) => setScope(e.target.value)}>
          {!project.path && <option value="">Choose a destination</option>}
          {project.path && <option value="@project">Source project · {project.path}</option>}
          {agentvan?.scopes.map((s) => (
            <option key={s.name} value={s.name}>{s.name === 'global' ? 'Global · all projects' : s.name}</option>
          ))}
        </select>
      </label>
      <p className="text-muted">
        Agents {scope === 'global' ? 'in every project' : 'in the destination project'} can read these active copies.
        {' '}Claude Code keeps the originals. Existing names are skipped.
      </p>
      {!single && (
        <button type="button" className="text-accent hover:underline"
          onClick={() => setSelection(new Set(selected.length === records.length ? [] : records.map((m) => m.id)))}>
          {selected.length === records.length ? 'Clear selection' : 'Select all'}
        </button>
      )}
      <div className="max-h-72 divide-y divide-border overflow-y-auto">
        {records.map((m) => (
          <div key={m.id} className="flex items-start gap-2 py-2">
            {!single && (
              <input type="checkbox" aria-label={`Import ${m.name}`} checked={selection.has(m.id)}
                onChange={(event) => {
                  const next = new Set(selection);
                  if (event.target.checked) next.add(m.id);
                  else next.delete(m.id);
                  setSelection(next);
                }} />
            )}
            <details className="min-w-0 flex-1">
              <summary className="cursor-pointer break-words">
                {m.name}{m.importName !== m.name && ` → ${m.importName}`} <TypeBadge type={m.importType} />
                <span className="mt-1 block text-muted">{m.description || m.name}</span>
              </summary>
              <p className="mt-2 whitespace-pre-wrap break-words">{m.body}</p>
            </details>
          </div>
        ))}
      </div>
      {error && (
        <p role="alert" className="text-error">{error}{' '}
          <button className="underline" type="button" onClick={() => { close(); void useStore.getState().loadMemory(); }}>Refresh</button>
        </p>
      )}
      <div className="flex items-center gap-2">
        <button type="button" disabled={!scope || !selected.length} onClick={submit}
          className="rounded-md bg-accent px-3 py-1.5 font-semibold text-accent-text disabled:opacity-50">
          {busy ? 'Importing…' : `Import ${selected.length} ${selected.length === 1 ? 'record' : 'records'}`}
        </button>
        <button type="button" className={button} onClick={close}>Cancel</button>
      </div>
    </fieldset>
  );
}
