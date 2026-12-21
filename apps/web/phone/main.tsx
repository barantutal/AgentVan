import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { PhoneApproval, PhoneSession, PhoneState } from '@agentvan/shared';
import { AnswerQuestions, Continue } from './Continue.tsx';
import { api, agents, Unpaired } from './api.ts';
import { ProjectReview } from './ProjectReview.tsx';
import { HostStatus } from './HostStatus.tsx';
import { ChatDetail, ChatList } from './Chats.tsx';
import { Conversation } from './Conversation.tsx';
import { SessionStats } from './SessionStats.tsx';
import { NewTask } from './NewTask.tsx';
import './style.css';

const fragment = new URLSearchParams(location.hash.slice(1));
if (location.hash) history.replaceState(null, '', '/');
const labels: Record<string, string> = {
  working: 'Working',
  waiting: 'Ready',
  needs_permission: 'On desktop',
  starting: 'Starting',
  error: 'Error',
  ended: 'Ended',
  unknown: 'Unknown',
};
const appleBrowser = /iPhone|iPad/.test(navigator.userAgent) && !matchMedia('(display-mode: standalone)').matches;
const canPush = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
if (canPush) void navigator.serviceWorker.register('/sw.js').catch(() => {});

function Pair({ refresh }: { refresh: () => void }) {
  const [code, setCode] = useState(fragment.get('pair') || '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        try {
          const name = new FormData(event.currentTarget).get('name');
          await api('/pair', 'POST', { code, name });
          fragment.delete('pair');
          refresh();
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <small>Mobile approvals</small>
      <h1>Pair your phone</h1>
      {appleBrowser && (
        <aside>For alerts, tap Share → Add to Home Screen, then open AgentVan from there before pairing.</aside>
      )}
      <p>On your computer, open Settings → Mobile approvals → Pair phone.</p>
      <label>
        Device name
        <input
          name="name"
          defaultValue={/iPhone|iPad|Android/.exec(navigator.userAgent)?.[0] || 'Phone'}
          maxLength={40}
        />
      </label>
      <label>
        One-time code
        <input
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="8 digits"
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 8))}
        />
      </label>
      <button className="primary" disabled={busy || code.length !== 8}>
        Pair this device
      </button>
      {error && <aside role="alert">{error}</aside>}
    </form>
  );
}

