import type { LoopWarning, OrchestrationRunSummary, RouteRun, RouteTask } from '@agentvan/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import { PermissionCenter } from './PermissionCenter.tsx';
import { formatCost } from '../format.ts';

const dismissedKey = 'agentvan.dismissedLoopWarnings';

export function readDismissed(): Set<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(dismissedKey) ?? '[]');
    if (Array.isArray(ids)) return new Set(ids.filter(id => typeof id === 'string').slice(-100));
  } catch { /* Storage is optional. */ }
  return new Set();
}

export function dismissWarning(previous: Set<string>, id: string) {
  const ids = [...previous, id].slice(-100);
  try { localStorage.setItem(dismissedKey, JSON.stringify(ids)); } catch { /* Session only. */ }
  return new Set(ids);
}

export function LoopNotice({ warning, dismiss }: { warning: LoopWarning; dismiss: () => void }) {
  return (
    <div className="flex flex-wrap items-start gap-3 rounded-xl border border-attention/30 bg-attention-soft px-4 py-3 text-xs">
      <details className="min-w-0 flex-1">
        <summary className="cursor-pointer font-semibold text-attention">
          {warning.label} failed {warning.samples.length} times · Review attempts
        </summary>
        <ol className="mt-2 grid gap-1 font-mono text-text">
          {warning.samples.map(({ at, commit }, i) => (
            <li key={i}>
              {new Date(at).toLocaleTimeString()} · Failed
              {commit && <span title={commit}> · {commit.slice(0, 8)}
                {i > 0 && commit !== warning.samples[i - 1]?.commit && ' · commit changed'}
              </span>}
            </li>
          ))}
        </ol>
      </details>
      <button type="button" className="font-semibold hover:underline" onClick={dismiss}>Dismiss</button>
    </div>
  );
}

function duration(task: RouteTask) {
  if (task.elapsedMs === null) return 'Unknown';
  const active = task.startedAt ? Math.max(0, Date.now() - Date.parse(task.startedAt)) : 0;
  const seconds = Math.floor((task.elapsedMs + active) / 1000);
  return seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's';
}

function TaskDetails({ task, select }: { task: RouteTask; select: (id: string) => void }) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!task.startedAt) return;
    const timer = window.setInterval(() => tick(t => t + 1), 1000);
    return () => window.clearInterval(timer);
  }, [task.startedAt]);
  const links = (ids: string[]) => ids.map(id => (
    <button type="button" className="mr-2 font-medium text-accent underline" key={id} onClick={() => select(id)}>{id}</button>
  ));
  return (
    <section className="av-task-inspector" aria-label="Selected agent">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="m-0 text-sm font-semibold">{task.role === 'leader' ? 'Leader' : task.id}</h4>
        <span className="text-muted">{task.provider}{task.model && ' · ' + task.model}</span>
      </div>
      <dl className="av-task-metrics">
        <div><dt>Duration</dt><dd>{duration(task)}</dd></div>
        <div><dt>Tokens</dt><dd>{task.tokens?.toLocaleString() ?? 'Not reported'}</dd></div>
        <div><dt>Cost</dt><dd>{task.usd === 0 ? '$0' : formatCost(task.usd) || 'Not reported'}</dd></div>
      </dl>
      {task.waiting && <p className="font-medium text-attention">{task.waiting}</p>}
      <dl className="av-task-facts">
        <dt>Last step</dt><dd>{task.step || 'No progress reported'}</dd>
        <dt>Attempts</dt><dd>{task.attempts}</dd>
        {task.role === 'worker' && <>
          <dt>Parent</dt><dd>{links(['leader'])}</dd>
          <dt>Depends on</dt><dd>{task.dependsOn.length ? links(task.dependsOn) : 'None'}</dd>
          <dt>Results from</dt><dd>{task.receivedFrom.length ? links(task.receivedFrom) : 'None recorded for this attempt'}</dd>
        </>}
      </dl>
      {!!task.history.length && (
        <details>
          <summary className="cursor-pointer font-semibold">Recent steps</summary>
          <ol className="mt-2 grid gap-2">
            {task.history.map((s, i) => <li key={i}>
              <time className="mr-2 text-muted" dateTime={s.at}>{new Date(s.at).toLocaleTimeString()}</time>{s.text}
            </li>)}
          </ol>
        </details>
      )}
    </section>
  );
}

