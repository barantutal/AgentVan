import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { phoneChatText, type PhoneChat, type PhoneChatOptions, type PhoneChatPage, type PhoneChatRequest, type ReplyImageRef } from '@agentvan/shared';
import { AnswerQuestions } from '../../phone/Continue.tsx';
import { chatAgentLabel } from '../chatModels.ts';
import { mergeChatPage, messageKeys } from '../chatTools.ts';
import { machineCall, machineLabel, problem, type Machine } from '../machines.ts';
import { Markdown } from './Markdown.tsx';
import { ReplyImagesContext, ReplyImagesProvider, type ReplyImageAdapter } from './ReplyImageCard.tsx';
import { Icon } from './Icon.tsx';

const primary = 'rounded-lg bg-accent px-3 py-2 text-sm font-medium text-accent-text hover:opacity-90 disabled:opacity-40';
const secondary = 'rounded-lg border border-border bg-panel px-3 py-2 text-sm hover:bg-raised disabled:opacity-50';
const field = 'min-w-0 rounded-lg border border-border bg-panel px-3 py-2 text-sm focus:border-accent';
const uncertain = ' Check the chat before retrying.';
const noDirectImageUrl = () => '';

function Review({ request, disabled, act }: {
  request: PhoneChatRequest; disabled: boolean; act: (payload: object) => void;
}) {
  const decide = (allow: boolean, answers?: unknown[]) => act({ action: 'decide', requestId: request.id, allow, answers });
  return <section className="space-y-3 rounded-xl border border-attention/40 bg-panel p-4">
    {request.tool === 'AskUserQuestion' ? <div className="machine-questions">
      <AnswerQuestions questions={request.questions} disabled={disabled}
        send={answers => decide(true, answers.map((value, i) => ({ id: request.questions[i]!.id, value })))} />
      <button className="mt-2 text-muted" disabled={disabled} onClick={() => decide(false)}>Skip</button>
    </div> : <>
      <h3 className="font-semibold">Review {request.tool.toLowerCase()}</h3>
      {request.tool === 'Patch' ? request.changes.map((change, i) => <div key={i}>
        <p className="break-all">{change.kind} · {change.path}{change.moveTo && ' → ' + change.moveTo}</p>
        <pre className="overflow-auto bg-raised p-3 text-xs" dir="ltr">{change.diff}</pre>
      </div>) : <>
        <p className="break-all">{request.path}{request.replaceAll && ' · Replace all matches'}</p>
        {request.tool === 'Edit' && <><strong>Before</strong>
          <pre className="overflow-auto bg-raised p-3 text-xs" dir="ltr">{request.before}</pre></>}
        <strong>After</strong>
        <pre className="overflow-auto bg-raised p-3 text-xs" dir="ltr">{request.after}</pre>
      </>}
      <div className="flex justify-end gap-2">
        <button disabled={disabled} className={secondary} onClick={() => decide(false)}>Deny</button>
        <button disabled={disabled} className={primary} onClick={() => decide(true)}>Allow once</button>
      </div>
    </>}
  </section>;
}

