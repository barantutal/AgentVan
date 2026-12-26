import { Fragment, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { phoneChatText, type ChatAnswer, type PhoneChatRequest, type PhoneChat, type PhoneChatPage, type ReplyImageRef } from '@agentvan/shared';
import { agents, api, isDemo, PhoneError, Unpaired } from './api.ts';
import { Markdown } from '../src/components/Markdown.tsx';
import { ReplyImagesContext, ReplyImagesProvider, type ReplyImageAdapter } from '../src/components/ReplyImageCard.tsx';
import { mergeChatPage, messageKeys, quoteText, selectionOrMessage } from '../src/chatTools.ts';
import { FileInput, payload } from '../src/components/AnswerFiles.tsx';
import { phoneAnswers, phoneDraftKey, phoneQuestionKey, useChatDraft } from '../src/chatDrafts.ts';
import { AnswerQuestions, Continue } from './Continue.tsx';
import { outbox, type PendingText } from './outbox.ts';
import { Dictation } from './Dictation.tsx';
import { isAppendedMessage, isIOS } from './native.ts';

const label = {
  working: 'Working',
  ready: 'Ready',
  approval: 'On desktop',
  stopping: 'Stopping',
  stopped: 'Stopped',
  error: 'Interrupted',
};

function age(updated: string, now: number) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(updated)) / 60_000));
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return minutes + 'm ago';
  if (minutes < 1440) return Math.floor(minutes / 60) + 'h ago';
  return Math.floor(minutes / 1440) + 'd ago';
}

export function ChatList({ chats, open, now }: { chats: PhoneChat[]; open: (id: string) => void; now: number }) {
  return [...chats]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((c) => (
      <button key={c.id} className="row chat-row" onClick={() => open(c.id)}>
        <span className="name">
          <strong>{c.title || c.project}</strong>
          <span>
            {c.project} · {agents[c.agent]}
          </span>
        </span>
        <span className={c.action === 'decide' ? 'review' : c.status}>
          {c.action === 'decide'
            ? c.question
              ? 'Answer'
              : 'Review'
            : c.status === 'ready'
              ? age(c.updatedAt, now)
              : label[c.status]}
        </span>
        <span aria-hidden>›</span>
      </button>
    ));
}

function Decision({
  request,
  draftKey,
  disabled,
  decide,
}: {
  request: PhoneChatRequest;
  draftKey: string;
  disabled: boolean;
  decide: (allow: boolean, answers?: ChatAnswer[]) => void;
}) {
  if (request.tool === 'AskUserQuestion')
    return (
      <section>
        <AnswerQuestions attachments draftKey={draftKey} requestId={request.id} questions={request.questions} disabled={disabled}
          send={(values, files) => decide(true, values.map((value, i) => ({
            id: request.questions[i]!.id, value, attachments: payload(files[i]),
          })))} />
        <button disabled={disabled} onClick={() => decide(false)}>
          Skip
        </button>
      </section>
    );
  return (
    <section>
      <h2>Review {request.tool.toLowerCase()}</h2>
      {request.tool === 'Patch' ? (
        request.changes.map((change, i) => (
          <div key={i}>
            <p className="path">
              {change.kind} · {change.path}
              {change.moveTo && ' → ' + change.moveTo}
            </p>
            <pre dir="ltr">{change.diff}</pre>
          </div>
        ))
      ) : (
        <>
          <p className="path">{request.path}</p>
          {request.replaceAll && <aside>Replace all matches</aside>}
          {request.tool === 'Edit' && (
            <>
              <small>Before</small>
              <pre dir="ltr">{request.before}</pre>
            </>
          )}
          <small>After</small>
          <pre dir="ltr">{request.after}</pre>
        </>
      )}
      <div className="actions">
        <button className="reject" disabled={disabled} onClick={() => decide(false)}>
          Deny
        </button>
        <button className="primary" disabled={disabled} onClick={() => decide(true)}>
          Allow once
        </button>
      </div>
    </section>
  );
}

