import {
  isShellTerminal,
  validateHandoffDraft,
  type ChatAgent,
  type ChatChanges,
  type ChatCommand,
  type ChatPermission,
  type ChatSummary,
  type ChatToolProfile,
  type HandoffMode,
} from '@agentvan/shared';
import { antigravityHandoff, handoffPermission, isPermissionCompatible } from '../newSession.ts';
import { ChatTools, PermissionPicker } from './ChatComposer.tsx';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api.ts';
import {
  acceptPendingDraft,
  applyGeneratedDraft,
  chatDraftPhase,
  createHandoffDraftState,
  dismissPendingDraft,
  editDraftText,
  isDraftEdited,
  resetDraftToGenerated,
  type HandoffDraftState,
} from '../handoffDraft.ts';
import { HandoffDraftEditor } from './HandoffDraftEditor.tsx';
import {
  agents,
  chatAgentLabel,
  chatEffort,
  defaultModelChoice,
  effortChoices,
  effortLabel,
  splitModelChoices,
  useAgentModels,
} from '../chatModels.ts';
import { chatCostUsd, formatContext, formatCost } from '../format.ts';
import { useStore } from '../store.ts';
import { Icon } from './Icon.tsx';
import { ChatDiff as Diff } from './ChatDiff.tsx';
import { handoffEvent } from './MachineHandoff.tsx';
import { REVIEW } from './MemoryReview.tsx';
import { ResizablePanel } from './ResizablePanel.tsx';
import { HandoffChecklist } from './SmartHandoff.tsx';
import { TerminalPane } from './TerminalPane.tsx';

const button = 'rounded-md border border-border px-2.5 py-1.5 text-xs font-medium hover:bg-hover disabled:opacity-50';
const link = 'flex w-full items-center gap-2 rounded-md py-2 px-2 text-left hover:bg-hover hover:text-accent';
const title = 'mb-1 px-2 text-[11px] font-semibold uppercase tracking-wide text-faint';
const message = (e: unknown) => e instanceof Error ? e.message : 'Request failed.';
const tabs = ['Changes', 'Context', 'Handoff'] as const;
export type ChatTab = typeof tabs[number];

function Changes({ chat }: { chat: ChatSummary }) {
  const [tree, setTree] = useState<ChatChanges & { selected: string }>();
  const [selected, select] = useState('');
  const [refresh, reload] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError('');
    api.chatChanges(chat.id, selected).then(result => {
      if (live) setTree({ ...result, selected });
    }, e => {
      if (!live) return;
      if (selected) select('');
      else { setTree(undefined); setError(message(e)); }
    }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [chat.id, chat.updatedAt, refresh, selected]);

  const diff = !loading && tree?.selected === selected ? tree.diff : undefined;
  return <>
    <div className="flex items-center gap-2 border-b border-border px-3 py-2">
      <div className="min-w-0 flex-1">
        <h3 className="font-medium">Working tree{tree && ' · ' + tree.files.length}</h3>
        <p className="truncate text-[11px] text-faint" title={tree?.root ?? chat.cwd}>{tree?.root ?? chat.cwd}</p>
      </div>
      <button disabled={loading} className={button} onClick={() => reload(v => v + 1)}>Refresh</button>
    </div>
    {error && <p className="p-4 text-muted">{error}</p>}
    {loading && !tree && <p className="p-4 text-muted">Reading checkout…</p>}
    {tree && !tree.files.length && <p className="p-4 text-muted">No changes in this checkout.</p>}
    {!!tree?.files.length && <>
      <div className={'overflow-y-auto p-2 ' + (selected ? 'max-h-[32%]' : 'flex-1')}>
        {tree.files.map(f => (
          <button key={f.path} className={link + ' aria-[current=true]:bg-hover'} aria-current={selected === f.path}
            onClick={() => select(selected === f.path ? '' : f.path)}>
            <span className="w-4 shrink-0 whitespace-pre font-mono text-accent" title="Index and working tree">{f.status}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-mono" title={f.path}>{f.path}</span>
              <span className="text-[11px] text-muted">
                {f.preexisting && 'Pre-existing'}
                {f.edited && <span className="text-done">{f.preexisting && ' · '}Edited in this chat</span>}
                {!f.edited && !f.preexisting && 'Working tree'}
              </span>
            </span>
            <Icon name="chevron" size={12} className={selected === f.path ? 'rotate-90' : 'text-faint'} />
          </button>
        ))}
      </div>
      {selected && <div key={selected} className="min-h-0 flex-1 overflow-auto border-t border-border bg-bg">
        <h4 className="sticky left-0 break-all border-b border-border bg-panel px-3 py-2 font-medium">{selected}</h4>
        {loading && <p className="p-3 text-faint">Loading diff…</p>}
        {diff?.notice && <p className="p-3 text-muted">{diff.notice}</p>}
        {diff?.staged && <><h4 className="sticky left-0 px-3 py-2 text-muted">Staged</h4><Diff text={diff.staged} /></>}
        {diff?.unstaged && <><h4 className="sticky left-0 px-3 py-2 text-muted">Unstaged</h4><Diff text={diff.unstaged} /></>}
      </div>}
    </>}
  </>;
}

