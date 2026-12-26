import { useEffect, useRef, useState } from 'react';
import { phoneChatText, type ChatAgent, type ChatSummary, type HandoffMode, type MachineDraft, type PhoneChatOptions, type HandoffGit } from '@agentvan/shared';
import { api } from '../api.ts';
import { chatAgentLabel, defaultModelChoice, splitModelChoices, useAgentModels } from '../chatModels.ts';
import type { GeneratedDraftPayload } from '../handoffDraft.ts';
import { machineCall, machineLabel, problem, type Machine, type Snapshot } from '../machines.ts';
import { useStore } from '../store.ts';
import { HandoffDraftEditor } from './HandoffDraftEditor.tsx';
import { Icon } from './Icon.tsx';
import { ChatDiff } from './ChatDiff.tsx';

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

async function readSource({ host, chat, grant }: Origin, mode?: HandoffMode) {
  const draft = host === 'local' ? await api.machineHandoff(chat.id, mode ? { mode } : undefined) :
    await machineCall<MachineDraft & { grant: string }>({ op: 'handoff', id: host, chat: chat.id });
  if (draft.turnId !== chat.turnId || (host !== 'local' && (!('grant' in draft) || draft.grant !== grant)))
    throw new Error('The source changed. Open the current chat and prepare a new handoff.');
  return draft;
}

