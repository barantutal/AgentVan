import { codexAgentsEnabled, type ChatToolProfile, type SessionChatPreview, type ChatAgent, type ChatAnswer, type ChatCommand, type ChatPermission, type ChatFrame, type ChatRequest, type ChatSummary, type ChatTurn } from '@agentvan/shared';
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError, wsUrl } from '../api.ts';
import { activityLabel, groupActivity, toolTitle } from '../chatActivity.ts';
import { chatDefaults } from '../newSession.ts';
import { agents, chatAgentLabel, chatEffort, effortChoices, effortLabel, useAgentModels } from '../chatModels.ts';
import { EarlierMessages, OriginalSession, SourceEditor, type SessionDraft } from './SessionChat.tsx';
import { projectLabels, relativeTime, sessionTitle } from '../format.ts';
import { newChatPane, useStore } from '../store.ts';
import { AttachButton, CheckoutPicker, ChatTools, DraftFiles, PermissionPicker, useAttachments } from './ChatComposer.tsx';
import { ChatPanel, ChatShell, type ChatTab } from './ChatWorkspace.tsx';
import { Icon } from './Icon.tsx';
import { AgentLogo } from './AgentLogo.tsx';
import { ProjectPermissions, useProjectPermissions } from './ProjectPermissions.tsx';
import { ProjectDirectory } from './ProjectDirectory.tsx';
import { ModelPicker, type ModelChoice } from './ModelPicker.tsx';
import { ChatQuestions, type QuestionDraft } from './ChatQuestions.tsx';
import { Item } from './TranscriptView.tsx';


const labels = { working: 'Working', approval: 'Needs you', stopping: 'Stopping', stopped: 'Stopped', error: 'Interrupted', ready: 'Ready' };
const button = 'rounded-lg border border-border bg-panel px-3 py-2 text-xs font-medium hover:bg-raised disabled:opacity-50';
const primary = 'rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-accent-text hover:opacity-90 disabled:opacity-50';
const open = (id: string) => useStore.getState().activate(id ? { kind: 'chat', id } : newChatPane());

export function ChatList() {
  const chats = useStore(s => s.chats);
  const active = useStore(s => s.active);
  const ordered = Object.values(chats).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const pending = ordered.filter(c => c.status === 'approval');
  const projects = projectLabels(ordered.filter(c => c.status !== 'approval').map(c => c.cwd));
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3">
      <button onClick={() => open('')} className="mb-4 flex w-full items-center gap-2 rounded-lg bg-lime px-3 py-2 text-[13px] font-semibold text-ink hover:opacity-90">
        <Icon name="plus" size={16} /> New chat
      </button>
      {!ordered.length && <p className="px-2 text-xs leading-relaxed text-muted">Your chats will appear here, grouped by project.</p>}
      {pending.length > 0 && (
        <section className="mb-4">
          <h3 className="mb-1 px-2 text-xs font-semibold text-attention">Needs you · {pending.length}</h3>
          {pending.map(c => (
            <button key={c.id} onClick={() => open(c.id)} aria-current={active?.id === c.id}
              className="block w-full rounded-lg px-3 py-2 text-left hover:bg-raised aria-[current=true]:bg-hover">
              <span className="block truncate text-xs text-attention">{chatAgentLabel(c.agent ?? 'claude-code')} · {c.cwd.split('/').pop()}</span>
              <span className="block truncate text-[13px]">{c.title}</span>
            </button>
          ))}
        </section>
      )}
      {[...projects].map(([cwd, name]) => (
        <section key={cwd} className="mb-4">
          <h3 className="mb-1 flex items-center gap-2 px-2 py-1 text-xs font-medium text-muted" title={cwd}>
            <Icon name="folder" size={14} /><span className="truncate">{name}</span>
          </h3>
          {ordered.filter(c => c.cwd === cwd && c.status !== 'approval').map(c => (
            <button key={c.id} onClick={() => open(c.id)} title={c.title} aria-current={active?.id === c.id}
              className="block w-full rounded-lg px-3 py-2 text-left hover:bg-raised aria-[current=true]:bg-hover">
              <span className="block truncate text-[13px]">{c.title}</span>
              <span className="mt-1 flex justify-between text-[11px] text-faint">
                <span className={c.status === 'error' ? 'text-error' : c.status === 'working' ? 'text-accent' : ''}>{chatAgentLabel(c.agent ?? 'claude-code')} · {labels[c.status]}</span>
                {relativeTime(c.updatedAt)}
              </span>
            </button>
          ))}
        </section>
      ))}
    </div>
  );
}

