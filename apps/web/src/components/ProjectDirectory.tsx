import type { ProjectDTO } from '@agentvan/shared';
import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { projectLabels, relativeTime } from '../format.ts';
import { Dropdown, MenuHeading, MenuOption } from './Dropdown.tsx';
import { Icon } from './Icon.tsx';

export function ProjectDirectory({ cwd, change, browse, picking, label = 'Project directory',
  autoFocus, readOnly, disabled, showRecent = true }: {
  cwd: string;
  change: (path: string) => void;
  browse: () => Promise<void>;
  picking: boolean;
  label?: string;
  autoFocus?: boolean;
  readOnly?: boolean;
  disabled?: boolean;
  showRecent?: boolean;
}) {
  const [projects, setProjects] = useState<ProjectDTO[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  useEffect(() => {
    if (showRecent) void api.projects().then(setProjects, () => {});
  }, [showRecent]);
  const recent = showRecent ? projects.slice(0, 8) : [];
  const labels = projectLabels([...projects.map(p => p.path), ...(cwd ? [cwd] : [])]);
  const inputValue = editing ?? cwd;

  return (
    <div className="flex items-center gap-2 rounded-lg border border-border bg-bg px-3 py-1.5 focus-within:border-accent/60">
      <Icon name="folder" size={16} className={inputValue ? 'text-muted' : 'text-faint'} />
      <input
        type="text"
        aria-label={label}
        disabled={disabled}
        readOnly={readOnly}
        value={inputValue}
        onFocus={() => setEditing(cwd)}
        onBlur={() => setEditing(null)}
        onChange={e => {
          setEditing(e.target.value);
          change(e.target.value);
        }}
        data-autofocus={autoFocus || undefined}
        placeholder="Paste or type a project path (e.g. ~/projects/app)…"
        spellCheck={false}
        className="min-w-0 flex-1 bg-transparent py-1 font-mono text-[12.5px] text-text placeholder:font-sans placeholder:text-faint focus:outline-none"
      />
      {!disabled && recent.length > 0 && (
        <Dropdown
          label="Recent projects"
          trigger={
            <span className="flex items-center gap-1 text-xs text-muted">
              Recent
              <Icon name="chevron" size={12} className="rotate-90 text-faint" />
            </span>
          }
          triggerClassName="flex h-7 shrink-0 items-center rounded-md px-2 hover:bg-raised focus-visible:bg-raised focus-visible:outline-none"
          menuClassName="w-80 max-w-[calc(100vw-16px)]"
        >
          {(hide) => (
            <>
              <MenuHeading>Recent projects</MenuHeading>
              {recent.map((p) => (
                <MenuOption
                  key={p.path}
                  selected={cwd === p.path}
                  label={labels.get(p.path) ?? p.name}
                  hint={<span className="font-mono break-all">{p.path}</span>}
                  meta={`${p.sessionCount} ${p.sessionCount === 1 ? 'session' : 'sessions'} · ${relativeTime(p.lastActivityAt)}`}
                  onSelect={() => {
                    setEditing(null);
                    change(p.path);
                    hide();
                  }}
                />
              ))}
            </>
          )}
        </Dropdown>
      )}
      {!readOnly && (
        <button
          type="button"
          onClick={() => {
            setEditing(null);
            void browse();
          }}
          disabled={disabled || picking}
          className="h-7 shrink-0 rounded-md border border-border bg-panel px-2.5 text-xs font-medium text-muted hover:bg-raised hover:text-text disabled:opacity-60"
        >
          {picking ? 'Choosing…' : 'Browse…'}
        </button>
      )}
    </div>
  );
}