async function readPatch({ host, chat, grant }: Origin) {
  const data = host === 'local' ? await api.machinePatch(chat.id) :
    await machineCall<HandoffGit & { turnId: string; grant: string }>({ op: 'machinePatch', id: host, chat: chat.id });
  if (!data.patch || data.turnId !== chat.turnId || (host !== 'local' && (!('grant' in data) || data.grant !== grant)))
    throw new Error('The source changed. Prepare a new handoff.');
  return { base: data.base, patch: data.patch };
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
  const [generatedPrompt, setGeneratedPrompt] = useState('');
  const [pending, setPending] = useState<GeneratedDraftPayload | null>(null);
  const [mode, setMode] = useState<HandoffMode>('smart');
  const reqSeq = useRef(0);
  const promptRef = useRef(prompt);
  const generatedRef = useRef(generatedPrompt);
  promptRef.current = prompt;
  generatedRef.current = generatedPrompt;
  const [target, choose] = useState('');
  const [options, setOptions] = useState<PhoneChatOptions>();
  const [project, setProject] = useState('');
  const [agent, select] = useState<ChatAgent>(source.chat.agent === 'gemini' ? 'claude-code' : source.chat.agent);
  const [model, setModel] = useState('');
  const [localProject, pin] = useState<{ path: string; id: string }>();
  const [busy, setBusy] = useState(false);
  const [uncertain, lock] = useState(false);
  const [diff, preview] = useState<Required<HandoffGit>>();
  const [reviewed, confirmDiff] = useState(false);
  const [applied, setApplied] = useState(false);
  const [applyFailed, setApplyFailed] = useState(false);
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const [turnId] = useState(() => crypto.randomUUID());
  const localAgents: ChatAgent[] | undefined = useStore(s => s.chatAgents)?.filter((a): a is ChatAgent => a !== 'gemini');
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
  const remoteProject = options?.projects.find(p => p.id === project);
  const folder = local ? localProject?.path : remoteProject?.name;
  const disabled = !draft || !valid || !text || !destination || !available(target) || !folder || busy ||
    applyFailed || (diff && !reviewed);
  const frozen = busy || uncertain || applyFailed;

  useEffect(() => {
    if (revoked && !busy) cancel();
  }, [revoked, busy, cancel]);

  useEffect(() => {
    dialog.current?.showModal();
    const seq = ++reqSeq.current;
    readSource(source, 'smart').then(value => {
      if (reqSeq.current !== seq) return;
      setDraft(value);
      setGeneratedPrompt(value.prompt);
      edit(value.prompt);
      setPending(null);
    }, e => { if (reqSeq.current === seq) setError(problem(e)); });
  }, [source]);

  function switchMode(nextMode: HandoffMode) {
    if (source.host !== 'local' || frozen) return;
    setMode(nextMode);
    const seq = ++reqSeq.current;
    setError('');
    readSource(source, nextMode).then(value => {
      if (reqSeq.current !== seq) return;
      setDraft(value);
      if (promptRef.current !== generatedRef.current) {
        setPending({ prompt: value.prompt, mode: nextMode, destination: 'machine' });
      } else {
        setGeneratedPrompt(value.prompt);
        edit(value.prompt);
        setPending(null);
      }
    }, e => { if (reqSeq.current === seq) setError(problem(e)); });
  }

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

  function clearDiff() {
    preview(undefined);
    confirmDiff(false);
    setError('');
  }

  function receive(data: HandoffGit) {
    if (local && localProject)
      return api.receiveGit({ ...data, agent, cwd: localProject.path, projectId: localProject.id });
    return machineCall<{ applied: boolean }>({ op: 'receiveGit', id: target,
      body: { ...data, ticket: options!.ticket, project } });
  }

  async function reviewGit() {
    setBusy(true);
    clearDiff();
    try {
      const next = await readPatch(source);
      await receive({ base: next.base });
      preview(next);
    } catch (e) { setError(problem(e)); }
    finally { setBusy(false); }
  }

  function reset(id: string) {
    setOptions(undefined);
    clearDiff();
    setProject('');
    pin(undefined);
    select(source.chat.agent !== 'gemini' && localAgents?.includes(source.chat.agent)
      ? source.chat.agent
      : localAgents?.[0] ?? 'claude-code');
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
      clearDiff();
      pin({ path, id: prefs.projectId });
    } catch (e) { setError(problem(e)); }
    finally { setBusy(false); }
  }

  async function send() {
    if (disabled || !draft || !destination || !text) return;
    setBusy(true);
    setError('');
    let submitting = false;
    let applying = false;
    try {
      const latest = await readSource(source, source.host === 'local' ? mode : undefined);
      if (latest.prompt !== draft.prompt || latest.readOnly !== draft.readOnly)
        throw new Error('Source changed. Prepare a fresh handoff.');
      const permission = draft.readOnly ? 'deny-edits' : 'ask';
      if (diff && !applied) {
        const current = await readPatch(source);
        if (current.base !== diff.base || current.patch !== diff.patch)
          throw new Error('The source diff changed. Remove the diff and review it again.');
        applying = true;
        if (!(await receive(diff)).applied) throw new Error('Git transfer was not confirmed.');
        setApplied(true);
        applying = false;
      }
      submitting = true;
      const result = local && localProject ?
        await api.chat({ action: 'create', portable: true, turnId, agent, model, permission,
          cwd: localProject.path, projectId: localProject.id, text }) :
        await machineCall<{ id: string }>({ op: 'create', id: target, body: {
          ticket: options!.ticket, project, agent, model, prompt: text, handoff: permission,
        } });
      opened(destination, result.id);
    } catch (e) {
      if (applying) {
        setApplyFailed(true);
        setError(problem(e) + ' No chat was started. Inspect the destination files before preparing another handoff.');
      } else {
        if (submitting) lock(true);
        setError(problem(e) + (submitting ? ' Check the destination before retrying. A retry reuses this handoff.' : ''));
      }
    } finally { setBusy(false); }
  }

  const choices = local ? localAgents ?? [] : (options?.agents.map(a => a.agent) ?? []).filter(a => a !== 'gemini');
  const modelChoices = local ? models : options?.agents.find(a => a.agent === agent)?.models ?? [];
  const localSplit = local ? splitModelChoices(models) : undefined;
  const localDefault = local ? defaultModelChoice(models) : undefined;
  return <dialog ref={dialog} aria-label="Continue on another machine"
    onCancel={e => { e.preventDefault(); if (!busy) cancel(); }}
    className="fixed inset-0 m-auto max-h-[92vh] w-[660px] overflow-auto rounded-2xl border border-border bg-bg p-6 text-sm text-text shadow-2xl backdrop:bg-black/50">
    <header className="mb-4 flex items-center gap-3">
      <Icon name="machines" size={21} className="text-accent" />
      <h2 className="text-lg font-semibold">Continue on another machine</h2>
      <button className="ml-auto p-1" aria-label="Cancel handoff" disabled={busy} onClick={cancel}><Icon name="close" /></button>
    </header>
    {!revoked && <p className="truncate text-muted">From {sourceHost && label(sourceHost)} · {source.chat.title}</p>}
    <p className="mt-2 mb-4 text-xs leading-relaxed text-muted">Start a new chat with the reviewed message. You can also transfer
      tracked Git changes. The original chat, commits and running processes stay on the source machine.</p>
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
            onChange={e => { clearDiff(); select(e.target.value as ChatAgent); setModel(''); pin(undefined); }}>
            {choices.map(a => <option key={a} value={a}>{chatAgentLabel(a)}</option>)}
          </select>
          <select className={field} aria-label="Destination model" disabled={frozen} value={model} onChange={e => setModel(e.target.value)}>
            <option value="">{localDefault ? `Default (${localDefault.label})` : 'Default model'}</option>
            {localSplit ? <>
              {localSplit.primary.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
              {localSplit.legacy.length > 0 && <optgroup label="Older versions">
                {localSplit.legacy.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
              </optgroup>}
            </> : modelChoices.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
          </select>
        </div>
        {local ? <button className={secondary + ' w-full break-all text-left'} disabled={frozen} onClick={pick}>
          {localProject?.path ?? 'Choose local project folder…'}</button> :
          <select className={field} aria-label="Destination folder" disabled={frozen} value={project}
            onChange={e => { clearDiff(); setProject(e.target.value); }}>
            <option value="">Choose a shared folder</option>
            {options?.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>}
      </>}
      <HandoffDraftEditor
        label="Machine handoff message"
        text={prompt}
        generatedText={generatedPrompt}
        destination="machine"
        mode={source.host === 'local' ? mode : undefined}
        onModeChange={source.host === 'local' ? switchMode : undefined}
        onChange={edit}
        pending={pending}
        onAcceptPending={() => {
          if (!pending) return;
          setGeneratedPrompt(pending.prompt);
          edit(pending.prompt);
          setPending(null);
        }}
        onDismissPending={() => setPending(null)}
        onResetToGenerated={() => {
          edit(generatedPrompt);
          setPending(null);
        }}
        readOnly={frozen}
        rows={9}
        textareaClassName={field + ' mt-1 min-h-36 font-mono text-xs'}
      />
      <p className="text-xs text-muted">Remove sensitive details. Only selected conversation excerpts are included.
        {draft.readOnly ? ' The new chat stays read only.' : ' The new chat asks before edits.'}</p>
      {folder && !draft.readOnly && <section className="space-y-2 rounded-lg border border-border bg-panel p-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-medium">Git changes {diff && <code className="text-xs text-muted">· {diff.base.slice(0, 10)}</code>}</h3>
          {(local || remoteProject?.gitHandoff) && <button className={secondary} disabled={frozen || !valid}
            onClick={diff ? clearDiff : reviewGit}>{diff ? 'Remove diff' : 'Review Git changes'}</button>}
        </div>
        {!local && !remoteProject?.gitHandoff ?
          <p className="text-xs text-muted">For text and code, enable Allow Git handoff on the destination folder and reopen this dialog.</p> :
          !diff ? <p className="text-xs text-muted">Optional. Both folders must be Git roots at the same commit.
            The destination must be clean. Untracked files stay behind.</p> :
          <>
            <p className="text-xs text-attention">Review the entire tracked diff, including unrelated edits and deletions.
              These changes will be written before the chat starts, even if the agent fails to launch.</p>
            <div role="region" aria-label="Git handoff diff" tabIndex={0} className="max-h-56 overflow-auto rounded bg-bg py-2">
              <ChatDiff text={diff.patch} complete />
            </div>
            <label className="flex items-start gap-2 text-xs">
              <input type="checkbox" checked={reviewed} disabled={frozen} onChange={e => confirmDiff(e.target.checked)} />
              <span className="break-all">Apply this diff to {destination && label(destination)} · {folder} as unstaged changes</span>
            </label>
          </>}
      </section>}
    </div>}
    {applied && <p className="mt-3 text-attention">Changes applied. Retrying only starts the chat.</p>}
    {!draft && !error && <p>Preparing handoff…</p>}
    {error && <p role="alert" className="my-3 text-error">{error}
      {draft && target && !local && !options && <button className="ml-2 underline" onClick={() => { setError(''); retry(n => n + 1); }}>Retry</button>}
    </p>}
    <footer className="mt-5 flex items-center justify-end gap-3">
      <button className={secondary} disabled={busy} onClick={cancel}>Cancel</button>
      <button className="rounded-lg bg-accent px-4 py-2 font-semibold text-accent-text disabled:opacity-40"
        disabled={!!disabled} onClick={send}>{busy ? 'Working…' : uncertain ? 'Retry handoff' : diff ? 'Apply and start' : 'Start on destination'}</button>
    </footer>
  </dialog>;
}
