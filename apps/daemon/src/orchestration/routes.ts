import type { OrchestrationRun, RouteRun, RouteTask, WorkItem } from '@agentvan/shared';
import { safeText } from './handoff.ts';

// Explicit allowlist. A selected run can have megabytes of diff, evidence and output.
export function routeRun(run: OrchestrationRun): RouteRun {
  function describe(task?: WorkItem): RouteTask {
    const id = task?.id ?? 'leader';
    const act = run.activities?.[id];
    const deps = [...new Set(task?.dependsOn ?? [])];
    const missing = deps.filter(dep => run.work[dep]?.status !== 'done');
    const waiting = act?.awaitingDecision ||
      (!task || run.pendingDecision?.taskId === id ? run.pendingDecision?.title : null) ||
      (missing.length ? 'Waiting on ' + missing.join(', ') : null) ||
      (task && run.work[id]?.status === 'prepared' ? 'Waiting for integration' : null) ||
      (task && !run.work[id] && (run.phase === 'plan' || run.phase === 'paused') ? run.pendingDecision?.title : null);
    const usage = run.usage.filter(u => task
      ? (u.phase === 'worker' && u.task === id) || (u.phase === 'repair' && u.task === 'repair-' + id)
      : u.phase === 'planning' || u.phase === 'triage' || u.phase === 'reroute');
    const sum = (field: 'tokens' | 'reportedUsd') => usage.reduce<number | null>((total, u) =>
      typeof u[field] === 'number' ? (total ?? 0) + u[field] : total, null);
    return {
      id, role: task ? 'worker' : 'leader',
      provider: (task?.agent ?? run.leader).slice(0, 80),
      model: safeText(task?.model ?? run.model, 100),
      status: !task && run.phase === 'verifying' ? 'running' :
        act?.status ?? run.work[id]?.status ?? (missing.length ? 'blocked' : 'queued'),
      dependsOn: deps, receivedFrom: deps.filter(dep => act?.receivedFrom?.includes(dep)),
      waiting: waiting ? safeText(waiting, 250) : null,
      step: safeText(act?.currentStep ?? '', 250),
      history: (act?.recentSteps ?? []).slice(-8).map(s => ({ at: s.at, text: safeText(s.text, 180) })),
      elapsedMs: act?.elapsedMs ?? null,
      startedAt: act?.status === 'running' ? act.startedAt : null,
      attempts: act?.attempts ?? 0,
      tokens: sum('tokens'), usd: sum('reportedUsd'),
    };
  }
  return {
    id: run.id,
    tasks: [describe(), ...(run.plan?.tasks ?? []).map(describe)],
    checks: (run.plan?.checks ?? []).map((_, i) =>
      run.verification?.tip === run.tip ? run.verification.results[i] ?? 'unknown' : 'unknown'),
  };
}