interface Conversation { chat: ChatSummary; turns: ChatTurn[]; pending?: ChatRequest; pendingCount?: number }
function useConversation(id: string) {
  const [data, setData] = useState<Conversation>();
  const [online, setOnline] = useState(false);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    if (!id) return;
    let timer: number;
    let socket: WebSocket;
    let active = true;
    function connect() {
      socket = new WebSocket(wsUrl('/ws/chat/' + encodeURIComponent(id)));
      socket.onmessage = event => {
        if (!active) return;
        const frame = JSON.parse(event.data) as ChatFrame;
        setData(previous => {
          if (frame.type === 'snapshot') return frame;
          if (!previous) return;
          const turns = previous.turns.slice();
          const index = turns.findIndex(t => t.id === frame.turn.id);
          turns[index < 0 ? turns.length : index] = frame.turn;
          return { chat: frame.chat, turns, pending: frame.pending, pendingCount: frame.pendingCount };
        });
        setOnline(true);
      };
      socket.onclose = e => {
        if (!active) return;
        setOnline(false);
        if (e.code === 1008) setMissing(true);
        else timer = window.setTimeout(connect, 1200);
      };
    }
    connect();
    return () => { active = false; clearTimeout(timer); socket.close(); };
  }, [id]);
  return { data, online, missing };
}

const Turn = memo(function Turn({ turn }: { turn: ChatTurn }) {
  return (
    <article className="space-y-3">
      {turn.history && <EarlierMessages messages={turn.history} />}
      {!!turn.attachments?.length && <div className="mx-3 flex flex-wrap justify-end gap-2">
        {turn.attachments.map((f, i) => <span key={i} title={f.name} className="flex min-w-0 items-center gap-1.5 rounded-lg border border-border bg-bg px-2 py-1.5 text-xs text-muted">
          <Icon name="paperclip" size={14} /><span className="truncate">{f.name}</span>
        </span>)}
      </div>}
      {groupActivity(turn.items).filter(i => i.kind !== 'user' || i.text.trim()).map(item => item.kind === 'activity' ? (
        <details key={item.id} className="group mx-3 text-xs text-muted">
          <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md py-1 hover:text-text">
            <Icon name="chevron" size={14} className="shrink-0 transition-transform group-open:rotate-90" />
            <span className="shrink-0 font-medium">{activityLabel(item)}</span>
            <span className="truncate font-mono text-faint">{item.tools.at(-1)?.summary.split('/').pop()}</span>
          </summary>
          <ol className="mt-1 ml-1.5 max-h-44 space-y-1.5 overflow-y-auto overscroll-contain border-l border-border py-1 pl-4">
            {item.tools.map(tool => (
              <li key={tool.id} className="flex gap-3 leading-5">
                <span className="w-9 shrink-0 font-medium">{tool.name}</span>
                <span className="min-w-0 font-mono break-all text-faint">{tool.summary}</span>
              </li>
            ))}
          </ol>
        </details>
      ) : item.kind === 'tool' ? (
        <details key={item.id} className="mx-3 rounded-lg border border-border bg-bg text-xs text-muted">
          <summary className="cursor-pointer truncate px-3 py-2 font-medium">
            {item.status && <span className={'mr-2 ' + (['Completed', 'Applied'].includes(item.status) ? 'text-done' : 'text-attention')}>{item.status}</span>}
            {item.name} <span className="ml-2 font-mono font-normal text-faint">{toolTitle(item)}</span>
          </summary>
          <pre className="overflow-x-auto whitespace-pre-wrap break-all border-t border-border p-3">{item.files?.join('\n') || item.summary || item.name}</pre>
        </details>
      ) : item.kind === 'marker' && item.responses ? (
        <section key={item.id} aria-label="Question history" className="mx-3 divide-y divide-border rounded-xl border border-border bg-bg px-4 text-[13px]">
          {item.responses.map((r, index) => <div className="space-y-1 py-3 wrap-anywhere" key={index}>
            <p className="text-muted">{r.question}</p>
            <p className="font-medium whitespace-pre-wrap"><span className="mr-2 text-xs text-accent">{r.answer || r.attachments ? 'You' : item.label}</span>{r.answer}</p>
            {r.attachments?.map((file, i) => <p className="flex items-center gap-2 text-xs text-muted" key={i}>
              <Icon name="paperclip" size={14} />{file.name} · {Math.ceil(file.bytes / 1024)} KiB
            </p>)}
          </div>)}
        </section>
      ) : <Item key={item.id} item={item} terms={[]} target={false} />)}
      {turn.error && <p role="alert" className="mx-3 rounded-lg bg-error-soft px-3 py-2 text-sm text-error">{turn.error}</p>}
    </article>
  );
});