function base64ToBlobUrl(mime: string, base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

function RemoteAssistantMessage({ text, itemId, images }: { text: string; itemId?: string; images?: ReplyImageRef[] }) {
  const replyImages = useContext(ReplyImagesContext);
  return (
    <Markdown
      text={text}
      replyImages={
        replyImages && images?.length
          ? { itemId: itemId ?? 'remote', refs: images, loading: false, adapter: replyImages }
          : undefined
      }
    />
  );
}

export function RemoteChat({ machine, chat, refresh, drafts, handoff }: {
  handoff?: () => void;
  machine: Machine; chat: PhoneChat; refresh: () => void; drafts: Map<string, string>;
}) {
  const id = machine.id;
  const key = [id, chat.grant, chat.id].join('/');
  const [draft, setDraft] = useState(drafts.get(key) ?? '');
  const [page, setPage] = useState<PhoneChatPage>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [older, setOlder] = useState(false);
  const [revision, reload] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const offset = useRef<number | null>(null);
  const current = page && page.turnId === chat.turnId;
  const disabled = busy || !current;

  function edit(value: string) {
    setDraft(value);
    if (value) drafts.set(key, value);
    else drafts.delete(key);
  }

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const next = await machineCall<PhoneChatPage>({ op: 'history', id, chat: chat.id });
        if (!live) return;
        setPage(old => mergeChatPage(old, next));
        if (next.turnId !== chat.turnId) refresh();
        if (chat.status === 'working' || chat.status === 'approval' || chat.status === 'stopping')
          timer = setTimeout(read, 2500);
      } catch (err) {
        if (!live) return;
        setPage(undefined);
        setError(problem(err));
        refresh();
      }
    }
    void read();
    return () => { live = false; clearTimeout(timer); };
  }, [id, chat.id, chat.turnId, chat.status, chat.action, revision]);

  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    if (offset.current !== null) {
      el.scrollTop = el.scrollHeight - offset.current;
      offset.current = null;
    } else if (follow.current) el.scrollTop = el.scrollHeight;
  }, [page]);

  async function history() {
    if (!page?.before) return;
    setOlder(true);
    try {
      const data = await machineCall<PhoneChatPage>({ op: 'history', id, chat: chat.id, before: page.before });
      const el = scroll.current;
      if (el) offset.current = el.scrollHeight - el.scrollTop;
      setPage(old => old && old.before === page.before ?
        { ...old, before: data.before, messages: [...data.messages, ...old.messages] } : old);
    } catch (err) { setError(problem(err)); }
    finally { setOlder(false); }
  }

  async function act(payload: object, clear = false) {
    if (disabled) return;
    setBusy(true);
    setError('');
    try {
      await machineCall({ op: 'act', id, chat: chat.id, body: { ...payload, turnId: chat.turnId, grant: chat.grant } });
      if (clear && drafts.get(key) === draft) edit('');
      follow.current = true;
    } catch (err) {
      setError(problem(err) + uncertain);
    } finally {
      setBusy(false);
      refresh();
      reload(v => v + 1);
    }
  }

  const text = phoneChatText(draft);
  const send = (action: string) => {
    if (!text || disabled) return;
    if (action === 'send-safe' && !window.confirm('Continue with restricted tools and ask before edits on ' + machineLabel(machine.origin) + '?')) return;
    void act({ action, text, ...(['queue', 'steer'].includes(action) ? { messageId: crypto.randomUUID() } : {}) }, true);
  };
  const canType = chat.action === 'send' || chat.action === 'send-safe' ||
    (chat.action === 'stop' && (chat.canQueue || chat.canSteer));
  const keys = messageKeys(page?.messages ?? []);

  const loadRemoteImageSrc = useCallback(async (imageId: string, variant: 'thumb' | 'original') => {
    const res = await machineCall<{ mime: string; data: string }>({
      op: 'chatImage',
      id,
      chat: chat.id,
      imageId,
      variant,
    });
    return base64ToBlobUrl(res.mime, res.data);
  }, [id, chat.id]);

  const downloadRemoteImage = useCallback(async (ref: ReplyImageRef) => {
    try {
      const url = await loadRemoteImageSrc(ref.id, 'original');
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = ref.filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (err) {
      setError(problem(err));
      throw err;
    }
  }, [loadRemoteImageSrc]);

  const remoteImageAdapter = useMemo<ReplyImageAdapter>(() => {
    const byItem: Record<string, ReplyImageRef[]> = {};
    for (const m of page?.messages ?? []) {
      if (m.itemId && m.images?.length) byItem[m.itemId] = m.images;
    }
    return {
      byItem,
      loading: false,
      imageUrl: noDirectImageUrl,
      loadImageSrc: loadRemoteImageSrc,
      downloadImage: downloadRemoteImage,
    };
  }, [page?.messages, loadRemoteImageSrc, downloadRemoteImage]);

  return <ReplyImagesProvider adapter={remoteImageAdapter}><div className="flex h-full min-h-0 flex-col">
    <header className="border-b border-border px-6 py-4">
      {handoff && <button className="float-right ml-3 text-xs text-accent hover:underline disabled:opacity-50"
        disabled={disabled} onClick={handoff}>Continue on another machine</button>}
      <div className="truncate text-xs font-medium text-accent">{machineLabel(machine.origin)} · {chat.project}</div>
      <h2 className="mt-1 truncate text-base font-semibold">{chat.title || chat.project}</h2>
      <p className="truncate text-xs text-muted">{chatAgentLabel(chat.agent)} · {chat.model || 'Default model'}</p>
    </header>
    <div ref={scroll} className="min-h-0 flex-1 overflow-auto px-6 py-4 text-sm" onScroll={e => {
      const el = e.currentTarget;
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 65;
    }}>
      {page?.before && <button onClick={history} disabled={older} className={secondary}>Load earlier messages</button>}
      {!page && !error && <p className="text-muted">Loading conversation…</p>}
      {page?.messages.map((m, i) => <div key={keys[i]} className="my-4">
        <p className="mb-1 text-xs font-semibold text-muted">{m.kind === 'user' ? 'You' : chatAgentLabel(chat.agent)}</p>
        <div className={m.kind === 'user' ? 'rounded-xl bg-raised p-3' : 'leading-relaxed'}>
          {m.kind === 'assistant' ? <RemoteAssistantMessage text={m.text} itemId={m.itemId} images={m.images} /> : <Markdown text={m.text} />}
        </div>
        {m.truncated && <p className="text-xs text-muted">Message shortened by the host</p>}
        {!!m.activity?.length && <details className="mt-1 text-xs text-muted">
          <summary>{m.activity.length} activity entries</summary>{m.activity.join(' · ')}
        </details>}
      </div>)}
      {current && chat.action === 'decide' && page.pending &&
        <Review key={page.pending.id} request={page.pending} disabled={disabled} act={act} />}
      {chat.status === 'working' && <p className="text-xs text-working">Working on {machineLabel(machine.origin)}…</p>}
    </div>
    <footer className="space-y-2 border-t border-border bg-panel p-4">
      {error && <p role="alert" className="text-xs text-error">{error} <button className="underline" onClick={() => {
        setError(''); refresh(); reload(v => v + 1);
      }}>Refresh</button></p>}
      {canType && <textarea className={field + ' w-full resize-none'} rows={3} disabled={busy}
        placeholder={'Message ' + chatAgentLabel(chat.agent) + ' on ' + machineLabel(machine.origin)}
        aria-label="Remote message" maxLength={4000} value={draft} onChange={e => edit(e.target.value)}
        onKeyDown={e => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && chat.action === 'send') send('send');
        }} />}
      {canType && draft.trim() && !text && <p className="text-xs text-error">Send plain text without CLI commands.</p>}
      <div className="flex items-center justify-end gap-2">
        {!chat.action && <p className="mr-auto text-xs text-muted">{chat.status === 'approval' ?
          'Review this request on the host computer.' : 'Read only · Check Continue access on the host computer.'}</p>}
        {chat.action === 'decide' && <p className="mr-auto text-xs text-attention">Review the pending request above.</p>}
        {chat.action === 'stop' && <>
          <button className={secondary + ' mr-auto text-error'} disabled={disabled}
            onClick={() => window.confirm('Stop this turn on ' + machineLabel(machine.origin) + '?') && void act({ action: 'stop' })}>Stop turn</button>
          {chat.canSteer && <button disabled={disabled || !text} className={secondary} onClick={() => send('steer')}>Steer</button>}
          {chat.canQueue && <button disabled={disabled || !text} className={primary} onClick={() => send('queue')}>Queue</button>}
        </>}
        {(chat.action === 'send' || chat.action === 'send-safe') &&
          <button disabled={disabled || !text} className={primary} onClick={() => send(chat.action!)}>
            {chat.action === 'send-safe' ? 'Continue with safe permissions' : 'Send message'}
          </button>}
      </div>
    </footer>
  </div></ReplyImagesProvider>;
}

