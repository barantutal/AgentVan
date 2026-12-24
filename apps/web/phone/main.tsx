import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { outbox } from './outbox.ts';
import { statusPoller } from './poll.ts';
import { mobileSnapshot, foregroundAlerts, feedback, isIOS, native } from './native.ts';
import { createRoot } from 'react-dom/client';
import type { ActivityAwaySummary, ActivityEventDTO, PhoneApproval, PhoneSession, PhoneState } from '@agentvan/shared';
import { AnswerQuestions, Continue } from './Continue.tsx';
import { api, agents, isDemo, PhoneError, Unpaired } from './api.ts';
import { ActivityTimeline } from './Activity.tsx';
import { ProjectReview } from './ProjectReview.tsx';
import { HostStatus } from './HostStatus.tsx';
import { ChatDetail, ChatList } from './Chats.tsx';
import { matchesChat, useChatPins } from '../src/chatTools.ts';
import { countUnsavedDrafts, retainPhoneDrafts, syncPhoneDrafts } from '../src/chatDrafts.ts';
import { Conversation } from './Conversation.tsx';
import { SessionStats } from './SessionStats.tsx';
import { NewTask } from './NewTask.tsx';
import { buildPhoneRoutes, PhoneRoutesRail, type PhoneRouteItem } from './PhoneRoutes.tsx';
import './style.css';

const fragment = new URLSearchParams(location.hash.slice(1));
if (isIOS) document.documentElement.classList.add('ios');
if (location.hash) history.replaceState(null, '', '/');
const labels: Record<string, string> = {
  working: 'Working',
  waiting: 'Done',
  needs_permission: 'Awaiting approval',
  starting: 'Starting',
  error: 'Error',
  ended: 'Stopped',
  unknown: 'Unknown',
};
const appleBrowser = /iPhone|iPad/.test(navigator.userAgent) && !matchMedia('(display-mode: standalone)').matches;
const canPush = !isDemo && !native && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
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
          feedback?.('success');
          fragment.delete('pair');
          refresh();
        } catch (err) {
          feedback?.('error');
          if (err instanceof PhoneError && err.status === 400) {
            fragment.delete('pair');
            setCode('');
            setError('Code invalid or expired. Choose New code on your computer and enter the eight digits here.');
          } else {
            setError('Connection interrupted. Check Tailscale and retry.');
            refresh();
          }
        } finally {
          setBusy(false);
        }
      }}
    >
      <small>Connected · Confirm this phone</small>
      <h1>Pair your phone</h1>
      {appleBrowser && !native && (
        <aside>For alerts, tap Share → Add to Home Screen, then open AgentVan from there before pairing.</aside>
      )}
      <p>Check that <strong>{location.host}</strong> matches your computer. Pairing lets this phone see open sessions.</p>
      {!fragment.has('pair') && <p>On your computer, open Settings → Mobile approvals → Pair phone.</p>}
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
        {busy ? 'Pairing…' : 'Pair this device'}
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
    if (isDemo) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const left = isDemo ? Infinity : Math.max(0, Math.ceil((request.expires - now - skew) / 1000));
  return (
    <>
      {isDemo ? <aside>Simulated request. Your choice only changes the sample session.</aside> : <aside>
        {left ? `${request.preTool ? 'CLI resumes' : 'Returns to desktop'} in ${left}s` : 'Request expired'}
      </aside>}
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
  Activity: 'M3 12h4l3-7 4 14 3-7h4',
  Sessions: 'M3 5h18v14H3zM7 9l3 3-3 3m6 0h4',
  Review: 'M14 3H5v18h14V8l-5-5Zm0 0v5h5M8 14l3 3 5-6',
  More: 'M5 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm7 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm7 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z',
};
type Tab = keyof typeof icons;

