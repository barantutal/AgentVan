import { phoneChatRestriction, type ChatSummary, type MobileSettings, type PairingCode } from '@agentvan/shared';
import { QRCodeSVG } from 'qrcode.react';
import { useEffect, useRef, useState } from 'react';
import { useStore } from '../store.ts';
import { api } from '../api.ts';

const button =
  'rounded-md border border-border bg-raised px-2.5 py-1.5 text-xs text-text hover:bg-hover disabled:opacity-50';

function CopyButton({ value, label }: { value: string; label: string }) {
  const [status, setStatus] = useState('');
  return <button className={button} onClick={async () => {
    try { await navigator.clipboard.writeText(value); setStatus('Copied'); }
    catch { setStatus('Copy failed · Select the text'); }
  }}>{status || label}</button>;
}

export function ContinueOnPhone({ chat }: { chat: ChatSummary }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [state, setState] = useState<MobileSettings | null>();
  const agents = useStore(s => s.chatAgents);
  const devices = state?.devices.filter(d => d.chatProjects.some(p => !p.unavailable && p.path === chat.cwd));
  const link = state?.running && state.origin && devices?.length
    ? state.origin + '/#chat=' + encodeURIComponent(chat.id) : undefined;
  const reply = chat.agent !== 'gemini' && chat.sessionId && agents?.includes(chat.agent) &&
    !phoneChatRestriction(chat.antigravityProfile ?? chat.codexProfile ?? chat.claudeProfile, chat.permission);
  return <>
    <button aria-label="Continue on phone" title="Continue on phone" className="rounded-md p-2 hover:bg-hover"
      onClick={() => {
        setState(undefined);
        dialog.current?.showModal();
        api.mobile().then(setState, () => setState(null));
      }}>
      <svg width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" fill="none" strokeWidth="1.8" aria-hidden>
        <rect x="5" y="2" width="14" height="20" rx="3" /><path d="M10 18h4" />
      </svg>
    </button>
    <dialog ref={dialog} aria-label="Continue on phone" className="m-auto w-96 max-w-[92vw] space-y-3 rounded-xl border border-border bg-panel p-5 text-sm text-text backdrop:bg-black/40">
      <h2 className="font-semibold">Continue on phone</h2>
      {state === undefined ? <p>Checking shared folders…</p> : !state ? <p>Could not load mobile settings.</p> :
        link ? <>
          <p>Scan with a paired phone. Opening this link still requires access to the shared folder.</p>
          <QRCodeSVG value={link} size={192} marginSize={4} className="mx-auto rounded-lg" />
          <code className="block select-all break-all text-xs text-muted">{link}</code>
          {devices?.map(d => <p key={d.id} className="break-words">{d.name} · {d.canContinue && reply ? 'Replies enabled' : 'View only'}</p>)}
        </> : <p>{!state.running || !state.devices.length ? 'Enable mobile access and pair your phone in Settings.' :
          'Under your phone, open Chats and allow this folder. Enable Allow Continue to reply.'}</p>}
      {!link && <code className="block break-all text-xs">{chat.cwd}</code>}
      <div className="flex flex-wrap justify-end gap-2">
        {link && <CopyButton value={link} label="Copy link" />}
        <button className={button} onClick={() => { dialog.current?.close(); useStore.getState().setSettingsTab('mobile'); }}>Mobile settings</button>
        <button className={button} onClick={() => dialog.current?.close()}>Close</button>
      </div>
    </dialog>
  </>;
}