export function NewRemoteChat({ machine, opened, drafts }: {
  machine: Machine; opened: (id: string) => void; drafts: Map<string, string>;
}) {
  const [options, setOptions] = useState<PhoneChatOptions>();
  const [project, setProject] = useState('');
  const [agent, setAgent] = useState('');
  const [model, setModel] = useState('');
  const key = machine.id + '/new';
  const [draft, edit] = useState(drafts.get(key) ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let live = true;
    machineCall<PhoneChatOptions>({ op: 'options', id: machine.id }).then(data => {
      if (!live) return;
      setOptions(data);
      setProject(data.projects[0]?.id ?? '');
      setAgent(data.agents[0]?.agent ?? '');
      setModel('');
    }, e => { if (live) setError(problem(e)); });
    return () => { live = false; };
  }, [machine.id, attempt]);
  const prompt = phoneChatText(draft);
  async function create() {
    if (!options || !prompt || !project || !agent || busy) return;
    setBusy(true);
    try {
      const data = await machineCall<{ id: string }>({ op: 'create', id: machine.id,
        body: { ticket: options.ticket, project, agent, model, prompt } });
      if (drafts.get(key) === draft) drafts.delete(key);
      opened(data.id);
    } catch (e) {
      setError(problem(e) + ' Check the chat list before starting again.');
      setOptions(undefined);
    } finally { setBusy(false); }
  }
  return <section className="mx-auto flex w-full max-w-xl flex-col gap-4 overflow-auto p-8 text-sm">
    <Icon name="chat" size={26} className="text-accent" />
    <div><h2 className="text-lg font-semibold">New remote chat</h2>
      <p className="mt-1 break-all text-muted">{machineLabel(machine.origin)}</p></div>
    {error ? <p className="text-error" role="alert">{error} <button className="underline" onClick={() => {
      setError(''); retry(n => n + 1);
    }}>Refresh options</button></p> : !options ? <p>Loading shared folders…</p> : <>
      <select disabled={busy} aria-label="Shared folder" className={field} value={project} onChange={e => setProject(e.target.value)}>
        {options.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <div className="flex gap-3">
        <select aria-label="Agent" disabled={busy} className={field} value={agent} onChange={e => { setAgent(e.target.value); setModel(''); }}>
          {options.agents.map(a => <option key={a.agent} value={a.agent}>{chatAgentLabel(a.agent)}</option>)}
        </select>
        <select aria-label="Model" disabled={busy} className={field + ' flex-1'} value={model} onChange={e => setModel(e.target.value)}>
          <option value="">Default model</option>
          {options.agents.find(a => a.agent === agent)?.models.map(m => <option value={m.value} key={m.value}>{m.label}</option>)}
        </select>
      </div>
      <textarea rows={6} className={field} placeholder="What should the agent work on?" disabled={busy} maxLength={4000}
        value={draft} onChange={e => { edit(e.target.value); drafts.set(key, e.target.value); }} />
      {draft.trim() && !prompt && <p className="text-error">Enter plain text without CLI commands.</p>}
      <button disabled={!prompt || busy || !project || !agent} className={primary} onClick={create}>Start chat</button>
    </>}
  </section>;
}
