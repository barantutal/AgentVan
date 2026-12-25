import { useEffect, useRef, useState } from 'react';
import type { ChatAgent, ChatPreferences, ChatPreferenceRequest, ProjectMode } from '@agentvan/shared';
import { api } from '../api.ts';
import { projectPermissionKey } from '../newSession.ts';
import { modes } from './ChatComposer.tsx';
import { Icon } from './Icon.tsx';

export function useProjectPermissions(cwd: string, agent: ChatAgent) {
  const key = projectPermissionKey(cwd, agent);
  const [result, setResult] = useState<{ key: string; data?: ChatPreferences; error?: string }>();
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);
  async function update(cmd: ChatPreferenceRequest = { action: 'read', cwd, agent }) {
    const token = ++sequence.current;
    setBusy(true);
    try {
      const data = await api.chatPreferences(cmd);
      if (sequence.current === token) setResult({ key, data });
    } catch (e) {
      if (sequence.current === token) setResult({ key, error: e instanceof Error ? e.message : 'Project unavailable.' });
    } finally { if (sequence.current === token) setBusy(false); }
  }
  useEffect(() => {
    if (!cwd) return;
    const timer = setTimeout(() => void update(), 180);
    return () => { clearTimeout(timer); sequence.current++; };
  }, [key]);
  const current = result?.key === key ? result : undefined;
  return { cwd, agent, key, data: current?.data, error: current?.error, busy, update };
}

export function ProjectPermissions({ project, disabled }: {
  project: ReturnType<typeof useProjectPermissions>; disabled: boolean;
}) {
  const { data, error, cwd, agent, busy, update } = project;
  const dialog = useRef<HTMLDialogElement>(null);
  const label = agent === 'codex' ? 'Codex' : agent === 'antigravity' ? 'Antigravity' : agent === 'gemini' ? 'Gemini' : 'Claude Code';
  const options: ProjectMode[] = agent === 'gemini'
    ? ['deny-edits']
    : agent === 'codex' || agent === 'antigravity'
      ? ['supervised', 'ask', 'deny-edits', 'accept-edits', 'auto'] : ['ask', 'plan', 'deny-edits', 'accept-edits', 'auto'];
  const [choice, setChoice] = useState<ProjectMode | ''>('');
  useEffect(() => { setChoice(data?.mode ?? ''); }, [data]);
  const btn = 'rounded-lg border border-border px-3 py-2 text-xs font-medium hover:bg-raised disabled:opacity-50';
  if (!cwd) return null;
  return <>
    <button type="button" aria-label="Project permissions" title="Project permissions"
      className="flex shrink-0 items-center gap-1 rounded-md p-2 text-xs text-muted hover:bg-hover hover:text-text"
      disabled={disabled} onClick={() => { dialog.current?.showModal(); void update(); }}>
      <Icon name="sliders" size={14} />
      {!!data?.rules.length && <span className="text-accent">{data.rules.length}</span>}
    </button>
    <dialog ref={dialog} aria-label="Project permissions" onClose={() => setChoice(data?.mode ?? '')}
      className="m-auto max-h-[85vh] w-[min(92vw,460px)] space-y-5 overflow-auto rounded-2xl border border-border bg-panel p-5 text-[13px] text-text shadow-xl backdrop:bg-black/50">
      <div>
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold">Project permissions · {label}</h2>
          <button type="button" className="rounded-md p-2 hover:bg-hover" aria-label="Close project permissions"
            onClick={() => dialog.current?.close()}><Icon name="close" size={15} /></button>
        </div>
        <p className="break-all font-mono text-xs text-muted">{cwd}</p>
      </div>
      {error && <p role="alert" className="text-error">{error}</p>}
      {!data && (busy ? <p>Loading…</p> : <button type="button" className={btn} onClick={() => void update()}>Retry</button>)}
      {data && <>
        <section className="space-y-2">
          <label htmlFor="project-mode" className="font-semibold">Default for new chats</label>
          <div className="flex items-center gap-2">
            <select id="project-mode" className="min-w-0 flex-1 rounded-lg border border-border bg-bg p-2"
              value={choice} disabled={busy} onChange={e => setChoice(e.target.value as ProjectMode | '')}>
              <option value="">App default · {modes[options[0]!]}</option>
              {options.map(m => <option value={m} key={m}>{modes[m]}</option>)}
            </select>
            <button type="button" className={btn} disabled={busy || choice === (data.mode ?? '')}
              onClick={() => void update({ action: 'default', cwd, agent, projectId: data.projectId, mode: choice || null })}>Save default</button>
          </div>
          <p className="text-xs text-muted">Existing chats keep their current mode. Full access always requires confirmation.</p>
          {(choice === 'auto' || choice === 'accept-edits') && <p className="text-xs text-attention">
            {choice === 'auto' ? `${label} may approve commands and access without asking.` : 'Project edits will be approved automatically.'}
          </p>}
        </section>
        <section className="space-y-2 border-t border-border pt-4">
          <h3 className="font-semibold">Saved approvals · {data.rules.length}</h3>
          <p className="text-xs text-muted">{data.rules.length ? 'Revoking a rule affects future requests, including in active chats.' :
            'You can save a rule when reviewing an eligible request in this folder.'}</p>
          {data.rules.map(rule => <div key={rule.id} className="flex items-center justify-between gap-3 rounded-lg bg-bg p-2">
            <code dir="ltr" className="break-all text-xs whitespace-pre-wrap">{rule.label}</code>
            <button type="button" className={btn + ' text-error'} disabled={busy}
              onClick={() => void update({ action: 'revoke', cwd, agent, projectId: data.projectId, id: rule.id })}>Revoke</button>
          </div>)}
        </section>
      </>}
    </dialog>
  </>;
}