function ProjectAccess({
  device,
  review = false,
  chat = false,
  expanded = false,
  change,
}: {
  device: MobileSettings['devices'][number];
  review?: boolean;
  chat?: boolean;
  expanded?: boolean;
  change: (action: 'allow-project' | 'remove-project' | 'allow-chat' | 'remove-chat' | 'allow-new-chats' | 'deny-new-chats' | 'allow-git-handoff' | 'deny-git-handoff' | 'allow-review' | 'remove-review', project: string) => void;
}) {
  const [paths, setPaths] = useState<string[]>();
  const [project, setProject] = useState('');
  const [error, setError] = useState(false);
  const grants = chat ? device.chatProjects ?? [] : review ? device.reviews : device.projects;
  const choices = paths?.filter((path) => !grants.some((p) => p.path === path));
  return (
    <details
      open={expanded || undefined}
      className="mt-2"
      onToggle={(e) => {
        if (!e.currentTarget.open) return;
        setError(false);
        const folders = chat ? Object.values(useStore.getState().chats).map(c => c.cwd) : [];
        Promise.all([api.projects(), review ? api.runList() : []]).then(
          ([rows, runs]) => setPaths([...new Set([...folders, ...rows.map((p) => p.path), ...runs.map((r) => r.cwd)])]),
          () => setError(true),
        );
      }}
    >
      <summary className="cursor-pointer text-text">
        {chat ? 'Chats' : review ? 'Review' : 'New tasks'} · {grants.length || 'Off'}
      </summary>
      {chat ? (
        <p className="my-2">Share past and future chats in these folders. With Allow Continue, this phone can also send messages,
          stop turns, answer questions and review file edits. Allow new chats also lets it start agents in
          the selected folder using your account. This requires Continue.</p>
      ) : review ? (
        <p className="my-2">
          Share tracked Git changes and orchestration details with this phone. Diffs and tasks can include sensitive
          text. Review is read-only.
        </p>
      ) : (
        <p className="my-2">
          Allow this phone to start agents in selected folders. Codex can edit files and run commands in the workspace.
          Other agents start in manual mode. Agents may access other files and use your account credits.
        </p>
      )}
      {grants.map((p) => (
        <div key={p.id} className="mb-2 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <code className="break-all text-text">{p.path} · {p.id.slice(0, 6)}</code>
            {chat && device.chatProjects.find(g => g.id === p.id)?.unavailable &&
              <p className="text-error">Folder unavailable. Check its location and share it again.</p>}
            {chat && <label className="mt-1 flex items-center gap-2">
              <input type="checkbox" checked={!!device.chatProjects.find(g => g.id === p.id)?.create}
                onChange={e => change(e.target.checked ? 'allow-new-chats' : 'deny-new-chats', p.id)} />
              Allow new chats
            </label>}
            {chat && <label className="mt-1 flex items-start gap-2">
              <input type="checkbox" checked={!!device.chatProjects.find(g => g.id === p.id)?.gitHandoff}
                onChange={e => change(e.target.checked ? 'allow-git-handoff' : 'deny-git-handoff', p.id)} />
              <span>Allow Git handoff
                <span className="block text-attention">With Continue, this device can read tracked changes. With new chats enabled,
                  it can also write code to a clean checkout without another prompt here.</span>
              </span>
            </label>}
          </div>
          <button className={button} onClick={() => {
            if (chat && !window.confirm(`Stop sharing ${p.path}? This clears mobile drafts, queued Outbox messages and notification watches for this folder. To restrict new chats or Git handoff without losing them, use the checkboxes instead.`)) return;
            change(chat ? 'remove-chat' : review ? 'remove-review' : 'remove-project', p.id);
          }}>
            Remove
          </button>
        </div>
      ))}
      {error ? (
        <p role="alert" className="text-error">
          Could not load projects. Reopen to retry.
        </p>
      ) : choices?.length === 0 ? (
        <p>No more projects. Open a project on desktop first.</p>
      ) : (
        <div className="flex gap-2">
          <select
            aria-label={chat ? 'Project for chats' : review ? 'Project for review' : 'Project for new tasks'}
            className="min-w-0 flex-1 rounded-md border border-border bg-bg px-2 text-text"
            value={project}
            onChange={(e) => setProject(e.target.value)}
          >
            <option value="">{paths ? 'Choose a recent project…' : 'Loading…'}</option>
            {choices?.map((path) => (
              <option key={path} value={path}>
                {path}
              </option>
            ))}
          </select>
          <button
            className={button}
            disabled={!project || !choices?.includes(project)}
            onClick={() => {
              change(chat ? 'allow-chat' : review ? 'allow-review' : 'allow-project', project);
              setProject('');
            }}
          >
            Allow
          </button>
        </div>
      )}
      {project && <code className="mt-1 block break-all">{project}</code>}
    </details>
  );
}

