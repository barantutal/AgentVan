import { INTEGRATION_PROVIDERS, type IntegrationAuthorization, type IntegrationProvider } from '@agentvan/shared';
import { useEffect, useState } from 'react';
import { api } from '../api.ts';

const field = 'w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-[13px] text-text';
const button = 'rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-raised disabled:opacity-50';

export function IntegrationAccounts() {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.integrationAccounts>>>();
  const [provider, setProvider] = useState<IntegrationProvider>('gmail');
  const [label, setLabel] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [flow, setFlow] = useState<IntegrationAuthorization>();
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    api.integrationAccounts().then(result => { if (live) setData(result); })
      .catch((err: Error) => { if (live) setError(err.message); });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    if (!flow || !opened) return;
    let live = true;
    const poll = async () => {
      try {
        const result = await api.integrationConnection(flow.id);
        if (!live || result.status === 'pending') return;
        if (result.status === 'failed') setError(result.error);
        else {
          setLabel('');
          const next = await api.integrationAccounts();
          if (live) setData(next);
        }
        if (live) setFlow(undefined);
      } catch (error) {
        if (!live) return;
        setFlow(undefined);
        setError((error as Error).message);
      }
    };
    const timer = window.setInterval(() => void poll(), 1200);
    return () => { live = false; window.clearInterval(timer); };
  }, [flow, opened]);

  const connect = async () => {
    setBusy(true);
    setError('');
    try {
      setFlow(await api.connectIntegration({ provider, label, clientId, clientSecret: provider === 'slack' ? undefined : clientSecret }));
      setOpened(false);
      setClientSecret('');
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  };

  const disconnect = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      await api.disconnectIntegration(id);
      setData(previous => previous && { ...previous, accounts: previous.accounts.filter(account => account.id !== id) });
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  };

  return <section className="space-y-3">
    <h3 className="text-[13px] font-semibold">Connected accounts{data ? ` (${data.accounts.length})` : ''}</h3>
    {data?.accounts.map(account => <div key={account.id} className="flex items-center gap-2 rounded-md border border-border px-2.5 py-2">
      <div className="min-w-0 flex-1 break-words">
        <p className="text-xs font-medium">{account.label}</p>
        <p className="text-[11px] text-muted">{INTEGRATION_PROVIDERS[account.provider]}{account.label !== account.identity && ` · ${account.identity}`}</p>
      </div>
      <button type="button" className={button} disabled={busy} aria-label={`Disconnect ${account.label}`} onClick={() => void disconnect(account.id)}>Disconnect</button>
    </div>)}
    {flow ? <div className="rounded-md border border-border p-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <a href={flow.url} target="_blank" rel="noopener noreferrer" className="font-medium text-accent underline" onClick={() => setOpened(true)}>
          Authorize in {provider === 'slack' ? 'Slack' : 'Google'} ↗
        </a>
        <button type="button" className={button} onClick={() => setFlow(undefined)}>Back</button>
      </div>
      {opened && <p className="mt-2 text-muted" role="status">Waiting for approval in your browser…</p>}
    </div> : <form className="grid gap-3 sm:grid-cols-2" onSubmit={e => { e.preventDefault(); void connect(); }}>
      <label className="block text-xs">Service<select className={field} value={provider} disabled={busy} onChange={e => {
        setProvider(e.target.value as IntegrationProvider); setClientId(''); setClientSecret(''); setError('');
      }}>
        {Object.entries(INTEGRATION_PROVIDERS).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select></label>
      <label className="block text-xs">Account name (optional)<input className={field} maxLength={80} value={label} onChange={e => setLabel(e.target.value)} /></label>
      {provider === 'slack' ? <p className="break-all text-[11px] text-muted sm:col-span-2">Enable PKCE and the <code>search:read</code> user scope in your Slack app. Register <code>{data?.slackRedirectUri ?? 'the AgentVan callback URL'}</code> as its redirect URL.</p>
        : <p className="text-[11px] text-muted sm:col-span-2">Use a Google Cloud <strong>Desktop app</strong> OAuth client with the {INTEGRATION_PROVIDERS[provider]} API enabled.</p>}
      <label className="block text-xs">OAuth client ID<input className={field} required maxLength={512} autoComplete="off" value={clientId} onChange={e => setClientId(e.target.value)} /></label>
      {provider !== 'slack' && <label className="block text-xs">OAuth client secret<input className={field} type="password" required maxLength={512} autoComplete="off" value={clientSecret} onChange={e => setClientSecret(e.target.value)} /></label>}
      <button type="submit" className={`${button} w-fit self-end`} disabled={busy || !clientId.trim() || (provider !== 'slack' && !clientSecret.trim())}>Connect account</button>
    </form>}
    {error && <p role="alert" className="text-xs text-error">{error}</p>}
  </section>;
}
