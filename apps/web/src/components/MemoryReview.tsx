import { useEffect, useState } from 'react';
import {
  REVIEW_AGENTS, type AgentVanMemoryDTO, type MemoryReview, type OrchestrationResource,
  type ReviewAction, type ReviewRequest, type ReviewResult, type ReviewSummary,
} from '@agentvan/shared';
import { api } from '../api.ts';
import { useStore } from '../store.ts';

export const REVIEW = 'agentvan:review';
const field = 'mt-1 w-full rounded-md border border-border bg-bg px-2 py-2 text-text';
const button = 'rounded-md border border-border px-3 py-1.5 text-xs hover:bg-hover disabled:opacity-50';
const primary = 'rounded-md bg-accent px-3 py-2 text-xs font-semibold text-accent-text disabled:opacity-50';
const box = 'rounded-xl border border-border bg-panel p-4';
const errorText = (e: unknown) => e instanceof Error ? e.message : 'Review failed.';

export function ReviewButton({ records }: { records: AgentVanMemoryDTO[] }) {
  const activate = useStore(s => s.activate);
  records = records.filter(r => !r.proposal?.quarantine);
  return <button type="button" className={button + ' text-accent'} onClick={() =>
    activate({ kind: 'memory', id: REVIEW, reviewIds: records.map(r => r.id) })}>
    {records.length ? 'Review with agent' : 'Review history'}
  </button>;
}