const MessageMarkdown = memo(Markdown);
const Transcript = memo(function Transcript({ messages, agent, canInsert, disabled, insert }: {
  messages: PhoneChatPage['messages'];
  agent: PhoneChat['agent'];
  canInsert: boolean;
  disabled: boolean;
  insert: RefObject<(text: string, quote: boolean) => void>;
}) {
  const replyImages = useContext(ReplyImagesContext);
  const keys = messageKeys(messages);
  const previousTail = useRef<string | null | undefined>(undefined);
  const outgoing = useRef<HTMLElement>(null);
  const latestUser = isIOS ? messages.findLastIndex(m => m.kind === 'user') : -1;
  useLayoutEffect(() => {
    if (!isIOS) return;
    // Only animate a new bubble after the previous tail, never a history page or a streamed edit.
    const tail = previousTail.current;
    previousTail.current = keys.at(-1) ?? null;
    if (!outgoing.current || !isAppendedMessage(keys, tail, latestUser)) return;
    if (matchMedia('(prefers-reduced-motion: no-preference)').matches) {
      outgoing.current.animate([
        { opacity: 0.5, transform: 'translateY(8px) scale(.98)' },
        { opacity: 1, transform: 'none' },
      ], { duration: 200, easing: 'ease-out' });
    }
  }, [keys, latestUser]);
  return messages.map((m, index) => (
    <Fragment key={keys[index]}>
      <article className={m.kind} ref={index === latestUser ? outgoing : undefined}>
        <small>{m.kind === 'user' ? 'You' : agents[agent]}</small>
        {m.kind === 'assistant' ? (
          <div className="markdown">
            <MessageMarkdown
              text={m.text}
              replyImages={
                replyImages && m.images?.length
                  ? { itemId: m.itemId ?? String(index), refs: m.images, loading: false, adapter: replyImages }
                  : undefined
              }
            />
          </div>
        ) : (
          <div>{m.text}</div>
        )}
        {canInsert && m.text && (m.kind === 'assistant' || (m.turnStart && !m.truncated && !m.text.startsWith('📎 '))) &&
          <button className="insert" disabled={disabled} onMouseDown={e => e.preventDefault()}
            onClick={e => insert.current(selectionOrMessage(e.currentTarget.previousElementSibling!, m.text), m.kind === 'assistant')}>
            {m.kind === 'assistant' ? 'Quote' : 'Use again'}
          </button>}
        {m.truncated && <p>Message shortened. Read the full text on desktop.</p>}
      </article>
      {m.activity?.length ? (
        <details className="activity">
          <summary>Activity · {m.activity.length}</summary>
          <ol>
            {m.activity.map((name, index) => (
              <li key={index}>{name}</li>
            ))}
          </ol>
        </details>
      ) : null}
    </Fragment>
  ));
});

