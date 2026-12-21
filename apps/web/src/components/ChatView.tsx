import { type SessionChatPreview, type ChatAgent, type ChatCommand, type ChatPermission, type ChatFrame, type ChatRequest, type ChatSummary, type ChatTurn, type ProjectDTO } from '@agentvan/shared';
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError, wsUrl } from '../api.ts';
import { activityLabel, groupActivity } from '../chatActivity.ts';
import { chatDefaults } from '../newSession.ts';
import { agents, useChatModels } from '../chatModels.ts';
import { EarlierMessages, OriginalSession, SourceEditor, type SessionDraft } from './SessionChat.tsx';
import { projectLabels, relativeTime, sessionTitle } from '../format.ts';
import { useStore } from '../store.ts';
import { AttachButton, CheckoutPicker, DraftFiles, PermissionPicker, useAttachments } from './ChatComposer.tsx';
import { ChatPanel, ChatShell, type ChatTab } from './ChatWorkspace.tsx';
import { Icon } from './Icon.tsx';
import { Item } from './TranscriptView.tsx';


const labels = { working: 'Working', approval: 'Needs you', stopping: 'Stopping', stopped: 'Stopped', error: 'Interrupted', ready: 'Ready' };
const button = 'rounded-lg border border-border bg-panel px-3 py-2 text-xs font-medium hover:bg-raised disabled:opacity-50';
const primary = 'rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-accent-text hover:opacity-90 disabled:opacity-50';
const open = (id: string) => useStore.getState().activate({ kind: 'chat', id });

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
              <span className="block truncate text-xs text-attention">{agents[c.agent ?? 'claude-code']} · {c.cwd.split('/').pop()}</span>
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
                <span className={c.status === 'error' ? 'text-error' : c.status === 'working' ? 'text-accent' : ''}>{agents[c.agent ?? 'claude-code']} · {labels[c.status]}</span>
                {relativeTime(c.updatedAt)}
              </span>
            </button>
          ))}
        </section>
      ))}
    </div>
  );
}

interface Conversation { chat: ChatSummary; turns: ChatTurn[]; pending?: ChatRequest }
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
          return { chat: frame.chat, turns, pending: frame.pending };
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
            {item.name} <span className="ml-2 font-mono font-normal text-faint">{item.summary.split('/').pop()}</span>
          </summary>
          <pre className="overflow-x-auto whitespace-pre-wrap break-all border-t border-border p-3">{item.summary || item.name}</pre>
        </details>
      ) : <Item key={item.id} item={item} terms={[]} target={false} />)}
      {turn.error && <p role="alert" className="mx-3 rounded-lg bg-error-soft px-3 py-2 text-sm text-error">{turn.error}</p>}
    </article>
  );
});

