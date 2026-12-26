import { useEffect, useMemo, useState } from 'react';
import {
  DEFAULT_MAX_PAID_USD,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_TASK_DURATION_SEC,
  DEFAULT_ORCHESTRATION_PARALLEL,
  INTEGRATION_PROVIDERS,
  type AccountAssignment,
  type AgentActivity,
  type DirectiveMode,
  type IntegrationAccount,
  type OrchestrationResource,
  type OrchestrationRun,
  type ProjectDTO,
  type RepairItem,
  type WorkPlan,
} from '@agentvan/shared';
import { api } from '../api.ts';
import { projectLabels } from '../format.ts';
import { formatCommandArgs } from '../planEditing.ts';
import { useStore } from '../store.ts';
import { PlanEditor } from './PlanEditor.tsx';

const field = 'w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm text-text placeholder:text-faint';
const button = 'rounded-md border border-border bg-panel px-3 py-1.5 text-xs font-medium text-text hover:bg-raised disabled:opacity-50';
const primary = 'rounded-md bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90 disabled:opacity-50';
const names: Record<string, string> = {
  codex: 'OpenAI Codex',
  'claude-code': 'Claude Code',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity',
};
function DiffView({ diff }: { diff: string }) {
  if (!diff.trim()) {
    return <p className="mt-2 text-xs text-muted">No file changes.</p>;
  }
  const lines = diff.split('\n');
  return (
    <pre className="mt-2 max-h-96 overflow-auto rounded-md border border-border bg-bg p-2.5 font-mono text-[11.5px] leading-relaxed">
      {lines.map((line, idx) => {
        let cls = 'text-muted';
        if (line.startsWith('diff --git') || line.startsWith('+++ ') || line.startsWith('--- ')) {
          cls = 'font-semibold text-text';
        } else if (line.startsWith('@@')) {
          cls = 'text-accent';
        } else if (line.startsWith('+')) {
          cls = 'bg-done-soft/60 text-done';
        } else if (line.startsWith('-')) {
          cls = 'bg-error-soft/60 text-error';
        }
        return (
          <span key={idx} className={`block px-1 ${cls}`}>
            {line || ' '}
          </span>
        );
      })}
    </pre>
  );
}

const activePhase = (phase: OrchestrationRun['phase']) =>
  ['planning', 'running', 'verifying', 'triaging', 'applying'].includes(phase);

