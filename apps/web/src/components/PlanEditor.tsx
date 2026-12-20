import type { OrchestrationResource, WorkItem, WorkPlan } from '@agentvan/shared';
import { useMemo, useState } from 'react';
import {
  createEmptyTask,
  findOverlappingPairs,
  formatCommandArgs,
  parseCommandArgs,
  parseOwnsInput,
  renameTaskId,
  reorderTasks,
  validatePlanDraft,
} from '../planEditing.ts';

const field = 'w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs text-text placeholder:text-faint';
const button = 'rounded-md border border-border bg-panel px-2.5 py-1.5 text-xs font-medium text-text hover:bg-raised disabled:opacity-45';
const primary = 'rounded-md bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90 disabled:opacity-45';

const AGENT_NAMES: Record<string, string> = {
  codex: 'OpenAI Codex',
  'claude-code': 'Claude Code',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity',
};

interface Props {
  initialPlan: WorkPlan;
  allowedAgents: string[];
  resources: OrchestrationResource[];
  lockedTaskIds: ReadonlySet<string>;
  busy: boolean;
  onApply: (plan: WorkPlan) => void;
  onCancel: () => void;
}

function clonePlan(plan: WorkPlan): WorkPlan {
  return {
    tasks: plan.tasks.map((t) => ({ ...t, owns: [...t.owns], dependsOn: [...t.dependsOn] })),
    checks: plan.checks.map((c) => [...c]),
  };
}

