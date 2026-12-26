import { useEffect, useState } from 'react';
import type { PermissionChoice, PermissionRequest, PermissionSnapshot } from '@agentvan/shared';
import { useStore } from '../store.ts';
import { ProjectPermissions, useProjectPermissions } from './ProjectPermissions.tsx';
import { api } from '../api.ts';

export function PermissionsSettings() {
  const chat = useStore(s => s.active?.kind === 'chat' ? s.chats[s.active.id] : undefined);
  const project = useProjectPermissions(chat?.cwd ?? '', chat?.agent ?? 'codex');
  return <div className="space-y-4 text-[13px]">
    <h3 className="font-semibold">Task permissions</h3>
    <PermissionCenter />
    <h3 className="border-t border-border pt-4 font-semibold">Project permissions</h3>
    <p className="text-xs text-muted">Chat decisions are recorded in the conversation as one-time, turn or project approvals.
      Saved rules are specific to a project and provider. They cannot authorize account reads.</p>
    {chat && chat.agent !== 'gemini' ? <>
      <p className="break-all text-xs">{chat.agent} · {chat.cwd}</p>
      <ProjectPermissions key={project.key} project={project} disabled={false} />
    </> : <p className="text-xs">Open a chat with project rules to manage its permissions here.</p>}
  </div>;
}

function fields(r: PermissionRequest) {
  if (r.provider === 'calendar') return 'Busy start and end times, and whether results are incomplete.';
  if (r.provider === 'slack') return 'Message text, channel, author ID, timestamp and link.';
  return 'Message and thread IDs, sender, subject, date and snippet' +
    (r.operation === 'get' ? ', including the message body.' : '.');
}

const reasons: Record<string, string> = {
  scope_changed: 'Project or policy changed', requested: 'Awaiting approval', once: 'Allowed once', task: 'Allowed up to four reads',
  consumed: 'Read started', received: 'Result received', model_dispatch: 'Submitted to model CLI',
  read_failed: 'Read failed', locked: 'Launches locked', ended: 'Worker finished', denied: 'Denied',
  cancelled: 'Cancelled', revoked: 'Revoked', restart: 'Daemon restarted', expired: 'Expired',
  disconnected: 'Account disconnected', reconnected: 'Account reconnected', review: 'Private answer ready',
  private: 'Answer kept private', share: 'Approved slot shared',
};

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
        const next = await api.permissions(runId, taskId);
        if (live) { setData(next); setOffline(false); }
      } catch {
        if (live) { setData(undefined); setOffline(true); }
      } finally {
        if (live) timer = setTimeout(poll, 2000);
      }
    }
    void poll();
    return () => { live = false; clearTimeout(timer); };
  }, [runId, taskId, refresh]);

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
          <h4 role="status" className="font-semibold">{r.review ? 'Review private answer' : r.state === 'pending' ? 'Review account access' : 'Active access'} · {r.taskId}</h4>
          <p>Project {r.project} · {r.projectId.slice(0, 10)} · Run {r.runId.slice(0, 8)} · {r.agent} · {r.model}</p>
          <p><bdi>{r.label}</bdi> · {r.provider} · {r.operation}</p>
          <pre className="whitespace-pre-wrap rounded bg-bg p-2" dir="ltr">{JSON.stringify(JSON.parse(r.parameters), null, 2)}</pre>
          <p>Shared with the model · {fields(r)}</p>
          <p className="text-muted">Ends with this worker or at {time(r.expires)}.
            {r.lastUsed && ' Last used ' + time(r.lastUsed) + '.'} Revoking cannot recall data already sent.</p>
          {r.review && <div>
            <strong>Private answer · untrusted model output</strong>
            <p className="max-h-44 overflow-auto whitespace-pre-wrap"><bdi>{r.review.text}</bdi></p>
            {r.review.slot && <p>Only this slot will be saved and shared with the run · {r.review.slot}</p>}
          </div>}
          <div className="flex flex-wrap items-center gap-2">
            {r.review ? <>{button('private', 'Finish privately')}{r.review.slot && button('share', 'Share slot with run')}</> :
             r.state === 'pending' ? <>{button('deny', 'Deny')}{button('once', 'Allow once')}
              {button('task', 'Allow up to 4 identical reads')}</> :
              <>{button('revoke', 'Revoke')} {r.remaining} reads left</>}
          </div>
        </article>;
      })}
      {!!history.length && <details>
        <summary className="cursor-pointer font-medium">Permission history · {history.length}</summary>
        <ol className="mt-2 max-h-56 overflow-auto">
          {history.map((r, i) => <li key={i} className="border-t border-border py-1">
            {time(r.at)} · {r.runId.slice(0, 8)} · {r.taskId} · {r.agent} · {r.provider} {r.operation} · {r.accountId.slice(0, 8)} · <strong>{reasons[r.reason] ?? r.reason}</strong>
          </li>)}
        </ol>
      </details>}
    </section>
  );
}