export function RouteTasks({ run, connected }: { run: OrchestrationRunSummary; connected: boolean }) {
  const [data, setData] = useState<RouteRun>();
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState('leader');
  const refresh = useRef<() => void>(() => {});
  const buttons = useRef(new Map<string, HTMLButtonElement>());

  // Coalesce bursts of summary-only updates without starving a slow request.
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    let busy = false;
    let queued = false;
    const load = async () => {
      if (busy) { queued = true; return; }
      busy = true;
      do {
        queued = false;
        try {
          const result = await api.routeRun(run.id, controller.signal);
          if (controller.signal.aborted) return;
          if (result.id !== run.id) throw new Error('Unexpected run');
          setData(result);
          setFailed(false);
        } catch {
          if (!controller.signal.aborted) setFailed(true);
        }
      } while (queued && !controller.signal.aborted);
      busy = false;
    };
    refresh.current = load;
    return () => { controller.abort(); refresh.current = () => {}; };
  }, [run.id, connected]);
  useEffect(() => { refresh.current(); }, [run, connected]);

  const tasks = data?.id === run.id ? data.tasks : [];
  const current = tasks.find(t => t.id === selected) ?? tasks[0];
  function focus(id: string) {
    setSelected(id);
    buttons.current.get(id)?.focus();
  }
  return (
    <div className="grid min-w-0 gap-3 text-xs">
      {run.pendingDecision && <p className="line-clamp-3 [overflow-wrap:anywhere]">{run.pendingDecision.detail}</p>}
      {failed && connected && <p role="status">Could not refresh tasks. <button className="underline" onClick={() => refresh.current()}>Retry</button></p>}
      {!current && !failed && connected && <p role="status">Loading tasks…</p>}
      {current && <>
        {connected && <PermissionCenter key={run.id + '/' + current.id} runId={run.id} taskId={current.id} />}
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted">
          <span>{tasks.filter(t => t.role === 'worker' && t.status === 'done').length} of {tasks.length - 1} tasks done</span>
          {data?.checks.map((value, i) => <span key={i} className={value === 'failed' ? 'text-error' : ''}>Check {i + 1} · {value}</span>)}
        </div>
        <div className="av-task-grid">
          <ol className="av-task-tree" aria-label="Leader and tasks">
            {tasks.map((task, i) => (
              <li key={task.id}>
                <button type="button" ref={el => { if (el) buttons.current.set(task.id, el); else buttons.current.delete(task.id); }}
                  aria-pressed={task === current} onClick={() => setSelected(task.id)}
                  onKeyDown={event => {
                    const index = event.key === 'Home' ? 0 : event.key === 'End' ? tasks.length - 1 :
                      event.key === 'ArrowUp' ? (i + tasks.length - 1) % tasks.length :
                      event.key === 'ArrowDown' ? (i + 1) % tasks.length : -1;
                    if (index < 0) return;
                    event.preventDefault();
                    focus(tasks[index]!.id);
                  }}>
                  <span className="av-task-dot" aria-hidden="true" data-status={task.status} />
                  <span className="min-w-0 flex-1">
                    <strong>{task.role === 'leader' ? 'Leader' : task.id}</strong> · {task.provider}
                    {task.waiting && <span className="block text-attention">{task.waiting}</span>}
                    {!task.waiting && task.dependsOn.length > 0 && <span className="block text-muted">Depends on {task.dependsOn.join(', ')}</span>}
                  </span>
                  <span className="text-right font-medium capitalize">{task.waiting ? 'Waiting' : task.status}</span>
                </button>
              </li>
            ))}
          </ol>
          <TaskDetails key={current.id} task={current} select={focus} />
        </div>
      </>}
    </div>
  );
}