function TabIcon({ name }: { name: Tab }) {
  return (
    <svg aria-hidden="true" width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={icons[name]} />
    </svg>
  );
}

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
  const [lastSyncedAt, setLastSyncedAt] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | { text: string; tone: 'success' | 'error' }>('');
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const { pins, toggle } = useChatPins();
  const outgoing = useSyncExternalStore(outbox.subscribe, outbox.snapshot);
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
  const failures = useRef(0);
  const retryStatus = useRef<() => void>(() => {});
  const [alerts] = useState(foregroundAlerts);
  useEffect(() => {
    if (!native || isDemo) return;
    const bridge = window as Window & { agentvanUnsaved?: () => boolean };
    bridge.agentvanUnsaved = () => outbox.snapshot().length > 0 || countUnsavedDrafts() > 0;
    return () => { delete bridge.agentvanUnsaved; };
  }, []);
  const skew = useRef(0);
  useEffect(() => {
    if (!native) return;
    const bridge = window as Window & { agentvanSnapshot?: ReturnType<typeof mobileSnapshot> | null };
    if (paired === false) {
      alerts();
      bridge.agentvanSnapshot = null;
    } else if (data) {
      const snapshot = mobileSnapshot(data.chats ?? [], Date.now());
      bridge.agentvanSnapshot = isDemo ? snapshot : Object.assign(snapshot, {
        machineId: data.machineId, offline, alert: alerts(data), iosAlerts: data.iosAlerts, iosActivity: data.iosActivity,
      });
    }
    return () => { delete bridge.agentvanSnapshot; };
  }, [paired, data, offline]);

  async function refresh() {
    const n = ++version.current;
    try {
      const result = await api<PhoneState>('/api/state');
      if (n !== version.current) return;
      failures.current = 0;
      skew.current = result.now - Date.now();
      const allowed = result.canContinue ? result.chats ?? [] : [];
      retainPhoneDrafts(allowed);
      if (!isDemo) syncPhoneDrafts(allowed, result.draftKeys, () => setNotice('Could not save or restore a draft. Keep this page open.'));
      outbox.reconcile(allowed);
      setData(result);
      setPaired(true);
      setOffline(false);
      setLastSyncedAt(Date.now());
      if (!document.hidden && allowed.length) {
        void outbox.dispatch(allowed, async item => {
          await api('/api/chat/' + encodeURIComponent(item.chat), 'POST', {
            grant: item.grant, turnId: item.turnId, action: item.action, text: item.text,
            messageId: item.action === 'queue' ? item.id : undefined,
          });
          setNotice(item.action === 'queue' ? 'Offline message queued.' : 'Offline message sent.');
        });
      }
    } catch (e) {
      if (n !== version.current) return;
      if (e instanceof Unpaired) {
        failures.current = 0;
        retainPhoneDrafts([]);
        if (!isDemo) syncPhoneDrafts([], undefined, () => setNotice('Could not save or restore a draft. Keep this page open.'));
        outbox.reconcile([]);
        setPaired(false);
        select((current) => (current && ('request' in current || 'chat' in current) ? current : null));
        setQuery('');
        setData(undefined);
        setOffline(false);
      } else {
        failures.current++;
        setOffline(true);
      }
    }
  }

  useEffect(() => {
    const poll = statusPoller(refresh, () => failures.current, () => !document.hidden, paired);
    const focus = () => { void poll.restart(); };
    retryStatus.current = focus;
    const navigate = (target: { chat: string } | { watch: string } | { request: string }) => {
      setTab('chat' in target ? 'Chats' : 'Sessions');
      select(target);
      window.scrollTo(0, 0);
      setNotice('');
      void refresh();
    };
    const open = ({ data }: MessageEvent) => {
      if (data?.chat) navigate({ chat: data.chat });
      else if (data?.watch) navigate({ watch: data.watch });
      else if (data?.request) navigate({ request: data.request });
    };
    const hash = () => {
      const chat = new URLSearchParams(location.hash.slice(1)).get('chat');
      if (!chat) return;
      history.replaceState(null, '', isDemo ? location.pathname : '/');
      navigate({ chat });
    };
    const iosOpen = (event: Event) => {
      const ref = (event as CustomEvent).detail;
      if (typeof ref !== 'string' || !/^[a-f0-9]{32}$/.test(ref)) return;
      void api<Parameters<typeof navigate>[0]>('/api/push/ios/' + ref).then(navigate,
        () => setNotice('Notification expired or unavailable. Check your connection and shared chats.'));
    };
    if (native && !isDemo) window.addEventListener('agentvan-push', iosOpen);
    window.addEventListener('hashchange', hash);
    window.addEventListener('online', focus);
    if (native && !isDemo) window.addEventListener('agentvan-widget-sync', focus);
    if (paired !== false) focus();
    document.addEventListener('visibilitychange', focus);
    if (!isDemo) navigator.serviceWorker?.addEventListener('message', open);
    return () => {
      poll.stop();
      document.removeEventListener('visibilitychange', focus);
      window.removeEventListener('hashchange', hash);
      window.removeEventListener('agentvan-push', iosOpen);
      window.removeEventListener('online', focus);
      window.removeEventListener('agentvan-widget-sync', focus);
      if (!isDemo) navigator.serviceWorker?.removeEventListener('message', open);
    };
  }, [paired]);

  async function act(work: () => Promise<unknown>, message: string, stay = false) {
    setBusy(true);
    setNotice('');
    try {
      await work();
      if (!stay) select(null);
      setNotice({ text: message, tone: 'success' });
      feedback?.('success');
      if (stay) window.scrollTo(0, 0);
      return true;
    } catch (err) {
      setNotice({ text: (err as Error).message || 'Could not confirm the action. Check the current state.', tone: 'error' });
      feedback?.('error');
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
  const results = chats.filter(c => c.action !== 'decide' && matchesChat(query, c.title, c.project, agents[c.agent] ?? c.agent));
  const recent = results.filter(c => !c.archived && !pins.has(c.id));
  const pinned = results.filter(c => !c.archived && pins.has(c.id));
  const archived = results.filter(c => c.archived);
  const decisions = chats.filter((c) => c.action === 'decide');
  const liveRouteItems = buildPhoneRoutes(pending, chats, data?.sessions ?? []);
  const openPhoneRoute = (item: PhoneRouteItem) => {
    feedback?.('selection');
    setNotice('');
    window.scrollTo(0, 0);
    if (item.kind === 'approval') select({ request: item.targetId });
    else if (item.kind === 'chat') select({ chat: item.targetId });
    else select({ session: item.targetId });
  };
  const lastSyncLabel = lastSyncedAt
    ? new Date(lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '';
  const activityScopeKey = data
    ? [
        data.sharedChatFolders ?? 0,
        [...new Set(chats.map((c) => c.grant))].sort().join(','),
        data.sessions.map((s) => s.id).sort().join(','),
      ].join('|')
    : '';
  function openChat(id: string) {
    select({ chat: id });
    setNotice('');
    window.scrollTo(0, 0);
  }
  function syncActivityBadge(away: ActivityAwaySummary, rev: number) {
    setData((prev) =>
      prev
        ? {
            ...prev,
            activityUnread: away.unreadCount,
            activityAttention: away.needsAttention,
            activityRev: Math.max(prev.activityRev ?? 0, rev),
          }
        : prev,
    );
  }
  function openActivityEvent(event: ActivityEventDTO) {
    if (!data) return;
    if (event.source === 'chat') {
      const targetChat = data.chats.find((c) => c.id === event.targetId);
      if (targetChat) {
        select({ chat: targetChat.id });
        setNotice(
          (event.type === 'approval_requested' || event.type === 'question_received') &&
            event.resolved &&
            targetChat.action !== 'decide'
            ? 'This request has already been resolved.'
            : '',
        );
        window.scrollTo(0, 0);
        return;
      }
      feedback?.('error');
      setNotice({ text: 'This chat is no longer available or shared with this device.', tone: 'error' });
      void refresh();
      return;
    }
    const isRequestEvent = event.type === 'approval_requested' || event.type === 'question_received';
    if (isRequestEvent && !event.resolved) {
      const matchingApproval = data.approvals.find(
        (a) => (event.requestId && a.id === event.requestId) || a.sessionId === event.targetId,
      );
      if (matchingApproval) {
        select({ request: matchingApproval.id });
        setNotice('');
        window.scrollTo(0, 0);
        return;
      }
    }
    const targetSession = data.sessions.find((s) => s.id === event.targetId);
    if (targetSession) {
      select({ session: targetSession.id });
      setNotice(isRequestEvent && event.resolved ? 'This request has already been resolved.' : '');
      window.scrollTo(0, 0);
      return;
    }
    feedback?.('error');
    setNotice({
      text: isRequestEvent
        ? 'This request is no longer pending and its terminal session has ended.'
        : 'This terminal session has ended on desktop.',
      tone: 'error',
    });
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
          <img src={isDemo ? import.meta.env.VITE_DEMO_ICON : '/icon-192.png'} alt="" width="36" height="36" />
          AgentVan
          <span className={offline ? 'error' : 'waiting'}>{isDemo ? 'Sample data' : offline ? 'Offline' : paired ? '● Connected' : ''}</span>
          {!offline && data?.battery && (
            <b className="battery">
              {data.battery.percent}%{data.battery.state === 'charging' && ' ⚡'}
            </b>
          )}
        </header>
      )}
      {offline && (
        <aside className={chat ? 'offline-banner' : undefined}>
          {chat
            ? `Offline${lastSyncLabel ? ` · Last updated ${lastSyncLabel}` : ''} · Approvals paused until reconnected.`
            : `Offline${lastSyncLabel ? ` · Last updated ${lastSyncLabel}` : ''}. Reconnecting automatically; approvals are disabled while offline.`}
          <button onClick={() => retryStatus.current()}>Retry now</button>
        </aside>
      )}
      {notice && (
        <aside role="status" data-tone={typeof notice === 'string' ? undefined : notice.tone}>
          {typeof notice === 'string' ? notice : notice.text}
        </aside>
      )}
      {paired === false ? (
        <Pair refresh={() => retryStatus.current()} />
      ) : !data ? (
        !offline && <p className="loading" role="status">Connecting…</p>
      ) : selection ? (
        <>
          <div className={chat ? 'thread-actions' : undefined}>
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
            {chat && <>
              {!chat.archived && <button aria-pressed={pins.has(chat.id)} onClick={() => {
                toggle(chat.id);
                feedback?.('selection');
              }}>
                {pins.has(chat.id) ? 'Unpin' : 'Pin'}
              </button>}
              {(data.subscribed || canPush) && <button aria-pressed={!!chat.following} disabled={busy || offline}
                title="Notify me when this chat finishes, stops or fails"
                onClick={() => void act(async () => {
                  if (!data.subscribed) await push(data);
                  await api('/api/chat/' + encodeURIComponent(chat.id) + '/watch', 'POST',
                    { enabled: !chat.following, grant: chat.grant });
                }, chat.following ? 'Chat alerts off.' : 'Following this chat for completion, errors and stops.', true)}>
                {chat.following ? 'Following' : data.subscribed ? 'Follow' : 'Enable alerts'}
              </button>}
            </>}
          </div>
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
                key={chat.id + chat.grant}
                chat={chat}
                refresh={refresh}
                canContinue={data.canContinue}
                offline={offline}
                busy={busy || outgoing.some(i => i.chat === chat.id && i.status === 'sending')}
                outgoing={outgoing.filter(i => i.chat === chat.id)}
                act={(work, notice) => act(work, notice, true)}
              />
            ) : (
              <p>{offline ? 'Waiting for connection to load this chat…' : 'Chat no longer shared with this phone.'}</p>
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
            <aside role="status">
              {'request' in selection
                ? 'This approval request was already resolved on another device or expired.'
                : 'This request or session is no longer active.'}
            </aside>
          ) : (
            <>
              <small>
                {agents[session.agent]} ·{' '}
                {request ? (request.questions ? 'Question' : 'Permission required') : labels[session.status]}
              </small>
              <h1>{session.project}</h1>
              {session.title && <p>{session.title}</p>}
              {!request && (canPush || data.iosAlerts) && session.status !== 'ended' && (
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
          {tab === 'Activity' ? (
            <ActivityTimeline
              offline={offline}
              activityRev={data.activityRev}
              scopeKey={activityScopeKey}
              now={data.now}
              onOpen={openActivityEvent}
              onSyncBadge={syncActivityBadge}
            />
          ) : tab === 'Review' ? (
            <ProjectReview projects={data.reviews} />
          ) : tab === 'More' ? (
            <>
              <h1>More</h1>
              {!offline && <HostStatus battery={data.battery} usage={data.usage} now={data.now} />}
              {!isDemo && data.canContinue && <footer>
                <small>Chat drafts</small>
                <p>Keep unsent replies encrypted on this device. Reopen AgentVan online to restore them. Files, answers and offline sends stay in memory.</p>
                <button disabled={offline || busy} aria-pressed={!!data.draftKeys}
                  onClick={() => act(() => api('/api/drafts', 'POST', { enabled: !data.draftKeys }),
                    data.draftKeys ? 'Saved copies removed. Current drafts stay in memory.' : 'Saving text drafts on this device.')}>
                  {data.draftKeys ? 'Stop saving and remove saved copies' : 'Save text drafts'}
                </button>
              </footer>}
              {isDemo ? <footer>
                <small>Demo mode</small>
                <p>Replies and actions are simulated on this device. Exit Demo to clear this workspace and connect to your computer.</p>
              </footer> : <footer>
                <small>Notifications</small>
                {data.subscribed && (canPush || data.iosAlerts) && (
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
                  <p>{navigator.userAgent.includes('AgentVanAPNs/1')
                    ? data.iosAlerts ? 'iOS push notifications enabled. Follow chats or sessions for results.' :
                      'Open the network menu and choose Push notifications to enable iOS alerts.'
                    : native ? navigator.userAgent.includes('ForegroundAlerts/1')
                    ? 'In the network menu on iOS or the top More menu on Android, choose Foreground alerts for this app or Set up background alerts for Web Push.'
                    : 'For Web Push alerts, pair the phone web app separately in your browser.' :
                    'Add AgentVan to your Home Screen and open it there to use notifications on supported devices.'}</p>
                )}
              </footer>}
            </>
          ) : (
            <>
              <div className="actions session-heading">
                <h1>{tab}</h1>
                <button
                  className="primary"
                  disabled={offline || busy || (tab === 'Chats' && data.canCreateChat === false)}
                  onClick={() => {
                    setNotice('');
                    select(tab === 'Chats' ? { newChat: true } : { compose: true });
                    window.scrollTo(0, 0);
                  }}
                >
                  {tab === 'Chats' ? '+ New chat' : '+ New task'}
                </button>
              </div>
              {tab === 'Chats' && outgoing.length > 0 && <section>
                <small>Outbox · {outgoing.length}</small>
                <ChatList chats={chats.filter(c => outgoing.some(i => i.chat === c.id))} open={openChat} now={data.now} />
              </section>}
              {tab === 'Chats' && data.canCreateChat === false && chats.length > 0 &&
                <p>New chats require an available agent, Allow Continue and Allow new chats for a shared folder on desktop.</p>}
              {liveRouteItems.length > 0 && (
                <PhoneRoutesRail items={liveRouteItems} onOpen={openPhoneRoute} />
              )}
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
                  <>
                    <input ref={search} type="search" aria-label="Search chats" placeholder="Search chats, projects or agents"
                      value={query} onChange={e => setQuery(e.target.value)} />
                    {query.trim() && !results.length && (isIOS ? (
                      <section className="empty">
                        <TabIcon name="Chats" />
                        <h2 role="status">No matching chats</h2>
                        <p>Try another chat, project or agent name.{decisions.length > 0 && ' Chats in Needs you stay visible above.'}</p>
                        <button onClick={() => { setQuery(''); search.current?.focus(); }}>Clear search</button>
                      </section>
                    ) : <p>No matching chats outside Needs you.</p>)}
                    {pinned.length > 0 && <section>
                      <small>Pinned</small>
                      <ChatList chats={pinned} open={openChat} now={data.now} />
                    </section>}
                    {recent.length > 0 && (
                      <section>
                        <small>Recent chats</small>
                        <ChatList chats={recent} open={openChat} now={data.now} />
                      </section>
                    )}
                    {archived.length > 0 && <details open={!!query.trim()}>
                      <summary>Archived · {archived.length}</summary>
                      <ChatList chats={archived} open={openChat} now={data.now} />
                    </details>}
                  </>
                ) : (
                  <section className="empty">
                    {isIOS && <TabIcon name="Chats" />}
                    <small>✓ Phone paired</small>
                    {data.sharedChatFolders ? <>
                      <h2>Folder shared</h2>
                      <p>Start a chat in the shared folder on your computer{data.canCreateChat ? ' or tap + New chat above' : ''}.</p>
                    </> : <>
                      <h2>Share your first folder</h2>
                      <p>On your computer, open Settings → Mobile approvals. Under this phone, open Chats, choose a project and click Allow.</p>
                      <p>Your conversations will appear here automatically.</p>
                    </>}
                    {!data.canCreateChat && <p>Optional · To start chats here, enable Allow Continue for this phone and Allow new chats for the folder. Check that an agent is available.</p>}
                    <button disabled={offline || busy} onClick={refresh}>Check again</button>
                  </section>
                )
              ) : sessions.length ? (
                <section>
                  <small>Open on desktop · {sessions.length}</small>
                  {sessions.map((s) => row(s))}
                </section>
              ) : (
                !data.sessions.length && (isIOS ? (
                  <section className="empty">
                    <TabIcon name="Sessions" />
                    <h2>No open sessions</h2>
                    <p>Tap + New task above or open an agent on desktop.</p>
                  </section>
                ) : <p>No open sessions. Start a new task here or open an agent on desktop.</p>)
              )}
            </>
          )}
          <nav aria-label="Main">
            {(Object.keys(icons) as Tab[]).map((name) => {
              const count =
                name === 'Chats'
                  ? decisions.length
                  : name === 'Activity'
                    ? data.activityUnread ?? 0
                    : name === 'Sessions'
                      ? pending.length
                      : 0;
              return (
                <button
                  key={name}
                  aria-current={tab === name ? 'page' : undefined}
                  onClick={() => {
                    if (tab !== name) feedback?.('selection');
                    setTab(name);
                    setNotice('');
                    window.scrollTo(0, 0);
                  }}
                >
                  <TabIcon name={name} />
                  {name}
                  {count > 0 && <b>{count > 99 ? '99+' : count}</b>}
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