function ToolReview({ request }: { request: Extract<ChatRequest, { tool: 'ClaudeTool' | 'CodexTool' }> }) {
  const { command, ...options } = request.input;
  const provider = request.tool === 'ClaudeTool' ? 'Claude' : 'Codex';
  const bash = request.tool === 'ClaudeTool' && request.name === 'Bash' && typeof command === 'string';
  const args = bash ? options : request.input;
  const code = 'rounded-md border border-border bg-bg px-3 py-2 font-mono text-xs whitespace-pre-wrap';
  return <>
    <h3 className="bg-attention-soft px-4 py-3 font-semibold wrap-anywhere">
      {bash ? 'Allow Claude to run this command?' : `Allow ${provider} to use ${request.name}?`}
    </h3>
    <div className="space-y-2 px-4 py-3 wrap-anywhere">
      {request.reason && <p dir="auto">{request.reason}</p>}
      {request.environment && <p className="text-xs text-muted">Environment · <code>{request.environment}</code></p>}
      {bash && <pre dir="ltr" className={code}>{command}</pre>}
      {Object.keys(args).length > 0 && <pre dir="ltr" className={code}>{JSON.stringify(args, null, 2)}</pre>}
      <p className="text-xs text-muted">Project folder · <code dir="ltr">{request.cwd}</code></p>
      <p className="text-xs text-attention">This action can affect files outside the project or send data over the network.</p>
    </div>
  </>;
}

function Permission({ request, disabled, decide, label, drafts }: {
  label: string;
  drafts: Map<string, QuestionDraft>; request: ChatRequest; disabled: boolean; decide: (allow: boolean, answers?: ChatAnswer[], remember?: boolean) => void;
}) {
  if (request.tool === 'AskUserQuestion') {
    return <ChatQuestions id={request.id} questions={request.questions} drafts={drafts} disabled={disabled} decide={decide} />;
  }
  const scope = request.tool === 'Permissions' ? 'Allow for this turn' : 'Allow once';
  return (
    <section className="mb-3 max-h-[44vh] overflow-auto rounded-xl border border-attention/40 bg-panel text-[13px]"
      aria-label={request.tool === 'CodexTool' ? 'Codex tool approval' : request.tool === 'ClaudeTool' ? 'Claude tool approval' : request.tool === 'Command' ? 'Command approval' : request.tool === 'Permissions' ? 'Access approval' : 'File approval'}>
      {request.tool === 'ClaudeTool' || request.tool === 'CodexTool' ? (
        <ToolReview request={request} />
      ) : request.tool === 'Command' || request.tool === 'Permissions' ? (
        <>
          <h3 className="bg-attention-soft px-4 py-3 font-semibold">
            {request.tool === 'Command' ? 'Allow Codex to run this command?' : 'Allow Codex extra access for this turn?'}
          </h3>
          <div className="space-y-2 px-4 py-3 wrap-anywhere">
            {request.reason && <p dir="auto">{request.reason}</p>}
            {request.tool === 'Command' ? (
              <>
                <pre dir="ltr" className="rounded-md border border-border bg-bg px-3 py-2 font-mono text-xs whitespace-pre-wrap">{request.command}</pre>
                {request.network && <p>Network · <code>{request.network.protocol} · {request.network.host}</code></p>}
                <p className="text-xs text-attention">This command may run outside the sandbox and change files or use the network.</p>
              </>
            ) : (
              <>
                <ul className="divide-y divide-border rounded-md border border-border bg-bg px-3 text-xs">
                  {request.network && <li className="py-2 font-medium">Network access</li>}
                  {request.files.map((file, i) => <li key={i} className="flex gap-3 py-2">
                    <span className="w-10 shrink-0 font-medium capitalize">{file.access}</span>
                    <code dir="ltr" className="whitespace-pre-wrap">{file.path}</code>
                  </li>)}
                  {request.globScanMaxDepth != null && <li className="py-2">Maximum glob scan depth · {request.globScanMaxDepth}</li>}
                </ul>
                <p className="text-xs text-attention">Codex can use this access without asking again until this turn ends.</p>
              </>
            )}
            <p className="text-xs text-muted">Working folder · <code dir="ltr" className="whitespace-pre-wrap">{request.cwd}</code></p>
            {request.environment && <p className="text-xs text-muted">Environment · <code>{request.environment}</code></p>}
          </div>
        </>
      ) : request.tool === 'Patch' ? (
        <>
          <h3 className="bg-attention-soft px-4 py-3 font-semibold">Allow Codex to apply this patch? · {request.changes.length} {request.changes.length === 1 ? 'file' : 'files'}</h3>
          {request.changes.map((change, index) => (
            <details key={index} open={request.changes.length === 1} className="border-t border-border font-mono text-xs">
              <summary className="cursor-pointer break-all bg-raised px-4 py-2 hover:bg-hover">{change.kind} · {change.path}{change.moveTo && ' → ' + change.moveTo}</summary>
              <pre className="whitespace-pre-wrap break-all py-1">{change.diff.split('\n').map((line, i) => {
                const add = change.kind === 'add' || (change.kind === 'update' && line.startsWith('+'));
                const remove = change.kind === 'delete' || (change.kind === 'update' && line.startsWith('-'));
                return <span key={i} className={'block px-4 ' + (add ? 'bg-done-soft text-done' : remove ? 'bg-error-soft text-error' : 'text-muted')}>{line}</span>;
              })}</pre>
            </details>
          ))}
        </>
      ) : (
        <>
          <div className="border-b border-border bg-attention-soft px-4 py-3">
            <h3 className="font-semibold">{request.tool === 'Edit' ? `Allow ${label} to edit this file?` : 'Allow Claude to write this file?'}</h3>
            <p className="mt-1 break-all font-mono text-xs">{request.path}</p>
          </div>
          <div className="font-mono text-xs">
            {request.replaceAll && <div className="px-4 py-2 text-attention">Replace all matches</div>}
            {request.tool === 'Edit' && <pre className="whitespace-pre-wrap break-words bg-error-soft px-4 py-2 text-error">− {request.before}</pre>}
            <pre className="whitespace-pre-wrap break-words bg-done-soft px-4 py-2 text-done">+ {request.after}</pre>
          </div>
        </>
      )}
      <div className="sticky bottom-0 flex flex-wrap justify-end gap-2 border-t border-border bg-panel p-3">
        {request.projectRule && <button type="button" className={button + ' mr-auto'} disabled={disabled} onClick={() => {
          const warning = request.tool === 'Command' ? 'This exact command may run outside the sandbox, even if project scripts change.' :
            'Future edits to this file may change any of its contents.';
          if (window.confirm('Save this rule for ' + label + ' in this project?\n\n' + request.projectRule + '\n\n' + warning +
            ' You can revoke it under Project permissions.')) decide(true, undefined, true);
        }}>Always allow in project</button>}
        <button className={button} disabled={disabled} onClick={() => decide(false)}>Deny</button>
        <button className={primary} disabled={disabled} onClick={() => decide(true)}>{scope}</button>
      </div>
    </section>
  );
}