function formatDuration(ms: number): string {
  const secs = Math.max(0, Math.round(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

function statusBadgeClass(status: string): string {
  if (status === 'running' || status === 'planning' || status === 'verifying' || status === 'triaging' || status === 'applying') {
    return 'bg-working-soft text-working';
  }
  if (status === 'done' || status === 'review') return 'bg-done-soft text-done';
  if (status === 'failed' || status === 'cancelled') return 'bg-error-soft text-error';
  if (status === 'repair' || status === 'plan' || status === 'paused' || status === 'blocked') {
    return 'bg-attention-soft text-attention';
  }
  return 'bg-raised text-muted';
}

import { PermissionCenter } from './PermissionCenter.tsx';

function AccountPicker({
  accounts,
  tasks,
  assignments,
  onChange,
}: {
  accounts: IntegrationAccount[];
  tasks: { id: string; agent: string }[];
  assignments: AccountAssignment[];
  onChange?: (assignments: AccountAssignment[]) => void;
}) {
  return (
    <details className="rounded-lg border border-border bg-panel p-3 text-xs">
      <summary className="cursor-pointer font-medium">
        Connected accounts{assignments.some(a => a.taskId) ? ` (${assignments.filter(a => a.taskId).length} selected)` : ''}
      </summary>
      {!accounts.length ? (
        <p className="mt-2 text-muted">Connect Gmail, Google Calendar or Slack in Settings.</p>
      ) : (
        <div className="mt-2 space-y-2">
          <p className="text-muted">
            Optional. Selected workers see the account label and can ask to read. Review each scope before data goes to the model.
            {assignments.some(a => !a.taskId) && ' Earlier provider selections grant no access. Select tasks again.'}
          </p>
          {tasks.map(({ id, agent }) => (
            <fieldset key={id} className="space-y-1" disabled={!onChange}>
              <legend className="font-medium text-text">{id} · {names[agent] ?? agent}</legend>
              {accounts.map((account) => {
                const matches = (assignment: AccountAssignment) =>
                  assignment.taskId === id && assignment.agent === agent && assignment.accountId === account.id;
                return (
                  <label key={account.id} className="block break-words text-muted">
                    <input
                      type="checkbox"
                      checked={assignments.some(matches)}
                      onChange={(e) =>
                        onChange?.(
                          e.target.checked
                            ? [...assignments, { agent, taskId: id, accountId: account.id }]
                            : assignments.filter((assignment) => !matches(assignment)),
                        )
                      }
                    />{' '}
                    {account.label} · {INTEGRATION_PROVIDERS[account.provider]}
                    {assignments.some(a => !a.taskId && a.agent === agent && a.accountId === account.id) && ' · Previously selected'}
                  </label>
                );
              })}
            </fieldset>
          ))}
        </div>
      )}
    </details>
  );
}

function AgentCard({
  title,
  subtitle,
  owns,
  dependsOn,
  acceptance,
  handoff,
  activity,
  directives,
  runActive,
  canReworkNow,
  now,
  onSteer,
}: {
  title: string;
  subtitle: string;
  owns?: string[];
  dependsOn?: string[];
  acceptance?: string;
  handoff?: string;
  activity?: AgentActivity;
  directives: Array<{ id: string; text: string; appliedAt: string | null; mode: DirectiveMode }>;
  runActive: boolean;
  canReworkNow: boolean;
  now: number;
  onSteer: (text: string, mode: DirectiveMode) => Promise<void>;
}) {
  const [steerOpen, setSteerOpen] = useState(false);
  const [steerText, setSteerText] = useState('');
  const [steerMode, setSteerMode] = useState<DirectiveMode>('interrupt');
  const [sending, setSending] = useState(false);

  const status = activity?.status ?? 'queued';
  const liveElapsed =
    (activity?.elapsedMs ?? 0) +
    (status === 'running' && activity?.startedAt ? Math.max(0, now - Date.parse(activity.startedAt)) : 0);

  const submitSteer = async () => {
    if (!steerText.trim() || sending) return;
    setSending(true);
    try {
      await onSteer(steerText.trim(), steerMode);
      setSteerText('');
      setSteerOpen(false);
    } finally {
      setSending(false);
    }
  };

  return (
    <article className="flex flex-col gap-2 rounded-xl border border-border bg-panel p-3.5 text-xs shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="text-[13px] font-semibold text-text">{title}</strong>
            <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${statusBadgeClass(status)}`}>
              {status}
            </span>
            {liveElapsed > 0 && <span className="tabular-nums text-muted">{formatDuration(liveElapsed)}</span>}
            {(activity?.attempts ?? 0) > 0 && <span className="text-faint">turns: {activity!.attempts}</span>}
            {(activity?.reworks ?? 0) > 0 && <span className="text-attention">reworks: {activity!.reworks}</span>}
          </div>
          <p className="mt-0.5 text-muted">{subtitle}</p>
        </div>
        <button type="button" className={button} onClick={() => setSteerOpen((v) => !v)}>
          {steerOpen ? 'Close steer' : 'Steer agent'}
        </button>
      </div>

      {activity?.awaitingDecision && (
        <div className="rounded-md border border-attention/30 bg-attention-soft px-2.5 py-1.5 font-medium text-attention">
          Awaiting decision: {activity.awaitingDecision}
        </div>
      )}

      <div className="rounded-md bg-raised px-2.5 py-2">
        <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-muted">
          <span>Current step</span>
          {activity?.updatedAt && <span className="text-faint">{new Date(activity.updatedAt).toLocaleTimeString()}</span>}
        </div>
        <p className="mt-0.5 font-medium text-text">{activity?.currentStep || 'Queued'}</p>
        {activity?.lastOutput && (
          <pre className="mt-1.5 max-h-28 overflow-auto whitespace-pre-wrap rounded bg-bg p-2 font-mono text-[11px] text-muted">
            {activity.lastOutput}
          </pre>
        )}
        {activity && activity.recentSteps.length > 1 && (
          <details className="mt-1.5 text-[11px] text-faint">
            <summary className="cursor-pointer hover:text-muted">Recent steps ({activity.recentSteps.length})</summary>
            <ul className="mt-1 space-y-0.5 font-mono">
              {activity.recentSteps.map((s, idx) => (
                <li key={idx}>
                  {new Date(s.at).toLocaleTimeString()} · {s.text}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>

      {owns && (
        <p className="text-muted">
          <span className="font-medium text-text">Owns:</span> {owns.join(', ') || 'read-only'}
          {dependsOn && dependsOn.length > 0 && (
            <>
              {' · '}
              <span className="font-medium text-text">Depends on:</span> {dependsOn.join(', ')}
            </>
          )}
        </p>
      )}
      {acceptance && (
        <p className="text-muted">
          <span className="font-medium text-text">Acceptance:</span> {acceptance}
        </p>
      )}

      {directives.length > 0 && (
        <div className="space-y-1 rounded-md border border-border bg-bg p-2">
          <span className="text-[11px] font-medium text-muted">User guidance ({directives.length})</span>
          {directives.slice(-3).map((d) => (
            <p key={d.id} className="text-[11px] text-text">
              • {d.text}{' '}
              <span className="text-faint">({d.appliedAt ? 'applied' : 'queued for next turn'})</span>
            </p>
          ))}
        </div>
      )}

      {steerOpen && (
        <div className="space-y-2 rounded-lg border border-accent/40 bg-bg p-2.5">
          <textarea
            rows={2}
            value={steerText}
            onChange={(e) => setSteerText(e.target.value)}
            placeholder={`Direct instructions for ${title}…`}
            className={field + ' text-xs'}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            {status === 'running' || canReworkNow ? (
              <div className="flex flex-wrap gap-2 text-[11px] text-muted">
                <label className="flex items-center gap-1">
                  <input
                    type="radio"
                    checked={steerMode === 'interrupt'}
                    onChange={() => setSteerMode('interrupt')}
                  />
                  {status === 'running' ? 'Interrupt & apply now' : 'Rework task now'}
                </label>
                <label className="flex items-center gap-1">
                  <input type="radio" checked={steerMode === 'next'} onChange={() => setSteerMode('next')} />
                  Queue for next turn
                </label>
              </div>
            ) : (
              <span className="text-[11px] text-muted">Guidance will be injected on this agent’s next turn.</span>
            )}
            <button type="button" disabled={!steerText.trim() || sending} onClick={() => void submitSteer()} className={primary}>
              {sending ? 'Sending…' : 'Send guidance'}
            </button>
          </div>
        </div>
      )}

      {handoff && (
        <details className="rounded-md border border-border bg-bg p-2">
          <summary className="cursor-pointer font-medium text-text">Completed handoff</summary>
          <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-muted">{handoff}</pre>
        </details>
      )}
    </article>
  );
}

export function OrchestrationPanel(props: {
  runId?: string;
  initialCwd?: string;
  initialGoal?: string;
  cwd?: string;
  goal?: string;
  pick?: () => Promise<void>;
  back?: () => void;
  close?: () => void;
}) {
  const openLauncher = useStore((s) => s.openLauncher);
  const openOrchestrator = useStore((s) => s.openOrchestrator);
  const liveFromWs = useStore((s) => (props.runId ? s.liveRuns[props.runId] : undefined));

  const [cwd, setCwd] = useState(() => props.initialCwd ?? props.cwd ?? localStorage.getItem('agentvan.lastCwd') ?? '');
  const [projects, setProjects] = useState<ProjectDTO[]>([]);
  const [picking, setPicking] = useState(false);
  const [isolation, setIsolation] = useState<string | null>();
  const [isolated, setIsolated] = useState(false);
  const [changes, setChanges] = useState('');
  const [projectError, setProjectError] = useState('');
  const [resources, setResources] = useState<OrchestrationResource[]>([]);
  const [fetchedRun, setFetchedRun] = useState<OrchestrationRun | null>(null);
  const [goal, setGoal] = useState(props.initialGoal ?? props.goal ?? '');
  const [paid, setPaid] = useState(false);
  const [local, setLocal] = useState(false);
  const [parallel, setParallel] = useState(DEFAULT_ORCHESTRATION_PARALLEL);
  const [taskTimeoutMin, setTaskTimeoutMin] = useState(Math.round(DEFAULT_MAX_TASK_DURATION_SEC / 60));
  const [maxRetries, setMaxRetries] = useState(DEFAULT_MAX_RETRIES);
  const [maxPaidUsdInput, setMaxPaidUsdInput] = useState(String(DEFAULT_MAX_PAID_USD));
  const [maxTokensInput, setMaxTokensInput] = useState('');
  const [excluded, setExcluded] = useState<string[]>([]);
  const [chosen, setChosen] = useState('');
  const [model, setModel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [changeResources, setChangeResources] = useState(false);
  const [changeLimits, setChangeLimits] = useState(false);
  const [edit, setEdit] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [accounts, setAccounts] = useState<IntegrationAccount[]>([]);

  const [assignmentDraft, setAssignmentDraft] = useState<AccountAssignment[] | null>(null);
  const [repairSelection, setRepairSelection] = useState<Record<string, string>>({});
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!confirmCancel) return;
    const timer = setTimeout(() => setConfirmCancel(false), 4000);
    return () => clearTimeout(timer);
  }, [confirmCancel]);

  const run = useMemo(() => {
    if (!props.runId) return null;
    if (liveFromWs && (!fetchedRun || liveFromWs.revision >= fetchedRun.revision)) return liveFromWs;
    return fetchedRun;
  }, [props.runId, liveFromWs, fetchedRun]);

  useEffect(() => {
    void api.projects().then(setProjects).catch(() => {});
  }, []);

  useEffect(() => {
    let live = true;
    const load = () =>
      api
        .integrationAccounts()
        .then((v) => {
          if (live) setAccounts(v.accounts);
        })
        .catch((e) => {
          if (live) setError(e.message);
        });
    void load();
    window.addEventListener('focus', load);
    return () => {
      live = false;
      window.removeEventListener('focus', load);
    };
  }, []);

  useEffect(() => {
    if (!props.runId) {
      setFetchedRun(null);
      return;
    }
    let live = true;
    setError('');
    api
      .run(props.runId)
      .then((v) => {
        if (live) setFetchedRun(v);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [props.runId]);

  // 1-second clock while a run is open so live elapsed & waiting timers tick smoothly; fallback poll every 3s while active.
  useEffect(() => {
    if (!run || ['done', 'cancelled'].includes(run.phase)) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const poll = activePhase(run.phase)
      ? setInterval(() => {
          void api
            .run(run.id)
            .then((v) => setFetchedRun((prev) => (!prev || v.revision >= prev.revision ? v : prev)))
            .catch(() => {});
        }, 3000)
      : undefined;
    return () => {
      clearInterval(tick);
      if (poll) clearInterval(poll);
    };
  }, [run?.id, run?.phase]);

  // Pre-fill repair selection whenever a new repair proposal arrives.
  useEffect(() => {
    if (!run?.plan) return;
    if (run.repairProposal?.items.length) {
      setRepairSelection(Object.fromEntries(run.repairProposal.items.map((i) => [i.taskId, i.brief])));
    } else if (run.failedChecks > 0 && Object.keys(repairSelection).length === 0) {
      const firstWritable = run.plan.tasks.find((t) => t.owns.length > 0);
      if (firstWritable) setRepairSelection({ [firstWritable.id]: 'Fix the failing acceptance check within your owned files.' });
    }
  }, [run?.id, run?.revision]);

  const targetCwd = run?.cwd ?? cwd;

  useEffect(() => {
    let live = true;
    setChanges('');
    setIsolation(undefined);
    setProjectError('');
    if (targetCwd && !run) {
      api
        .runProject(targetCwd)
        .then((v) => {
          if (live) { setChanges(v.changes); setIsolation(v.isolation ?? null); }
        })
        .catch((e) => {
          if (live) setProjectError(e.message);
        });
    }
    return () => {
      live = false;
    };
  }, [targetCwd, refresh, Boolean(run)]);

  useEffect(() => {
    let live = true;
    setLoading(true);
    api
      .resources(targetCwd)
      .then((v) => {
        if (live) setResources(v);
      })
      .catch((e) => {
        if (live) setError(e.message);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [targetCwd, refresh]);

  const pickDirectory = async () => {
    if (props.pick) {
      await props.pick();
      return;
    }
    if (picking) return;
    setPicking(true);
    setError('');
    try {
      const desktopPick = window.agentvanDesktop?.pickDirectory;
      const picked = desktopPick ? await desktopPick(cwd || undefined) : (await api.pickDirectory(cwd || undefined)).path;
      if (picked) {
        setCwd(picked);
        try {
          localStorage.setItem('agentvan.lastCwd', picked);
        } catch {
          // ignore
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open folder picker.');
    } finally {
      setPicking(false);
    }
  };

  const eligible = resources.filter((r) => r.ready && (paid || r.billing === 'subscription') && !excluded.includes(r.kind));
  const eligibleAgents = eligible.map((r) => r.kind);
  const connected = (assignments: AccountAssignment[], agents: string[]) =>
    assignments.filter((assignment) => agents.includes(assignment.agent) && accounts.some((account) => account.id === assignment.accountId));
  const leader = eligible.find((r) => r.kind === chosen) ?? eligible[0];
  const selectedModel = leader?.models.some((m) => m.value === model) ? model : '';

  const perform = async (fn: () => Promise<OrchestrationRun>) => {
    setBusy(true);
    setError('');
    try {
      const updated = await fn();
      setFetchedRun(updated);
      void useStore.getState().loadOrchestrationRuns();
      if (!props.runId) openOrchestrator({ id: updated.id });
      setEdit(false);
      setChangeResources(false);
      setChangeLimits(false);
      setAssignmentDraft(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const act = (action: string, editedPlan?: WorkPlan) => {
    if (!run) return;
    void perform(() => api.runAction(run, action, editedPlan, note ?? run.note));
  };

  const lockedTaskIds = useMemo(() => {
    const ids = new Set<string>();
    if (!run) return ids;
    for (const [taskId, work] of Object.entries(run.work)) {
      if (work?.status === 'done') ids.add(taskId);
    }
    return ids;
  }, [run]);

  const labels = useMemo(() => projectLabels(projects.map((p) => p.path)), [projects]);

  // Separate usage & cost & quota telemetry (Requirement #4)
  const telemetry = useMemo(() => {
    if (!run) return null;
    let totalTokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let knownTokenTurns = 0;
    let unknownTokenTurns = 0;
    let paidUsd = 0;
    let subEquivUsd = 0;
    let knownCostTurns = 0;
    let unreportedCostTurns = 0;

    for (const u of run.usage) {
      if (typeof u.tokens === 'number') {
        totalTokens += u.tokens;
        inputTokens += u.inputTokens ?? 0;
        outputTokens += u.outputTokens ?? 0;
        cachedTokens += u.cachedTokens ?? 0;
        knownTokenTurns++;
      } else {
        unknownTokenTurns++;
      }
      if (typeof u.reportedUsd === 'number') {
        if (u.billing === 'subscription') subEquivUsd += u.reportedUsd;
        else paidUsd += u.reportedUsd;
        knownCostTurns++;
      } else {
        unreportedCostTurns++;
      }
    }

    const totalElapsedMs =
      run.totalDurationMs ??
      Math.max(0, (run.phase === 'done' || run.phase === 'cancelled' ? Date.parse(run.updatedAt) : now) - Date.parse(run.createdAt));
    const humanWaitMs =
      run.waitingMs + (run.waitingSince !== null ? Math.max(0, now - run.waitingSince) : 0);
    const activeExecMs = Math.max(0, totalElapsedMs - humanWaitMs);

    return {
      totalTokens,
      inputTokens,
      outputTokens,
      cachedTokens,
      knownTokenTurns,
      unknownTokenTurns,
      paidUsd,
      subEquivUsd,
      knownCostTurns,
      unreportedCostTurns,
      totalElapsedMs,
      humanWaitMs,
      activeExecMs,
    };
  }, [run, now]);

  const parsedPaidLimit = paid && maxPaidUsdInput.trim() ? Number(maxPaidUsdInput) : null;
  const parsedTokensLimit = maxTokensInput.trim() ? Number(maxTokensInput) : null;

  const resourceControls = (
    <div className="space-y-3 rounded-xl border border-border bg-panel p-3.5 text-xs">
      <label className="flex items-center gap-2 font-medium text-text">
        <input type="checkbox" checked={paid} onChange={(e) => setPaid(e.target.checked)} /> Allow paid API or unverified billing for selected resources
      </label>
      <fieldset className="space-y-1.5">
        <div className="flex items-center justify-between">
          <legend className="font-semibold text-text">CLI inventory & quota status</legend>
          <button type="button" className="text-xs font-medium text-accent hover:underline" onClick={() => setRefresh((v) => v + 1)}>
            Refresh inventory
          </button>
        </div>
        {loading ? (
          <p className="text-muted">Checking local CLIs…</p>
        ) : (
          resources.map((r) => {
            const usable = r.ready && (paid || r.billing === 'subscription');
            return (
              <label key={r.kind} className="flex flex-wrap items-center gap-2 text-muted" title={`${r.source} · ${r.checkedAt}`}>
                <input
                  type="checkbox"
                  disabled={!usable}
                  checked={usable && !excluded.includes(r.kind)}
                  onChange={(e) => setExcluded(e.target.checked ? excluded.filter((k) => k !== r.kind) : [...excluded, r.kind])}
                />
                <span className="font-medium text-text">{names[r.kind] ?? r.kind}</span>
                <span className="rounded border border-border px-1.5 py-0.5 text-[11px]">{r.billing}</span>
                <span>{r.detail}</span>
              </label>
            );
          })
        )}
      </fieldset>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="space-y-1">
          <span className="font-medium text-muted">Leader CLI</span>
          <select
            className={field}
            value={leader?.kind ?? ''}
            onChange={(e) => {
              setChosen(e.target.value);
              setModel('');
            }}
          >
            {eligible.map((r) => (
              <option key={r.kind} value={r.kind}>
                {names[r.kind] ?? r.kind}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1">
          <span className="font-medium text-muted">Leader model</span>
          <select className={field} value={selectedModel} onChange={(e) => setModel(e.target.value)}>
            <option value="">CLI default</option>
            {leader?.models.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
      </div>
    </div>
  );

  const limitInputs = (
    <div className="grid grid-cols-2 gap-2.5 rounded-xl border border-border bg-panel p-3.5 text-xs sm:grid-cols-4">
      <label className="space-y-1">
        <span className="font-medium text-muted">Max concurrent agents</span>
        <input
          className={field}
          type="number"
          min={1}
          max={8}
          value={parallel}
          onChange={(e) => setParallel(Number(e.target.value))}
        />
        <span className="block text-[11px] text-faint">
          Max workers running in parallel (default {DEFAULT_ORCHESTRATION_PARALLEL}).
        </span>
      </label>
      <label className="space-y-1">
        <span className="font-medium text-muted">Task time limit (min)</span>
        <input
          className={field}
          type="number"
          min={1}
          max={60}
          value={taskTimeoutMin}
          onChange={(e) => setTaskTimeoutMin(Number(e.target.value))}
        />
      </label>
      <label className="space-y-1">
        <span className="font-medium text-muted">Max retries / repairs</span>
        <input
          className={field}
          type="number"
          min={0}
          max={5}
          value={maxRetries}
          onChange={(e) => setMaxRetries(Number(e.target.value))}
        />
      </label>
      <label className="space-y-1">
        <span className="font-medium text-muted">Paid spend limit ($)</span>
        <input
          className={field}
          type="number"
          step="0.25"
          min="0.1"
          disabled={!paid}
          placeholder={paid ? '2.00' : 'Subscription only'}
          value={paid ? maxPaidUsdInput : ''}
          onChange={(e) => setMaxPaidUsdInput(e.target.value)}
        />
      </label>
      <label className="col-span-2 space-y-1 sm:col-span-4">
        <span className="font-medium text-muted">
          Optional token ceiling <span className="font-normal text-faint">(guards CLIs that do not report USD cost)</span>
        </span>
        <input
          className={field}
          type="number"
          min={1000}
          step={5000}
          placeholder="Unlimited"
          value={maxTokensInput}
          onChange={(e) => setMaxTokensInput(e.target.value)}
        />
      </label>
    </div>
  );

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <div className="flex items-center gap-2.5">
          <h2 className="text-lg font-semibold">Orchestrator</h2>
          {run && (
            <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${statusBadgeClass(run.phase)}`}>
              {run.phase}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {run && (
            <button
              type="button"
              className={button}
              onClick={() => openOrchestrator({ id: '', cwd: run.cwd })}
            >
              + New run
            </button>
          )}
          <button
            type="button"
            className={button}
            onClick={() => (props.back ? props.back() : openLauncher({ cwd: targetCwd || undefined }))}
          >
            New single session
          </button>
          {props.close && (
            <button type="button" className={button} onClick={props.close}>
              Close
            </button>
          )}
        </div>
      </header>

      {error && (
        <p role="alert" className="rounded-lg border border-error/30 bg-error-soft px-3 py-2 text-xs font-medium text-error">
          {error}
        </p>
      )}

      {!run ? (
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3.5">
          <div className="space-y-1.5 text-xs">
            <span className="font-medium text-muted">Git repository</span>
            <div className="flex items-center gap-2">
              <input
                type="text"
                aria-label="Git repository path"
                className={field + ' min-w-0 flex-1 font-mono text-xs'}
                placeholder="Paste or type a Git repository path…"
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                spellCheck={false}
              />
              <button type="button" className={button + ' shrink-0'} onClick={() => void pickDirectory()} disabled={picking}>
                {picking ? 'Choosing…' : 'Browse…'}
              </button>
            </div>
            {projects.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {projects.slice(0, 8).map((p) => (
                  <button
                    key={p.path}
                    type="button"
                    onClick={() => setCwd(p.path)}
                    className={`rounded-full border px-2.5 py-0.5 text-xs ${
                      cwd === p.path ? 'border-accent text-accent' : 'border-border text-muted hover:bg-raised'
                    }`}
                  >
                    {labels.get(p.path) ?? p.name}
                  </button>
                ))}
              </div>
            )}
          </div>

          {projectError && <p className="text-xs text-error">{projectError}</p>}
          {changes && (
            <details className="rounded-lg border border-border bg-panel p-2.5 text-xs">
              <summary className="cursor-pointer font-medium">
                Uncommitted changes · {changes.trimEnd().split('\n').length} entries
              </summary>
              <pre className="mt-1.5 max-h-32 overflow-auto font-mono text-[11px] text-muted">{changes}</pre>
            </details>
          )}

          <label className="space-y-1 text-xs">
            <span className="font-medium text-muted">Task goal</span>
            <textarea
              className={field}
              rows={4}
              placeholder="Describe the change and acceptance expectations…"
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
            />
          </label>

          <details className="rounded-xl border border-border bg-panel p-3.5 text-xs">
            <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2 font-medium text-text">
              <span>Execution options &amp; limits</span>
              <span className="font-normal text-muted">
                {loading
                  ? 'Checking CLIs…'
                  : leader
                    ? `Leader: ${names[leader.kind] ?? leader.kind}${selectedModel ? ` (${selectedModel})` : ''} · ${parallel} parallel · ${taskTimeoutMin}m/task · ${paid ? 'Paid allowed' : 'Subscription only'}`
                    : 'No ready CLI detected'}
              </span>
            </summary>
            <div className="mt-3 space-y-3">
              <label className="flex items-center gap-2 text-xs text-text">
                <input type="checkbox" checked={local} onChange={(e) => setLocal(e.target.checked)} /> Include uncommitted changes and non-ignored untracked files
              </label>

              {resourceControls}
              {limitInputs}

              {paid && eligible.some((r) => !r.costReported && r.billing !== 'subscription') && (
                <p className="rounded-lg border border-attention/30 bg-attention-soft px-3 py-2 text-xs text-attention">
                  Note: Selected non-subscription CLI(s) ({eligible.filter((r) => !r.costReported && r.billing !== 'subscription').map((r) => names[r.kind] ?? r.kind).join(', ')}) do not report per-turn dollar spend. Use an optional token ceiling above if you want an automatic cap on unreported-cost turns.
                </p>
              )}

              <fieldset className="space-y-1.5 rounded-lg border border-border p-3">
                <legend className="font-medium">Acceptance checks</legend>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={isolated} disabled={!isolation && !isolated} onChange={e => setIsolated(e.target.checked)} />
                  Require isolation · {isolation ? 'Verified with ' + isolation : isolation === null ? 'Unavailable' : 'Checking support…'}
                </label>
                <p className="text-muted">Local checks use your environment. Isolated checks use a temporary home, restrict writes and block network connections.
                  If verification fails the run pauses.</p>
                <details>
                  <summary className="cursor-pointer">Which stages are restricted?</summary>
                  <p className="mt-2 text-muted">Chat tool permissions depend on the provider. Terminals have local access.
                    The check profile only covers acceptance commands.</p>
                  <table className="mt-2 w-full text-left">
                    <thead><tr><th>CLI</th><th>Leader</th><th>Writable worker</th></tr></thead>
                    <tbody>
                      <tr><td>Codex</td><td>Read-only</td><td>Workspace write</td></tr>
                      <tr><td>Claude Code</td><td>Read tools</td><td>Edit and shell tools</td></tr>
                      <tr><td>Gemini</td><td>Plan</td><td>Sandbox requested</td></tr>
                      <tr><td>Antigravity</td><td>Plan</td><td>Sandbox requested</td></tr>
                    </tbody>
                  </table>
                  <p className="mt-1 text-muted">These are CLI settings. File access, network and environment isolation for model turns are unverified.</p>
                </details>
              </fieldset>
              <p className="text-xs text-muted">Optional account access can be requested per task after planning.</p>
            </div>
          </details>

          {!loading && !leader && (
            <p role="alert" className="rounded-lg border border-attention/40 bg-attention-soft px-3 py-2 text-xs text-attention">
              No ready subscription CLI was detected. Expand <strong>Execution options &amp; limits</strong> above to enable paid API CLIs or inspect CLI status.
            </p>
          )}

          <div className="flex justify-end">
            <button
              type="button"
              className={primary}
              disabled={
                !leader ||
                !!projectError ||
                !cwd ||
                !goal.trim() ||
                busy ||
                loading ||
                parallel < 1 ||
                parallel > 8 ||
                taskTimeoutMin < 1
              }
              onClick={() =>
                leader &&
                void perform(() =>
                  api.createRun({
                    cwd,
                    goal,
                    paid,
                    allowed: eligibleAgents,
                    parallel,
                    includeLocal: local,
                    checkProfile: isolated ? 'isolated' : 'local',
                    leader: leader.kind,
                    model: selectedModel,

                    maxTaskDurationSec: Math.round(taskTimeoutMin * 60),
                    maxRetries,
                    maxPaidUsd: parsedPaidLimit,
                    maxTokens: parsedTokensLimit,
                  }),
                )
              }
            >
              {busy ? 'Starting planner…' : 'Generate plan'}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {/* Run summary & top controls */}
          <div className="rounded-xl border border-border bg-panel p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <h3 className="text-base font-semibold text-text">{run.goal}</h3>
                <p className="mt-1 text-xs text-muted">
                  Leader: <strong>{names[run.leader] ?? run.leader}</strong> ({run.model || 'CLI default'}) · Repo:{' '}
                  <span className="font-mono">{run.cwd}</span> on <span className="font-mono">{run.branch}</span> · Limits:{' '}
                  {run.parallel} parallel, {Math.round((run.maxTaskDurationSec ?? DEFAULT_MAX_TASK_DURATION_SEC) / 60)}m/task,{' '}
                  {run.maxRetries ?? DEFAULT_MAX_RETRIES} retries · Checks {run.checkProfile ?? 'local'}
                  {run.maxPaidUsd != null ? `, $${run.maxPaidUsd.toFixed(2)} paid cap` : ''}
                  {run.maxTokens != null ? `, ${run.maxTokens.toLocaleString()} token cap` : ''}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {activePhase(run.phase) && run.phase !== 'applying' && (
                  <button type="button" className={button} onClick={() => act('pause')}>
                    Pause work
                  </button>
                )}
                {['plan', 'paused', 'repair', 'review'].includes(run.phase) && (
                  <>
                    <button
                      type="button"
                      className={button}
                      onClick={() => {
                        setPaid(run.paid);
                        setChosen(run.leader);
                        setModel(run.model);
                        setExcluded(resources.filter((v) => !run.allowed.includes(v.kind)).map((v) => v.kind));
                        setChangeResources((v) => !v);
                      }}
                    >
                      {changeResources ? 'Close resources' : 'Change resources'}
                    </button>
                    <button
                      type="button"
                      className={button}
                      onClick={() => {
                        setParallel(run.parallel);
                        setTaskTimeoutMin(Math.round((run.maxTaskDurationSec ?? DEFAULT_MAX_TASK_DURATION_SEC) / 60));
                        setMaxRetries(run.maxRetries ?? DEFAULT_MAX_RETRIES);
                        setMaxPaidUsdInput(run.maxPaidUsd != null ? String(run.maxPaidUsd) : '');
                        setMaxTokensInput(run.maxTokens != null ? String(run.maxTokens) : '');
                        setChangeLimits((v) => !v);
                      }}
                    >
                      {changeLimits ? 'Close limits' : 'Adjust limits'}
                    </button>
                    {run.plan && (
                      <button
                        type="button"
                        className={button}
                        onClick={() => setEdit((v) => !v)}
                      >
                        {edit ? 'Close plan editor' : 'Edit plan'}
                      </button>
                    )}
                    <button type="button" className={button} disabled={busy || !!assignmentDraft} onClick={() => act('plan')}>
                      {Object.keys(run.work).length ? 'Replan remaining work' : 'Regenerate plan'}
                    </button>
                    <button
                      type="button"
                      className={confirmCancel ? 'rounded-md border border-error/40 bg-error-soft px-3 py-1.5 text-xs font-semibold text-error' : button}
                      disabled={busy}
                      onClick={() => {
                        if (!confirmCancel) {
                          setConfirmCancel(true);
                          return;
                        }
                        setConfirmCancel(false);
                        act('cancel');
                      }}
                    >
                      {confirmCancel ? 'Confirm cancel?' : 'Cancel run'}
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Expected Decision Banner */}
            {run.pendingDecision && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-attention/40 bg-attention-soft px-3.5 py-2.5 text-xs">
                <div>
                  <strong className="font-semibold text-attention">Decision needed: {run.pendingDecision.title}</strong>
                  <p className="mt-0.5 text-text">{run.pendingDecision.detail}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {run.phase === 'plan' && run.plan && !edit && (
                    <button type="button" className={primary} disabled={busy || !!assignmentDraft} onClick={() => act('approve')}>
                      Approve plan &amp; start
                    </button>
                  )}
                  {run.phase === 'review' && !edit && (
                    <button type="button" className={primary} disabled={busy} onClick={() => act('apply')}>
                      Approve local delivery
                    </button>
                  )}
                  {run.phase === 'paused' && run.plan && !edit && (
                    <button type="button" className={primary} disabled={busy || !!assignmentDraft} onClick={() => act('approve')}>
                      Resume / retry run
                    </button>
                  )}
                </div>
              </div>
            )}

            {run.error && !run.pendingDecision && (
              <pre className="mt-3 whitespace-pre-wrap rounded-lg bg-error-soft p-2.5 text-xs text-error">{run.error}</pre>
            )}
          </div>

          {/* Separate Token, Cost, Quota & Run Metrics Strip (Requirement #4) */}
          {telemetry && (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <div className="rounded-xl border border-border bg-panel p-3.5 text-xs">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-faint">Actual Token Data</span>
                <p className="mt-1 text-base font-semibold tabular-nums text-text">
                  {telemetry.knownTokenTurns > 0 ? `${telemetry.totalTokens.toLocaleString()} tokens` : 'Tokens unknown'}
                </p>
                <p className="mt-0.5 text-muted">
                  {telemetry.knownTokenTurns > 0
                    ? `In ${telemetry.inputTokens.toLocaleString()} · Out ${telemetry.outputTokens.toLocaleString()}${
                        telemetry.cachedTokens ? ` · Cached ${telemetry.cachedTokens.toLocaleString()}` : ''
                      }`
                    : 'No token telemetry emitted yet'}
                </p>
                {telemetry.unknownTokenTurns > 0 && (
                  <p className="mt-0.5 text-faint">{telemetry.unknownTokenTurns} turn(s) did not report tokens</p>
                )}
              </div>

              <div className="rounded-xl border border-border bg-panel p-3.5 text-xs">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-faint">Provider-Reported Cost</span>
                <p className="mt-1 text-base font-semibold tabular-nums text-text">
                  {run.maxPaidUsd != null
                    ? `$${telemetry.paidUsd.toFixed(4)} / $${run.maxPaidUsd.toFixed(2)} paid`
                    : telemetry.paidUsd > 0
                      ? `$${telemetry.paidUsd.toFixed(4)} paid reported`
                      : telemetry.subEquivUsd > 0
                        ? `$${telemetry.subEquivUsd.toFixed(4)} est. API equiv.`
                        : 'Cost unreported'}
                </p>
                <p className="mt-0.5 text-muted">
                  {telemetry.subEquivUsd > 0 && telemetry.paidUsd > 0 && `+$${telemetry.subEquivUsd.toFixed(4)} est. API equiv. · `}
                  {telemetry.unreportedCostTurns > 0
                    ? `${telemetry.unreportedCostTurns} turn(s) cost unreported`
                    : telemetry.knownCostTurns > 0
                      ? `Reported across ${telemetry.knownCostTurns} turn(s)`
                      : 'No turns completed yet'}
                </p>
              </div>

              <div className="rounded-xl border border-border bg-panel p-3.5 text-xs">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-faint">Quota &amp; Run Metrics</span>
                <p className="mt-1 text-base font-semibold text-text">
                  {run.exhausted.length > 0 ? `Limit hit: ${run.exhausted.join(', ')}` : 'Quota: OK'}
                </p>
                <p className="mt-0.5 tabular-nums text-muted">
                  Elapsed {formatDuration(telemetry.totalElapsedMs)} (active {formatDuration(telemetry.activeExecMs)} · wait{' '}
                  {formatDuration(telemetry.humanWaitMs)})
                </p>
                <p className="mt-0.5 tabular-nums text-faint">
                  Failed checks: {run.failedChecks} · Reworks: {run.reworks ?? 0} · Reviews: {run.reviews}
                </p>
              </div>
            </div>
          )}

          {/* Post-Test-Failure Repair Loop Panel (Requirement #3) */}
          {(run.phase === 'repair' || (run.phase === 'paused' && run.failedChecks > 0 && run.plan)) && run.plan && (
            <div className="space-y-3 rounded-xl border border-attention/40 bg-panel p-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-semibold text-text">Post-Test-Failure Repair Proposal</h4>
                {run.repairProposal?.outOfScope && (
                  <span className="rounded-full bg-error-soft px-2.5 py-0.5 font-semibold text-error">
                    Out of approved file scope — replan needed
                  </span>
                )}
              </div>
              {run.repairProposal && (
                <p className="text-muted">
                  <strong className="text-text">Leader diagnosis:</strong> {run.repairProposal.analysis}
                </p>
              )}
              {!run.repairProposal?.outOfScope && (
                <>
                  <p className="text-muted">
                    Select existing task(s) to fix the failure strictly within their already-approved file ownership (`owns`), then run repair. When checks pass, the run returns directly to delivery review.
                  </p>
                  <div className="space-y-2">
                    {run.plan.tasks
                      .filter((t) => t.owns.length > 0)
                      .map((t) => {
                        const checked = Object.hasOwn(repairSelection, t.id);
                        const suggested = run.repairProposal?.items.find((i) => i.taskId === t.id);
                        return (
                          <div key={t.id} className="rounded-lg border border-border bg-bg p-2.5">
                            <label className="flex flex-wrap items-center gap-2 font-medium text-text">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => {
                                  const next = { ...repairSelection };
                                  if (e.target.checked) {
                                    next[t.id] = suggested?.brief ?? 'Fix the failing acceptance check within your owned files.';
                                  } else {
                                    delete next[t.id];
                                  }
                                  setRepairSelection(next);
                                }}
                              />
                              <span>{t.id}</span>
                              <span className="text-muted">({names[t.agent] ?? t.agent})</span>
                              <span className="font-mono text-[11px] text-faint">owns: {t.owns.join(', ')}</span>
                              {suggested && (
                                <span className="rounded bg-attention-soft px-1.5 py-0.5 text-[10px] font-semibold text-attention">
                                  Recommended by leader
                                </span>
                              )}
                            </label>
                            {suggested?.reason && <p className="mt-1 text-muted">{suggested.reason}</p>}
                            {checked && (
                              <textarea
                                rows={2}
                                className={field + ' mt-2 text-xs'}
                                value={repairSelection[t.id] ?? ''}
                                onChange={(e) => setRepairSelection({ ...repairSelection, [t.id]: e.target.value })}
                              />
                            )}
                          </div>
                        );
                      })}
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      className={primary}
                      disabled={busy || Object.keys(repairSelection).length === 0}
                      onClick={() => {
                        const items: RepairItem[] = Object.entries(repairSelection).map(([taskId, brief]) => ({
                          taskId,
                          reason:
                            run.repairProposal?.items.find((i) => i.taskId === taskId)?.reason ??
                            'Selected by user after check failure',
                          brief,
                        }));
                        void perform(() => api.repairRun(run, items, note ?? run.note));
                      }}
                    >
                      {busy ? 'Starting repair…' : 'Start repair in approved scope'}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {/* Optional inline resource / limit / JSON editors */}
          {changeResources && (
            <div className="space-y-2">
              {resourceControls}
              <button
                type="button"
                className={primary}
                disabled={!leader || busy || loading}
                onClick={() =>
                  leader &&
                  void perform(() =>
                    api.runAction(run, 'resources', undefined, undefined, {
                      allowed: eligible.map((v) => v.kind),
                      leader: leader.kind,
                      model: selectedModel,
                      paid,
                    }),
                  )
                }
              >
                Confirm resource changes
              </button>
            </div>
          )}

          {changeLimits && (
            <div className="space-y-2">
              {limitInputs}
              <button
                type="button"
                className={primary}
                disabled={busy}
                onClick={() =>
                  void perform(() =>
                    api.updateRunLimits(run, {
                      parallel,
                      maxTaskDurationSec: Math.round(taskTimeoutMin * 60),
                      maxRetries,
                      maxPaidUsd: run.paid && maxPaidUsdInput.trim() ? Number(maxPaidUsdInput) : null,
                      maxTokens: maxTokensInput.trim() ? Number(maxTokensInput) : null,
                    }),
                  )
                }
              >
                Save resource limits
              </button>
            </div>
          )}

          {edit && run.plan && (
            <PlanEditor
              key={`${run.id}:${run.revision}`}
              initialPlan={run.plan}
              allowedAgents={run.allowed}
              resources={resources}
              lockedTaskIds={lockedTaskIds}
              busy={busy}
              onApply={(editedPlan) => act('approve', editedPlan)}
              onCancel={() => setEdit(false)}
            />
          )}

          <PermissionCenter key={run.id} runId={run.id} />
          <AccountPicker
            accounts={accounts}
            tasks={run.plan?.tasks ?? []}
            assignments={connected(assignmentDraft ?? run.accountAssignments ?? [], run.allowed)}
            onChange={
              !busy && !edit && !changeResources && !run.deliveryPending && ['plan', 'paused', 'repair', 'review'].includes(run.phase)
                ? setAssignmentDraft
                : undefined
            }
          />
          {assignmentDraft && (
            <div className="flex gap-2">
              <button type="button" className={button} disabled={busy} onClick={() => setAssignmentDraft(null)}>
                Discard account changes
              </button>
              <button
                type="button"
                className={primary}
                disabled={busy || edit || changeResources}
                onClick={() => void perform(() => api.assignRunAccounts(run, connected(assignmentDraft, run.allowed).filter(a => a.taskId)))}
              >
                Save account assignments
              </button>
            </div>
          )}

          {/* Live Agent Board (Requirement #2) */}
          <div className="space-y-2.5">
            <h4 className="text-sm font-semibold text-text">Live Agent Board</h4>
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <AgentCard
                title="Leader"
                subtitle={`${names[run.leader] ?? run.leader} · ${run.model || 'CLI default'} · coordinates planning, triage & rerouting`}
                activity={run.activities?.leader}
                directives={(run.directives ?? []).filter((d) => d.target === 'leader')}
                runActive={activePhase(run.phase)}
                canReworkNow={false}
                now={now}
                onSteer={async (text, mode) => {
                  const updated = await api.steerRun(run.id, 'leader', text, mode, run.revision);
                  setFetchedRun(updated);
                }}
              />
              {run.plan?.tasks.map((t) => (
                <AgentCard
                  key={t.id}
                  title={t.id}
                  subtitle={`${names[t.agent] ?? t.agent} · ${t.model || 'default model'}${t.effort ? ` (${t.effort})` : ''} · ${t.brief}`}
                  owns={t.owns}
                  dependsOn={t.dependsOn}
                  acceptance={t.acceptance}
                  handoff={run.work[t.id]?.summary}
                  activity={run.activities?.[t.id]}
                  directives={(run.directives ?? []).filter((d) => d.target === t.id)}
                  runActive={activePhase(run.phase)}
                  canReworkNow={
                    t.owns.length > 0 &&
                    run.work[t.id]?.status === 'done' &&
                    ['review', 'paused', 'repair'].includes(run.phase)
                  }
                  now={now}
                  onSteer={async (text, mode) => {
                    const updated = await api.steerRun(run.id, t.id, text, mode, run.revision);
                    setFetchedRun(updated);
                  }}
                />
              ))}
            </div>
          </div>

          {run.plan && (
            <div className="rounded-xl border border-border bg-panel p-3.5 text-xs">
              <strong className="text-text">Acceptance commands</strong>
              <div className="mt-1.5 space-y-1">
                {run.plan.checks.map((cmd, i) => (
                  <pre key={i} className="overflow-x-auto rounded bg-bg px-2.5 py-1.5 font-mono text-[11px] text-muted">
                    $ {formatCommandArgs(cmd)}
                  </pre>
                ))}
              </div>
            </div>
          )}

          {!!run.evidence.length && (
            <details open className="rounded-xl border border-border bg-panel p-3.5">
              <summary className="cursor-pointer text-sm font-semibold text-text">Test evidence ({run.evidence.length})</summary>
              <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded bg-bg p-2.5 font-mono text-xs text-muted">
                {run.evidence.join('\n\n')}
              </pre>
            </details>
          )}

          {(run.phase === 'review' || run.phase === 'done' || !!run.diff) && (
            <details open className="rounded-xl border border-border bg-panel p-3.5">
              <summary className="cursor-pointer text-sm font-semibold text-text">Local diff</summary>
              <DiffView diff={run.diff} />
            </details>
          )}

          {['paused', 'plan', 'repair', 'review'].includes(run.phase) && (
            <label className="rounded-xl border border-border bg-panel p-3.5 text-xs">
              <span className="font-medium text-text">Run-wide notes for remaining or replanned tasks</span>
              <textarea
                className={field + ' mt-1.5 text-xs'}
                rows={2}
                value={note ?? run.note}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
          )}

          {!!run.usage.length && (
            <details className="rounded-xl border border-border bg-panel p-3.5 text-xs">
              <summary className="cursor-pointer font-medium text-text">Turn-by-turn usage ledger ({run.usage.length} turns)</summary>
              <div className="mt-2 space-y-1 font-mono text-[11px] text-muted">
                {run.usage.map((u, i) => (
                  <p key={i}>
                    {u.task}
                    {u.steered ? ' (steered)' : u.failed ? ' (failed)' : ''} · {names[u.agent] ?? u.agent} ·{' '}
                    {u.billing ?? 'unknown'} · {Math.round(u.durationMs / 1000)}s ·{' '}
                    {u.tokens === null ? 'tokens unknown' : `${u.tokens.toLocaleString()} tokens`} ·{' '}
                    {u.reportedUsd === null
                      ? 'cost unreported'
                      : `$${u.reportedUsd.toFixed(4)} ${u.billing === 'subscription' ? '(est. API equiv.)' : 'reported'}`}
                  </p>
                ))}
              </div>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
