import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChatRequest, PhoneChat, PhoneChatPage } from '@agentvan/shared';
import { agents, api } from './api.ts';
import { Continue } from './Continue.tsx';

const label = { working: 'Working', ready: 'Ready', approval: 'On desktop', stopping: 'Stopping', stopped: 'Stopped', error: 'Interrupted' };

export function ChatList({ chats, open }: { chats: PhoneChat[]; open: (id: string) => void }) {
  if (!chats.length) return null;
  const ordered = [...chats].sort((a, b) => Number(b.action === 'decide') - Number(a.action === 'decide')
    || b.updatedAt.localeCompare(a.updatedAt));
  return <section>
    <small>Chats · {ordered.length}</small>
    {ordered.map(c => <button key={c.id} className="row" onClick={() => open(c.id)}>
      <span className="name"><strong>{c.project}</strong><span>{agents[c.agent]} · {c.title}</span></span>
      <span className={c.action === 'decide' ? 'review' : c.status}>{c.action === 'decide' ? 'Review' : label[c.status]}</span>
      <span aria-hidden>›</span>
    </button>)}
  </section>;
}

function Decision({ request, disabled, decide }: {
  request: ChatRequest; disabled: boolean; decide: (allow: boolean, choice?: number) => void;
}) {
  if (request.tool === 'AskUserQuestion') return <section>
    <h2>{request.question.text}</h2>
    {request.question.options.map((option, index) => (
      <button key={index} className="row" disabled={disabled} onClick={() => decide(true, index)}>{option}</button>
    ))}
    <button disabled={disabled} onClick={() => decide(false)}>Skip</button>
  </section>;
  return <section>
    <h2>Review {request.tool.toLowerCase()}</h2>
    {request.tool === 'Patch' ? request.changes.map((change, i) => <div key={i}>
      <p className="path">{change.kind} · {change.path}{change.moveTo && ' → ' + change.moveTo}</p>
      <pre dir="ltr">{change.diff}</pre>
    </div>) : <>
      <p className="path">{request.path}</p>
      {request.replaceAll && <aside>Replace all matches</aside>}
      {request.tool === 'Edit' && <><small>Before</small><pre dir="ltr">{request.before}</pre></>}
      <small>After</small><pre dir="ltr">{request.after}</pre>
    </>}
    <div className="actions">
      <button className="reject" disabled={disabled} onClick={() => decide(false)}>Deny</button>
      <button className="primary" disabled={disabled} onClick={() => decide(true)}>Allow once</button>
    </div>
  </section>;
}

export function ChatDetail({ chat, now, disabled, act }: {
  chat: PhoneChat; now: number; disabled: boolean; act: (work: () => Promise<unknown>, notice: string) => Promise<boolean>;
}) {
  const url = '/api/chat/' + encodeURIComponent(chat.id);
  const [page, setPage] = useState<PhoneChatPage>();
  const [older, setOlder] = useState<PhoneChatPage[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const pane = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const update = chat.status === 'working' || chat.status === 'approval' || error ? now : chat.updatedAt;
  useEffect(() => {
    let live = true;
    api<PhoneChatPage>(url).then(result => {
      if (!live) return;
      setPage(result);
      setError(false);
    }, () => { if (live) { setPage(undefined); setOlder([]); setError(true); } });
    return () => { live = false; };
  }, [url, update, chat.turnId, chat.action]);
  useEffect(() => { setOlder([]); pinned.current = true; }, [chat.turnId]);
  useLayoutEffect(() => {
    if (pinned.current && pane.current) pane.current.scrollTop = pane.current.scrollHeight;
  }, [page]);
  const before = older.length ? older[0]?.before : page?.before;
  async function load() {
    if (!before || loading) return;
    setLoading(true);
    try {
      const result = await api<PhoneChatPage>(url + '?before=' + before);
      if (result.turnId === page?.turnId) {
        pinned.current = false;
        setOlder(prev => [result, ...prev]);
      }
    } catch { setError(true); } finally { setLoading(false); }
  }
  function post(fields: object) {
    return api(url, 'POST', { action: chat.action, grant: chat.grant, turnId: chat.turnId, ...fields });
  }
  const current = page?.turnId === chat.turnId && !error;
  const pending = current && chat.action === 'decide' ? page?.pending : undefined;
  return <>
    <small>{agents[chat.agent]} · {chat.action === 'decide' ? 'Needs you' : label[chat.status]}</small>
    <h1>{chat.project}</h1>
    {error ? <aside>Chat unavailable. Retrying…</aside> : !current ? <p>Loading conversation…</p> :
      <div className="conversation" ref={pane} role="region" aria-label="Chat messages" onScroll={e => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
      }}>
        {before && <button disabled={loading} onClick={() => void load()}>Load earlier messages</button>}
        {[...older, page].flatMap(p => p!.messages).map((m, i) => <article key={i}>
          <small>{m.kind === 'user' ? 'You' : agents[chat.agent]}</small>
          <div>{m.text}</div>
          {m.truncated && <p>Message shortened. Read the full text on desktop.</p>}
        </article>)}
      </div>}
    {pending && <Decision request={pending} disabled={disabled} decide={(allow, choice) =>
      void act(() => post({ requestId: pending.id, allow, choice }), allow ? 'Decision sent.' : 'Request declined.')} />}
    {chat.status === 'approval' && !chat.action && <aside>Handle this request on desktop.</aside>}
    {current && (chat.action === 'send' || chat.action === 'stop') && <>
      {chat.status === 'error' && <aside>Check the project on desktop before resuming this interrupted chat.</aside>}
      <Continue key={chat.turnId + chat.action} disabled={disabled}
        session={{ action: { kind: chat.action === 'send' ? 'message' : 'stop', token: chat.turnId } }}
        send={text => act(() => post({ text }), text ? 'Message sent.' : 'Stop requested.')} />
    </>}
    {!chat.action && chat.status !== 'approval' && chat.status !== 'stopping' && <p>Read only · Continue on desktop.</p>}
  </>;
}