export function PlanEditor({
  initialPlan,
  allowedAgents,
  resources,
  lockedTaskIds,
  busy,
  onApply,
  onCancel,
}: Props) {
  const [mode, setMode] = useState<'visual' | 'json'>('visual');
  const [plan, setPlan] = useState<WorkPlan>(() => clonePlan(initialPlan));
  const [checkLines, setCheckLines] = useState<string[]>(() => initialPlan.checks.map(formatCommandArgs));
  const [ownsInputs, setOwnsInputs] = useState<Record<number, string>>({});
  const [jsonText, setJsonText] = useState(() => JSON.stringify(initialPlan, null, 2));
  const [jsonError, setJsonError] = useState<string | null>(null);

  const agentOptions = useMemo(() => {
    const readyAllowed = allowedAgents.filter((k) => resources.some((r) => r.kind === k && r.ready));
    return readyAllowed.length > 0 ? readyAllowed : allowedAgents;
  }, [allowedAgents, resources]);

  const defaultAgent = agentOptions[0] ?? allowedAgents[0] ?? 'claude-code';

  const currentPlan = useMemo<WorkPlan>(
    () => ({
      tasks: plan.tasks,
      checks: checkLines.map((line) => parseCommandArgs(line)),
    }),
    [plan.tasks, checkLines],
  );

  const validationErrors = useMemo(
    () => validatePlanDraft(currentPlan, allowedAgents, lockedTaskIds),
    [currentPlan, allowedAgents, lockedTaskIds],
  );
  const overlappingPairs = useMemo(() => findOverlappingPairs(currentPlan.tasks), [currentPlan.tasks]);

  const switchToJson = () => {
    setJsonText(JSON.stringify(currentPlan, null, 2));
    setJsonError(null);
    setMode('json');
  };

  const switchToVisual = () => {
    try {
      const parsed = JSON.parse(jsonText) as Partial<WorkPlan>;
      if (!parsed || !Array.isArray(parsed.tasks) || !Array.isArray(parsed.checks)) {
        setJsonError('JSON must be an object containing "tasks" and "checks" arrays.');
        return;
      }
      const next: WorkPlan = {
        tasks: parsed.tasks.map((t) => ({
          id: typeof t?.id === 'string' ? t.id : '',
          agent: typeof t?.agent === 'string' ? t.agent : defaultAgent,
          model: typeof t?.model === 'string' ? t.model : '',
          effort: typeof t?.effort === 'string' ? t.effort : '',
          brief: typeof t?.brief === 'string' ? t.brief : '',
          reason: typeof t?.reason === 'string' ? t.reason : '',
          acceptance: typeof t?.acceptance === 'string' ? t.acceptance : '',
          owns: Array.isArray(t?.owns) ? t.owns.map(String) : [],
          dependsOn: Array.isArray(t?.dependsOn) ? t.dependsOn.map(String) : [],
        })),
        checks: parsed.checks.map((c) => (Array.isArray(c) ? c.map(String) : parseCommandArgs(String(c ?? '')))),
      };
      setPlan(next);
      setCheckLines(next.checks.map(formatCommandArgs));
      setOwnsInputs({});
      setJsonError(null);
      setMode('visual');
    } catch (err) {
      setJsonError(`Invalid JSON: ${err instanceof Error ? err.message : 'syntax error'}`);
    }
  };

  const updateTask = (index: number, patch: Partial<WorkItem>) => {
    setPlan((prev) => ({
      ...prev,
      tasks: prev.tasks.map((task, i) => (i === index ? { ...task, ...patch } : task)),
    }));
  };

  const changeAgent = (index: number, nextAgent: string) => {
    const resource = resources.find((r) => r.kind === nextAgent);
    const current = plan.tasks[index];
    const validModel = current?.model && resource?.models.some((m) => m.value === current.model) ? current.model : '';
    const modelMeta = resource?.models.find((m) => m.value === validModel);
    const validEffort = current?.effort && modelMeta?.efforts.includes(current.effort) ? current.effort : '';
    updateTask(index, { agent: nextAgent, model: validModel, effort: validEffort });
  };

  const changeModel = (index: number, nextModel: string) => {
    const current = plan.tasks[index];
    const resource = resources.find((r) => r.kind === current?.agent);
    const modelMeta = resource?.models.find((m) => m.value === nextModel);
    const validEffort = current?.effort && modelMeta?.efforts.includes(current.effort) ? current.effort : '';
    updateTask(index, { model: nextModel, effort: validEffort });
  };

  const addOwnsFromInput = (index: number) => {
    const raw = ownsInputs[index] ?? '';
    const additions = parseOwnsInput(raw);
    if (!additions.length) return;
    const current = plan.tasks[index];
    if (!current) return;
    const merged = [...new Set([...current.owns, ...additions])];
    updateTask(index, { owns: merged });
    setOwnsInputs((prev) => ({ ...prev, [index]: '' }));
  };

  const removeOwnedPath = (index: number, target: string) => {
    const current = plan.tasks[index];
    if (!current) return;
    updateTask(index, { owns: current.owns.filter((p) => p !== target) });
  };

  const toggleDependency = (index: number, depId: string, enabled: boolean) => {
    const current = plan.tasks[index];
    if (!current) return;
    const next = enabled
      ? [...new Set([...current.dependsOn, depId])]
      : current.dependsOn.filter((id) => id !== depId);
    updateTask(index, { dependsOn: next });
  };

  const removeTask = (index: number) => {
    const targetId = plan.tasks[index]?.id;
    setPlan((prev) => ({
      ...prev,
      tasks: prev.tasks
        .filter((_, i) => i !== index)
        .map((task) => (targetId ? { ...task, dependsOn: task.dependsOn.filter((d) => d !== targetId) } : task)),
    }));
    setOwnsInputs({});
  };

  const moveTask = (fromIndex: number, toIndex: number) => {
    setPlan((prev) => ({ ...prev, tasks: reorderTasks(prev.tasks, fromIndex, toIndex) }));
    setOwnsInputs({});
  };

  const addTask = () => {
    setPlan((prev) => ({
      ...prev,
      tasks: [...prev.tasks, createEmptyTask(prev.tasks, defaultAgent)],
    }));
  };

  const submit = () => {
    if (mode === 'json') {
      try {
        const parsed = JSON.parse(jsonText) as WorkPlan;
        setJsonError(null);
        onApply(parsed);
      } catch (err) {
        setJsonError(`Invalid JSON: ${err instanceof Error ? err.message : 'syntax error'}`);
      }
      return;
    }
    if (validationErrors.length > 0) return;
    onApply(currentPlan);
  };

  return (
    <div className="space-y-4 rounded-xl border border-accent/40 bg-panel p-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <div>
          <h4 className="text-sm font-semibold text-text">Edit work plan</h4>
          <p className="mt-0.5 text-muted">
            Adjust tasks, agent assignments, file ownership, dependencies, and acceptance checks before running.
          </p>
        </div>
        <div role="tablist" aria-label="Plan editor mode" className="flex rounded-lg border border-border bg-bg p-0.5">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'visual'}
            onClick={() => (mode === 'json' ? switchToVisual() : undefined)}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              mode === 'visual' ? 'bg-panel text-text shadow-xs' : 'text-muted hover:text-text'
            }`}
          >
            Visual editor
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'json'}
            onClick={() => (mode === 'visual' ? switchToJson() : undefined)}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              mode === 'json' ? 'bg-panel text-text shadow-xs' : 'text-muted hover:text-text'
            }`}
          >
            Raw JSON
          </button>
        </div>
      </div>

      {jsonError && (
        <p role="alert" className="rounded-lg border border-error/30 bg-error-soft px-3 py-2 text-xs text-error">
          {jsonError}
        </p>
      )}

      {mode === 'json' ? (
        <label className="block space-y-1.5 font-medium text-text">
          <span>Plan JSON (tasks and checks)</span>
          <textarea
            className={`${field} font-mono leading-relaxed`}
            rows={16}
            spellCheck={false}
            value={jsonText}
            onChange={(e) => {
              setJsonText(e.target.value);
              if (jsonError) setJsonError(null);
            }}
          />
        </label>
      ) : (
        <>
          {/* Tasks */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <strong className="text-[13px] text-text">Tasks ({plan.tasks.length})</strong>
              <button type="button" className={button} disabled={busy || plan.tasks.length >= 32} onClick={addTask}>
                + Add task
              </button>
            </div>

            {plan.tasks.map((task, idx) => {
              const locked = lockedTaskIds.has(task.id);
              const resource = resources.find((r) => r.kind === task.agent);
              const modelChoices = resource?.models ?? [];
              const selectedModelMeta = modelChoices.find((m) => m.value === task.model);
              const effortChoices = selectedModelMeta?.efforts ?? [];
              const earlierTasks = plan.tasks.slice(0, idx).filter((t) => t.id.trim());

              return (
                <div
                  key={idx}
                  className={`space-y-3 rounded-lg border p-3 ${
                    locked ? 'border-border bg-raised/50 opacity-85' : 'border-border bg-bg'
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] text-muted">
                      #{idx + 1}
                    </span>
                    <input
                      type="text"
                      aria-label={`Task ${idx + 1} ID`}
                      disabled={locked || busy}
                      value={task.id}
                      onChange={(e) =>
                        setPlan((prev) => ({ ...prev, tasks: renameTaskId(prev.tasks, idx, e.target.value) }))
                      }
                      placeholder="task-slug"
                      spellCheck={false}
                      className="w-44 rounded-md border border-border bg-panel px-2 py-1 font-mono text-xs font-medium text-text disabled:opacity-60"
                    />
                    {locked && (
                      <span className="rounded-full bg-done-soft px-2 py-0.5 text-[11px] font-medium text-done">
                        Completed (locked)
                      </span>
                    )}
                    <div className="ml-auto flex items-center gap-1">
                      <button
                        type="button"
                        className={button}
                        title="Move task up"
                        aria-label={`Move ${task.id || `task ${idx + 1}`} up`}
                        disabled={locked || busy || idx === 0 || lockedTaskIds.has(plan.tasks[idx - 1]?.id ?? '')}
                        onClick={() => moveTask(idx, idx - 1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className={button}
                        title="Move task down"
                        aria-label={`Move ${task.id || `task ${idx + 1}`} down`}
                        disabled={locked || busy || idx === plan.tasks.length - 1}
                        onClick={() => moveTask(idx, idx + 1)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="rounded-md border border-border bg-panel px-2.5 py-1.5 text-xs text-muted hover:border-error/40 hover:bg-error-soft hover:text-error disabled:opacity-40"
                        disabled={locked || busy || plan.tasks.length <= 1}
                        onClick={() => removeTask(idx)}
                      >
                        Remove
                      </button>
                    </div>
                  </div>

                  {/* Agent / Model / Effort row */}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <label className="space-y-1">
                      <span className="font-medium text-muted">Agent CLI</span>
                      <select
                        className={field}
                        disabled={locked || busy}
                        value={task.agent}
                        onChange={(e) => changeAgent(idx, e.target.value)}
                      >
                        {!agentOptions.includes(task.agent) && (
                          <option value={task.agent}>{AGENT_NAMES[task.agent] ?? task.agent}</option>
                        )}
                        {agentOptions.map((kind) => (
                          <option key={kind} value={kind}>
                            {AGENT_NAMES[kind] ?? kind}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1">
                      <span className="font-medium text-muted">Model</span>
                      <select
                        className={field}
                        disabled={locked || busy}
                        value={task.model}
                        onChange={(e) => changeModel(idx, e.target.value)}
                      >
                        <option value="">CLI default</option>
                        {task.model && !modelChoices.some((m) => m.value === task.model) && (
                          <option value={task.model}>{task.model}</option>
                        )}
                        {modelChoices.map((m) => (
                          <option key={m.value} value={m.value}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1">
                      <span className="font-medium text-muted">Effort</span>
                      <select
                        className={field}
                        disabled={locked || busy || effortChoices.length === 0}
                        value={task.effort}
                        onChange={(e) => updateTask(idx, { effort: e.target.value })}
                      >
                        <option value="">CLI default</option>
                        {effortChoices.map((e) => (
                          <option key={e} value={e}>
                            {e}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {/* Brief */}
                  <label className="block space-y-1">
                    <span className="font-medium text-muted">Task brief</span>
                    <textarea
                      rows={2}
                      disabled={locked || busy}
                      className={field}
                      placeholder="Concrete deliverable for this worker…"
                      value={task.brief}
                      onChange={(e) => updateTask(idx, { brief: e.target.value })}
                    />
                  </label>

                  {/* Owned paths */}
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-muted">
                        Owned files / directories{' '}
                        <span className="font-normal text-faint">(empty = read-only, "." = entire repo)</span>
                      </span>
                      {!locked && (
                        <div className="flex gap-2">
                          {task.owns.length > 0 && (
                            <button
                              type="button"
                              className="text-[11px] text-muted hover:text-text hover:underline"
                              onClick={() => updateTask(idx, { owns: [] })}
                            >
                              Make read-only
                            </button>
                          )}
                          {!(task.owns.length === 1 && task.owns[0] === '.') && (
                            <button
                              type="button"
                              className="text-[11px] text-accent hover:underline"
                              onClick={() => updateTask(idx, { owns: ['.'] })}
                            >
                              Own entire repo (.)
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {task.owns.length === 0 ? (
                        <span className="rounded-full border border-border bg-panel px-2 py-0.5 text-[11px] text-muted">
                          Read-only (no edits)
                        </span>
                      ) : (
                        task.owns.map((p) => (
                          <span
                            key={p}
                            className="inline-flex items-center gap-1 rounded-md border border-border bg-panel px-2 py-0.5 font-mono text-[11px] text-text"
                          >
                            {p}
                            {!locked && (
                              <button
                                type="button"
                                aria-label={`Remove path ${p}`}
                                onClick={() => removeOwnedPath(idx, p)}
                                className="text-faint hover:text-error"
                              >
                                ×
                              </button>
                            )}
                          </span>
                        ))
                      )}
                    </div>
                    {!locked && (
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          aria-label={`Add owned path for ${task.id || `task ${idx + 1}`}`}
                          className={`${field} min-w-0 flex-1 font-mono`}
                          placeholder="Add repo-relative path(s), e.g. src/auth, tests/auth.test.ts"
                          value={ownsInputs[idx] ?? ''}
                          onChange={(e) => setOwnsInputs((prev) => ({ ...prev, [idx]: e.target.value }))}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              addOwnsFromInput(idx);
                            }
                          }}
                          spellCheck={false}
                        />
                        <button
                          type="button"
                          className={button}
                          disabled={!(ownsInputs[idx] ?? '').trim()}
                          onClick={() => addOwnsFromInput(idx)}
                        >
                          Add path
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Dependencies */}
                  {earlierTasks.length > 0 && (
                    <div className="space-y-1">
                      <span className="font-medium text-muted">Depends on earlier tasks</span>
                      <div className="flex flex-wrap gap-3">
                        {earlierTasks.map((dep) => (
                          <label key={dep.id} className="flex items-center gap-1.5 text-xs text-text">
                            <input
                              type="checkbox"
                              disabled={locked || busy}
                              checked={task.dependsOn.includes(dep.id)}
                              onChange={(e) => toggleDependency(idx, dep.id, e.target.checked)}
                            />
                            <span className="font-mono">{dep.id}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Acceptance + Reason */}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <label className="space-y-1">
                      <span className="font-medium text-muted">Acceptance criteria</span>
                      <input
                        type="text"
                        disabled={locked || busy}
                        className={field}
                        placeholder="How to verify this task is done…"
                        value={task.acceptance}
                        onChange={(e) => updateTask(idx, { acceptance: e.target.value })}
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="font-medium text-muted">Rationale</span>
                      <input
                        type="text"
                        disabled={locked || busy}
                        className={field}
                        placeholder="Why this agent / task split…"
                        value={task.reason}
                        onChange={(e) => updateTask(idx, { reason: e.target.value })}
                      />
                    </label>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Acceptance commands */}
          <div className="space-y-2 border-t border-border pt-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <strong className="text-[13px] text-text">Acceptance commands ({checkLines.length})</strong>
                <p className="text-[11px] text-faint">
                  Executed sequentially in the integrated repository after workers finish.
                </p>
              </div>
              <button
                type="button"
                className={button}
                disabled={busy || checkLines.length >= 12}
                onClick={() => setCheckLines((prev) => [...prev, ''])}
              >
                + Add command
              </button>
            </div>
            <div className="space-y-1.5">
              {checkLines.map((line, i) => (
                <div key={i} className="flex items-center gap-1.5">
                  <span className="shrink-0 font-mono text-faint">$</span>
                  <input
                    type="text"
                    aria-label={`Acceptance command ${i + 1}`}
                    disabled={busy}
                    className={`${field} min-w-0 flex-1 font-mono`}
                    placeholder="e.g. npm run check"
                    value={line}
                    onChange={(e) =>
                      setCheckLines((prev) => prev.map((existing, idx) => (idx === i ? e.target.value : existing)))
                    }
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className="rounded-md border border-border bg-panel px-2 py-1.5 text-xs text-muted hover:border-error/40 hover:bg-error-soft hover:text-error disabled:opacity-40"
                    disabled={busy || checkLines.length <= 1}
                    aria-label={`Remove command ${i + 1}`}
                    onClick={() => setCheckLines((prev) => prev.filter((_, idx) => idx !== i))}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          </div>

          {overlappingPairs.length > 0 && (
            <div className="rounded-lg border border-attention/40 bg-attention-soft px-3 py-2 text-xs text-attention">
              <strong>Overlapping parallel ownership:</strong>{' '}
              {overlappingPairs.map(([a, b]) => `${a} ↔ ${b}`).join(', ')}. Narrow their owned paths or add a dependency
              so they run sequentially.
            </div>
          )}

          {validationErrors.length > 0 && (
            <ul role="alert" className="list-disc space-y-0.5 rounded-lg border border-error/30 bg-error-soft py-2 pl-6 pr-3 text-xs text-error">
              {validationErrors.map((err) => (
                <li key={err}>{err}</li>
              ))}
            </ul>
          )}
        </>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
        <button type="button" className={button} disabled={busy} onClick={onCancel}>
          Discard changes
        </button>
        <button
          type="button"
          className={primary}
          disabled={busy || (mode === 'visual' && validationErrors.length > 0)}
          onClick={submit}
        >
          {busy ? 'Validating…' : 'Validate & run edited plan'}
        </button>
      </div>
    </div>
  );
}
