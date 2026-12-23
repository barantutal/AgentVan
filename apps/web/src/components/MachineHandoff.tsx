import { useEffect, useRef, useState } from 'react';
import { phoneChatText, type ChatAgent, type ChatSummary, type MachineDraft, type PhoneChatOptions } from '@agentvan/shared';
import { api } from '../api.ts';
import { chatAgentLabel, useAgentModels } from '../chatModels.ts';
import { machineCall, machineLabel, problem, type Machine, type Snapshot } from '../machines.ts';
import { useStore } from '../store.ts';
import { Icon } from './Icon.tsx';

export type Origin = {
  host: string;
  chat: Pick<ChatSummary, 'id' | 'turnId' | 'title' | 'agent' | 'model'>;
  grant?: string;
};
export const handoffEvent = 'agentvan:machine-handoff';
export const handoffReady = (status: string) => ['ready', 'stopped', 'error'].includes(status);
const field = 'min-w-0 w-full rounded-lg border border-border bg-panel p-2 text-sm text-text disabled:opacity-60';
const secondary = 'rounded-lg border border-border bg-panel px-3 py-2 text-sm hover:bg-raised disabled:opacity-50';
const label = (machine: Machine) => machine.id === 'local' ? 'This computer' : machineLabel(machine.origin);

async function readSource({ host, chat, grant }: Origin) {
  const draft = host === 'local' ? await api.machineHandoff(chat.id) :
    await machineCall<MachineDraft & { grant: string }>({ op: 'handoff', id: host, chat: chat.id });
  if (draft.turnId !== chat.turnId || (host !== 'local' && (!('grant' in draft) || draft.grant !== grant)))
    throw new Error('The source changed. Open the current chat and prepare a new handoff.');
  return draft;
}

type Props = {
  source: Origin;
  machines: Machine[];
  states: Record<string, Snapshot>;
  cancel: () => void;
  opened: (machine: Machine, id: string) => void;
};