export function MobilePanel() {
  const [state, setState] = useState<MobileSettings>();
  const [url, setUrl] = useState('');
  const [invite, setInvite] = useState<PairingCode>();
  const [justPaired, setJustPaired] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.mobile().then(setState, () => setError('Could not load mobile settings.'));
  }, []);
  useEffect(() => {
    if (!invite) return;
    const timer = setInterval(() => {
      if (Date.now() >= invite.expires) return setInvite(undefined);
      api
        .mobile()
        .then((next) => {
          const added = next.devices.find(d => !state?.devices.some(old => old.id === d.id));
          if (added) {
            setJustPaired(added.id);
            setInvite(undefined);
          }
          setState(next);
        })
        .catch(() => {});
    }, 2500);
    return () => clearInterval(timer);
  }, [invite, state]);

  async function run(action: Parameters<typeof api.mobileAction>[0] | 'pair', id?: string, project?: string) {
    setBusy(true);
    setError('');
    try {
      if (action === 'pair') {
        setJustPaired(undefined);
        setInvite(await api.mobilePair());
      }
      else {
        setState(await api.mobileAction(action, { id, project, origin: url.trim().replace(/\/$/, '') }));
        setInvite(undefined);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const command = `tailscale serve --bg --https=8443 http://127.0.0.1:${state?.port}`;
  return (
    <fieldset disabled={busy} className="min-w-0 space-y-2 text-xs leading-relaxed text-muted">
      <legend className="mb-1 text-[13px] font-medium text-text">Mobile approvals</legend>
      {state && !state.running && (
        <>
          <p>
            1. Connect both devices to your Tailscale network. Run this on your computer using a free HTTPS port.
          </p>
          <code className="block select-all rounded-md bg-bg p-2 break-all">{command}</code>
          {state && <CopyButton value={command} label="Copy command" />}
          <p>2. Paste the private HTTPS URL printed by Tailscale, including the port.</p>
          <div className="flex gap-2">
            <input
              className="min-w-0 flex-1 rounded-md border border-border bg-bg px-2 text-text"
              type="url"
              aria-label="Tailscale Serve URL"
              value={url}
              placeholder="https://mac.example.ts.net:8443"
              onChange={(e) => setUrl(e.target.value)}
            />
            <button className={button} disabled={!url.trim()} onClick={() => run('enable')}>
              Enable
            </button>
          </div>
          {state.origin && (
            <p className="text-error">
              Listener stopped. Check port {state.port} and retry with {state.origin}.
            </p>
          )}
        </>
      )}
      {state?.running && (
        <>
          <p className="break-all text-text">{state.origin}</p>
          <p>{state.devices.length ? 'Open Chats under your phone to share a folder. Enable Allow Continue to reply.' :
            '3. Choose Pair phone below, then scan the code on your phone.'}</p>
          <p>
            Paired phones can see battery status and provider usage limits. They can also browse indexed conversations
            and follow turns in open agent tabs. New Claude Code and Codex sessions can wait up to
            two minutes for a decision before prompting locally. Allow Continue only on trusted devices. They can send
            instructions to agents, answer supported questions and interrupt active turns.
          </p>
          <label className="flex items-start gap-2 rounded-lg border border-border p-2">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={state.googleReviews}
              onChange={(e) => run(e.target.checked ? 'enable-google-reviews' : 'disable-google-reviews')}
            />
            <span>
              <b className="text-text">Review Gemini and Antigravity tool calls on paired phones</b>
              <br />
              Hold supported commands and file edits for up to two minutes before normal CLI checks, even in auto mode.
              Gemini may still ask on desktop. Questions use Allow Continue separately.
            </span>
          </label>
          {state.devices.slice().sort((a, b) => Number(b.id === justPaired) - Number(a.id === justPaired)).map((device) => (
            <div key={device.id} className="rounded-lg border border-border p-2">
              {device.id === justPaired && <p role="status" className="mb-2 text-text">
                {device.chatProjects.length ? 'Folder shared. Open Chats on your phone.' :
                  'Phone paired. Choose a folder under Chats below to see its conversations on your phone.'}
              </p>}
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 break-words">
                  <b className="text-text">{device.name}</b> · {device.subscribed ? 'Push on' : 'Push off'}
                  <div>Paired {new Date(device.paired).toLocaleString()}</div>
                </div>
                <button
                  className={button}
                  onClick={() => run(device.canContinue ? 'deny-continue' : 'allow-continue', device.id)}
                >
                  {device.canContinue ? 'Disable Continue' : 'Allow Continue'}
                </button>
                <button className={button} onClick={() => run('revoke', device.id)}>
                  Revoke
                </button>
              </div>
              <ProjectAccess device={device} chat expanded={device.id === justPaired} change={(action, project) => run(action, device.id, project)} />
              <ProjectAccess device={device} change={(action, project) => run(action, device.id, project)} />
              <ProjectAccess device={device} review change={(action, project) => run(action, device.id, project)} />
            </div>
          ))}
          {invite && (
            <div className="flex items-center gap-3 rounded-lg border border-border p-2">
              <QRCodeSVG
                value={state.origin + '/#pair=' + invite.code}
                size={128}
                marginSize={4}
                className="shrink-0"
              />
              <div>
                In the AgentVan app, tap <b>Scan QR code</b>. For browser alerts on iPhone, add the site to
                your Home Screen first, then open it and enter this code.
                <div className="font-mono text-lg tracking-wider text-text">{invite.code}</div>
                One use · valid for 5 minutes
              </div>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <button className={button} onClick={() => run('pair')}>
              {invite ? 'New code' : 'Pair phone'}
            </button>
            <button className={button} onClick={() => run(state.routing ? 'pause' : 'resume')}>
              {state.routing ? 'Pause approvals' : 'Resume approvals'}
            </button>
            <button className={button} onClick={() => run('disable')}>
              Disable & revoke all
            </button>
          </div>
        </>
      )}
      {error && (
        <p className="text-error" role="alert">
          {error}
        </p>
      )}
    </fieldset>
  );
}

export function MobilePending() {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const refresh = () =>
      api
        .mobile()
        .then((s) => setCount(s.pending))
        .catch(() => setCount(0));
    void refresh();
    const timer = setInterval(refresh, 2500);
    return () => clearInterval(timer);
  }, []);
  if (!count) return null;
  return (
    <button
      className="fixed right-4 top-14 z-40 rounded-lg border border-border bg-panel px-4 py-2 text-xs text-attention shadow-lg"
      onClick={() =>
        void api
          .mobileAction('release')
          .then(() => setCount(0))
          .catch(() => {})
      }
    >
      Waiting for phone ({count}) · Release all to CLI
    </button>
  );
}