export function ChatDetail({
  chat,
  offline,
  busy,
  outgoing,
  act,
  refresh,
  canContinue,
}: {
  refresh: () => Promise<void>;
  canContinue: boolean;
  chat: PhoneChat;
  offline: boolean;
  busy: boolean;
  outgoing: PendingText[];
  act: (work: () => Promise<unknown>, notice: string) => Promise<boolean>;
}) {
  const url = '/api/chat/' + encodeURIComponent(chat.id);
  const disabled = busy || offline;
  const [page, setPage] = useState<PhoneChatPage>();
  const anchor = useRef<{ height: number; top: number; before: number } | undefined>(undefined);
  const draft = useChatDraft(phoneDraftKey(chat));
  const [insertError, setInsertError] = useState('');
  const [safeTurn, setSafeTurn] = useState<string>();
  const controls = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [olderError, setOlderError] = useState(false);
  const pane = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [showLatest, setShowLatest] = useState(false);
  const [fallback, setFallback] = useState(false);
  const polling = (chat.status === 'working' && fallback) || chat.status === 'approval';
  // Live updates arrive over SSE. Refetching every timestamp change can
  // overwrite a newer streamed reply with an earlier HTTP snapshot.
  const pageVersion = chat.status === 'working' ? undefined : chat.updatedAt;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const result = await api<PhoneChatPage>(url);
        if (!live) return;
        if (result.turnId !== chat.turnId) {
          void refreshRef.current();
          return;
        }
        setPage(previous => mergeChatPage(previous, result));
        setError(false);
        if (!polling) return;
      } catch (e) {
        if (!live) return;
        if (e instanceof Unpaired || (e instanceof PhoneError && [403, 404].includes(e.status))) {
          setPage(undefined);
          anchor.current = undefined;
          void refreshRef.current();
        }
        setError(true);
      }
      // Only schedule after completion. A slow response must outlive unrelated state polls.
      timer = setTimeout(tick, 3500);
    }
    function tick() {
      if (document.hidden) timer = setTimeout(tick, 3500);
      else void read();
    }
    void read();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [url, polling, pageVersion, chat.turnId, chat.action, chat.status]);

  // Stream only the current turn, preserving earlier pages and the reader's scroll position.
  const live = chat.status === 'working' && page?.turnId === chat.turnId && !fallback;
  useEffect(() => {
    if (!live) return;
    if (isDemo || !window.EventSource) {
      setFallback(true);
      return;
    }
    const events = new EventSource(url + '/live?turn=' + encodeURIComponent(chat.turnId));
    events.onmessage = (event) => {
      const { messages, done } = JSON.parse(event.data) as { messages: PhoneChatPage['messages']; done: boolean };
      setPage((prev) => {
        if (!prev || prev.turnId !== chat.turnId) return prev;
        // Steers and form replies can add more user messages within a turn.
        const start = prev.messages.findLastIndex((m) => m.turnStart);
        return { ...prev, messages: [...prev.messages.slice(0, Math.max(0, start)), ...messages] };
      });
      if (done) {
        events.close();
        void refreshRef.current();
      }
    };
    events.onerror = () => {
      events.close();
      setFallback(true);
      void refreshRef.current();
    };
    return () => events.close();
  }, [live, url, chat.turnId]);
  useEffect(() => {
    setOlderError(false);
    setFallback(false);
    setInsertError('');
  }, [chat.turnId]);
  useLayoutEffect(() => {
    const el = pane.current;
    const saved = anchor.current;
    anchor.current = undefined;
    if (!el) return;
    if (saved && page?.before !== saved.before) {
      pinned.current = false;
      setShowLatest(true);
      el.scrollTop = saved.top + el.scrollHeight - saved.height;
    } else if (pinned.current) el.scrollTop = el.scrollHeight;
  }, [page]);
  useLayoutEffect(() => {
    const element = pane.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [!!page]);
  const before = page?.before;
  async function load() {
    if (!before || loading) return;
    setLoading(true);
    setOlderError(false);
    try {
      const result = await api<PhoneChatPage>(url + '?before=' + before);
      const el = pane.current;
      if (el && result.turnId === page?.turnId) {
        anchor.current = { height: el.scrollHeight, top: el.scrollTop, before };
        setPage(prev => prev?.before === before && prev.turnId === result.turnId
          ? { ...prev, before: result.before, messages: [...result.messages, ...prev.messages] } : prev);
      }
    } catch {
      setOlderError(true);
    } finally {
      setLoading(false);
    }
  }
  function post(fields: object) {
    return api(url, 'POST', { action: chat.action, grant: chat.grant, turnId: chat.turnId, ...fields });
  }
  const current = page?.turnId === chat.turnId;
  const safe = chat.action === 'send-safe';
  const composing = chat.action === 'send' || (safe && safeTurn === chat.turnId);
  const canInsert = (current || offline) && (composing || chat.canQueue);
  function insert(source: string, quote: boolean) {
    const next = quote ? quoteText(draft.text, source, 4000) : (draft.text ? draft.text + '\n\n' : '') + source;
    if (!next || next.length > 4000) return setInsertError('Message too long. Select a shorter passage or shorten your draft.');
    setInsertError('');
    draft.setText(next);
    controls.current?.querySelector('textarea')?.focus();
  }
  // A cached row must always quote into the latest draft.
  const insertRef = useRef(insert);
  useLayoutEffect(() => { insertRef.current = insert; });
  const pending = current && chat.action === 'decide' ? page?.pending : undefined;
  const decision = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (pending) decision.current?.scrollIntoView({ block: 'start' });
  }, [pending?.id]);
  const phoneImageAdapter = useMemo<ReplyImageAdapter>(() => {
    const byItem: Record<string, ReplyImageRef[]> = {};
    for (const m of page?.messages ?? []) {
      if (m.itemId && m.images?.length) byItem[m.itemId] = m.images;
    }
    return {
      byItem,
      loading: false,
      imageUrl: (imageId, opts) => {
        const qs = new URLSearchParams();
        if (opts?.variant) qs.set('variant', opts.variant);
        if (opts?.download) qs.set('download', '1');
        const suffix = qs.toString();
        return `/api/chat/${encodeURIComponent(chat.id)}/images/${encodeURIComponent(imageId)}${suffix ? `?${suffix}` : ''}`;
      },
    };
  }, [chat.id, page?.messages]);

  return (
    <ReplyImagesProvider adapter={phoneImageAdapter}>
      <div className="thread-title">
        <h1>{chat.title || chat.project}</h1>
        <span>
          {chat.project} · {agents[chat.agent]}
          {chat.model && ' · ' + chat.model} · <span className={chat.status === 'working' && chat.action !== 'decide' && !offline && !error ? 'loading' : undefined}>
            {chat.action === 'decide' ? 'Needs you' : label[chat.status]}
          </span>
          {chat.archived && (chat.action === 'send' || safe ? ' · Archived · Sending restores this chat' : ' · Archived')}
        </span>
      </div>
      {error && !offline && <aside role="status">Could not refresh chat. Retrying…</aside>}
      {!!outgoing.length && <details className="outbox">
        <summary>Outbox · {outgoing.length} · {outgoing.some(i => i.status === 'unknown' || i.status === 'review')
          ? 'Check before resending' : 'Keep this page open'}</summary>
        {outgoing.map(item => <section key={item.id}>
          <small>{{ waiting: 'Waiting for connection', sending: 'Sending…', review: 'Chat changed · Not sent',
            unknown: 'Delivery unknown · Check chat before resending' }[item.status]}</small>
          <p>{item.text}</p>
          <div className="actions">
            {canInsert && <button disabled={busy || !!draft.text || !!draft.files.length}
              onClick={() => { draft.setText(item.text); outbox.remove(item.id); }}>Edit draft</button>}
            <button disabled={item.status === 'sending'} onClick={() => outbox.remove(item.id)}>Remove</button>
          </div>
        </section>)}
      </details>}
      {!page ? (
        !error && (!isIOS || !offline) && <p className="loading" role="status">Loading conversation…</p>
      ) : (
        <div className="history-pane">
          <div
            className="conversation"
            ref={pane}
            role="region"
            aria-label="Chat messages"
            onScroll={(e) => {
              const el = e.currentTarget;
              pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
              setShowLatest(!pinned.current);
            }}
          >
            {before && (
              <button aria-busy={loading} disabled={loading || !current || disabled} onClick={() => void load()}>
                {loading ? 'Loading…' : olderError ? 'Could not load earlier messages · Retry' : 'Load earlier messages'}
              </button>
            )}
            {isIOS && !before && !page.messages.length && !pending && !error && (
              <p className="no-messages">{chat.status === 'working' ? 'Waiting for the first reply…' : 'No messages yet.'}</p>
            )}
            <Transcript messages={page.messages} agent={chat.agent} canInsert={!!canInsert}
              disabled={disabled || error} insert={insertRef} />
          </div>
          {showLatest && <button type="button" className="jump-latest" onClick={() => {
            const el = pane.current;
            if (!el) return;
            pinned.current = true;
            el.scrollTop = el.scrollHeight;
            setShowLatest(false);
          }}>↓ Latest</button>}
        </div>
      )}
      {pending && (
        <div ref={decision} className="decision">
          <Decision key={chat.turnId + pending.id} draftKey={phoneQuestionKey(chat)}
            request={pending}
            disabled={disabled || error}
            decide={(allow, answers) =>
              void act(
                async () => {
                  await post({ requestId: pending.id, allow, answers });
                  phoneAnswers.get(phoneQuestionKey(chat))?.delete(pending.id);
                },
                allow ? 'Decision sent.' : pending.tool === 'AskUserQuestion' ? 'Skipped.' : 'Request declined.',
              )
            }
          />
        </div>
      )}
      {chat.status === 'approval' && !chat.action && <aside>Handle this request on desktop.</aside>}
      {(current || offline) && (composing || safe || chat.action === 'stop') && (
        <div className="chat-controls" ref={controls}>
          {insertError && <p role="alert">{insertError}</p>}
          {chat.status === 'error' && (
            <aside>Check the project on desktop before resuming this interrupted chat.</aside>
          )}
          {safe && <div className="safe-reply">
            {composing ? <>
              <span>{chat.agent === 'codex' ? 'Local' : 'Files'} · Ask before edits</span>
              <button type="button" disabled={busy} onClick={() => setSafeTurn(undefined)}>Cancel</button>
            </> : <>
              <p>Sending switches this chat and its follow-ups to <strong>{chat.agent === 'codex' ? 'Local' : 'Files'}</strong> tools
                and <strong>Ask before edits</strong>. You can change these settings on desktop.</p>
              <button type="button" className="primary" disabled={disabled || error || !current}
                onClick={() => setSafeTurn(chat.turnId)}>Continue with safe permissions</button>
            </>}
          </div>}
          {(composing || chat.canQueue) && <ChatInput key={chat.turnId} chat={chat} offline={offline}
            disabled={busy || (!offline && error) || (safe && offline)}
            send={(fields, notice) => act(() => post(fields), notice)} />}
          {chat.action === 'stop' && <Continue key={chat.turnId} disabled={disabled}
            session={{ action: { kind: 'stop', token: chat.turnId } }}
            send={() => act(() => post({}), 'Stop requested.')} />}
        </div>
      )}
      {!chat.action && chat.status !== 'approval' && chat.status !== 'stopping' && (
        <p>
          {chat.restriction === 'tools'
            ? 'Read only · On desktop, use ' + (chat.agent === 'codex' ? 'Local' : 'Files') + ' tools with manual permissions for the next message.'
            : chat.restriction === 'permissions'
            ? 'Read only · Select manual permissions on desktop for the next message.'
            : canContinue
            ? 'Read only · Continue on desktop.'
            : 'Read only · Enable Allow Continue for this phone on desktop to reply.'}
        </p>
      )}
    </ReplyImagesProvider>
  );
}