export function MachineHandoff({ source, machines, states, cancel, opened }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<MachineDraft>();
  const [prompt, edit] = useState('');
  const [target, choose] = useState('');
  const [options, setOptions] = useState<PhoneChatOptions>();
  const [project, setProject] = useState('');
  const [agent, select] = useState<ChatAgent>(source.chat.agent);
  const [model, setModel] = useState('');
  const [localProject, pin] = useState<{ path: string; id: string }>();
  const [busy, setBusy] = useState(false);
  const [uncertain, lock] = useState(false);
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const [turnId] = useState(() => crypto.randomUUID());
  const localAgents = useStore(s => s.chatAgents);
  const connected = useStore(s => s.connected);
  const localChat = useStore(s => s.chats[source.chat.id]);
  const local = target === 'local';
  const models = useAgentModels(agent, local);
  const destination = machines.find(m => m.id === target);
  const sourceHost = machines.find(m => m.id === source.host);
  const remoteState = states[source.host]?.overview;
  const remoteChat = remoteState?.chats.find(c => c.id === source.chat.id && c.grant === source.grant);
  const revoked = remoteState && (!remoteChat || !remoteState.canContinue);
  const current = source.host === 'local' ? localChat : remoteChat;
  const valid = current && current.turnId === source.chat.turnId && handoffReady(current.status) &&
    (source.host === 'local' ? connected : remoteState?.canContinue);
  const available = (id: string) => id === 'local' ? connected && !!localAgents?.length :
    states[id]?.overview?.canCreate && states[id]?.overview?.canContinue;
  const text = phoneChatText(prompt);
  const folder = local ? localProject?.path : options?.projects.find(p => p.id === project)?.name;
  const disabled = !draft || !valid || !text || !destination || !available(target) || !folder || busy;
  const frozen = busy || uncertain;

  useEffect(() => {
    if (revoked && !busy) cancel();
  }, [revoked, busy, cancel]);

  useEffect(() => {
    dialog.current?.showModal();
    let live = true;
    readSource(source).then(value => {
      if (live) { setDraft(value); edit(value.prompt); }
    }, e => { if (live) setError(problem(e)); });
    return () => { live = false; };
  }, [source]);

  useEffect(() => {
    if (!target || local) return;
    let live = true;
    const timer = setTimeout(() => {
      machineCall<PhoneChatOptions>({ op: 'options', id: target }).then(value => {
        if (!live) return;
        if (value.machineHandoff !== true) { setError('Update AgentVan on the destination to receive handoffs.'); return; }
        if (!value.projects.length || !value.agents.length) { setError('Enable new chats in a shared folder on the destination.'); return; }
        const choice = value.agents.find(a => a.agent === source.chat.agent) ?? value.agents[0]!;
        select(choice.agent);
        setModel(choice.agent === source.chat.agent && choice.models.some(m => m.value === source.chat.model) ? source.chat.model : '');
        setOptions(value);
      }, e => { if (live) setError(problem(e)); });
    }, 0);
    return () => { live = false; clearTimeout(timer); };
  }, [target, attempt, source, local]);

  function reset(id: string) {
    setOptions(undefined);
    setError('');
    setProject('');
    pin(undefined);
    select(localAgents?.includes(source.chat.agent) ? source.chat.agent : localAgents?.[0] ?? source.chat.agent);
    setModel('');
    choose(id);
  }

  async function pick() {
    setBusy(true);
    setError('');
    try {
      const path = await window.agentvanDesktop?.pickDirectory?.();
      if (!path) return;
      const prefs = await api.chatPreferences({ action: 'read', cwd: path, agent });
      pin({ path, id: prefs.projectId });
    } catch (e) { setError(problem(e)); }
    finally { setBusy(false); }
  }

  async function send() {
    if (disabled || !draft || !destination || !text) return;
    setBusy(true);
    setError('');
    let submitting = false;
    try {
      const latest = await readSource(source);
      if (latest.prompt !== draft.prompt || latest.readOnly !== draft.readOnly)
        throw new Error('Source changed. Prepare a fresh handoff.');
      const permission = draft.readOnly ? 'deny-edits' : 'ask';
      submitting = true;
      const result = local && localProject ?
        await api.chat({ action: 'create', portable: true, turnId, agent, model, permission,
          cwd: localProject.path, projectId: localProject.id, text }) :
        await machineCall<{ id: string }>({ op: 'create', id: target, body: {
          ticket: options!.ticket, project, agent, model, prompt: text, handoff: permission,
        } });
      opened(destination, result.id);
    } catch (e) {
      if (submitting) lock(true);
      setError(problem(e) + (submitting ? ' Check the destination before retrying. A retry reuses this handoff.' : ''));
    } finally { setBusy(false); }
  }

  const choices = local ? localAgents ?? [] : options?.agents.map(a => a.agent) ?? [];
  const modelChoices = local ? models : options?.agents.find(a => a.agent === agent)?.models ?? [];
  return <dialog ref={dialog} aria-label="Continue on another machine"
    onCancel={e => { e.preventDefault(); if (!busy) cancel(); }}
    className="fixed inset-0 m-auto max-h-[92vh] w-[660px] overflow-auto rounded-2xl border border-border bg-bg p-6 text-sm text-text shadow-2xl backdrop:bg-black/50">
    <header className="mb-4 flex items-center gap-3">
      <Icon name="machines" size={21} className="text-accent" />
      <h2 className="text-lg font-semibold">Continue on another machine</h2>
      <button className="ml-auto p-1" aria-label="Cancel handoff" disabled={busy} onClick={cancel}><Icon name="close" /></button>
    </header>
    {!revoked && <p className="truncate text-muted">From {sourceHost && label(sourceHost)} · {source.chat.title}</p>}
    <p className="mt-2 mb-4 text-xs leading-relaxed text-muted">Only the reviewed text goes into the new chat. The original chat, files,
      commits and running processes stay on the source machine. Check the code on the destination before you start.</p>
    {!valid && <p className="mb-3 text-attention">The source must be connected, idle and still shared with Continue access. Reopen it if the turn changed.</p>}
    {draft && !revoked && <div className="space-y-3">
      <label className="block">Destination
        <select className={field} aria-label="Destination machine" disabled={frozen} value={target} onChange={e => reset(e.target.value)}>
          <option value="">Choose a computer</option>
          {machines.filter(m => m.id !== source.host).map(m =>
            <option key={m.id} value={m.id} disabled={!available(m.id)}>{label(m)}{!available(m.id) ? ' · Unavailable' : ''}</option>)}
        </select>
      </label>
      {!machines.some(m => m.id !== source.host && available(m.id)) &&
        <p className="text-xs text-muted">Pair another machine in Machines and enable Continue and Allow new chats on the destination.</p>}
      {target && !available(target) && <p className="text-attention">Destination unavailable. Check folder access and the connection.</p>}
      {target && !local && !options && !error && <p>Loading shared folders…</p>}
      {choices.length > 0 && <>
        <div className="flex gap-3">
          <select className={field} aria-label="Destination agent" value={agent} disabled={frozen}
            onChange={e => { select(e.target.value as ChatAgent); setModel(''); pin(undefined); }}>
            {choices.map(a => <option key={a} value={a}>{chatAgentLabel(a)}</option>)}
          </select>
          <select className={field} aria-label="Destination model" disabled={frozen} value={model} onChange={e => setModel(e.target.value)}>
            <option value="">Default model</option>
            {modelChoices.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
          </select>
        </div>
        {local ? <button className={secondary + ' w-full break-all text-left'} disabled={frozen} onClick={pick}>
          {localProject?.path ?? 'Choose local project folder…'}</button> :
          <select className={field} aria-label="Destination folder" disabled={frozen} value={project} onChange={e => setProject(e.target.value)}>
            <option value="">Choose a shared folder</option>
            {options?.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>}
      </>}
      <label className="block">Review the handoff <span className="float-right text-xs text-muted">{prompt.length} / 4000</span>
        <textarea aria-label="Machine handoff message" className={field + ' mt-1 min-h-36 font-mono text-xs'} value={prompt}
          maxLength={4000} readOnly={frozen} rows={9} onChange={e => edit(e.target.value)} />
      </label>
      <p className="text-xs text-muted">Remove sensitive details. Only selected conversation excerpts are included.
        {draft.readOnly ? ' The new chat stays read only.' : ' The new chat asks before edits.'}</p>
      {prompt.trim() && !text && <p className="text-error">Enter plain text without CLI commands.</p>}
    </div>}
    {!draft && !error && <p>Preparing handoff…</p>}
    {error && <p role="alert" className="my-3 text-error">{error}
      {draft && target && !local && !options && <button className="ml-2 underline" onClick={() => { setError(''); retry(n => n + 1); }}>Retry</button>}
    </p>}
    <footer className="mt-5 flex items-center justify-end gap-3">
      <button className={secondary} disabled={busy} onClick={cancel}>Cancel</button>
      <button className="rounded-lg bg-accent px-4 py-2 font-semibold text-accent-text disabled:opacity-40"
        disabled={!!disabled} onClick={send}>{busy ? 'Working…' : uncertain ? 'Retry handoff' : 'Start on destination'}</button>
    </footer>
  </dialog>;
}
