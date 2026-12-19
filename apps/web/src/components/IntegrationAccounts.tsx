import { INTEGRATION_PROVIDERS, type IntegrationAuthorization, type IntegrationProvider } from '@agentvan/shared';
import { useEffect, useState } from 'react';
import { api } from '../api.ts';

const field = 'w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-[13px] text-text';
const button = 'rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-raised disabled:opacity-50';

export function IntegrationAccounts({ standalone = false }: { standalone?: boolean }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.integrationAccounts>>>();
  const [provider, setProvider] = useState<IntegrationProvider>('gmail');
  const [label, setLabel] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [flow, setFlow] = useState<IntegrationAuthorization>();
  const [opened, setOpened] = useState(false);
  const [copiedUri, setCopiedUri] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    api
      .integrationAccounts()
      .then((result) => {
        if (live) setData(result);
      })
      .catch((err: Error) => {
        if (live) setError(err.message);
      });
    return () => {
      live = false;
    };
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
      } catch (err) {
        if (!live) return;
        setFlow(undefined);
        setError((err as Error).message);
      }
    };
    const timer = window.setInterval(() => void poll(), 1200);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [flow, opened]);

  const connect = async () => {
    setBusy(true);
    setError('');
    try {
      setFlow(
        await api.connectIntegration({
          provider,
          label,
          clientId,
          clientSecret: provider === 'slack' ? undefined : clientSecret,
        }),
      );
      setOpened(false);
      setClientSecret('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      await api.disconnectIntegration(id);
      setData((previous) => previous && { ...previous, accounts: previous.accounts.filter((account) => account.id !== id) });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const copyRedirect = async (uri: string) => {
    try {
      if (window.agentvanDesktop?.copy) await window.agentvanDesktop.copy(uri);
      else await navigator.clipboard?.writeText(uri);
      setCopiedUri(true);
      setTimeout(() => setCopiedUri(false), 1500);
    } catch {
      // clipboard unavailable
    }
  };

  const body = (
    <div className="space-y-3">
      <p className="text-xs leading-snug text-muted">
        Optional read-only OAuth integrations for Orchestrator runs. AgentVan runs locally without a central server, so
        connecting Gmail, Google Calendar, or Slack uses your own OAuth client credentials (encrypted locally on disk).
      </p>

      {data && data.accounts.length > 0 && (
        <div className="space-y-1.5">
          {data.accounts.map((account) => (
            <div key={account.id} className="flex items-center gap-2 rounded-md border border-border bg-bg px-2.5 py-2">
              <div className="min-w-0 flex-1 break-words">
                <p className="text-xs font-medium">{account.label}</p>
                <p className="text-[11px] text-muted">
                  {INTEGRATION_PROVIDERS[account.provider]}
                  {account.label !== account.identity && ` · ${account.identity}`}
                </p>
              </div>
              <button
                type="button"
                className={button}
                disabled={busy}
                aria-label={`Disconnect ${account.label}`}
                onClick={() => void disconnect(account.id)}
              >
                Disconnect
              </button>
            </div>
          ))}
        </div>
      )}

      {flow ? (
        <div className="rounded-md border border-border bg-bg p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <a
              href={flow.url}
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-accent underline"
              onClick={() => setOpened(true)}
            >
              Authorize in {provider === 'slack' ? 'Slack' : 'Google'} ↗
            </a>
            <button type="button" className={button} onClick={() => setFlow(undefined)}>
              Back
            </button>
          </div>
          {opened && (
            <p className="mt-2 text-muted" role="status">
              Waiting for approval in your browser…
            </p>
          )}
        </div>
      ) : (
        <form
          className="space-y-2.5 rounded-lg border border-border bg-bg p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void connect();
          }}
        >
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <label className="block text-xs">
              <span className="mb-1 block font-medium text-muted">Service</span>
              <select
                className={field}
                value={provider}
                disabled={busy}
                onChange={(e) => {
                  setProvider(e.target.value as IntegrationProvider);
                  setClientId('');
                  setClientSecret('');
                  setError('');
                }}
              >
                {Object.entries(INTEGRATION_PROVIDERS).map(([key, name]) => (
                  <option key={key} value={key}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs">
              <span className="mb-1 block font-medium text-muted">Account label (optional)</span>
              <input
                className={field}
                maxLength={80}
                placeholder="e.g. Work"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </label>
          </div>

          {provider === 'slack' ? (
            <div className="space-y-1 text-[11.5px] leading-snug text-muted">
              <p>
                Enable <strong>PKCE</strong> and the <code className="font-mono">search:read</code> user scope in your Slack
                app, and register this callback URL:
              </p>
              {data?.slackRedirectUri && (
                <div className="flex items-center gap-2 rounded-md border border-border bg-panel px-2 py-1">
                  <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-text">{data.slackRedirectUri}</code>
                  <button
                    type="button"
                    className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-accent hover:bg-raised"
                    onClick={() => void copyRedirect(data.slackRedirectUri)}
                  >
                    {copiedUri ? 'Copied' : 'Copy'}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <p className="text-[11.5px] leading-snug text-muted">
              Create a Google Cloud <strong>Desktop app</strong> OAuth client with the {INTEGRATION_PROVIDERS[provider]} API
              enabled and paste its credentials below.
            </p>
          )}

          <label className="block text-xs">
            <span className="mb-1 block font-medium text-muted">OAuth client ID</span>
            <input
              className={`${field} font-mono text-xs`}
              required
              maxLength={512}
              autoComplete="off"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
            />
          </label>
          {provider !== 'slack' && (
            <label className="block text-xs">
              <span className="mb-1 block font-medium text-muted">OAuth client secret</span>
              <input
                className={`${field} font-mono text-xs`}
                type="password"
                required
                maxLength={512}
                autoComplete="off"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
              />
            </label>
          )}
          <div className="flex justify-end pt-0.5">
            <button
              type="submit"
              className="rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90 disabled:opacity-50"
              disabled={busy || !clientId.trim() || (provider !== 'slack' && !clientSecret.trim())}
            >
              Connect account
            </button>
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="text-xs text-error">
          {error}
        </p>
      )}
    </div>
  );

  if (standalone) return body;

  return (
    <details className="space-y-3 border-t border-border pt-3">
      <summary className="cursor-pointer text-[13px] font-medium">
        Connected accounts{data ? ` (${data.accounts.length})` : ''}
      </summary>
      {body}
    </details>
  );
}