function Permission({ request, disabled, decide, label }: {
  label: string;
  request: ChatRequest; disabled: boolean; decide: (allow: boolean, answer?: string) => void;
}) {
  if (request.tool === 'AskUserQuestion') {
    const { text, options } = request.question;
    return (
      <section aria-label="Agent question" className="mb-3 max-h-[44vh] overflow-y-auto rounded-xl border border-border bg-panel text-[13px]">
        <div className="flex items-start gap-3 border-b border-border bg-attention-soft px-4 py-3">
          <h3 className="min-w-0 flex-1 font-semibold wrap-anywhere">{text}</h3>
          <button className="shrink-0 rounded px-1 text-xs font-medium text-muted hover:text-text hover:underline disabled:opacity-50"
            disabled={disabled} onClick={() => decide(false)}>Skip</button>
        </div>
        <div className="divide-y divide-border">
          {options.map(option => (
            <button key={option} disabled={disabled} onClick={() => decide(true, option)}
              className="flex w-full items-center gap-3 px-4 py-2.5 text-left font-medium hover:bg-hover hover:text-accent focus-visible:bg-hover focus-visible:-outline-offset-2 disabled:opacity-50">
              <span className="min-w-0 flex-1 wrap-anywhere">{option}</span>
              <Icon name="chevron" size={14} className="shrink-0 text-faint" />
            </button>
          ))}
        </div>
      </section>
    );
  }
  return (
    <section className="mb-3 max-h-[44vh] overflow-auto rounded-xl border border-attention/40 bg-panel text-[13px]" aria-label="File approval">
      {request.tool === 'Patch' ? (
        <>
          <h3 className="bg-attention-soft px-4 py-3 font-semibold">Allow Codex to apply this patch?</h3>
          {request.changes.map((change, index) => (
            <div key={index} className="border-t border-border font-mono text-xs">
              <p className="break-all bg-raised px-4 py-2">{change.kind} · {change.path}{change.moveTo && ' → ' + change.moveTo}</p>
              <pre className="whitespace-pre-wrap break-all py-1">{change.diff.split('\n').map((line, i) => {
                const add = change.kind === 'add' || (change.kind === 'update' && line.startsWith('+'));
                const remove = change.kind === 'delete' || (change.kind === 'update' && line.startsWith('-'));
                return <span key={i} className={'block px-4 ' + (add ? 'bg-done-soft text-done' : remove ? 'bg-error-soft text-error' : 'text-muted')}>{line}</span>;
              })}</pre>
            </div>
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
        <button className={button} disabled={disabled} onClick={() => decide(false)}>Deny</button>
        <button className={primary} disabled={disabled} onClick={() => decide(true)}>Allow once</button>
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
  const [model, setModel] = useState(initial.model);
  const [selected, setSelected] = useState<ChatAgent>(initial.agent);
  const installed = useStore(s => s.chatAgents);
  const [projects, setProjects] = useState<ProjectDTO[]>([]);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState<ChatCommand>();
  const draft = useAttachments(setError);
  const [dragging, setDragging] = useState(false);
  const [mode, setMode] = useState<{ turnId?: string; value: ChatPermission }>();
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const input = useRef<HTMLTextAreaElement>(null);
  const [tab, setTab] = useState<ChatTab>();
  const [shell, setShell] = useState(false);
  const chat = data?.chat;
  const pending = data?.pending;
  const permission = mode && mode.turnId === chat?.turnId ? mode.value : chat?.permission ?? 'ask';
  const locked = busy || !!retry || draft.reading || summarizing;
  const agent = chat?.agent ?? selected;
  const label = agents[agent];
  const canFork = origin?.preview.canFork && agent === origin.session.agentKind;
  const fork = !!canFork && !preferSummary;
  const message = origin && !fork ? [summary.trim(), text.trim()].filter(Boolean).join('\n\n') : text;
  const available = (kind: ChatAgent) => installed?.includes(kind) ?? kind === 'claude-code';
  const models = useChatModels(agent, !id);
  const missingSession = chat?.status === 'error' && !chat.sessionId;
  const running = chat && ['working', 'approval', 'stopping'].includes(chat.status);
  const disabled = busy || (id ? !online : !connected);
  const canSend = available(agent) && !missingSession && !disabled && !running && !locked && (!!message.trim() || !!draft.files.length) && message.length <= 64000 && !!(id || cwd.trim());
  useEffect(() => {
    if (!id && !origin) void api.projects().then(setProjects, () => {});
  }, [id, origin]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [data, shell, tab]);

  async function pick() {
    try {
      const choose = window.agentvanDesktop?.pickDirectory;
      const path = choose ? await choose(cwd || undefined) : (await api.pickDirectory(cwd || undefined)).path;
      if (path) setCwd(path);
    } catch { setError('Could not open the folder picker. Enter a project path.'); }
  }

  async function command(cmd: ChatCommand) {
    setBusy(true);
    setError('');
    try {
      const response = await api.chat(cmd);
      setRetry(undefined);
      if (cmd.action === 'create' || cmd.action === 'send') {
        pinned.current = true;
        setText('');
        draft.clear();
        setMode(undefined);
        const active = useStore.getState().active;
        if (cmd.action === 'create' && active?.kind === 'chat' && !active.id && active.sourceId === origin?.session.id) open(response.id);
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

  function submit() {
    if (!canSend) return;
    const prompt = { turnId: crypto.randomUUID(), text: message, attachments: draft.payload, permission };
    const source = origin && { id: origin.session.id, revision: origin.preview.revision,
      mode: fork ? 'fork' as const : 'summary' as const };
    void command(chat ? { action: 'send', id, previous: chat.turnId, ...prompt } :
      { action: 'create', agent, cwd: cwd.trim(), model, source, ...prompt });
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
            <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-accent"><Icon name="sessions" size={21} /> {label}</div>
            <h2 className="text-2xl font-semibold tracking-tight">What are we working on?</h2>
            <p className="mt-2 text-[13px] text-muted">{agent === 'antigravity' ? 'Choose a trusted project. Antigravity uses its CLI sandbox and local permissions.' :
              permission === 'deny-edits' ? `Choose a project. ${label} can read files but cannot edit them.` :
              `Choose a project. ${label} can read its files and will ask before editing.`}</p>
            <div className="mt-5 flex gap-2">
              <input aria-label="Project folder" list="chat-projects" placeholder="Enter a project path or select a recent folder"
                className="min-w-0 flex-1 rounded-lg border border-border bg-bg px-3 py-2 text-[13px] focus:border-accent focus:outline-none"
                disabled={locked} value={cwd} onChange={e => setCwd(e.target.value)} />
              <datalist id="chat-projects">{projects.map(p => <option key={p.path} value={p.path} />)}</datalist>
              <button disabled={locked} onClick={() => void pick()} className={button + ' flex items-center gap-2'}><Icon name="folder" size={15} /> Browse</button>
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
          {missingSession && <button className={button + ' mb-2'} onClick={() => open('')}>Start a new chat</button>}
          {pending && chat && <Permission label={label} key={pending.id} request={pending} disabled={disabled}
            decide={(allow, answer) => void command({ action: 'decide', id, turnId: chat.turnId, requestId: pending.id, allow, answer })} />}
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
            <textarea ref={input} rows={3} maxLength={64000} aria-label={'Message ' + (agent === 'claude-code' ? 'Claude' : label)} placeholder={running ? 'Draft a follow-up…' : 'Ask ' + label + ' to explain or change something…'}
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
              {!id ? <>
                <select disabled={locked} aria-label="Agent" className="min-w-0 max-w-[35%] rounded-lg border border-border bg-panel px-2 py-1.5 text-xs"
                  value={agent} onChange={e => {
                    if (e.target.value === 'gemini') {
                      useStore.getState().openLauncher({ agent: 'gemini', cwd: cwd || undefined, prompt: text,
                        note: 'Gemini Chat is awaiting live verification. Continue in an interactive terminal.' });
                      return;
                    }
                    setSelected(e.target.value as ChatAgent);
                    setModel('');
                    setError('');
                  }}>
                  <option value="claude-code" disabled={!available('claude-code')}>Claude Code{!available('claude-code') && ' (not installed)'}</option>
                  <option value="codex" disabled={!available('codex')}>Codex{!available('codex') && (installed ? ' (not installed)' : ' (restart required)')}</option>
                  <option value="antigravity" disabled={!available('antigravity')}>Antigravity{!available('antigravity') && ' (unavailable)'}</option>
                  {!origin && <option value="gemini" disabled={!!draft.files.length}>Gemini · Open terminal…</option>}
                </select>
                <select disabled={locked} aria-label="Model" className="min-w-0 max-w-[36%] rounded-lg border border-border bg-panel px-2 py-1.5 text-xs" value={model} onChange={e => setModel(e.target.value)}>
                  <option value="">Default model</option>
                  {models.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
                </select>
              </> : <span className="truncate px-1 text-xs text-muted" title={chat?.cwd}>
                {label} · {models.find(m => m.value === chat?.model)?.label ?? (chat?.model || 'Default')}
              </span>}
              <div className="ml-auto flex shrink-0 items-center gap-3">
                {running ? <button className={button} disabled={disabled || chat.status === 'stopping'} onClick={() => void command({ action: 'stop', id, turnId: chat.turnId })}>Stop</button> :
                  <button disabled={!canSend} onClick={submit} className={primary}>{chat?.status === 'error' ? 'Resume & send' : 'Send'} <span aria-hidden>↑</span></button>}
              </div>
            </div>
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-1">
            <CheckoutPicker cwd={chat?.cwd ?? cwd.trim()} change={id || origin ? undefined : setCwd} browse={() => void pick()} disabled={locked} />
            <PermissionPicker value={permission} change={value => setMode({ turnId: chat?.turnId, value })}
              google={agent === 'antigravity'} disabled={locked || !!running || (!!id && !online)} />
          </div>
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
