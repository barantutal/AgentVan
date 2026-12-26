import { useEffect, useRef, useState } from 'react';
import {
  configuredChatToolProfile,
  defaultChatPermission,
  projectModeOptions,
  type ChatAgent,
  type ChatPreferences,
  type ChatPreferenceRequest,
  type ChatToolProfile,
  type ProjectMode,
} from '@agentvan/shared';
import { api } from '../api.ts';
import { projectPermissionKey } from '../newSession.ts';
import { useStore } from '../store.ts';
import { modes, toolProfileOptions, toolProfileShortLabel } from './ChatComposer.tsx';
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
  const globalDefaults = useStore(s => s.settings?.chatDefaults);
  const dialog = useRef<HTMLDialogElement>(null);
  const label = agent === 'codex' ? 'Codex' : agent === 'antigravity' ? 'Antigravity' : agent === 'gemini' ? 'Gemini' : 'Claude Code';
  const options = projectModeOptions(agent);
  const toolOptions = toolProfileOptions(agent);
  const appDefaultMode = defaultChatPermission(agent, globalDefaults);
  const appDefaultTools = configuredChatToolProfile(agent, globalDefaults);
  const [choice, setChoice] = useState<ProjectMode | ''>('');
  const [toolChoice, setToolChoice] = useState<ChatToolProfile | ''>('');
  useEffect(() => {
    setChoice(data?.mode ?? '');
    setToolChoice(data?.toolProfile ?? '');
  }, [data]);
  const effectiveMode = choice || appDefaultMode;
  const readOnly = effectiveMode === 'deny-edits';
  const effectiveTools = readOnly ? 'files' : (toolChoice || appDefaultTools);
  const dirty = !!data && (choice !== (data.mode ?? '') || toolChoice !== (data.toolProfile ?? ''));
  const btn = 'rounded-lg border border-border px-3 py-2 text-xs font-medium hover:bg-raised disabled:opacity-50';
  if (!cwd) return null;
  return <>
    <button type="button" aria-label="Project permissions" title="Project permissions"
      className="flex shrink-0 items-center gap-1 rounded-md p-2 text-xs text-muted hover:bg-hover hover:text-text"
      disabled={disabled} onClick={() => { dialog.current?.showModal(); void update(); }}>
      <Icon name="sliders" size={14} />
      {!!data?.rules.length && <span className="text-accent">{data.rules.length}</span>}
    </button>
    <dialog ref={dialog} aria-label="Project permissions" onClose={() => {
      setChoice(data?.mode ?? '');
      setToolChoice(data?.toolProfile ?? '');
    }}
      className="m-auto max-h-[85vh] w-[min(92vw,460px)] space-y-5 overflow-auto rounded-2xl border border-border bg-panel p-5 text-[13px] text-text shadow-xl backdrop:bg-black/50">
      <div>
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold">Project permissions · {label}</h2>
          <button type="button" className="rounded-md p-2 hover:bg-hover" aria-label="Close project permissions"
            onClick={() => dialog.current?.close()}><Icon name="close" size={15} /></button>
        </div>
        <p className="break-all font-mono text-xs text-muted">{data?.defaultScopePath ?? cwd}</p>
        {data?.defaultScopePath && (
          <p className="mt-0.5 break-all font-mono text-[11px] text-faint">Worktree · {cwd}</p>
        )}
      </div>
      {error && <p role="alert" className="text-error">{error}</p>}
      {!data && (busy ? <p>Loading…</p> : <button type="button" className={btn} onClick={() => void update()}>Retry</button>)}
      {data && <>
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-semibold">Defaults for new chats</h3>
            <button type="button" className="text-xs font-medium text-accent hover:underline"
              onClick={() => {
                dialog.current?.close();
                useStore.getState().setSettingsTab('agents');
              }}>Edit app defaults</button>
          </div>
          <div className="space-y-2.5">
            {agent !== 'gemini' && <div className="space-y-1">
              <label htmlFor="project-tools" className="block text-xs font-medium text-muted">Tool profile</label>
              <select id="project-tools" className="w-full rounded-lg border border-border bg-bg p-2 disabled:opacity-60"
                value={readOnly ? 'files' : toolChoice} disabled={busy || readOnly}
                title={readOnly ? 'Read only limits tools to local inspection' : undefined}
                onChange={e => setToolChoice(e.target.value as ChatToolProfile | '')}>
                {readOnly
                  ? <option value="files">{toolOptions[0]!.label}</option>
                  : <>
                      <option value="">App default · {toolProfileShortLabel(agent, appDefaultTools)}</option>
                      {toolOptions.map(o => <option value={o.value} key={o.value}>{o.label}</option>)}
                    </>}
              </select>
            </div>}
            <div className="space-y-1">
              <label htmlFor="project-mode" className="block text-xs font-medium text-muted">Permission mode</label>
              <select id="project-mode" className="w-full rounded-lg border border-border bg-bg p-2 disabled:opacity-60"
                value={choice} disabled={busy} onChange={e => setChoice(e.target.value as ProjectMode | '')}>
                <option value="">App default · {modes[appDefaultMode]}</option>
                {options.map(m => <option value={m} key={m}>{modes[m]}</option>)}
              </select>
            </div>
            <div className="flex justify-end">
              <button type="button" className={btn} disabled={busy || !dirty}
                onClick={() => void update({
                  action: 'default',
                  cwd,
                  agent,
                  projectId: data.projectId,
                  mode: choice || null,
                  ...(agent !== 'gemini' ? { toolProfile: toolChoice || null } : {}),
                })}>Save defaults</button>
            </div>
          </div>
          <p className="text-xs text-muted">
            {data.defaultScopePath
              ? 'Applies to this project and its Git worktrees. Existing chats keep their current mode and tools. Full access always requires confirmation.'
              : 'Existing chats keep their current mode and tools. Full access always requires confirmation.'}
          </p>
          {(effectiveMode === 'auto' || effectiveMode === 'accept-edits') && <p className="text-xs text-attention">
            {effectiveMode === 'auto' ? `${label} may approve commands and access without asking.` : 'Project edits will be approved automatically.'}
          </p>}
          {agent === 'antigravity' && effectiveMode === 'auto' && effectiveTools !== 'full' && <p className="text-xs text-attention">
            Auto requires Full tools in Antigravity; otherwise requests are reviewed under the selected tool profile.
          </p>}
        </section>
        <section className="space-y-2 border-t border-border pt-4">
          <h3 className="font-semibold">Saved approvals · {data.rules.length}</h3>
          <p className="text-xs text-muted">{data.rules.length
            ? (data.defaultScopePath
                ? 'Saved rules apply only to this worktree checkout. Revoking a rule affects future requests, including in active chats.'
                : 'Revoking a rule affects future requests, including in active chats.')
            : (data.defaultScopePath
                ? 'You can save a rule when reviewing an eligible request in this worktree checkout.'
                : 'You can save a rule when reviewing an eligible request in this folder.')}</p>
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
