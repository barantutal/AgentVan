import type { MobileSettings, PairingCode } from '@agentvan/shared';
import { QRCodeSVG } from 'qrcode.react';
import { useEffect, useState } from 'react';
import { api } from '../api.ts';

const button =
  'rounded-md border border-border bg-raised px-2.5 py-1.5 text-xs text-text hover:bg-hover disabled:opacity-50';

export function MobilePanel() {
  const [state, setState] = useState<MobileSettings>();
  const [url, setUrl] = useState('');
  const [invite, setInvite] = useState<PairingCode>();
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
          if (next.devices.some((d) => !state?.devices.some((old) => old.id === d.id))) setInvite(undefined);
          setState(next);
        })
        .catch(() => {});
    }, 2500);
    return () => clearInterval(timer);
  }, [invite, state]);

  async function run(action: Parameters<typeof api.mobileAction>[0] | 'pair', id?: string) {
    setBusy(true);
    setError('');
    try {
      if (action === 'pair') setInvite(await api.mobilePair());
      else {
        setState(await api.mobileAction(action, { id, origin: url.trim().replace(/\/$/, '') }));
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
            Connect both devices to your Tailscale network. Run this on your computer using a free HTTPS port, then
            paste the private URL below.
          </p>
          <code className="block select-all rounded-md bg-bg p-2 break-all">{command}</code>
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
          <p>
            Paired phones can read recent messages in open agent tabs. New Claude Code and Codex sessions can wait up to
            two minutes for a decision before prompting locally. Allow Continue only on trusted devices. They can send
            instructions to agents, answer supported questions and interrupt active turns.
          </p>
          {state.devices.map((device) => (
            <div key={device.id} className="flex items-center justify-between gap-2">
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
                Scan to open. Add to Home Screen first on iPhone, then open the app and enter this code.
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
      Waiting for phone ({count}) · Answer all on desktop
    </button>
  );
}
