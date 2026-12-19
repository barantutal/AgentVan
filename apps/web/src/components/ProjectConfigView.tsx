import type { ConfigToggle, ProjectConfigChange, ProjectConfigDTO } from '@agentvan/shared';
import { type ReactNode, useEffect, useState } from 'react';
import { api } from '../api.ts';
import { useStore } from '../store.ts';

// Project settings: what stays permanently unloaded in a project.
// Design and measurements: docs/09-settings-management.md.

const num = (n: number) => n.toLocaleString('en-US');

function Switch({
  label,
  hint,
  toggle,
  busy,
  onChange,
}: {
  label: ReactNode;
  hint?: ReactNode;
  toggle: ConfigToggle;
  busy: boolean;
  onChange(off: boolean): void;
}) {
  // The switch shows whether it loads: on = loaded.
  const loaded = !toggle.offHere && !toggle.offElsewhere;
  const locked = toggle.offElsewhere && !toggle.offHere;
  return (
    <div className="flex items-start gap-3 py-2">
      <button
        type="button"
        role="switch"
        aria-checked={loaded}
        disabled={busy || locked}
        onClick={() => onChange(!toggle.offHere)}
        className={`mt-0.5 flex h-5 w-9 shrink-0 items-center rounded-full border px-0.5 transition-colors disabled:opacity-50 ${
          loaded ? 'border-accent bg-accent' : 'border-border bg-raised'
        }`}
      >
        <span className={`size-3.5 rounded-full transition-transform ${loaded ? 'translate-x-4 bg-accent-text' : 'bg-muted'}`} />
      </button>
      <div className="min-w-0 flex-1">
        <div className="text-[13px]">{label}</div>
        {hint && <div className="mt-0.5 text-xs leading-snug text-muted">{hint}</div>}
        {locked && <div className="mt-0.5 text-xs text-faint">Turned off in user or shared project settings; cannot be turned on here.</div>}
      </div>
      <span className="shrink-0 pt-0.5 text-xs text-muted">{loaded ? 'loaded' : 'not loaded'}</span>
    </div>
  );
}

function Card({ title, lead, children }: { title: string; lead?: string; children: ReactNode }) {
  return (
    <section className="rounded-lg border border-border bg-panel p-4">
      <h2 className="text-sm font-semibold">{title}</h2>
      {lead && <p className="mt-0.5 text-xs leading-snug text-muted">{lead}</p>}
      <div className="mt-1.5 divide-y divide-border">{children}</div>
    </section>
  );
}

export function ProjectConfigView({ cwd }: { cwd: string }) {
  const closeConfig = useStore((s) => s.closeConfig);
  const [config, setConfig] = useState<ProjectConfigDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setConfig(null);
    setError(null);
    api.projectConfig(cwd).then(
      (c) => {
        if (!cancelled) setConfig(c);
      },
      (err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not read settings.');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  const apply = (change: ProjectConfigChange) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    api.setProjectConfig(cwd, change).then(
      (c) => {
        setConfig(c);
        setBusy(false);
      },
      (err: unknown) => {
        setError(err instanceof Error ? err.message : 'Could not write setting.');
        setBusy(false);
      },
    );
  };

  const name = cwd.split('/').filter(Boolean).pop() ?? cwd;
  // Matches the daemon's "local settings file could not be read" warning (project-config.ts).
  const blocked = (config?.warnings ?? []).some((w) => w.startsWith("Could not read the project's local settings file"));

  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-start gap-3 border-b border-border bg-panel px-4 py-2.5">
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-semibold">Project settings: {name}</h1>
          <p className="truncate font-mono text-[11px] text-muted">{cwd}</p>
        </div>
        <button
          type="button"
          onClick={closeConfig}
          className="shrink-0 rounded-md border border-border px-3 py-1.5 text-xs text-muted hover:bg-raised hover:text-text"
        >
          Back
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-4">
          <p className="text-[13px] leading-snug text-muted">
            These switches affect <span className="text-text">every</span> Claude Code session opened in this project, both those
            opened from the panel and those you open in your own terminal. Changes apply to new sessions. The load profile in the
            launcher, by contrast, applies to that one session only.
          </p>

          {error && (
            <p role="alert" className="text-sm text-error">
              {error}
            </p>
          )}
          {!config && !error && <p className="text-sm text-muted">Reading settings…</p>}

          {config?.warnings.map((w) => (
            <p key={w} className="rounded-lg border border-attention/50 bg-raised px-3.5 py-2 text-xs text-attention">
              {w}
            </p>
          ))}

          {config && (
            <>
              <Card title="Tools" lead="Built-in tools with large definitions that coding sessions rarely need. The Artifact definition alone is larger than the entire MCP load.">
                <Switch
                  label="Large helper tools"
                  hint={config.heavyTools.names.join(', ')}
                  toggle={config.heavyTools}
                  busy={busy || blocked}
                  onChange={(off) => apply({ kind: 'heavyTools', off })}
                />
              </Card>

              <Card title="MCP servers" lead="Each server adds its tool names and usage instructions to the start of the session.">
                <Switch
                  label="claude.ai connectors"
                  hint="Services linked to your account (Slack, Gmail, Calendar and the like). They are turned on or off together."
                  toggle={config.connectors}
                  busy={busy || blocked}
                  onChange={(off) => apply({ kind: 'connectors', off })}
                />
                {config.servers.map((server) => (
                  <Switch
                    key={server.name}
                    label={<span className="font-mono text-[12.5px]">{server.name}</span>}
                    hint={server.source === 'user' ? 'Server defined at user level' : 'Server specific to this project'}
                    toggle={server}
                    busy={busy || blocked}
                    onChange={(off) => apply({ kind: 'server', name: server.name, off })}
                  />
                ))}
              </Card>

              {config.plugins.length > 0 && (
                <Card title="Plugins" lead="A disabled plugin's skills, hooks and MCP server are not loaded in this project.">
                  {config.plugins.map((plugin) => (
                    <Switch
                      key={plugin.id}
                      label={<span className="font-mono text-[12.5px]">{plugin.id}</span>}
                      toggle={plugin}
                      busy={busy || blocked}
                      onChange={(off) => apply({ kind: 'plugin', id: plugin.id, off })}
                    />
                  ))}
                </Card>
              )}

              <Card title="Instruction and memory files" lead="Files loaded at the start of every session. They can't be changed here; this is for seeing their size.">
                {config.instructions.length === 0 && <p className="py-2 text-xs text-muted">No instruction or memory files are loaded in this project.</p>}
                {config.instructions.map((file) => (
                  <div key={file.path} className="flex items-baseline gap-3 py-1.5 text-[13px]">
                    <span className="min-w-0 flex-1 truncate" title={file.path}>
                      {file.label}
                    </span>
                    <span className="shrink-0 tabular-nums text-muted">{num(file.chars)} {file.chars === 1 ? 'character' : 'characters'}</span>
                  </div>
                ))}
              </Card>

              <p className="break-all text-xs leading-snug text-faint">
                The only file written: <span className="font-mono">{config.localSettingsPath}</span>
                {config.exists ? '' : ' (does not exist yet; created on the first change)'}. Other settings in the file and user
                settings are left untouched.{' '}
                {config.backupPath ? (
                  <>
                    Before the first change: <span className="font-mono">{config.backupPath}</span>
                  </>
                ) : (
                  'Before the first change, the original file is copied to the AgentVan directory.'
                )}
              </p>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