async function push(state: PhoneState) {
  if (state.subscribed) {
    await api('/api/push', 'DELETE');
    await (await navigator.serviceWorker.ready).pushManager.getSubscription().then((s) => s?.unsubscribe());
    return;
  }
  if ((await Notification.requestPermission()) !== 'granted')
    throw new Error('Allow notifications in your device settings.');
  const worker = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  const manager = worker.pushManager;
  const current = await manager.getSubscription();
  const key = Uint8Array.from(atob(state.publicKey.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  if (current) await current.unsubscribe();
  const sub = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api('/api/push', 'POST', sub.toJSON());
}

function Review({
  agent,
  request,
  skew,
  disabled,
  decide,
  answer,
}: {
  agent: string;
  request: PhoneApproval;
  skew: number;
  disabled: boolean;
  decide: (decision: 'allow' | 'deny') => void;
  answer: (answers: (string | number[])[]) => void;
}) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const left = Math.max(0, Math.ceil((request.expires - now - skew) / 1000));
  return (
    <>
      <aside>
        {left ? `${request.preTool ? 'CLI resumes' : 'Returns to desktop'} in ${left}s` : 'Request expired'}
      </aside>
      {request.preTool && !request.questions && (
        <p>
          {agent === 'gemini'
            ? 'Gemini checks its own permissions next and may still ask on desktop.'
            : 'Approval applies to this call only. Explicit Antigravity permission rules still apply.'}{' '}
          If time runs out, the CLI uses its normal permissions.
        </p>
      )}
      {request.preTool && request.questions && (
        <p>Your answers go to the agent as feedback in place of the desktop dialog.</p>
      )}
      {request.questions ? (
        <AnswerQuestions questions={request.questions} disabled={!left || disabled} send={answer} />
      ) : (
        <>
          <h2>{request.tool}</h2>
          <p className="path">{request.cwd}</p>
          <pre dir="ltr">{request.input}</pre>
          <div className="actions">
            <button className="reject" disabled={!left || disabled} onClick={() => decide('deny')}>
              Reject
            </button>
            <button className="primary" disabled={!left || disabled} onClick={() => decide('allow')}>
              {request.preTool && agent === 'gemini' ? 'Pass to Gemini' : 'Approve once'}
            </button>
          </div>
        </>
      )}
    </>
  );
}

const icons = {
  Chats: 'M21 11.5a9 9 0 0 1-13 8L3 21l1.5-5A9 9 0 1 1 21 11.5ZM8 10h8m-8 4h5',
  Sessions: 'M3 5h18v14H3zM7 9l3 3-3 3m6 0h4',
  Review: 'M14 3H5v18h14V8l-5-5Zm0 0v5h5M8 14l3 3 5-6',
  More: 'M5 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm7 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm7 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z',
};
type Tab = keyof typeof icons;
type Selection =
  | { newChat: true }
  | { chat: string }
  | { request: string }
  | { session: string }
  | { watch: string }
  | { compose: true }
  | { launch: string }
  | { review: true; project?: string; from?: string };
function App() {
  const [data, setData] = useState<PhoneState>();
  const [paired, setPaired] = useState<boolean>();
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [tab, setTab] = useState<Tab>(fragment.has('request') || fragment.has('watch') ? 'Sessions' : 'Chats');
  const [selection, select] = useState<Selection | null>(
    fragment.has('chat')
      ? { chat: fragment.get('chat')! }
      : fragment.has('request')
        ? { request: fragment.get('request')! }
        : fragment.has('watch')
          ? { watch: fragment.get('watch')! }
          : null,
  );
  const version = useRef(0);
  const skew = useRef(0);

  async function refresh() {
    const n = ++version.current;
    try {
      const result = await api<PhoneState>('/api/state');
      if (n !== version.current) return;
      skew.current = result.now - Date.now();
      setData(result);
      setPaired(true);
      setOffline(false);
    } catch (e) {
      if (n !== version.current) return;
      if (e instanceof Unpaired) {
        setPaired(false);
        select((current) => (current && 'request' in current ? current : null));
        setData(undefined);
        setOffline(false);
      } else setOffline(true);
    }
  }

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const tick = async () => {
      if (!document.hidden) await refresh();
      if (!stopped && paired !== false) timer = setTimeout(tick, 3500);
    };
    const focus = () => {
      if (!document.hidden) void refresh();
    };
    const open = (event: MessageEvent) => {
      if (event.data?.chat || event.data?.request || event.data?.watch) {
        setTab(event.data.chat ? 'Chats' : 'Sessions');
        select(
          event.data.chat
            ? { chat: event.data.chat }
            : event.data.watch
              ? { watch: event.data.watch }
              : { request: event.data.request },
        );
        window.scrollTo(0, 0);
        setNotice('');
        void refresh();
      }
    };
    void tick();
    document.addEventListener('visibilitychange', focus);
    navigator.serviceWorker?.addEventListener('message', open);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', focus);
      navigator.serviceWorker?.removeEventListener('message', open);
    };
  }, [paired]);

  async function act(work: () => Promise<unknown>, message: string, stay = false) {
    setBusy(true);
    setNotice('');
    try {
      await work();
      if (!stay) select(null);
      setNotice(message);
      if (stay) window.scrollTo(0, 0);
      return true;
    } catch (err) {
      setNotice((err as Error).message || 'Could not confirm the action. Check the current state.');
      window.scrollTo(0, 0);
      return false;
    } finally {
      await refresh();
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 8500);
    return () => clearTimeout(timer);
  }, [notice]);

  const request =
    selection && 'request' in selection ? data?.approvals.find((a) => a.id === selection.request) : undefined;
  const sessionId = selection && 'session' in selection ? selection.session : request?.sessionId;
  const launch = selection && 'launch' in selection ? selection.launch : undefined;
  const watch = selection && 'watch' in selection ? selection.watch : undefined;
  const session = data?.sessions.find((s) =>
    watch ? s.watchId === watch : launch ? s.terminalId === launch : s.id === sessionId,
  );
  useEffect(() => {
    if ((watch || launch) && session) select({ session: session.id });
  }, [watch, launch, session]);
  const pending = data?.approvals ?? [];
  const chat = selection && 'chat' in selection ? data?.chats?.find((c) => c.id === selection.chat) : undefined;
  const sessions =
    data?.sessions
      .filter((s) => !pending.some((a) => a.sessionId === s.id))
      .sort((a, b) => b.updated.localeCompare(a.updated)) ?? [];

  const chats = data?.chats ?? [];
  const recent = chats.filter((c) => c.action !== 'decide');
  const decisions = chats.filter((c) => c.action === 'decide');
  function openChat(id: string) {
    select({ chat: id });
    setNotice('');
    window.scrollTo(0, 0);
  }

  function row(s: PhoneSession, a?: PhoneApproval) {
    return (
      <button
        className="row"
        key={a?.id ?? s.id}
        onClick={() => {
          select(a ? { request: a.id } : { session: s.id });
          setNotice('');
          window.scrollTo(0, 0);
        }}
      >
        <span className="name">
          <strong>
            {s.project}
            {s.watchId && data?.subscribed && <span className="following"> · Following</span>}
          </strong>
          <span>
            {agents[s.agent]}
            {a ? ' · ' + a.tool : s.title && ' · ' + s.title}
          </span>
        </span>
        <span className={a ? 'review' : s.status}>{a ? (a.questions ? 'Answer' : 'Review') : labels[s.status]}</span>
        <span aria-hidden>›</span>
      </button>
    );
  }

  return (
    <main className={chat ? 'thread' : !selection && data ? 'home' : undefined}>
      {!chat && (
        <header>
          <img src="/icon-192.png" alt="" width="36" height="36" />
          AgentVan
          <span className={offline ? 'error' : 'waiting'}>{offline ? 'Offline' : paired ? '● Connected' : ''}</span>
          {!offline && data?.battery && (
            <b className="battery">
              {data.battery.percent}%{data.battery.state === 'charging' && ' ⚡'}
            </b>
          )}
        </header>
      )}
      {offline && (
        <aside>
          Check Tailscale and make sure your computer is awake. <button onClick={refresh}>Retry</button>
        </aside>
      )}
      {notice && <aside role="status">{notice}</aside>}
      {paired === false ? (
        <Pair refresh={refresh} />
      ) : !data ? (
        !offline && <p>Connecting…</p>
      ) : selection ? (
        <>
          <button
            className="back"
            onClick={() => {
              select('review' in selection && selection.from ? { session: selection.from } : null);
              window.scrollTo(0, 0);
              setNotice('');
            }}
          >
            {'review' in selection && selection.from ? '‹ Back to session' : '‹ ' + tab}
          </button>
          {'newChat' in selection ? (
            <NewTask
              chat
              offline={offline}
              started={async (id) => {
                await refresh();
                select((current) => (current && 'newChat' in current ? { chat: id } : current));
                window.scrollTo(0, 0);
              }}
            />
          ) : 'chat' in selection ? (
            chat ? (
              <ChatDetail
                key={chat.id + chat.grant + chat.turnId}
                chat={chat}
                now={data.now}
                refresh={refresh}
                canContinue={data.canContinue}
                disabled={busy || offline}
                act={(work, notice) => act(work, notice, true)}
              />
            ) : (
              <p>Chat no longer shared with this phone.</p>
            )
          ) : 'review' in selection ? (
            <ProjectReview projects={data.reviews} initial={selection.project} />
          ) : 'compose' in selection ? (
            <NewTask
              offline={offline}
              started={(terminalId) => {
                select((current) => (current && 'compose' in current ? { launch: terminalId } : current));
                window.scrollTo(0, 0);
                void refresh();
              }}
            />
          ) : launch && !session ? (
            <>
              <h1>Starting task…</h1>
              <p role="status">
                Waiting for the agent to connect. If this takes a while, check the desktop for sign-in, project trust or
                hook review.
              </p>
            </>
          ) : !session ? (
            <p>This request or session is no longer active.</p>
          ) : (
            <>
              <small>
                {agents[session.agent]} ·{' '}
                {request ? (request.questions ? 'Question' : 'Permission required') : labels[session.status]}
              </small>
              <h1>{session.project}</h1>
              {session.title && <p>{session.title}</p>}
              {!request && canPush && session.status !== 'ended' && (
                <div className="actions follow">
                  <span>
                    Turn alerts
                    <br />
                    <span>Completion, errors and stops</span>
                  </span>
                  <button
                    aria-pressed={!!session.watchId && data.subscribed}
                    disabled={busy || offline}
                    onClick={() => {
                      const enabled = !(session.watchId && data.subscribed);
                      void act(
                        async () => {
                          if (!data.subscribed) await push(data);
                          await api('/api/sessions/' + encodeURIComponent(session.id) + '/watch', 'POST', { enabled });
                        },
                        enabled ? 'Following this session on this phone.' : 'Turn alerts off for this session.',
                        true,
                      );
                    }}
                  >
                    {session.watchId && data.subscribed ? 'Following' : data.subscribed ? 'Follow' : 'Enable & follow'}
                  </button>
                </div>
              )}
              {request ? (
                <Review
                  key={request.id}
                  agent={session.agent}
                  request={request}
                  skew={skew.current}
                  disabled={busy || offline}
                  answer={(answers) =>
                    act(() => api('/api/questions/' + request.id, 'POST', { answers }), 'Answer sent.')
                  }
                  decide={(decision) =>
                    act(
                      () => api('/api/approvals/' + request.id, 'POST', { decision }),
                      decision === 'deny'
                        ? 'Rejection sent.'
                        : request.preTool && session.agent === 'gemini'
                          ? 'Passed to Gemini for permission checks.'
                          : 'Approval sent.',
                    )
                  }
                />
              ) : (
                session.status === 'needs_permission' &&
                (pending.some((a) => a.sessionId === session.id) ? (
                  pending.filter((a) => a.sessionId === session.id).map((a) => row(session, a))
                ) : (
                  <aside>{session.question || 'Check the desktop for this request.'}</aside>
                ))
              )}
              {!request && session.reviewId && (
                <SessionStats
                  key={session.reviewId + session.id + (session.status === 'working' ? 'working' : session.updated)}
                  project={session.reviewId}
                  open={() => {
                    select({ review: true, project: session.reviewId, from: session.id });
                    window.scrollTo(0, 0);
                  }}
                />
              )}
              <Conversation key={session.id} session={session} expanded={!request} />
              {!request && session.action && (
                <Continue
                  key={session.id + (session.status === 'working' ? session.action.token : session.updated)}
                  session={session}
                  disabled={busy || offline}
                  send={(message) =>
                    act(
                      () =>
                        api('/api/sessions/' + encodeURIComponent(session.id) + '/continue', 'POST', {
                          ...session.action,
                          message,
                        }),
                      message ? 'Message sent to the session.' : 'Interrupt sent. The session remains open.',
                      true,
                    )
                  }
                />
              )}
              {!request && !data.canContinue && (
                <p>
                  To send messages, answer questions or stop a turn, select Allow Continue for this phone in desktop
                  Settings → Mobile approvals.
                </p>
              )}
            </>
          )}
        </>
      ) : (
        <>
          {tab === 'Review' ? (
            <ProjectReview projects={data.reviews} />
          ) : tab === 'More' ? (
            <>
              <h1>More</h1>
              {!offline && <HostStatus battery={data.battery} usage={data.usage} now={data.now} />}
              <footer>
                <small>Notifications</small>
                {data.subscribed && canPush && (
                  <button
                    disabled={busy || offline}
                    onClick={() => act(() => api('/api/push/test', 'POST'), 'Test sent. Check your notifications.')}
                  >
                    Send test notification
                  </button>
                )}
                {canPush ? (
                  <button
                    disabled={busy || offline}
                    onClick={() =>
                      act(() => push(data), data.subscribed ? 'Notifications off.' : 'Notifications enabled.')
                    }
                  >
                    {data.subscribed ? 'Turn off notifications' : 'Enable notifications'}
                  </button>
                ) : (
                  <p>Add AgentVan to your Home Screen and open it there to use notifications on supported devices.</p>
                )}
              </footer>
            </>
          ) : (
            <>
              <div className="actions session-heading">
                <h1>{tab}</h1>
                <button
                  className="primary"
                  disabled={offline || busy}
                  onClick={() => {
                    setNotice('');
                    select(tab === 'Chats' ? { newChat: true } : { compose: true });
                    window.scrollTo(0, 0);
                  }}
                >
                  {tab === 'Chats' ? '+ New chat' : '+ New task'}
                </button>
              </div>
              {pending.length + decisions.length > 0 && (
                <section className="needs">
                  <small>Needs you · {pending.length + decisions.length}</small>
                  <ChatList chats={decisions} open={openChat} now={data.now} />
                  {pending.map((a) => {
                    const s = data.sessions.find((s) => s.id === a.sessionId);
                    return s && row(s, a);
                  })}
                </section>
              )}
              {tab === 'Chats' ? (
                chats.length ? (
                  recent.length > 0 && (
                    <section>
                      <small>Recent chats</small>
                      <ChatList chats={recent} open={openChat} now={data.now} />
                    </section>
                  )
                ) : (
                  <section className="empty">
                    <h2>No shared chats yet</h2>
                    <p>
                      On your computer, go to Settings → Mobile approvals. Choose this phone and share a folder under
                      Chats.
                    </p>
                    <p>To start a chat here, enable Allow Continue and Allow new chats for that folder.</p>
                  </section>
                )
              ) : sessions.length ? (
                <section>
                  <small>Open on desktop · {sessions.length}</small>
                  {sessions.map((s) => row(s))}
                </section>
              ) : (
                !data.sessions.length && <p>No open sessions. Start a new task here or open an agent on desktop.</p>
              )}
            </>
          )}
          <nav aria-label="Main">
            {(Object.keys(icons) as Tab[]).map((name) => {
              const count = name === 'Chats' ? decisions.length : name === 'Sessions' ? pending.length : 0;
              return (
                <button
                  key={name}
                  aria-current={tab === name ? 'page' : undefined}
                  onClick={() => {
                    setTab(name);
                    setNotice('');
                    window.scrollTo(0, 0);
                  }}
                >
                  <svg
                    aria-hidden="true"
                    width="23"
                    height="23"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d={icons[name]} />
                  </svg>
                  {name}
                  {count > 0 && <b>{count}</b>}
                </button>
              );
            })}
          </nav>
        </>
      )}
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
