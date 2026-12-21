import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChatAnswer, PhoneChatRequest, PhoneChat, PhoneChatPage } from '@agentvan/shared';
import { agents, api } from './api.ts';
import { Markdown } from '../src/components/Markdown.tsx';
import { payload } from '../src/components/AnswerFiles.tsx';
import { AnswerQuestions, Continue } from './Continue.tsx';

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
  disabled,
  decide,
}: {
  request: PhoneChatRequest;
  disabled: boolean;
  decide: (allow: boolean, answers?: ChatAnswer[]) => void;
}) {
  if (request.tool === 'AskUserQuestion')
    return (
      <section>
        <AnswerQuestions attachments questions={request.questions} disabled={disabled}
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

export function ChatDetail({
  chat,
  now,
  disabled,
  act,
  refresh,
  canContinue,
}: {
  refresh: () => Promise<void>;
  canContinue: boolean;
  chat: PhoneChat;
  now: number;
  disabled: boolean;
  act: (work: () => Promise<unknown>, notice: string) => Promise<boolean>;
}) {
  const url = '/api/chat/' + encodeURIComponent(chat.id);
  const [page, setPage] = useState<PhoneChatPage>();
  const [older, setOlder] = useState<PhoneChatPage[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const pane = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [fallback, setFallback] = useState(false);
  const polling = (chat.status === 'working' && fallback) || chat.status === 'approval' || error;
  const update = polling ? now : chat.updatedAt;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    let live = true;
    api<PhoneChatPage>(url).then(
      (result) => {
        if (!live) return;
        setPage(result);
        setError(false);
      },
      () => {
        if (live) {
          setPage(undefined);
          setOlder([]);
          setError(true);
        }
      },
    );
    return () => {
      live = false;
    };
  }, [url, update, chat.turnId, chat.action, chat.status]);

  // Stream only the current turn, preserving earlier pages and the reader's scroll position.
  const live = chat.status === 'working' && page?.turnId === chat.turnId && !fallback;
  useEffect(() => {
    if (!live) return;
    if (!window.EventSource) {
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
    setOlder([]);
    pinned.current = true;
  }, [chat.turnId]);
  useLayoutEffect(() => {
    if (pinned.current && pane.current) pane.current.scrollTop = pane.current.scrollHeight;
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
  const before = older.length ? older[0]?.before : page?.before;
  async function load() {
    if (!before || loading) return;
    setLoading(true);
    try {
      const result = await api<PhoneChatPage>(url + '?before=' + before);
      if (result.turnId === page?.turnId) {
        pinned.current = false;
        setOlder((prev) => [result, ...prev]);
      }
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }
  function post(fields: object) {
    return api(url, 'POST', { action: chat.action, grant: chat.grant, turnId: chat.turnId, ...fields });
  }
  const current = page?.turnId === chat.turnId && !error;
  const pending = current && chat.action === 'decide' ? page?.pending : undefined;
  const decision = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (pending) decision.current?.scrollIntoView({ block: 'start' });
  }, [pending?.id]);
  return (
    <>
      <div className="thread-title">
        <h1>{chat.project}</h1>
        <span>
          {agents[chat.agent]}
          {chat.model && ' · ' + chat.model} · {chat.action === 'decide' ? 'Needs you' : label[chat.status]}
        </span>
      </div>
      {error ? (
        <aside>Chat unavailable. Retrying…</aside>
      ) : !current ? (
        <p>Loading conversation…</p>
      ) : (
        <div
          className="conversation"
          ref={pane}
          role="region"
          aria-label="Chat messages"
          onScroll={(e) => {
            const el = e.currentTarget;
            pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
          }}
        >
          {before && (
            <button disabled={loading} onClick={() => void load()}>
              Load earlier messages
            </button>
          )}
          {[...older, page]
            .flatMap((p) => p!.messages)
            .map((m, i) => (
              <Fragment key={i}>
                <article className={m.kind}>
                  <small>{m.kind === 'user' ? 'You' : agents[chat.agent]}</small>
                  {m.kind === 'assistant' ? (
                    <div className="markdown">
                      <Markdown text={m.text} />
                    </div>
                  ) : (
                    <div>{m.text}</div>
                  )}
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
            ))}
        </div>
      )}
      {pending && (
        <div ref={decision} className="decision">
          <Decision key={pending.id}
            request={pending}
            disabled={disabled}
            decide={(allow, answers) =>
              void act(
                () => post({ requestId: pending.id, allow, answers }),
                allow ? 'Decision sent.' : pending.tool === 'AskUserQuestion' ? 'Skipped.' : 'Request declined.',
              )
            }
          />
        </div>
      )}
      {chat.status === 'approval' && !chat.action && <aside>Handle this request on desktop.</aside>}
      {current && (chat.action === 'send' || chat.action === 'stop') && (
        <div className="chat-controls">
          {chat.status === 'error' && (
            <aside>Check the project on desktop before resuming this interrupted chat.</aside>
          )}
          <Continue
            chat
            key={chat.turnId + chat.action}
            disabled={disabled}
            session={{ action: { kind: chat.action === 'send' ? 'message' : 'stop', token: chat.turnId } }}
            send={(text) => act(() => post({ text }), text ? 'Message sent.' : 'Stop requested.')}
          />
        </div>
      )}
      {!chat.action && chat.status !== 'approval' && chat.status !== 'stopping' && (
        <p>
          {canContinue
            ? 'Read only · Continue on desktop.'
            : 'Read only · Enable Allow Continue for this phone on desktop to reply.'}
        </p>
      )}
    </>
  );
}