/** No provider process is started until the user sends from the composer. */
export function SessionChat({ id, useSummary }: { id: string; useSummary?: boolean }) {
  const session = useStore(s => s.sessions[id]);
  const [preview, setPreview] = useState<SessionChatPreview>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setError('');
    api.sessionChat(id).then(data => {
      if (live) setPreview(data);
    }, e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [id, attempt]);
  if (preview && session) return <ChatView id="" origin={{ session, preview, useSummary }} />;
  return <main className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-muted">
    {error || 'Opening session…'}
    {error && <button className="text-accent" onClick={() => setAttempt(n => n + 1)}>Try again</button>}
    <button className="text-accent" onClick={() => useStore.getState().showSidebar('sessions')}>Back to Sessions</button>
  </main>;
}

export function ChatView({ id, origin }: { id: string; origin?: SessionDraft }) {
  const { data, online, missing } = useConversation(id);
  const connected = useStore(s => s.connected);
  const [cwd, setCwd] = useState(origin?.preview.cwd ?? '');
  const [summarizing, setSummarizing] = useState(false);
  const [summary, setSummary] = useState(origin?.preview.prompt ?? '');
  const [preferSummary, setPreferSummary] = useState(origin?.useSummary ?? false);
  // Snapshot once so changing preferences in another window cannot redirect a draft.
  const [initial] = useState(() => {
    const { settings, chatAgents } = useStore.getState();
    const defaults = chatDefaults(settings, chatAgents);
    const source = chatAgents?.find(a => a === origin?.session.agentKind);
    return source ? { agent: source, model: source === 'claude-code' ? settings?.launchModel ?? '' : '' } : defaults;
  });
  const [choice, setChoice] = useState<ModelChoice>({ model: initial.model, effort: '', fast: false });
  const [selected, setSelected] = useState<ChatAgent>(initial.agent);
  const installed = useStore(s => s.chatAgents);
  const [picking, setPicking] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState<ChatCommand>();
  const draft = useAttachments(setError);
  const [dragging, setDragging] = useState(false);
  const [mode, setMode] = useState<{ turnId?: string; key: string; value: ChatPermission }>();
  const [tools, setTools] = useState<{ turnId?: string; key: string; value: ChatToolProfile }>();
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const input = useRef<HTMLTextAreaElement>(null);
  const [tab, setTab] = useState<ChatTab>();
  const [shell, setShell] = useState(false);
  const chat = data?.chat;
  const pending = data?.pending;
  const questionDrafts = useRef(new Map<string, QuestionDraft>());
  useEffect(() => { questionDrafts.current.clear(); }, [chat?.turnId]);
  const queued = data?.turns.at(-1)?.queued;
  const sidebarOpen = useStore(s => s.sidebarOpen);
  const closeSidebar = () => useStore.getState().setSidebarOpen(false);
  const locked = busy || picking || !!retry || draft.reading || summarizing;
  const legacyAntigravity = chat?.agent === 'antigravity';
  const agent: ChatAgent = chat?.agent === 'antigravity' ? 'claude-code' : chat?.agent ?? selected;
  const project = useProjectPermissions(chat?.cwd ?? cwd.trim(), agent);
  const override = mode && mode.turnId === chat?.turnId && mode.key === project.key ? mode.value : undefined;
  const permission = override ?? chat?.permission ?? (!id ? project.data?.mode : undefined) ?? (!id && agent === 'codex' ? 'supervised' : 'ask');
  const savedTools = agent === 'codex'
    ? (chat?.status === 'working' ? data?.turns.at(-1)?.codexProfile : chat?.codexProfile)
    : chat?.claudeProfile;
  const selectedTools = tools && tools.turnId === chat?.turnId && tools.key === project.key ? tools.value : savedTools;
  const toolProfile = permission === 'deny-edits' ? 'files' : selectedTools ?? 'files';
  const claudeProfile = agent === 'claude-code' ? toolProfile : undefined;
  const codexProfile = agent === 'codex' && toolProfile !== 'files' ? toolProfile : undefined;
  const label = chat ? chatAgentLabel(chat.agent) : agents[agent];
  const canFork = origin?.preview.canFork && agent === origin.session.agentKind;
  const fork = !!canFork && !preferSummary;
  const message = origin && !fork ? [summary.trim(), text.trim()].filter(Boolean).join('\n\n') : text;
  const available = (kind: ChatAgent) => installed?.includes(kind) ?? kind === 'claude-code';
  const models = useAgentModels(agent, !id);
  // Models load after the first render, so settle the effort and speed against the list when sending.
  const effort = chatEffort(effortChoices(agent, models, choice.model), choice.effort);
  const fast = choice.fast && !!models.find(m => m.value === choice.model)?.fast;
  const missingSession = chat?.status === 'error' && !chat.sessionId;
  const running = chat && ['working', 'approval', 'stopping'].includes(chat.status);
  const disabled = busy || (id ? !online : !connected);
  const canDirect = !!running && chat.status !== 'stopping' && !disabled && !locked && !!text.trim() && !draft.files.length;
  const steerable = agent === 'codex' && (!pending || (pending.tool === 'AskUserQuestion' && pending.blocking === false));
  const canSend = !!(id || override || project.data) && !legacyAntigravity && available(agent) && !missingSession && !disabled && !running && !locked && (!!message.trim() || !!draft.files.length) && message.length <= 64000 && !!(id || cwd.trim());
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [data, shell, tab]);

  async function pick() {
    setPicking(true);
    setError('');
    try {
      const choose = window.agentvanDesktop?.pickDirectory;
      const path = choose ? await choose(cwd || undefined) : (await api.pickDirectory(cwd || undefined)).path;
      if (path) setCwd(path);
    } catch { setError('Could not open the folder picker. Enter a project path.'); }
    finally { setPicking(false); }
  }

  async function command(cmd: ChatCommand) {
    const pane = useStore.getState().active;
    setBusy(true);
    setError('');
    try {
      const response = await api.chat(cmd);
      setRetry(undefined);
      if (cmd.action === 'decide') {
        questionDrafts.current.delete(cmd.requestId);
        if (cmd.grant === 'project') void project.update();
      } else if (cmd.action === 'queue' || cmd.action === 'steer') {
        setText('');
        input.current?.focus();
      } else if (cmd.action === 'create' || cmd.action === 'send') {
        pinned.current = true;
        setText('');
        draft.clear();
        setMode(undefined);
        setTools(undefined);
        const active = useStore.getState().active;
        if (cmd.action === 'create' && active === pane && active?.kind === 'chat' && !active.id && active.sourceId === origin?.session.id) open(response.id);
        else input.current?.focus();
      }
    } catch (e) {
      if (!(e instanceof ApiError) && (cmd.action === 'create' || cmd.action === 'send')) {
        setRetry(cmd);
        setError('Delivery is uncertain. Retry with the same message ID to avoid sending twice.');
      } else {
        setRetry(undefined);
        setError(e instanceof Error ? e.message : 'Request failed.');
      }
    } finally { setBusy(false); }
  }

  function direct(action: 'queue' | 'steer') {
    if (chat && canDirect) void command({ action, id, turnId: chat.turnId, messageId: crypto.randomUUID(), text });
  }
  function submit() {
    if (canDirect) return direct('queue');
    if (!canSend) return;
    if (permission === 'full' && !window.confirm('Allow Codex full access for this turn? It can run commands, change files outside the project and use the network without prompts.')) return;
    if (claudeProfile === 'full' && chat?.claudeProfile !== 'full' &&
        !window.confirm('Enable Full tools for this chat? Configured MCP servers can start processes and connect to services when Claude starts. Use only in trusted projects.')) return;
    if (codexProfile === 'full' && chat?.codexProfile !== 'full' &&
        !window.confirm('Enable Full tools for this Codex chat? Plugins, apps and MCP servers can start processes or access signed-in services. Some tools may run without prompts under their configured policies. Use only in trusted projects.')) return;
    const prompt = { confirmFull: permission === 'full', turnId: crypto.randomUUID(), text: message, attachments: draft.payload, permission, claudeProfile, codexProfile };
    const source = origin && { id: origin.session.id, revision: origin.preview.revision,
      mode: fork ? 'fork' as const : 'summary' as const };
    void command(chat ? { action: 'send', id, previous: chat.turnId, ...prompt } :
      { action: 'create', agent, cwd: cwd.trim(), projectId: project.data?.projectId, model: choice.model,
        effort: effort || undefined, fast: fast || undefined, source, ...prompt });
  }

  return (
    <div className="@container/workspace relative flex min-w-0 flex-1">
      <main className="@container/chat flex min-w-0 flex-1 flex-col overflow-auto bg-panel">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
          <Icon name="chat" size={16} className="shrink-0 text-muted" />
          <h1 className="truncate text-sm font-semibold" title={chat?.title}>{origin ? sessionTitle(origin.session) : chat?.title ?? label}</h1>
          {origin && <div className="ml-auto"><OriginalSession id={origin.session.id} /></div>}
          {!id && !origin && <button className="ml-auto flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium hover:bg-raised"
            title={draft.files.length ? 'Remove attachments to open a terminal' : 'Review terminal settings before starting'}
            disabled={locked || !!draft.files.length} onClick={() => useStore.getState().openLauncher({ agent, cwd: cwd || undefined, prompt: text })}>
            <Icon name="terminal" size={15} /> Open in terminal
          </button>}
          {id && <div className="ml-auto flex shrink-0 items-center gap-1 text-xs font-medium">
            {chat?.source && <OriginalSession id={chat.source.id} />}
            {chat?.from && <button aria-label="Original chat" title="Original chat" onClick={() => open(chat.from!.id)}
              className="rounded-md p-2 hover:bg-hover"><Icon name="switch" size={15} /></button>}
            {chat && <>
              <button aria-label="Shell" title="Shell" aria-pressed={shell} onClick={() => setShell(!shell)}
                className="rounded-md p-2 hover:bg-hover aria-pressed:bg-hover aria-pressed:text-accent"><Icon name="terminal" size={15} /></button>
              <button aria-label="Changes" title="Changes, context and handoff" aria-expanded={!!tab}
                onClick={() => setTab(tab ? undefined : 'Changes')}
                className="flex items-center gap-1.5 rounded-md p-2 hover:bg-hover aria-expanded:bg-hover aria-expanded:text-accent">
                <Icon name="panel-right" size={15} /><span className="hidden @min-[410px]/chat:inline">Changes</span>
              </button>
            </>}
            <button aria-label="New chat" title="New chat" onClick={() => open('')} className="flex items-center gap-1 rounded-lg p-2 hover:bg-raised">
              <Icon name="plus" size={14} /><span className="hidden @min-[510px]/chat:inline">New chat</span>
            </button>
          </div>}
        </header>
        {id || origin ? (
          <div ref={scroller} onScroll={e => {
            const el = e.currentTarget;
            pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 56;
          }} className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto max-w-3xl space-y-6 px-5 py-6">
              {origin && <EarlierMessages messages={origin.preview.messages} />}
              {data?.turns.map(turn => <Turn key={turn.id} turn={turn} />)}
              {id && <div role="status" className="flex items-center gap-2 px-3 text-xs text-muted">
                {running && <span className="size-2 animate-pulse rounded-full bg-accent" />}
                {missing ? 'Chat unavailable. Start a new chat.' : !online ? 'Connecting…' : chat && labels[chat.status]}
              </div>}
            </div>
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-end px-5 pb-5 pt-8">
            <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-accent"><AgentLogo agent={agent} size={22} /> {label}</div>
            <h2 className="text-2xl font-semibold tracking-tight">What are we working on?</h2>
            <p className="mt-2 text-[13px] text-muted">{['auto', 'full', 'accept-edits'].includes(permission) ? 'Choose a trusted project and review the permission mode below.' :
              permission === 'supervised' ? 'Codex can inspect this project. Review patches, commands that need extra permissions and access requests here.' :
              permission === 'deny-edits' ? `Choose a project. ${label} can read files but cannot edit them.` :
              `Choose a project. ${label} can read its files and will ask before editing.`}</p>
            <div className="mt-5">
              <ProjectDirectory label="Project folder" cwd={cwd} change={path => { setError(''); setCwd(path); }}
                browse={pick} picking={picking} disabled={locked} />
            </div>
          </div>
        )}
        <div className={'mx-auto w-full max-w-3xl px-5 pb-5 ' + (id || origin ? 'pt-2' : 'flex-1')}>
          {origin && <SourceEditor origin={origin} fork={fork} target={label} disabled={locked} onBusy={setSummarizing}
            toggle={canFork ? () => setPreferSummary(!preferSummary) : undefined} text={summary} change={setSummary} />}
          {message.length > 64000 && <p role="alert" className="mb-2 text-xs text-error">Shorten the summary or message to 64,000 characters combined.</p>}
          {chat?.source?.mode === 'fork' && chat.status === 'error' && <button className={button + ' mb-2'}
            onClick={() => useStore.getState().activate({ kind: 'chat', id: '', sourceId: chat.source!.id, useSummary: true })}>
            Start from the original session summary
          </button>}
          {connected && !installed && <p className="mb-2 text-xs text-attention">Restart AgentVan to enable the new agent selector.</p>}
          {!available(agent) && <p role="alert" className="mb-2 text-xs text-error">Install {label} and restart AgentVan to use this agent.</p>}
          {legacyAntigravity && <p role="status" className="mb-2 text-xs text-attention">Antigravity chats are no longer available here. Continue in an Antigravity terminal session.</p>}
          {missingSession && <button className={button + ' mb-2'} onClick={() => open('')}>Start a new chat</button>}
          {pending && chat && <>
            <p role="status" className="mb-2 px-1 text-xs text-muted">
              {pending.tool === 'AskUserQuestion' ? pending.blocking === false ? 'Question · Work can continue' : 'Waiting for your answer' : 'Waiting for approval'}
              {(data.pendingCount ?? 0) > 1 && ' · ' + data.pendingCount + ' pending'}
            </p>
            {sidebarOpen && <div className="mb-3 hidden justify-end max-[700px]:flex">
              <button className={button} onClick={closeSidebar}>Close sidebar to review</button>
            </div>}
            <div className={sidebarOpen ? 'max-[700px]:hidden' : undefined}>
              <Permission drafts={questionDrafts.current} label={label} key={pending.id} request={pending} disabled={disabled}
                decide={(allow, answers, remember) => void command({ action: 'decide', id, turnId: chat.turnId, requestId: pending.id, allow, answers,
                  grant: !allow ? undefined : remember ? 'project' : pending.tool === 'Permissions' ? 'turn' :
                    pending.tool === 'Command' || pending.tool === 'ClaudeTool' || pending.tool === 'CodexTool' ? 'once' : undefined })} />
            </div>
          </>}
          {chat && !!queued?.length && <section aria-label="Message queue" className="mb-2 max-h-28 overflow-auto rounded-lg border border-border bg-bg text-xs">
            {queued.map(m => <div className="flex items-center gap-2 px-3 py-2" key={m.id}>
              <span className="text-accent">{running ? 'Queued' : 'Unsent'}</span>
              <span className="min-w-0 flex-1 truncate" title={m.text}>{m.text}</span>
              {running ? <button className="text-muted hover:text-text" disabled={disabled || chat.status === 'stopping'}
                onClick={() => void command({ action: 'dequeue', id, turnId: chat.turnId, messageId: m.id })}>Remove</button>
                : <button className="text-accent" disabled={disabled || locked} onClick={() => setText(old => [old, m.text].filter(Boolean).join('\n'))}>Add to draft</button>}
            </div>)}
          </section>}
          {error && <div role="alert" className="mb-2 text-xs text-error">{error}
            {retry && <button disabled={disabled} className={button} onClick={() => void command(retry)}>Retry</button>}
          </div>}
          <div className={'relative rounded-2xl border bg-bg p-3 shadow-sm focus-within:border-accent/70 ' + (dragging ? 'border-accent' : 'border-border')}
            onDragOver={e => {
              if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(!locked); }
            }}
            onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
            onDrop={e => {
              e.preventDefault();
              setDragging(false);
              if (!locked) void draft.add(e.dataTransfer.files);
            }}>
            {dragging && <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center rounded-2xl bg-panel/95 text-sm text-accent">Drop files to attach</div>}
            <DraftFiles draft={draft} disabled={locked} />
            <textarea ref={input} rows={3} maxLength={64000} aria-label={'Message ' + (agent === 'claude-code' ? 'Claude' : label)} placeholder={running ? 'Queue a follow-up with Enter…' : 'Ask ' + label + ' to explain or change something…'}
              className="focus-visible:outline-none! max-h-52 min-h-16 w-full resize-y bg-transparent px-1 text-sm leading-6 outline-none placeholder:text-faint"
              onPaste={e => {
                if (!e.clipboardData.files.length) return;
                e.preventDefault();
                if (!locked) void draft.add(e.clipboardData.files);
              }}
              value={text} readOnly={busy || !!retry} onChange={e => setText(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (!e.repeat) submit();
                }
              }} />
            <div className="flex items-center gap-1.5">
              <AttachButton draft={draft} disabled={locked} />
              {!id ? <ModelPicker agent={agent} models={models} value={{ ...choice, effort, fast }} change={setChoice} disabled={locked}
                available={available} missing={kind => kind === 'codex' && !installed ? '(restart required)' : '(not installed)'}
                selectAgent={kind => {
                  setSelected(kind);
                  setTools(undefined);
                  if (mode && ['supervised', 'auto', 'full'].includes(mode.value) && kind !== 'codex') setMode(undefined);
                  setChoice({ model: '', effort: '', fast: false });
                  setError('');
                }}
                openGemini={origin ? undefined : !draft.files.length && (() => useStore.getState().openLauncher({ agent: 'gemini', cwd: cwd || undefined, prompt: text,
                  note: 'Gemini Chat is awaiting live verification. Continue in an interactive terminal.' }))} />
              : <span className="truncate px-1 text-xs text-muted" title={chat?.cwd}>
                {[label, models.find(m => m.value === chat?.model)?.label ?? (chat?.model || 'Default'),
                  chat?.effort && effortLabel(chat.effort), chat?.fast && 'Fast'].filter(Boolean).join(' · ')}
              </span>}
              <div className="ml-auto flex shrink-0 items-center gap-2">
                {running && !!text.trim() && <>
                  {steerable && <button className={button} title="Send to the current Codex turn" disabled={!canDirect} onClick={() => direct('steer')}>Steer</button>}
                  <button className={primary} title="Send when the current turn finishes" disabled={!canDirect} onClick={() => direct('queue')}>Queue</button>
                </>}
                {running ? <button className={button} disabled={disabled || chat.status === 'stopping'} onClick={() => void command({ action: 'stop', id, turnId: chat.turnId })}>Stop</button> :
                  <button disabled={!canSend} onClick={submit} className={primary}>{chat?.status === 'error' ? 'Resume & send' : 'Send'} <span aria-hidden>↑</span></button>}
              </div>
            </div>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1">
            <CheckoutPicker cwd={chat?.cwd ?? cwd.trim()} change={id || origin ? undefined : setCwd} browse={() => void pick()} disabled={locked} />
            <div className="ml-auto flex shrink-0 items-center">
              {!legacyAntigravity && <ChatTools codex={agent === 'codex'} value={toolProfile} readOnly={permission === 'deny-edits'}
                change={value => setTools({ turnId: chat?.turnId, key: project.key, value })}
                disabled={locked || !!running || (!!id && !online)} />}
              <PermissionPicker codex={agent === 'codex'} value={permission} change={value => setMode({ turnId: chat?.turnId, value, key: project.key })}
                disabled={locked || !!running || (!!id && !online)} />
              <ProjectPermissions key={project.key} project={project} disabled={locked || (!!id && !online)} />
            </div>
          </div>
          {!id && project.error && !override && <p role="alert" className="px-2 text-xs text-error">{project.error}
            <button className="ml-2 underline" onClick={() => void project.update()}>Retry</button></p>}
          {!id && project.data?.mode && !override && <p className="px-2 text-xs text-muted">Using the project default for {label}</p>}
          {chat && !running && codexAgentsEnabled(codexProfile) && !codexAgentsEnabled(chat.codexProfile) &&
            <p className="mt-1 px-2 text-xs text-attention">Enabling subagents starts a new Codex thread in this chat. It receives excerpts from the first and last five turns. Reattach any files you still need.</p>}
          {fork && codexAgentsEnabled(codexProfile) && <p className="mt-1 px-2 text-xs text-attention">
            A full-history copy keeps the original thread’s subagent restrictions. Choose Use summary instead to start with subagents enabled.
          </p>}
          {codexProfile && <p className="mt-1 px-2 text-xs text-muted">
            Live web search{codexProfile !== 'core' && ' and subagents'}{codexProfile === 'full' && ' · Browser, apps, plugins and MCP use your Codex configuration.'}
          </p>}
          {claudeProfile && claudeProfile !== 'files' && <p className="mt-1 px-2 text-xs text-muted">
            Shell and web{claudeProfile !== 'core' && ', subagents and Chrome'}{claudeProfile === 'full' && ', configured MCP servers'} · Review tool requests here.
          </p>}
          {permission === 'full' && <p className="mt-1 px-2 text-xs text-attention">Full access · Commands, files and network without sandbox restrictions for this turn only.</p>}
          {permission === 'auto' && <p className="mt-1 px-2 text-xs text-muted">Codex reviews requests automatically. It may approve commands and access without asking you.</p>}
          {permission === 'accept-edits' && <p className="mt-1 px-2 text-xs text-muted">Project file edits are applied automatically. Other requests still need review.</p>}
          {running && !!draft.files.length && <p className="mt-1 px-2 text-xs text-muted">Send attachments after this turn finishes.</p>}
          {!!draft.files.length && <p className="mt-1 px-2 text-[11px] text-muted">File contents will be sent to {label} with your message.</p>}
          {!id && agent !== 'claude-code' && !models.length && <p className="mt-1 px-2 text-[11px] text-faint">
            Using the CLI default until models are available.
          </p>}
        </div>
        {shell && chat && <ChatShell cwd={chat.cwd} hide={() => setShell(false)} />}
      </main>
      {chat && <ChatPanel chat={chat} tab={tab} setTab={setTab} disabled={disabled} />}
    </div>
  );
}