type MessageAction = 'send' | 'queue' | 'steer';

function ChatInput({ chat, disabled, offline, send }: {
  chat: PhoneChat; disabled: boolean; offline: boolean; send: (fields: object, notice: string) => Promise<boolean>;
}) {
  const draft = useChatDraft(phoneDraftKey(chat));
  const [reading, setReading] = useState(false);
  const [sending, setSending] = useState<MessageAction>();
  const working = chat.action === 'stop';
  const safe = chat.action === 'send-safe';
  const [full, setFull] = useState(false);
  const invalid = phoneChatText(draft.text) === undefined;
  const blocked = disabled || reading || invalid || (!draft.text.trim() && !draft.files.length) ||
    ((working || offline) && !!draft.files.length);
  const submission = useRef<{ text: string; action: string; id: string } | undefined>(undefined);
  async function submit(action: MessageAction) {
    if (blocked) return;
    const text = draft.text;
    if (offline) {
      if (safe) return;
      const added = outbox.add(chat, text);
      setFull(!added);
      if (added) draft.clear();
      return;
    }
    if (submission.current?.text !== text || submission.current.action !== action)
      submission.current = { text, action, id: crypto.randomUUID() };
    if (isIOS) setSending(action);
    try {
      const sent = await send({ action: safe ? 'send-safe' : action, text, ...(action === 'send'
        ? { attachments: payload(draft.files) } : { messageId: submission.current.id }) },
        action === 'queue' ? 'Queued for the next turn.' : action === 'steer' ? 'Sent to the current turn.' : 'Message sent.');
      if (sent) {
        submission.current = undefined;
        draft.clear();
      }
    } finally {
      if (isIOS) setSending(undefined);
    }
  }
  return <form className="compose" onSubmit={e => { e.preventDefault(); void submit(working ? 'queue' : 'send'); }}>
    <FileInput message value={draft.text} edit={draft.setText} files={draft.files} all={draft.files}
      change={draft.setFiles} reading={reading} busy={setReading} disabled={disabled || reading}>
      <Dictation value={draft.text} edit={draft.setText} disabled={disabled || reading} />
    </FileInput>
    {invalid && <p>Use plain text without CLI commands.</p>}
    {offline && <small>{safe ? 'Reconnect to send with safe permissions.' :
      full && outbox.snapshot().length >= 10 ? 'Outbox full. Remove an entry to continue.' :
      'Text only. Keep this page open. Reloading clears the outbox.'}</small>}
    {working && !offline && <small>{draft.files.length ? 'Send files after this turn.' :
      'Queue for the next turn' + (chat.canSteer ? ' · Steer this turn' : '')}</small>}
    <div className="actions">
      <span>{draft.text.length} / 4,000</span>
      {!offline && chat.canSteer && <button type="button" aria-busy={sending === 'steer'} disabled={blocked}
        onClick={() => void submit('steer')}>Steer</button>}
      <button className="primary" aria-busy={sending === 'send' || sending === 'queue'}
        disabled={blocked || (working && (chat.queuedCount ?? 0) >= 10)}>
        {safe ? 'Send safely' : offline ? (working ? 'Queue when online' : 'Send when online') :
          working ? 'Queue' + (chat.queuedCount ? ' (' + chat.queuedCount + ')' : '') : 'Send'}
      </button>
    </div>
  </form>;
}