function Context({ chat }: { chat: ChatSummary }) {
  const session = useStore(s => chat.sessionId ? s.sessions[chat.sessionId] : undefined);
  const costUsd = chatCostUsd(chat, session);
  const memory = useStore(s => s.agentvan);
  const runs = useStore(s => s.orchestrationRuns);
  const activate = useStore(s => s.activate);
  const openRun = useStore(s => s.openOrchestrator);
  const root = chat.checkoutRoot ?? chat.cwd;
  const related = Object.values(runs).filter(r => r.cwd === root || r.workspaces?.includes(root))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const scope = memory?.scopes.find(s => s.paths.some(p => root === p || root.startsWith(p + '/')))?.name;
  const proposals = memory?.memories.filter(m => m.status === 'inbox' && (scope === m.scope ||
    (chat.sessionId && m.originSessionId === chat.sessionId))) ?? [];
  const chats = useStore(s => s.chats);
  const linked = Object.values(chats).filter(c => c.from?.id === chat.id || c.id === chat.from?.id);
  return <div className="space-y-5 overflow-y-auto p-3">
    <section>
      <h3 className={title}>Session context</h3>
      <p className="px-2 py-1 text-muted">
        {[
          session?.contextTokens != null ? formatContext(session) + ' tokens' : 'Token count unavailable',
          costUsd != null ? formatCost(costUsd) : '',
          session?.model ?? '',
        ].filter(Boolean).join(' · ')}
      </p>
      {session?.hasTranscript ? <>
        {chat.agent === 'claude-code' ?
          <button className={link} onClick={() => activate({ kind: 'session', id: session.id, view: 'context' })}>
            <Icon name="activity" size={15} /> Inspect context
          </button> : <p className="px-2 py-1 text-faint">Detailed context breakdown is unavailable for this agent.</p>}
        <button className={link} onClick={() => activate({ kind: 'session', id: session.id })}>
          <Icon name="chat" size={15} /> Open transcript
        </button>
      </> : <p className="p-2 text-faint">Waiting for the session transcript.</p>}
    </section>
    <section>
      <h3 className={title}>Memory</h3>
      <button className={link} onClick={() => activate({ kind: 'memory', id: REVIEW, reviewIds: proposals.map(m => m.id) })}>
        <Icon name="memory" size={15} />{proposals.length ? 'Review proposals · ' + proposals.length : 'Memory review history'}
      </button>
      <button className={link} onClick={() => activate({ kind: 'memory', id: '' })}>All memories</button>
    </section>
    <section>
      <h3 className={title}>Orchestration</h3>
      {related.map(run => <button key={run.id} className={link} onClick={() => openRun({ id: run.id })}>
        <Icon name="orchestration" size={15} className="shrink-0" />
        <span className="truncate" title={run.goal}>{run.goal}</span><span className="ml-auto text-faint">{run.phase}</span>
      </button>)}
      <button className={link} onClick={() => openRun({ cwd: chat.cwd })}><Icon name="plus" size={15} /> New run in this folder</button>
    </section>
    {!!linked.length && <section>
      <h3 className={title}>Linked chats</h3>
      {linked.map(c => <button key={c.id} onClick={() => activate({ kind: 'chat', id: c.id })} className={link}>
        <Icon name="switch" size={15} className="shrink-0" />
        <span className="truncate">{c.id === chat.from?.id ? 'Original' : 'Handoff'} · {c.title}</span>
      </button>)}
    </section>}
  </div>;
}

