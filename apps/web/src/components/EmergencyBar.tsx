import { useEffect, useRef, useState } from 'react';
import type { LaunchLockState, StopItem, StopKind, StopOutcome } from '@agentvan/shared';
import { api } from '../api.ts';
import { useStore } from '../store.ts';

const kinds: Record<StopKind, string> = {
  chat: 'Chat', terminal: 'Agent terminal', run: 'Run', delivery: 'Git delivery',
  summary: 'Summary', review: 'Chat review', memory: 'Memory review', shell: 'Shell', external: 'External',
};
const results: Record<StopOutcome, string> = {
  pending: 'Pending', unsupported: 'Outside scope', stopped: 'Stopped', failed: 'Stop failed',
  unverified: 'Unverified', completed: 'Completed', inspect: 'Inspect Git changes',
};
const button = 'rounded-lg border border-border px-3 py-1.5 text-xs font-medium hover:bg-hover disabled:opacity-50';

export function EmergencyBar() {
  const state = useStore(s => s.launchLock);
  const connected = useStore(s => s.connected);
  const [view, setView] = useState<'preview' | 'report'>();
  const running = useStore(s => Object.values(s.orchestrationRuns).some(r => r.phase === 'running'));
  const settings = useStore(s => s.setSettingsTab);
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!running || !connected) { setCount(0); return; }
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await api.pendingAccess();
        if (live) setCount(next.count);
      } catch { if (live) setCount(0); }
      finally { if (live) timer = setTimeout(poll, 3000); }
    }
    void poll();
    return () => { live = false; clearTimeout(timer); };
  }, [connected, running]);
  const pending = count > 0 && <button type="button" className="text-xs font-semibold text-attention hover:underline"
    onClick={() => settings('permissions')}>Review account requests ({count})</button>;
  if (!state?.emergencyEnabled && !state?.locked) return pending || null;
  const stopping = state.report?.stopping;
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-b border-border bg-panel px-3 py-1.5 text-xs">
      {pending}
      <span role="status" className={state.locked ? 'font-medium text-attention' : 'text-muted'}>
        {!state.persisted ? 'Lock not saved' : stopping ? 'Stopping agents…' : state.locked ? 'Launches locked' : 'This computer'}
      </span>
      {(state.report || state.locked) && <button type="button" className="font-medium hover:underline"
        onClick={() => setView('report')}>{state.report ? 'Stop report' : 'Manage lock'}</button>}
      {state.emergencyEnabled && !stopping && (
        <button type="button" disabled={!connected} onClick={() => setView('preview')}
          className="inline-flex items-center gap-1.5 rounded-md border border-error/30 bg-error-soft px-2 py-1 font-semibold text-error hover:border-error disabled:opacity-50">
          <span aria-hidden className="size-2 rounded-[2px] bg-current" />Stop agents
        </button>
      )}
      {view && <StopDialog state={state} connected={connected} preview={view === 'preview'}
        showReport={() => setView('report')} close={() => setView(undefined)} />}
    </div>
  );
}

function StopDialog({ state, connected, preview, showReport, close }: {
  state: LaunchLockState; connected: boolean; preview: boolean; showReport: () => void; close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [scope, setScope] = useState<{ revision: string; items: StopItem[] }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const report = state.report;
  const items = preview ? scope?.items : report?.items;
  useEffect(() => { ref.current?.showModal(); }, []);
  useEffect(() => {
    if (!preview || !connected) return;
    let current = true;
    setError('');
    setScope(undefined);
    api.stopPreview().then(s => { if (current) setScope(s); }, () => {
      if (current) setError('Could not read active agents. Close and try again.');
    });
    return () => { current = false; };
  }, [preview, connected, state.revision]);

  async function act() {
    if (busy || !connected || report?.stopping) return;
    setBusy(true);
    setError('');
    try {
      const next = preview ? await api.emergencyStop(scope!.revision) : await api.changeLaunchLock(false, state.revision);
      if (useStore.getState().launchLock?.revision === state.revision) useStore.setState({ launchLock: next });
      if (preview) showReport();
      else close();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not confirm the lock state. Reconnect to check.');
    } finally { setBusy(false); }
  }

  const uncertain = items?.some(item => ['inspect', 'failed', 'unverified'].includes(item.outcome));
  return (
    <dialog ref={ref} onClose={close} aria-labelledby="stop-title"
      className="m-auto w-[min(480px,94vw)] rounded-2xl border border-border bg-panel p-0 text-text shadow-2xl backdrop:bg-black/45">
      <div className="flex max-h-[86vh] flex-col gap-4 p-5 text-[13px] leading-relaxed">
        <h2 id="stop-title" className="text-base font-semibold">
          {preview ? 'Stop agents on this computer?' : report ? 'Stop report' : 'Launch lock'}
        </h2>
        {preview ? <>
          <p>Block new work, interrupt active chats, pause runs and cancel background jobs. Queued messages stay unsent. Git deliveries already in progress can finish.</p>
          <p className="rounded-lg bg-attention-soft p-3 text-attention">Closing managed agent terminals can lose unsaved terminal state. Shells, external sessions, detached processes and other computers are outside scope.</p>
          <p className="text-muted">The daemon checks all active agents again when you confirm.</p>
        </> : <>
          {report && <p role="status" className="font-medium">
            {Object.entries(results).map(([key, text]) => {
              const n = items?.filter(item => item.outcome === key).length;
              return n ? n + ' ' + text.toLowerCase() : '';
            }).filter(Boolean).join(' · ') || 'No active targets'}
          </p>}
          <p>{state.locked ? 'New launches and agent terminal input are blocked. Unlocking does not resend messages or resume stopped work.' : 'Launches are open.'}</p>
          {uncertain && <p className="text-attention">Some results need inspection. Check active processes and local changes before starting new work. No files were rolled back.</p>}
        </>}
        {items?.length ? <ul className="min-h-12 divide-y divide-border overflow-auto rounded-lg border border-border">
          {items.map(item => (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
              <span>{kinds[item.kind]} <span className="text-muted">{item.label}</span></span>
              <strong className={['failed', 'unverified', 'inspect'].includes(item.outcome) ? 'text-attention' : ''}>
                {preview && item.outcome === 'pending' ? item.kind === 'delivery' ? 'Wait' : 'Stop' : results[item.outcome]}
              </strong>
            </li>
          ))}
        </ul> : preview && <p>{scope ? 'No active targets. New launches will still be locked.' : 'Checking active agents…'}</p>}
        {!state.persisted && <p role="alert" className="text-error">Lock could not be saved. Check it again after restarting.</p>}
        {!connected && <p role="alert">Disconnected. Results may be stale.</p>}
        {error && <p role="alert" className="text-error">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={button} onClick={close}>{preview ? 'Cancel' : 'Close'}</button>
          {(preview || state.locked) && <button type="button" disabled={!connected || busy || report?.stopping || (preview && scope?.revision !== state.revision)}
            className={preview ? 'rounded-lg bg-error px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50' : button} onClick={() => void act()}>
            {preview ? 'Stop agents and lock' : 'Unlock launches'}
          </button>}
        </div>
      </div>
    </dialog>
  );
}
