import { useEffect, useState } from 'react';
import type { PermissionChoice, PermissionRequest, PermissionSnapshot } from '@agentvan/shared';
import { api } from '../api.ts';

function fields(r: PermissionRequest) {
  if (r.provider === 'calendar') return 'Busy start and end times, and whether results are incomplete.';
  if (r.provider === 'slack') return 'Message text, channel, author ID, timestamp and link.';
  return 'Message and thread IDs, sender, subject, date and snippet' +
    (r.operation === 'get' ? ', including the message body.' : '.');
}

const time = (value: number) => new Date(value).toLocaleString();

export function PermissionCenter({ runId, taskId }: { runId?: string; taskId?: string }) {
  const [data, setData] = useState<PermissionSnapshot>();
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await api.permissions(runId);
        if (live) { setData(next); setOffline(false); }
      } catch {
        if (live) { setData(undefined); setOffline(true); }
      } finally {
        if (live) timer = setTimeout(poll, 2000);
      }
    }
    void poll();
    return () => { live = false; clearTimeout(timer); };
  }, [runId, refresh]);

  async function decide(id: string, choice: PermissionChoice) {
    setBusy(true);
    setError('');
    try { await api.decidePermission(id, choice); }
    catch { setError('Could not apply that decision. Check the latest request.'); }
    finally { setBusy(false); setRefresh(x => x + 1); }
  }

  const requests = data?.requests.filter(r => !taskId || taskId === r.taskId) ?? [];
  const history = data?.history.filter(r => !taskId || taskId === r.taskId) ?? [];
  if (runId && !requests.length && !history.length && !error && !offline) return null;
  return (
    <section aria-label="Task permissions" className="min-w-0 space-y-2 text-xs [overflow-wrap:anywhere]">
      {error && <p role="alert" className="text-error">{error}</p>}
      {offline && <p role="status">Permissions unavailable. Retrying…</p>}
      {!runId && data && !requests.length && <p className="text-muted">No pending or active account permissions.</p>}
      {requests.map(r => {
        const button = (choice: PermissionChoice, label: string) => (
          <button type="button" className="rounded border border-border px-2 py-1.5 hover:bg-panel" disabled={busy}
            onClick={() => void decide(r.id, choice)}>{label}</button>
        );
        return <article key={r.id} className="space-y-2 rounded-lg border border-border bg-panel p-3">
          <h4 role="status" className="font-semibold">{r.state === 'pending' ? 'Review account access' : 'Active access'} · {r.taskId}</h4>
          <p>Project {r.projectId.slice(0, 10)} · Run {r.runId.slice(0, 8)} · {r.agent} · {r.model}</p>
          <p><bdi>{r.label}</bdi> · {r.provider} · {r.operation}</p>
          <pre className="whitespace-pre-wrap rounded bg-background p-2" dir="ltr">{JSON.stringify(JSON.parse(r.parameters), null, 2)}</pre>
          <p>Shared with the model · {fields(r)}</p>
          <p className="text-muted">Ends with this worker or at {time(r.expires)}.
            {r.lastUsed && ' Last used ' + time(r.lastUsed) + '.'} Revoking cannot recall data already sent.</p>
          <div className="flex flex-wrap items-center gap-2">
            {r.state === 'pending' ? <>{button('deny', 'Deny')}{button('once', 'Allow once')}
              {button('task', 'Allow up to 4 identical reads')}</> :
              <>{button('revoke', 'Revoke')} {r.remaining} reads left</>}
          </div>
        </article>;
      })}
      {!!history.length && <details>
        <summary className="cursor-pointer font-medium">Permission history · {history.length}</summary>
        <ol className="mt-2 max-h-56 overflow-auto">
          {history.map((r, i) => <li key={i} className="border-t border-border py-1">
            {time(r.at)} · {r.taskId} · {r.agent} · {r.provider} {r.operation} · <strong>{r.reason}</strong>
          </li>)}
        </ol>
      </details>}
    </section>
  );
}