function Setup({ records, start, busy }: {
  records: AgentVanMemoryDTO[]; start: (options: ReviewRequest) => void; busy: boolean;
}) {
  const scopes = useStore(s => s.agentvan!.scopes);
  const [ids, setIds] = useState(() => new Set(records.filter(r => r.scope !== 'global').map(r => r.id)));
  const [roots, setRoots] = useState<Record<string, string>>(() =>
    Object.fromEntries(scopes.map(s => [s.name, s.paths.length === 1 ? s.paths[0]! : ''])));
  const [resources, setResources] = useState<OrchestrationResource[]>([]);
  const [error, setError] = useState('');
  const [kind, setKind] = useState<ReviewRequest['kind']>('codex');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [paid, setPaid] = useState(false);
  const [mode, setMode] = useState<ReviewRequest['mode']>('preview');
  useEffect(() => {
    let live = true;
    api.resources('').then(list => {
      if (!live) return;
      const supported = list.filter(r => Object.hasOwn(REVIEW_AGENTS, r.kind));
      setResources(supported);
      const choice = supported.find(r => r.ready);
      if (choice) setKind(choice.kind as ReviewRequest['kind']);
      else setError('Sign in to Codex or Claude Code to start a review.');
    }).catch(e => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, []);
  const resource = resources.find(r => r.kind === kind);
  const efforts = resource?.models.find(m => m.value === model)?.efforts ?? [];
  const selected = records.filter(r => ids.has(r.id));
  const toggle = (group: AgentVanMemoryDTO[], on: boolean) => {
    const next = new Set(ids);
    for (const r of group) { if (on) next.add(r.id); else next.delete(r.id); }
    setIds(next);
  };

  return <>
    <section className={box}>
      <h2 className="mb-3 font-semibold">Reviewer</h2>
      <div className="grid gap-3 @lg/workspace:grid-cols-3">
        <label>Provider &amp; agent
          <select className={field} value={kind} onChange={e => {
            setKind(e.target.value as ReviewRequest['kind']); setModel(''); setEffort(''); setPaid(false);
          }}>
            {Object.entries(REVIEW_AGENTS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label>Model
          <select className={field} value={model} onChange={e => { setModel(e.target.value); setEffort(''); }}>
            <option value="">CLI default</option>
            {resource?.models.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
          </select>
        </label>
        <label>Effort
          <select className={field} value={effort} disabled={!efforts.length} onChange={e => setEffort(e.target.value)}>
            <option value="">Default</option>
            {efforts.map(v => <option key={v}>{v}</option>)}
          </select>
        </label>
      </div>
      <p className="mt-3 text-xs text-muted">{resource ? resource.billing + ' · ' + resource.detail : 'Checking CLI accounts…'}</p>
      {resource?.ready && resource.billing !== 'subscription' && <label className="mt-2 block text-attention">
        <input type="checkbox" checked={paid} onChange={e => setPaid(e.target.checked)} /> Allow paid or unverified billing for this run
      </label>}
      {error && <p className="mt-2 text-error">{error}</p>}
    </section>

    <section className={box}>
      <h2 className="mb-2 font-semibold">Proposals <span className="text-muted">· {selected.length} of {records.length}</span></h2>
      {scopes.map(({ name, paths }) => {
        const group = records.filter(r => r.scope === name);
        if (!group.length) return null;
        const count = group.filter(r => ids.has(r.id)).length;
        return <div key={name} className="border-t border-border py-2">
          <div className="flex flex-wrap items-center gap-2">
            <input type="checkbox" aria-label={'Select ' + name} checked={count === group.length}
              ref={el => { if (el) el.indeterminate = !!count && count !== group.length; }}
              onChange={e => toggle(group, e.target.checked)} />
            <details className="min-w-0 flex-1">
              <summary className="cursor-pointer break-words">{name} <span className="text-muted">· {count}/{group.length}</span></summary>
              <div className="mt-2 max-h-48 overflow-y-auto">
                {group.map(r => <label key={r.id} className="block break-words py-1 text-xs">
                  <input type="checkbox" checked={ids.has(r.id)} onChange={e => toggle([r], e.target.checked)} /> {r.name}
                </label>)}
              </div>
            </details>
          </div>
          {name !== 'global' && count > 0 && <select aria-label={name + ' checkout'} value={roots[name] ?? ''} className={field + ' text-xs'}
            onChange={e => setRoots({ ...roots, [name]: e.target.value })}>
            <option value="">Without code excerpts</option>
            {paths.map(p => <option key={p} value={p}>HEAD · {p}</option>)}
          </select>}
        </div>;
      })}
    </section>

    <section className={box + ' space-y-3'}>
      <label className="block"><input type="radio" name="mode" checked={mode === 'preview'} onChange={() => setMode('preview')} /> Preview decisions</label>
      <label className="block"><input type="radio" name="mode" checked={mode === 'apply'} onChange={() => setMode('apply')} /> Review and apply eligible decisions automatically</label>
      <p className="text-xs leading-relaxed text-muted">
        The selected CLI receives proposals, related active memories, matching Q&amp;A excerpts from your chat history
        and matching committed code. Recognized secrets are masked. Archives, global behavioral rules and changes to
        existing rules still require your decision. Dismissed proposals can return under the same name.
      </p>
      <button type="button" className={primary} disabled={busy || !selected.length || !resource?.ready ||
        (resource.billing !== 'subscription' && !paid)}
        onClick={() => start({ ids: selected.map(r => r.id), roots, kind, model, effort, paid, mode })}>
        {mode === 'preview' ? 'Preview' : 'Review and apply'} ({selected.length})
      </button>
    </section>
  </>;
}

const titles = { approve: 'Approve', edit: 'Edit and approve', dismiss: 'Dismiss', ask: 'Needs you' };
const states = { manual: 'Needs you', ready: 'Ready to apply', failed: 'Failed', stale: 'Changed', applied: 'Applied', waiting: 'Unprocessed', undone: 'Undone' };

function Results({ run, busy, act, retry }: {
  run: MemoryReview; busy: boolean; act: (action: ReviewAction) => void; retry: (ids: string[]) => void;
}) {
  const activate = useStore(s => s.activate);
  const [excluded, setExcluded] = useState(new Set<string>());
  const [confirm, setConfirm] = useState(false);
  const group = (state: ReviewResult['state']) => run.items.filter(i => i.state === state);
  const ready = group('ready').filter(i => !excluded.has(i.id)).map(i => i.id);
  const applied = group('applied').map(i => i.id).reverse();
  const pending = [...group('failed'), ...group('waiting')];
  const running = run.status === 'running';
  const processed = run.items.length - group('waiting').length;
  return <>
    <section className={box + ' space-y-3'}>
      <div className="flex flex-wrap justify-between gap-2">
        <strong>{REVIEW_AGENTS[run.options.kind]} · {run.options.model || 'CLI default'} · {run.options.mode}</strong>
        <span aria-live="polite">{run.status} · {processed}/{run.items.length}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-hover"><div className="h-full bg-accent" style={{ width: processed / run.items.length * 100 + '%' }} /></div>
      <div className="flex flex-wrap gap-3 text-xs text-muted">
        {Object.entries(titles).map(([key, label]) => <span key={key}>{label} · {run.items.filter(i => i.decision === key).length}</span>)}
        {run.tokens !== null && <span>{run.tokens.toLocaleString()} tokens</span>}
        {run.cost !== null && <span>${run.cost.toFixed(3)} reported</span>}
      </div>
      {run.error && <p className="text-error">{run.error}</p>}
      {run.warning && <p className="text-attention">{run.warning}</p>}
      <div className="flex flex-wrap gap-2">
        {running ? <button className={button} disabled={busy} onClick={() => act({ action: 'stop' })}>Stop review</button> : <>
          {!!ready.length && <button className={primary} disabled={busy} onClick={() => act({ action: 'apply', ids: ready })}>Apply selected ({ready.length})</button>}
          {!!pending.length && <button className={button} onClick={() => retry(pending.map(i => i.id))}>Retry remaining ({pending.length})</button>}
          {!!applied.length && <button className={button} disabled={busy} onClick={() => {
            if (confirm) { act({ action: 'undo', ids: applied }); setConfirm(false); } else setConfirm(true);
          }}>{confirm ? 'Confirm undo (' + applied.length + ')' : 'Undo run'}</button>}
          {confirm && <button className={button} onClick={() => setConfirm(false)}>Cancel</button>}
        </>}
      </div>
    </section>
    {(Object.keys(states) as ReviewResult['state'][]).map(state => {
      const items = group(state);
      return items.length ? <section key={state}>
        <h2 className="mb-2 font-semibold">{states[state]} · {items.length}</h2>
        {items.map(item => <article key={item.id} className={box + ' mb-2 break-words'}>
          <div className="flex flex-wrap items-center gap-2">
            {state === 'ready' && !running && <input type="checkbox" aria-label={'Apply ' + item.id} checked={!excluded.has(item.id)}
              onChange={e => { const next = new Set(excluded); if (e.target.checked) next.delete(item.id); else next.add(item.id); setExcluded(next); }} />}
            <strong className="min-w-0 flex-1">{item.id.replace('/inbox/', '/')}</strong>
            {item.decision && <span className="text-xs text-accent">{titles[item.decision]}</span>}
            {!running && state === 'applied' && <button className={button} disabled={busy} onClick={() => act({ action: 'undo', ids: [item.id] })}>Undo</button>}
            {!running && state !== 'applied' && <button className={button} onClick={() => activate({ kind: 'memory', id: 'agentvan:' + item.id })}>Open proposal</button>}
          </div>
          {item.reason && <p className="mt-2">{item.reason}</p>}
          {item.note && <p className="mt-1 text-xs text-attention">{item.note}</p>}
          <details className="mt-2 text-xs text-muted">
            <summary className="cursor-pointer">{item.edits ? 'Compare edit and evidence' : 'Proposal and evidence'}</summary>
            <p className="mt-2 whitespace-pre-wrap">{item.description + '\n' + item.body}</p>
            {item.edits && <p className="mt-3 whitespace-pre-wrap border-l-2 border-accent pl-3 text-text">{item.edits.description + '\n' + item.edits.body}</p>}
            {item.evidence?.map(e => <blockquote className="mt-3 whitespace-pre-wrap border-t border-border pt-2" key={e}>{e}</blockquote>)}
          </details>
        </article>)}
      </section> : null;
    })}
  </>;
}

export function ReviewPanel() {
  const agentvan = useStore(s => s.agentvan)!;
  const active = useStore(s => s.active);
  const selection = active?.kind === 'memory' ? active.reviewIds : undefined;
  const [history, setHistory] = useState<ReviewSummary[]>([]);
  const [run, setRun] = useState<MemoryReview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [retryIds, setRetryIds] = useState<string[]>();
  const ids = new Set(retryIds ?? selection);
  const records = agentvan.memories.filter(r => r.status === 'inbox' && !r.proposal?.quarantine && ids.has(r.id));

  useEffect(() => {
    let live = true;
    setRetryIds(undefined);
    setRun(undefined);
    api.reviews().then(async list => {
      if (!live) return;
      setHistory(list);
      const recent = list[0];
      if (recent && (recent.status === 'running' || !selection?.length)) {
        const current = await api.review(recent.id);
        if (live) setRun(current);
      }
    }).catch(e => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [selection]);

  useEffect(() => {
    if (!run || run.status !== 'running' || busy) return;
    let live = true;
    const timer = window.setInterval(() => {
      api.review(run.id).then(next => {
        if (!live) return;
        setRun(next);
        if (next.status !== 'running') void useStore.getState().loadAgentVan();
      }).catch(e => { if (live) setError(errorText(e)); });
    }, 1500);
    return () => { live = false; window.clearInterval(timer); };
  }, [run?.id, run?.status, busy]);

  const request = async (task: Promise<MemoryReview>) => {
    setBusy(true);
    setError('');
    try {
      const next = await task;
      setRun(next);
      setHistory(await api.reviews());
      await useStore.getState().loadAgentVan();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  };

  return <section className="min-h-0 flex-1 overflow-y-auto text-[13px]">
    <div className="mx-auto max-w-3xl space-y-4 px-5 py-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-base font-semibold">Review with agent</h1>
        <select aria-label="Review history" className="max-w-full rounded-md border border-border bg-panel p-2 text-xs"
          disabled={busy || run?.status === 'running'} value={run?.id ?? ''} onChange={e => {
            if (e.target.value) void request(api.review(e.target.value));
            else { setRun(undefined); setRetryIds(undefined); }
          }}>
          <option value="">New review</option>
          {history.map(h => <option key={h.id} value={h.id}>
            {new Date(h.started).toLocaleString()} · {run?.id === h.id ? run.status : h.status}
          </option>)}
        </select>
      </div>
      {error && <p role="alert" className="text-error">{error}</p>}
      {run ? <Results key={run.id} run={run} busy={busy}
        act={a => void request(api.reviewAction(run.id, a))} retry={remaining => { setRetryIds(remaining); setRun(undefined); }} /> :
        records.length ? <Setup key={records.map(r => r.id).join(',')} records={records} busy={busy} start={opts => void request(api.startReview(opts))} /> :
        <p className="text-muted">No matching proposals to review.</p>}
    </div>
  </section>;
}
