import { type LaunchOptionsDTO, type LaunchServerOption, type LoadSelection, OPTIONAL_TOOL_GROUPS } from '@agentvan/shared';
import type { ReactNode } from 'react';

// "Advanced settings" in the launcher: picking one by one what gets loaded into the session.
// Design and measurements: docs/10-session-load-selection.md.

function Check({
  checked,
  disabled,
  onChange,
  label,
  note,
  title,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange(on: boolean): void;
  label: ReactNode;
  note?: ReactNode;
  title?: string;
}) {
  return (
    <label className={`flex items-start gap-2 py-1 text-[12.5px] ${disabled ? 'opacity-55' : 'cursor-pointer'}`} title={title}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 size-3.5 shrink-0 accent-accent"
      />
      <span className="min-w-0">
        <span className="text-text">{label}</span>
        {note && <span className="ml-1.5 text-[11.5px] text-faint">{note}</span>}
      </span>
    </label>
  );
}

function Group({ title, lead, children }: { title: string; lead?: string; children: ReactNode }) {
  return (
    <div>
      <div className="text-[11px] font-semibold uppercase tracking-wide text-muted">{title}</div>
      {lead && <p className="mt-0.5 text-[11.5px] leading-snug text-faint">{lead}</p>}
      <div className="mt-1 grid grid-cols-2 gap-x-3">{children}</div>
    </div>
  );
}

const toggle = (list: string[], items: readonly string[], on: boolean) =>
  on ? [...new Set([...list, ...items])] : list.filter((x) => !items.includes(x));

const serverNote = (s: LaunchServerOption) =>
  s.locked ?? (s.status === 'needs-auth' ? 'not signed in' : s.status === 'failed' ? 'cannot connect' : undefined);

export function LoadPicker({
  selection,
  options,
  loading,
  onChange,
}: {
  selection: LoadSelection;
  options: LaunchOptionsDTO | null;
  loading: boolean;
  onChange(next: LoadSelection): void;
}) {
  const servers = options?.servers ?? [];
  const connectors = servers.filter((s) => s.kind === 'connector');
  const others = servers.filter((s) => s.kind !== 'connector');
  const set = (patch: Partial<LoadSelection>) => onChange({ ...selection, ...patch });

  const serverCheck = (s: LaunchServerOption) => (
    <Check
      key={s.name}
      checked={!s.locked && selection.servers.includes(s.name)}
      disabled={Boolean(s.locked)}
      onChange={(on) => set({ servers: toggle(selection.servers, [s.name], on) })}
      label={s.kind === 'connector' ? s.name.replace(/^claude\.ai /, '') : s.name}
      note={serverNote(s)}
      title={s.locked ? `${s.locked}; cannot be enabled for this session` : undefined}
    />
  );

  return (
    <div className="mt-2 flex max-h-[42vh] flex-col gap-3 overflow-y-auto rounded-md border border-border bg-bg p-3">
      <Group title="Built-in tools" lead="File and shell tools, web search, ToolSearch and AgentVan memory are always on.">
        {OPTIONAL_TOOL_GROUPS.map((g) => (
          <Check
            key={g.key}
            checked={g.tools.every((t) => selection.tools.includes(t))}
            onChange={(on) => set({ tools: toggle(selection.tools, g.tools, on) })}
            label={g.label}
            title={g.hint}
          />
        ))}
        <Check
          checked={selection.otherTools}
          onChange={(on) => set({ otherTools: on })}
          label="Other built-in tools"
          title="Skills, worktree, task and agent messaging tools"
        />
        <Check checked={selection.chrome} onChange={(on) => set({ chrome: on })} label="Browser (Chrome)" />
      </Group>

      {loading && !options && <p className="text-[11.5px] text-faint">Reading servers and connectors… (a few seconds)</p>}
      {options?.error && <p className="text-[11.5px] text-error">{options.error}</p>}

      {connectors.length > 0 && (
        <Group
          title="claude.ai connectors"
          lead="Their tools are deferred via ToolSearch; each takes little space at startup (typically ~6,500 tokens combined depending on enabled connectors)."
        >
          {connectors.map(serverCheck)}
        </Group>
      )}

      {others.length > 0 && <Group title="MCP servers">{others.map(serverCheck)}</Group>}

      {(options?.plugins.length ?? 0) > 0 && (
        <Group title="Plugins" lead="Turning off a plugin also turns off its skills and servers.">
          {options?.plugins.map((p) => (
            <Check
              key={p.id}
              checked={!p.locked && !selection.offPlugins.includes(p.id)}
              disabled={Boolean(p.locked)}
              onChange={(on) => set({ offPlugins: toggle(selection.offPlugins, [p.id], !on) })}
              label={p.id.replace(/@.*$/, '')}
              note={p.locked ?? undefined}
            />
          ))}
        </Group>
      )}
    </div>
  );
}