function Handoff({
  chat,
  disabled,
  visible,
  preferredTarget,
}: {
  chat: ChatSummary;
  disabled: boolean;
  visible: boolean;
  preferredTarget?: ChatAgent;
}) {
  const installed = useStore(s => s.chatAgents);
  // Handoff into Gemini Chat is deferred for v1.
  const targets = installed?.filter(a => a !== chat.agent && a !== 'gemini') ?? [];
  const [selected, select] = useState<ChatAgent | undefined>(preferredTarget);
  const [tools, setTools] = useState<ChatToolProfile>();
  const [selectedPermission, setSelectedPermission] = useState<ChatPermission>();
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  useEffect(() => {
    if (preferredTarget && preferredTarget !== chat.agent) {
      select(preferredTarget);
      setModel('');
      setEffort('');
      setSelectedPermission(current => (current && isPermissionCompatible(preferredTarget, current) ? current : undefined));
    }
  }, [preferredTarget, chat.agent]);
  const agent = selected ?? targets[0] ?? (chat.agent === 'claude-code' ? 'codex' : 'claude-code');
  const supervisedCapable = agent === 'codex' || agent === 'antigravity';
  const permission = handoffPermission(agent, chat.permission, selectedPermission, tools);
  const antigravitySettings = antigravityHandoff(chat.permission, tools, selectedPermission);
  const available = targets.includes(agent);
  const label = chatAgentLabel(agent);
  const models = useAgentModels(agent, visible && available);
  const { primary: primaryModels, legacy: legacyModels } = splitModelChoices(models);
  const defaultModel = defaultModelChoice(models);
  const efforts = effortChoices(agent, models, model);
  const activeEffort = chatEffort(efforts, effort);
  const [draftState, setDraftState] = useState<HandoffDraftState>(() => createHandoffDraftState('chat', 'smart'));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [retry, setRetry] = useState<Extract<ChatCommand, { action: 'create' }>>();
  const reqSeq = useRef(0);
  const running = ['working', 'approval', 'stopping'].includes(chat.status);
  const phase = chatDraftPhase(draftState, chat.turnId, loading, error);
  const stale = phase === 'stale' && !retry;

  function loadDraft(mode: HandoffMode, force = false) {
    const seq = ++reqSeq.current;
    setLoading(true);
    setError('');
    api.chatHandoff(chat.id, { destination: 'chat', mode }).then(
      d => {
        if (reqSeq.current !== seq) return;
        setDraftState(prev =>
          applyGeneratedDraft(
            prev,
            {
              prompt: d.prompt,
              pkg: d.package ?? null,
              turnId: d.turnId,
              canSummarize: Boolean(d.canSummarize),
              mode,
              destination: 'chat',
            },
            { force },
          ),
        );
        setLoading(false);
      },
      e => {
        if (reqSeq.current !== seq) return;
        setError(message(e) || 'Could not prepare the handoff.');
        setLoading(false);
      },
    );
  }

  useEffect(() => {
    if (!visible || running || phase !== 'initial') return;
    loadDraft(draftState.mode, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.id, running, phase, visible]);

  async function summarize() {
    if (summarizing || busy || running || loading || phase !== 'ready') return;
    const seq = ++reqSeq.current;
    setSummarizing(true);
    setError('');
    try {
      const next = await api.summarizeChatHandoff(chat.id, {
        targetAgent: available ? agent : undefined,
        destination: 'chat',
        mode: draftState.mode,
        turnId: draftState.turnId,
      });
      if (reqSeq.current !== seq) return;
      setDraftState(prev =>
        applyGeneratedDraft(prev, {
          prompt: next.prompt,
          pkg: next.package,
          turnId: next.turnId,
          canSummarize: next.canSummarize,
          mode: draftState.mode,
          destination: 'chat',
        }),
      );
    } catch (e) {
      if (reqSeq.current === seq) setError(message(e));
    } finally {
      if (reqSeq.current === seq) setSummarizing(false);
    }
  }

  const validation = validateHandoffDraft(draftState.text, 'chat');
  const edited = isDraftEdited(draftState);

  async function send() {
    if (!draftState.turnId || stale || loading || !validation.valid || busy || summarizing) return;
    if (!retry && permission === 'full' && !window.confirm(`Allow ${label} full access for this turn? It can run commands, change files outside the project and use the network without prompts.`)) return;
    const cmd = retry ?? { action: 'create', agent, cwd: chat.cwd, model, effort: activeEffort || undefined,
      permission, ...(permission === 'full' ? { confirmFull: true } : {}),
      ...(agent === 'antigravity' ? { antigravityProfile: antigravitySettings.antigravityProfile } : {}),
      text: draftState.text, turnId: crypto.randomUUID(), from: { id: chat.id, turnId: draftState.turnId } };
    setBusy(true);
    setError('');
    try {
      const result = await api.chat(cmd);
      const { active, activate } = useStore.getState();
      if (active?.kind === 'chat' && active.id === chat.id) activate({ kind: 'chat', id: result.id });
    } catch (e) {
      if (!(e instanceof ApiError)) {
        setRetry(cmd);
        setError('Delivery uncertain. Retry with the same message ID.');
      } else { setRetry(undefined); setError(message(e)); }
    } finally { setBusy(false); }
  }
  if (!visible) return null;
  return <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">
    {window.agentvanDesktop?.machines && <button className="flex items-center justify-center gap-2 rounded-lg border border-border p-2 text-sm hover:bg-raised disabled:opacity-50"
      disabled={running || disabled || busy || summarizing || !!retry}
      onClick={() => window.dispatchEvent(new CustomEvent(handoffEvent, { detail: { host: 'local', chat } }))}>
      <Icon name="machines" size={16} />Continue on another machine
    </button>}
    <h3 className="text-sm font-semibold">{available ? 'Hand off to ' + label : 'Continue in a terminal'}</h3>
    {!!targets.length && <div className="space-y-2">
      <div className="flex gap-2">
        <select aria-label="Handoff agent" className="min-w-0 flex-1 rounded-md border border-border bg-panel p-2"
          disabled={busy || summarizing || !!retry} value={agent} onChange={e => {
            const next = e.target.value as ChatAgent;
            select(next);
            setModel('');
            setEffort('');
            setSelectedPermission(current => (current && isPermissionCompatible(next, current) ? current : undefined));
          }}>
          {targets.map(target => <option key={target} value={target}>{agents[target]}</option>)}
        </select>
        <select aria-label="Handoff model" className="min-w-0 flex-1 rounded-md border border-border bg-panel p-2"
          disabled={busy || summarizing || !!retry} value={model} onChange={e => {
            const next = e.target.value;
            setModel(next);
            setEffort(current => chatEffort(effortChoices(agent, models, next), current));
          }}>
          <option value="">{defaultModel ? `Default (${defaultModel.label})` : 'Default model'}</option>
          {primaryModels.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
          {legacyModels.length > 0 && <optgroup label="Older versions">
            {legacyModels.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
          </optgroup>}
        </select>
      </div>
      {efforts.length > 0 && <select aria-label="Handoff effort" className="w-full rounded-md border border-border bg-panel p-2"
        disabled={busy || summarizing || !!retry} value={activeEffort} onChange={e => setEffort(e.target.value)}>
        <option value="">Default effort</option>
        {efforts.map(level => <option key={level} value={level}>{effortLabel(level)} effort</option>)}
      </select>}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-bg/60 px-1.5 py-1">
        <PermissionPicker
          label="Handoff permissions"
          supervisedCapable={supervisedCapable}
          planCapable={agent === 'claude-code'}
          value={permission}
          change={setSelectedPermission}
          disabled={busy || summarizing || !!retry}
        />
        {agent === 'antigravity' && (
          <ChatTools
            agent={agent}
            value={antigravitySettings.antigravityProfile}
            change={setTools}
            readOnly={permission === 'deny-edits'}
            disabled={busy || summarizing || !!retry}
          />
        )}
      </div>
      {permission === 'full' && <p className="text-[11px] text-attention">Full access · Commands, files and network without sandbox restrictions for this turn only.</p>}
      {permission === 'plan' && <p className="text-[11px] text-muted">Plan mode · {label} explores and proposes a plan without editing files.</p>}
      {permission === 'auto' && <p className="text-[11px] text-muted">{label} reviews requests automatically. It may approve commands and access without asking you.</p>}
      {permission === 'accept-edits' && <p className="text-[11px] text-muted">Project file edits are applied automatically. Other requests still need review.</p>}
    </div>}
    <p className="leading-relaxed text-muted">Start a separate session in this folder. Review the message below and remove sensitive details before sending.</p>
    {running && !retry ? <p>Wait for the current turn to finish.</p>
      : phase === 'failed' ? <button className={button} disabled={disabled}
          onClick={() => loadDraft(draftState.mode, true)}>Retry loading draft</button>
      : draftState.turnId ? <>
        {stale && <p role="alert" className="text-attention">
          {draftState.pending?.turnId === chat.turnId
            ? 'The chat changed. Copy any edits you want to keep, then replace the draft before sending.'
            : 'The chat changed. Refresh the draft before sending.'}
        </p>}
        {draftState.pkg && (
          <div className="space-y-2 rounded-lg border border-border bg-raised/60 p-3">
            <HandoffChecklist pkg={draftState.pkg} compact edited={edited} />
          </div>
        )}
        <HandoffDraftEditor
          label="Handoff message"
          text={draftState.text}
          generatedText={draftState.generatedText}
          destination="chat"
          mode={draftState.mode}
          onModeChange={nextMode => {
            setDraftState(prev => ({ ...prev, mode: nextMode }));
            loadDraft(nextMode, false);
          }}
          onChange={nextText => setDraftState(prev => editDraftText(prev, nextText))}
          pkg={draftState.pkg}
          pending={draftState.pending}
          onAcceptPending={() => setDraftState(acceptPendingDraft)}
          onDismissPending={() => setDraftState(dismissPendingDraft)}
          onResetToGenerated={() => setDraftState(resetDraftToGenerated)}
          onRefresh={() => loadDraft(draftState.mode, false)}
          canSummarize={draftState.canSummarize && !stale}
          summarizing={summarizing}
          onSummarize={() => void summarize()}
          readOnly={busy || loading || summarizing || !!retry}
          disabled={disabled}
          compact
          allowShortenToFit
        />
        {available && <button disabled={busy || loading || stale || summarizing || disabled || !validation.valid} onClick={() => void send()}
          className="rounded-lg bg-accent px-3 py-2 font-semibold text-accent-text hover:opacity-90 disabled:opacity-50">
          {retry ? 'Retry handoff' : 'Send to ' + label}
        </button>}
        <button className={button} disabled={busy || loading || stale || summarizing || disabled || !!retry || !draftState.text.trim()}
          onClick={() => useStore.getState().openLauncher({ agent: available ? agent : chat.agent, cwd: chat.cwd, prompt: draftState.text })}>
          Review in terminal launcher…
        </button>
      </> : !error && <p>Preparing draft…</p>}
    {error && <p role="alert" className="text-error">{error}</p>}
  </div>;
}

export function ChatPanel({ chat, tab, setTab, disabled, preferredHandoffAgent }: {
  chat: ChatSummary; tab?: ChatTab; setTab: (tab?: ChatTab) => void; disabled: boolean; preferredHandoffAgent?: ChatAgent;
}) {
  return <ResizablePanel side="right" label="Chat workspace" open={!!tab} storageKey="agentvan.chatPanelWidth"
    className="border-l border-border bg-panel text-xs @max-[660px]/workspace:absolute @max-[660px]/workspace:inset-y-0 @max-[660px]/workspace:right-0 @max-[660px]/workspace:z-10">
    <div className="flex h-12 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border px-2">
      {tabs.map(name => <button key={name} aria-pressed={name === tab} onClick={() => setTab(name)}
        className="rounded-md px-2 py-1.5 font-medium text-muted hover:bg-raised aria-pressed:bg-hover aria-pressed:text-text">{name}</button>)}
      <button aria-label="Close workspace" className="ml-auto rounded-md p-1 hover:bg-hover" onClick={() => setTab()}><Icon name="close" size={15} /></button>
    </div>
    {tab === 'Changes' && <Changes chat={chat} />}
    {tab === 'Context' && <Context chat={chat} />}
    <Handoff key={chat.id} chat={chat} disabled={disabled} visible={tab === 'Handoff'} preferredTarget={preferredHandoffAgent} />
  </ResizablePanel>;
}

export function ChatShell({ cwd, hide }: { cwd: string; hide: () => void }) {
  const terminals = useStore(s => s.terminals);
  const [id, setId] = useState(() => Object.values(terminals).find(t => isShellTerminal(t) && t.cwd === cwd)?.id);
  const shells = Object.values(terminals).filter(t => isShellTerminal(t) && (t.cwd === cwd || t.id === id));
  const terminal = shells.find(t => t.id === id) ?? shells[0];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const confirming = useStore(s => !!terminal && s.confirmClose === terminal.id);
  async function launch() {
    setBusy(true);
    setError('');
    try { setId((await useStore.getState().openShellTerminal(cwd, true)).id); }
    catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  return <section aria-label="Chat shell" data-side-terminal={terminal?.id}
    className="flex h-[30vh] min-h-32 shrink-0 flex-col border-t border-border">
    <div className="flex items-center gap-2 px-3 py-1.5 text-xs">
      <Icon name="terminal" size={14} />
      {terminal && <select aria-label="Project shell" className="min-w-0 flex-1 truncate bg-panel" value={terminal.id} onChange={e => setId(e.target.value)}>
        {shells.map((t, i) => <option key={t.id} value={t.id}>Shell {i + 1} · {t.cwd}</option>)}
      </select>}
      <button className={button} disabled={busy} onClick={() => void launch()}>New shell</button>
      {terminal && <button className={button} onClick={() => useStore.getState().requestClose(terminal.id)}>{confirming ? 'Close?' : 'Close shell'}</button>}
      <button className="ml-auto p-1" aria-label="Hide shell" onClick={hide}><Icon name="close" size={15} /></button>
    </div>
    {error && <p role="alert" className="px-3 text-xs text-error">{error}</p>}
    {terminal ? <TerminalPane key={terminal.id} terminal={terminal} focused tile={false} sidePanel /> :
      <p className="m-auto break-all px-4 text-center text-xs text-muted">Start a shell in {cwd}</p>}
  </section>;
}
