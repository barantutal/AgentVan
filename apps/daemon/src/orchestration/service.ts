import fs from 'node:fs';
import path from 'node:path';
import { ReadPermissions } from '../permissions/reads.ts';
import { projectIdentity } from '../chat/preferences.ts';
import { randomUUID } from 'node:crypto';
import {
  runIdentity,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_TASK_DURATION_SEC,
  MAX_RETRIES_LIMIT,
  MAX_TASK_DURATION_SEC,
  MIN_TASK_DURATION_SEC,
  type AgentActivity,
  type AgentDirective,
  type DirectiveMode,
  type OrchestrationRun,
  type OrchestrationRunSummary,
  type PendingDecision,
  type RepairItem,
  type RunOptions,
  type RunUsage,
  type WorkItem,
  type WorkPlan,
} from '@agentvan/shared';
import type { DB } from '../db.ts';
import { addUsage } from '../daily-usage.ts';
import type { IntegrationAccounts } from '../integrations/accounts.ts';
import { withAccountReads } from '../integrations/agent-read.ts';
import { acceptanceCheck, IsolationUnavailable } from './isolation.ts';
import { failure, signature, warning, type FailureWindow } from '../loop-warning.ts';
import { dataRule, handoff, InvalidHandoff, safeTask, safeText, sanitizeStoredOutput } from './handoff.ts';
import {
  overlaps,
  parseRepairProposal,
  plannerInstructions,
  repairTriageInstructions,
  stripCodeFence,
  validatePlan,
  validateRepairItems,
} from './plan.ts';
import { classifyTurnError, validateChoice, type AgentTurn, type Providers, type TurnProgress } from './providers.ts';
import { commit, diff, git, Workspace } from './workspace.ts';

const WAITING_PHASES = new Set<OrchestrationRun['phase']>(['plan', 'repair', 'review', 'paused']);
const PROGRESS_THROTTLE_MS = 250;

export interface RunActionRequest {
  action: string;
  revision: number;
  plan?: WorkPlan;
  note?: string;
  resources?: Pick<RunOptions, 'allowed' | 'leader' | 'model' | 'paid'>;
  accountAssignments?: RunOptions['accountAssignments'];
  /** Direct agent steering (`action: 'steer'`) */
  target?: string;
  text?: string;
  mode?: DirectiveMode;
  /** Approved test-failure repair (`action: 'repair'`) */
  repairItems?: RepairItem[];
  /** Resource limit updates (`action: 'limits'`) */
  limits?: Partial<Pick<RunOptions, 'parallel' | 'maxTaskDurationSec' | 'maxRetries' | 'maxPaidUsd' | 'maxTokens'>>;
}

interface InternalRun extends OrchestrationRun {
  repairRounds?: number;
  checkFailures?: FailureWindow;
}

function validateLimits(opts: Partial<RunOptions>) {
  if (opts.parallel !== undefined && (!Number.isInteger(opts.parallel) || opts.parallel < 1 || opts.parallel > 8)) {
    throw new Error('Concurrent task limit must be an integer between 1 and 8.');
  }
  if (
    opts.maxTaskDurationSec !== undefined &&
    (!Number.isFinite(opts.maxTaskDurationSec) ||
      opts.maxTaskDurationSec < MIN_TASK_DURATION_SEC ||
      opts.maxTaskDurationSec > MAX_TASK_DURATION_SEC)
  ) {
    throw new Error(`Task duration limit must be between ${MIN_TASK_DURATION_SEC}s and ${MAX_TASK_DURATION_SEC}s.`);
  }
  if (opts.maxRetries !== undefined && (!Number.isInteger(opts.maxRetries) || opts.maxRetries < 0 || opts.maxRetries > MAX_RETRIES_LIMIT)) {
    throw new Error(`Retry limit must be an integer between 0 and ${MAX_RETRIES_LIMIT}.`);
  }
  if (opts.maxPaidUsd !== undefined && opts.maxPaidUsd !== null && (!Number.isFinite(opts.maxPaidUsd) || opts.maxPaidUsd <= 0 || opts.maxPaidUsd > 1000)) {
    throw new Error('Paid spend limit must be a positive dollar amount.');
  }
  if (opts.maxTokens !== undefined && opts.maxTokens !== null && (!Number.isInteger(opts.maxTokens) || opts.maxTokens < 1000)) {
    throw new Error('Token limit must be at least 1,000 tokens.');
  }
}

function computeDecision(r: InternalRun): PendingDecision | null {
  if (r.phase === 'plan') {
    return {
      kind: 'approve_plan',
      title: 'Plan approval required',
      detail: `${r.plan?.tasks.length ?? 0} task(s) and ${r.plan?.checks.length ?? 0} acceptance check(s) ready to review.`,
    };
  }
  if (r.phase === 'repair') {
    if (r.repairProposal?.outOfScope) {
      return {
        kind: 'resolve_scope',
        title: 'Check failure needs plan revision',
        detail: r.repairProposal.analysis,
      };
    }
    const ids = r.repairProposal?.items.map((i) => i.taskId).join(', ') ?? '';
    return {
      kind: 'approve_repair',
      title: 'Approve scoped repair after test failure',
      detail: r.repairProposal?.analysis || `Proposed repair in approved scope: ${ids}`,
      taskId: r.repairProposal?.items[0]?.taskId,
    };
  }
  if (r.phase === 'review') {
    return {
      kind: 'approve_delivery',
      title: 'Approve local delivery',
      detail: 'Acceptance checks passed. Review the local diff and apply to the working tree.',
    };
  }
  if (r.phase === 'paused') {
    if (r.pendingDecision && ['resolve_quota', 'resolve_limit', 'resolve_scope'].includes(r.pendingDecision.kind)) {
      return r.pendingDecision;
    }
    const err = r.error || 'Run paused.';
    if (/quota|exhausted|rate limit/i.test(err)) {
      return { kind: 'resolve_quota', title: 'Quota exhausted', detail: err };
    }
    if (/ownership/i.test(err)) {
      return { kind: 'resolve_scope', title: 'File ownership exceeded', detail: err };
    }
    if (/limit|timed out/i.test(err)) {
      return { kind: 'resolve_limit', title: 'Resource limit reached', detail: err };
    }
    return { kind: 'resolve_error', title: 'Run paused · user action needed', detail: err };
  }
  return null;
}

function toSummary(r: InternalRun): OrchestrationRunSummary {
  const key = r.checkFailures?.key;
  const index = key ? r.plan?.checks.findIndex((args, i) => key === signature([i, args])) ?? -1 : -1;
  return {
    loopWarning: index < 0 ? undefined : warning(r.checkFailures, 'check', 'Acceptance check ' + (index + 1)),
    dailyUsage: r.dailyUsage,
    waitingSince: r.waitingSince,
    id: r.id,
    cwd: r.cwd,
    goal: r.goal,
    workspaces: Object.values(r.work).map(w => w.workspace).filter(Boolean),
    phase: r.phase,
    leader: r.leader,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    pendingDecision: r.pendingDecision ?? null,
  };
}

function recordUsage(r: OrchestrationRun, usage: Pick<RunUsage, 'tokens' | 'reportedUsd'>, at: string) {
  addUsage(r, at, usage.tokens, usage.reportedUsd);
  if (r.dailyUsage && usage.tokens && usage.reportedUsd == null) r.dailyUsage.partialCost = true;
}

function normalizeRun(r: InternalRun): InternalRun {
  sanitizeStoredOutput(r);
  // Earlier runs have no per-call timestamps. Only attribute their totals
  // when the entire run fits within one local day.
  if (!r.dailyUsage && r.usage?.length &&
      new Date(r.createdAt).setHours(0, 0, 0, 0) === new Date(r.updatedAt).setHours(0, 0, 0, 0)) {
    for (const usage of r.usage) recordUsage(r, usage, r.updatedAt);
  }
  r.maxTaskDurationSec ??= DEFAULT_MAX_TASK_DURATION_SEC;
  r.maxRetries ??= DEFAULT_MAX_RETRIES;
  r.maxPaidUsd = r.maxPaidUsd ?? null;
  r.maxTokens = r.maxTokens ?? null;
  r.activities ??= {};
  r.directives ??= [];
  r.repairProposal ??= null;
  r.reworks ??= 0;
  r.completedAt ??= null;
  r.totalDurationMs ??= null;
  r.pendingDecision = computeDecision(r);
  return r;
}

export function paidSpendUsd(usage: ReadonlyArray<RunUsage>): number {
  return usage
    .filter((u) => u.billing !== 'subscription' && typeof u.reportedUsd === 'number')
    .reduce((sum, u) => sum + (u.reportedUsd ?? 0), 0);
}

export function totalTokensUsed(usage: ReadonlyArray<RunUsage>): number {
  return usage.reduce((sum, u) => sum + (typeof u.tokens === 'number' ? u.tokens : 0), 0);
}

export class Orchestrator {
  private active = new Map<string, AbortController>();
  private taskControllers = new Map<string, Map<string, AbortController>>();
  private steeredTasks = new Map<string, Set<string>>();
  private progressTimers = new Map<string, NodeJS.Timeout>();
  private liveRuns = new Map<string, InternalRun>();
  private pending = new Map<string, Promise<void>>();
  private delivering = new Set<string>();

  readonly permissions: ReadPermissions;

  constructor(
    private db: DB,
    private home: string,
    readonly providers: Providers,
    private accounts?: IntegrationAccounts,
    private onChange?: (summary: OrchestrationRunSummary, run?: OrchestrationRun) => void,
    private agentEvents?: import('../agent-events.ts').AgentEvents,
    private gate?: import('../launch-gate.ts').LaunchGate,
  ) {
    this.permissions = new ReadPermissions(db, gate);
    gate?.onLock(() => {
      // Invalidate approval forms already open in another panel.
      for (const run of this.summaries()) {
        if (run.pendingDecision && !this.active.has(run.id)) this.save(this.get(run.id) as InternalRun);
      }
    });
    gate?.register(() => [...this.active].map(([id, controller]) => {
      const run = this.liveRuns.get(id)!;
      const delivering = run.phase === 'applying';
      const done = this.pending.get(id);
      return {
        id: 'run:' + id, label: run.leader + ' · ' + id.slice(0, 8), kind: delivering ? 'delivery' : 'run',
        stop: async () => {
          if (!delivering) controller.abort();
          await done;
          if (this.active.has(id) || this.taskControllers.has(id)) return 'unverified';
          const saved = this.get(id);
          if (saved.phase === 'done') return 'completed';
          if (delivering || saved.deliveryPending) return 'inspect';
          return saved.phase === 'paused' ? 'stopped' : 'unverified';
        },
      };
    }));
  }

  private notify(r: InternalRun) {
    if (!this.onChange) return;
    const summary = toSummary(r);
    const approxSize = r.diff.length + r.evidence.reduce((s, e) => s + e.length, 0);
    this.onChange(summary, approxSize <= 256_000 ? r : undefined);
  }

  private clearProgressTimer(id: string) {
    const timer = this.progressTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.progressTimers.delete(id);
    }
  }

  /** Persists live progress updates without bumping `revision`, throttled to avoid DB churn. */
  private flushProgress(r: InternalRun) {
    if (!this.active.has(r.id) || WAITING_PHASES.has(r.phase) || r.phase === 'done' || r.phase === 'cancelled') return;
    if (this.progressTimers.has(r.id)) return;
    const timer = setTimeout(() => {
      this.progressTimers.delete(r.id);
      if (!this.active.has(r.id) || !this.db.open || WAITING_PHASES.has(r.phase) || r.phase === 'done') return;
      r.updatedAt = new Date().toISOString();
      this.db.prepare('INSERT INTO orchestration_runs (id,body) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(r.id, JSON.stringify(r));
      this.notify(r);
    }, PROGRESS_THROTTLE_MS);
    timer.unref?.();
    this.progressTimers.set(r.id, timer);
  }

  recover() {
    const rows = this.db
      .prepare("SELECT body FROM orchestration_runs WHERE json_extract(body, '$.phase') IN ('running','planning','verifying','triaging','applying')")
      .all() as { body: string }[];
    for (const row of rows) {
      const r = normalizeRun(JSON.parse(row.body) as InternalRun);
      for (const act of Object.values(r.activities ?? {})) {
        if (act.status === 'running') {
          if (act.startedAt) act.elapsedMs += Math.max(0, Date.now() - Date.parse(act.startedAt));
          act.startedAt = null;
          act.status = r.work[act.taskId]?.status === 'done' ? 'done' : 'queued';
          act.currentStep = 'Interrupted by daemon restart';
        }
      }
      r.error =
        r.phase === 'applying'
          ? 'Delivery interrupted. Inspect the local diff before retrying.'
          : 'Daemon restarted. Completed tasks are saved. Resume to continue in fresh worktrees.';
      r.phase = 'paused';
      this.save(r);
    }
  }

  get(id: string): OrchestrationRun {
    const row = this.db.prepare('SELECT body FROM orchestration_runs WHERE id=?').get(id) as { body: string } | undefined;
    if (!row) throw new Error('Unknown run.');
    return normalizeRun(JSON.parse(row.body) as InternalRun);
  }

  private save(r: InternalRun) {
    this.clearProgressTimer(r.id);
    const now = Date.now();
    const waiting = WAITING_PHASES.has(r.phase);
    if (waiting && r.waitingSince === null) r.waitingSince = now;
    if (!waiting && r.waitingSince !== null) {
      r.waitingMs += Math.max(0, now - r.waitingSince);
      r.waitingSince = null;
    }
    if (r.phase === 'done') {
      r.completedAt ??= new Date(now).toISOString();
      r.totalDurationMs ??= Math.max(0, now - Date.parse(r.createdAt));
    }
    this.syncActivities(r);
    r.pendingDecision = computeDecision(r);
    r.updatedAt = new Date(now).toISOString();
    r.revision++;
    this.db.prepare('INSERT INTO orchestration_runs (id,body) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(r.id, JSON.stringify(r));
    if (r.phase === 'done' || r.phase === 'cancelled') {
      this.agentEvents?.run(r, r.phase === 'done' ? 'run_completed' : 'run_cancelled', String(r.revision));
    } else if (r.pendingDecision && !this.active.has(r.id)) {
      this.agentEvents?.run(r, 'run_waiting', r.waitingSince + ':' + r.pendingDecision.kind, { resultCode: r.pendingDecision.kind });
    }
    this.notify(r);
  }

  summaries(): OrchestrationRunSummary[] {
    const rows = this.db.prepare('SELECT body FROM orchestration_runs ORDER BY rowid DESC').all() as { body: string }[];
    return rows.map((row) => toSummary(normalizeRun(JSON.parse(row.body) as InternalRun)));
  }

  private ws(r: OrchestrationRun) {
    return new Workspace(path.join(this.home, 'runs', r.id), r.cwd);
  }

  private ensureActivity(r: InternalRun, key: string, init: Pick<AgentActivity, 'role' | 'taskId' | 'agent' | 'model' | 'effort'>): AgentActivity {
    r.activities ??= {};
    const existing = r.activities[key];
    if (existing) {
      existing.agent = init.agent;
      existing.model = init.model;
      existing.effort = init.effort;
      return existing;
    }
    const created: AgentActivity = {
      ...init,
      status: 'queued',
      startedAt: null,
      updatedAt: null,
      elapsedMs: 0,
      currentStep: 'Queued',
      lastOutput: '',
      recentSteps: [],
      attempts: 0,
      reworks: 0,
      awaitingDecision: null,
    };
    r.activities[key] = created;
    return created;
  }

  private syncActivities(r: InternalRun) {
    r.activities ??= {};
    this.ensureActivity(r, 'leader', {
      role: 'leader',
      taskId: 'leader',
      agent: r.leader,
      model: r.model,
      effort: '',
    });
    const leaderAct = r.activities.leader!;
    if (leaderAct.status !== 'running') {
      leaderAct.awaitingDecision =
        r.phase === 'plan'
          ? 'Waiting for plan approval'
          : r.phase === 'repair' && r.repairProposal?.outOfScope
            ? 'Waiting for plan revision'
            : null;
    }

    if (!r.plan) return;
    const validIds = new Set(['leader', ...r.plan.tasks.map((t) => t.id)]);
    for (const key of Object.keys(r.activities)) {
      if (!validIds.has(key)) delete r.activities[key];
    }
    for (const t of r.plan.tasks) {
      const act = this.ensureActivity(r, t.id, {
        role: 'worker',
        taskId: t.id,
        agent: t.agent,
        model: t.model,
        effort: t.effort,
      });
      const w = r.work[t.id];
      if (act.status === 'running' && r.phase === 'running') continue;
      if (act.startedAt) {
        act.elapsedMs += Math.max(0, Date.now() - Date.parse(act.startedAt));
        act.startedAt = null;
      }
      if (w?.status === 'done') {
        act.status = 'done';
        if (!act.currentStep || act.currentStep === 'Queued' || act.currentStep.startsWith('Waiting on')) act.currentStep = 'Completed';
        if (w.summary) act.lastOutput = w.summary.slice(-600);
      } else if (w?.status === 'prepared') {
        act.status = 'prepared';
        act.currentStep = 'Prepared · awaiting integration';
      } else if (act.status !== 'failed') {
        const missing = t.dependsOn.filter((dep) => r.work[dep]?.status !== 'done');
        act.status = missing.length ? 'blocked' : 'queued';
        act.currentStep = missing.length ? `Waiting on ${missing.join(', ')}` : 'Queued';
      }
      const proposed = r.phase === 'repair' ? r.repairProposal?.items.find((i) => i.taskId === t.id) : undefined;
      act.awaitingDecision = proposed ? 'Proposed for test-failure repair · awaiting approval' : null;
    }
  }

  private beginActivity(r: InternalRun, key: string, step: string) {
    const act = r.activities?.[key];
    if (!act) return;
    const now = new Date().toISOString();
    act.status = 'running';
    act.startedAt = now;
    act.updatedAt = now;
    act.currentStep = step;
    act.attempts += 1;
    act.awaitingDecision = null;
    act.recentSteps = [...act.recentSteps.slice(-9), { at: now, text: step }];
    this.flushProgress(r);
  }

  private updateActivity(r: InternalRun, key: string, progress: TurnProgress) {
    const act = r.activities?.[key];
    if (!act) return;
    const now = new Date().toISOString();
    act.updatedAt = now;
    if (progress.step) progress = { ...progress, step: safeText(progress.step, 500) };
    if (progress.step && progress.step !== act.currentStep) {
      act.currentStep = progress.step;
      act.recentSteps = [...act.recentSteps.slice(-9), { at: now, text: progress.step }];
    }
    if (progress.output) act.lastOutput = safeText(progress.output, 600);
    this.flushProgress(r);
  }

  private endActivity(r: InternalRun, key: string, status: AgentActivity['status'], step: string, output?: string) {
    const act = r.activities?.[key];
    if (!act) return;
    const now = Date.now();
    if (act.startedAt) {
      act.elapsedMs += Math.max(0, now - Date.parse(act.startedAt));
      act.startedAt = null;
    }
    act.updatedAt = new Date(now).toISOString();
    act.status = status;
    act.currentStep = step;
    if (output) act.lastOutput = safeText(output, 600);
    act.recentSteps = [...act.recentSteps.slice(-9), { at: act.updatedAt, text: step }];
  }

  private consumeDirectives(r: InternalRun, target: string): string[] {
    r.directives ??= [];
    const now = new Date().toISOString();
    const pending: string[] = [];
    for (const d of r.directives) {
      if (d.target === target) {
        d.appliedAt ??= now;
        pending.push(d.text);
      }
    }
    return pending;
  }

  private setTaskController(runId: string, taskId: string, controller: AbortController | null) {
    let map = this.taskControllers.get(runId);
    if (!map) {
      if (!controller) return;
      map = new Map();
      this.taskControllers.set(runId, map);
    }
    if (controller) map.set(taskId, controller);
    else map.delete(taskId);
  }

  private markSteered(runId: string, taskId: string) {
    let set = this.steeredTasks.get(runId);
    if (!set) {
      set = new Set();
      this.steeredTasks.set(runId, set);
    }
    set.add(taskId);
  }

  private consumeSteered(runId: string, taskId: string): boolean {
    const set = this.steeredTasks.get(runId);
    if (!set?.has(taskId)) return false;
    set.delete(taskId);
    return true;
  }

  private async enforceBudget(r: InternalRun, agentKind: string) {
    if (r.maxTokens !== null && r.maxTokens !== undefined) {
      const usedTokens = totalTokensUsed(r.usage);
      if (usedTokens >= r.maxTokens) {
        r.pendingDecision = {
          kind: 'resolve_limit',
          title: 'Token limit reached',
          detail: `Recorded ${usedTokens.toLocaleString()} tokens (limit: ${r.maxTokens.toLocaleString()}). Increase the limit to continue.`,
        };
        throw new Error(`Token limit reached (${usedTokens} / ${r.maxTokens}).`);
      }
    }
    if (r.maxPaidUsd !== null && r.maxPaidUsd !== undefined) {
      const resources = await this.providers.inventory(r.cwd);
      const resource = resources.find((v) => v.kind === agentKind);
      if (resource && resource.billing !== 'subscription') {
        const spent = paidSpendUsd(r.usage);
        if (spent >= r.maxPaidUsd) {
          r.pendingDecision = {
            kind: 'resolve_limit',
            title: 'Paid usage limit reached',
            detail: `Provider-reported paid spend ($${spent.toFixed(4)}) reached the $${r.maxPaidUsd.toFixed(2)} limit.`,
          };
          throw new Error(`Paid usage limit reached ($${spent.toFixed(4)} / $${r.maxPaidUsd.toFixed(2)}).`);
        }
      }
    }
  }

  private start(r: InternalRun, phase: OrchestrationRun['phase'], fn: (signal: AbortSignal) => Promise<void>) {
    this.gate?.check();
    if (this.active.has(r.id)) throw new Error('Run is busy.');
    const controller = new AbortController();
    this.active.set(r.id, controller);
    this.liveRuns.set(r.id, r);
    r.phase = phase;
    r.error = '';
    r.pendingDecision = null;
    this.save(r);
    const job = (this.gate ? this.gate.scope(() => fn(controller.signal)) : fn(controller.signal))
      .catch((err) => {
        r.phase = 'paused';
        r.error = controller.signal.aborted ? 'Stopped. Completed work is saved.' : safeText(String(err.message ?? err), 4000);
      })
      .finally(() => {
        this.clearProgressTimer(r.id);
        this.active.delete(r.id);
        this.taskControllers.delete(r.id);
        this.steeredTasks.delete(r.id);
        this.liveRuns.delete(r.id);
        this.pending.delete(r.id);
        if (this.db.open) this.save(r);
      });
    this.pending.set(r.id, job);
    return structuredClone(r);
  }

  async create(input: RunOptions) {
    this.gate?.check();
    const allowed = this.gate?.permit();
    if (
      !input ||
      typeof input.goal !== 'string' ||
      !input.goal.trim() ||
      input.goal.length > 32000 ||
      typeof input.cwd !== 'string' ||
      !path.isAbsolute(input.cwd) ||
      typeof input.model !== 'string' ||
      !Array.isArray(input.allowed) ||
      !input.allowed.includes(input.leader) ||
      typeof input.paid !== 'boolean' ||
      typeof input.includeLocal !== 'boolean' ||
      !Number.isInteger(input.parallel) ||
      input.parallel < 1 ||
      input.parallel > 8
    ) {
      throw new Error('Invalid run options.');
    }
    if (input.checkProfile !== undefined && !['local', 'isolated'].includes(input.checkProfile)) throw new IsolationUnavailable();
    validateLimits(input);
    const cwd = (await git(input.cwd, ['rev-parse', '--show-toplevel'])).trim();
    const storage = path.relative(cwd, path.resolve(this.home, 'runs'));
    if (!storage.startsWith('..' + path.sep) && storage !== '..') throw new Error('Run storage must be outside the source repository.');
    const branch = (await git(cwd, ['symbolic-ref', '--short', 'HEAD'])).trim();
    const resources = await this.providers.inventory(cwd);
    for (const kind of input.allowed) {
      const resource = resources.find((r) => r.kind === kind && r.ready && (input.paid || r.billing === 'subscription'));
      if (!resource) throw new Error('Excluded by account availability or billing: ' + kind);
      if (kind === input.leader) validateChoice(resource, input.model, '');
    }
    const accountAssignments = this.accounts?.validateAssignments(input.accountAssignments, input.allowed);
    const r = normalizeRun({
      ...input,
      dailyUsage: undefined,
      checkFailures: undefined,
      verification: undefined,
      maxTaskDurationSec: input.maxTaskDurationSec ?? DEFAULT_MAX_TASK_DURATION_SEC,
      maxRetries: input.maxRetries ?? DEFAULT_MAX_RETRIES,
      maxPaidUsd: input.maxPaidUsd ?? null,
      maxTokens: input.maxTokens ?? null,
      accountAssignments,
      cwd,
      branch,
      id: randomUUID(),
      phase: 'planning',
      createdAt: new Date().toISOString(),
      updatedAt: '',
      completedAt: null,
      totalDurationMs: null,
      exhausted: [],
      deliveryPending: false,
      waitingMs: 0,
      waitingSince: null,
      reviews: 0,
      failedChecks: 0,
      reworks: 0,
      repairRounds: 0,
      revision: 0,
      base: '',
      tip: '',
      head: '',
      plan: null,
      work: {},
      activities: {},
      directives: [],
      repairProposal: null,
      pendingDecision: null,
      evidence: [],
      usage: [],
      diff: '',
      note: '',
      error: '',
    });
    if (allowed && !allowed()) throw new Error('Agent launches are locked.');
    return this.start(r, 'planning', (s) => this.plan(r, s));
  }

  private async turn(
    r: InternalRun,
    task: string,
    activityKey: string,
    phase: NonNullable<RunUsage['phase']>,
    input: AgentTurn,
  ) {
    this.gate?.check();
    const assigned = phase === 'worker' && this.accounts?.assigned(r.accountAssignments, input.kind, activityKey);
    if (this.accounts && assigned && assigned.length) {
      if (!this.permissions.enabled(r.cwd)) throw new Error('Account reads disabled for this project. Remove task account selections to continue.');
      const identify = () => projectIdentity(fs.realpathSync(r.cwd), input.kind);
      const projectId = identify();
      const session = this.permissions.session({ runId: r.id, taskId: activityKey, projectId,
        agent: input.kind, model: input.model ?? 'default', policyRevision: r.revision }, this.accounts, input.signal, () => identify() === projectId && this.permissions.enabled(r.cwd), path.basename(r.cwd));
      try {
        return await withAccountReads(session, assigned, input.prompt,
          () => r.activities?.[activityKey]?.attemptId,
          (prompt, includesResults) => this.recordedTurn(r, task, activityKey, phase,
            { ...input, prompt, privatePrompt: true, beforeLaunch: session.dispatch, readOnly: input.readOnly || includesResults, signal: session.signal() }));
      } finally {
        session.finish();
      }
    }
    return this.recordedTurn(r, task, activityKey, phase, input);
  }

  private async recordedTurn(
    r: InternalRun,
    task: string,
    activityKey: string,
    phase: NonNullable<RunUsage['phase']>,
    input: AgentTurn,
  ) {
    await this.enforceBudget(r, input.kind);
    const maxRetries = r.maxRetries ?? DEFAULT_MAX_RETRIES;
    const timeoutMs = (r.maxTaskDurationSec ?? DEFAULT_MAX_TASK_DURATION_SEC) * 1000;
    let transientAttempt = 0;

    for (;;) {
      const started = Date.now();
      this.gate?.check();
      const assignment = { task, phase, model: input.model, effort: input.effort };
      const attemptId = randomUUID();
      const worker = phase === 'worker' || phase === 'repair';
      const details = { attemptId, provider: input.kind, model: input.model, taskId: worker ? activityKey : undefined };
      const activity = r.activities?.[activityKey];
      if (activity) {
        activity.attemptId = attemptId;
        activity.receivedFrom = phase === 'worker'
          ? r.plan?.tasks.find(t => t.id === activityKey)?.dependsOn : undefined;
      }
      if (phase === 'worker') {
        for (const dep of r.plan?.tasks.find(t => t.id === activityKey)?.dependsOn ?? []) {
          if (r.work[dep]?.summary) this.agentEvents?.run(r, 'handoff', attemptId + ':' + dep,
            { ...details, fromAgentId: runIdentity(r.id, dep).agentInstanceId });
        }
      }
      this.agentEvents?.run(r, 'task_started', attemptId, details);
      this.beginActivity(r, activityKey, phase === 'planning' ? 'Generating plan…' : phase === 'triage' ? 'Analyzing failing check…' : `Running ${task}…`);
      try {
        input.signal.throwIfAborted();
        const result = await this.providers.turn({
          ...input,
          timeoutMs,
          onProgress: input.privatePrompt ? undefined : (progress) => this.updateActivity(r, activityKey, progress),
        });
        r.usage.push({ ...assignment, ...result.usage });
        recordUsage(r, result.usage, new Date().toISOString());
        this.agentEvents?.run(r, worker ? 'attempt_completed' : 'task_completed', attemptId, details);
        this.endActivity(r, activityKey, phase === 'worker' || phase === 'repair' ? 'prepared' : 'done', 'Turn completed', input.privatePrompt ? undefined : result.text);
        return result.text;
      } catch (error) {
        const errKind = classifyTurnError(error, input.signal.aborted);
        this.agentEvents?.run(r, errKind === 'aborted' ? 'task_stopped' : 'task_failed', attemptId,
          { ...details, resultCode: errKind });
        const wasSteered = this.steeredTasks.get(r.id)?.has(activityKey) ?? false;
        r.usage.push({
          ...assignment,
          agent: input.kind,
          durationMs: Date.now() - started,
          failed: !wasSteered,
          steered: wasSteered || undefined,
          quotaFailure: errKind === 'quota' || undefined,
          tokens: null,
          reportedUsd: null,
        });
        if (input.privatePrompt) {
          this.endActivity(r, activityKey, 'failed', 'Private turn stopped');
          if (errKind === 'quota') throw new Error('Private turn quota exhausted.');
          throw new Error('Private turn stopped. Review the task before retrying.');
        }
        if (!wasSteered && errKind === 'transient' && transientAttempt < maxRetries) {
          transientAttempt++;
          this.endActivity(r, activityKey, 'queued', `Transient failure · retrying (${transientAttempt}/${maxRetries})`);
          continue;
        }
        if (errKind === 'timeout') {
          const secs = r.maxTaskDurationSec ?? DEFAULT_MAX_TASK_DURATION_SEC;
          r.pendingDecision = {
            kind: 'resolve_limit',
            title: 'Task duration limit reached',
            detail: `${task} exceeded the ${secs}s turn limit.`,
            taskId: activityKey,
          };
          this.endActivity(r, activityKey, 'failed', `Timed out after ${secs}s`);
          throw new Error(`Task timed out after ${secs}s: ${task}`);
        }
        this.endActivity(
          r,
          activityKey,
          wasSteered ? 'running' : 'failed',
          wasSteered ? 'Applying direct user steering…' : errKind === 'aborted' ? 'Stopped' : 'Turn failed',
          String((error as Error)?.message ?? error),
        );
        throw error;
      } finally {
        this.flushProgress(r);
      }
    }
  }

  private async plan(r: InternalRun, signal: AbortSignal) {
    for (;;) {
      signal.throwIfAborted();
      const ws = this.ws(r);
      if (!fs.existsSync(path.join(ws.repo, '.git'))) await ws.init();
      if (!r.base) {
        Object.assign(r, await ws.snapshot(r.includeLocal));
        r.tip = r.base;
        this.save(r);
      }
      const resources = (await this.providers.inventory(r.cwd)).filter(
        (v) => r.allowed.includes(v.kind) && v.ready && (r.paid || v.billing === 'subscription'),
      );
      const cwd = await ws.checkout(r.tip);
      const leaderController = new AbortController();
      const combined = AbortSignal.any([signal, leaderController.signal]);
      this.setTaskController(r.id, 'leader', leaderController);
      try {
        const previous = this.db
          .prepare("SELECT body FROM orchestration_runs WHERE json_extract(body,'$.phase')='done' AND json_extract(body,'$.cwd')=? ORDER BY rowid DESC LIMIT 8")
          .all(r.cwd) as { body: string }[];
        const history = previous.map((row) => {
          const old: InternalRun = JSON.parse(row.body);
          return {
            goal: safeText(old.goal, 200),
            totalDurationMs: old.totalDurationMs,
            waitingMs: old.waitingMs,
            usage: old.usage,
            failedChecks: old.failedChecks,
            reworks: old.reworks ?? 0,
            reviews: old.reviews,
          };
        });
        const completed = r.plan?.tasks.filter((t) => r.work[t.id]?.status === 'done') ?? [];
        const leaderDirectives = this.consumeDirectives(r, 'leader');
        const prompt =
          plannerInstructions + dataRule +
          '\nReturn only remaining tasks. Completed task IDs may be used as dependencies.\n' +
          JSON.stringify({
            goal: r.goal,
            leader: r.leader,
            leaderModel: r.model,
            maxConcurrent: r.parallel,
            resources,
            instructions: r.note,
            directGuidance: leaderDirectives.length ? leaderDirectives : undefined,
            previousRuns: history,
            completed: completed.map(t => ({ task: safeTask(t), handoff: handoff(r, t.id, null) })),
            evidence: r.evidence.map(value => safeText(value, 4500)),
          });
        const text = await this.turn(r, 'planning', 'leader', 'planning', {
          kind: r.leader,
          model: r.model,
          effort: '',
          prompt,
          cwd,
          project: r.cwd,
          paid: r.paid,
          readOnly: true,
          signal: combined,
        });
        signal.throwIfAborted();
        const data = JSON.parse(stripCodeFence(text));
        if (!Array.isArray(data?.tasks)) throw new Error('Leader returned an invalid task list.');
        r.accountAssignments = [];
        r.plan = validatePlan({ tasks: [...completed, ...data.tasks], checks: data.checks }, r, resources, completed);
        r.checkFailures = undefined;
        r.verification = undefined;
        for (const [id, state] of Object.entries(r.work)) if (state.status !== 'done') delete r.work[id];
        r.repairProposal = null;
        await ws.remove(cwd).catch(() => {});
        r.phase = 'plan';
        return;
      } catch (err) {
        if (!signal.aborted && this.consumeSteered(r.id, 'leader')) {
          continue;
        }
        throw err;
      } finally {
        this.setTaskController(r.id, 'leader', null);
        await ws.remove(cwd).catch(() => {});
      }
    }
  }

  async action(id: string, body: RunActionRequest) {
    if (!body || typeof body.action !== 'string') throw new Error('Invalid run action.');
    const live = this.liveRuns.get(id);
    const r = live ?? (this.get(id) as InternalRun);

    if (body.action === 'pause' && this.active.has(id) && r.phase !== 'applying') {
      this.agentEvents?.run(r, 'stop_requested', String(r.revision));
      this.active.get(id)!.abort();
      return structuredClone(r);
    }

    if (body.action !== 'cancel') this.gate?.check();
    if (body.action === 'steer') {
      return this.steer(r, body);
    }

    if (this.active.has(id) || body.revision !== r.revision) throw new Error('Run changed. Refresh and try again.');
    if (r.phase === 'done' || r.phase === 'cancelled') throw new Error('Run is closed.');

    if (r.deliveryPending && body.action !== 'cancel') {
      return this.start(r, 'applying', async (s) => {
        const ws = this.ws(r);
        const current = await ws.snapshot(true);
        const trees = await git(ws.repo, ['rev-parse', current.base + '^{tree}', r.tip + '^{tree}']);
        const [actual, expected] = trees.trim().split('\n');
        r.deliveryPending = false;
        if (actual === expected && (await git(r.cwd, ['symbolic-ref', '--short', 'HEAD'])).trim() === r.branch) r.phase = 'done';
        else await this.verify(r, s);
      });
    }
    if (body.action === 'cancel') {
      r.phase = 'cancelled';
      this.save(r);
      return structuredClone(r);
    }

    const editablePhase = ['plan', 'paused', 'repair', 'review'].includes(r.phase);

    if (body.action === 'accounts' && this.accounts && editablePhase) {
      r.accountAssignments = this.accounts.validateAssignments(body.accountAssignments, r.allowed, r.plan?.tasks);
      this.save(r);
      return structuredClone(r);
    }
    if (body.action === 'limits' && body.limits && editablePhase) {
      validateLimits(body.limits);
      if (body.limits.parallel !== undefined) r.parallel = body.limits.parallel;
      if (body.limits.maxTaskDurationSec !== undefined) r.maxTaskDurationSec = body.limits.maxTaskDurationSec;
      if (body.limits.maxRetries !== undefined) r.maxRetries = body.limits.maxRetries;
      if (body.limits.maxPaidUsd !== undefined) r.maxPaidUsd = body.limits.maxPaidUsd;
      if (body.limits.maxTokens !== undefined) r.maxTokens = body.limits.maxTokens;
      this.save(r);
      return structuredClone(r);
    }
    if (body.note !== undefined) {
      if (typeof body.note !== 'string' || body.note.length > 8000) throw new Error('Invalid instructions.');
      r.note = body.note;
    }
    if (body.action === 'resources' && body.resources) {
      const choices = body.resources;
      const previousPhase = r.plan ? (r.phase === 'repair' ? 'repair' : 'plan') : 'paused';
      return this.start(r, 'planning', async () => {
        if (
          !Array.isArray(choices.allowed) ||
          !choices.allowed.includes(choices.leader) ||
          typeof choices.model !== 'string' ||
          typeof choices.paid !== 'boolean'
        ) {
          throw new Error('Invalid resource choices.');
        }
        const inventory = await this.providers.inventory(r.cwd);
        for (const kind of choices.allowed) {
          const resource = inventory.find((v) => v.kind === kind && v.ready && (choices.paid || v.billing === 'subscription'));
          if (!resource) throw new Error('Unavailable resource: ' + kind);
          if (kind === choices.leader) validateChoice(resource, choices.model, '');
        }
        r.allowed = choices.allowed;
        r.accountAssignments = r.accountAssignments?.filter((assignment) => r.allowed.includes(assignment.agent));
        const leaderChanged = choices.leader !== r.leader;
        r.leader = choices.leader;
        r.model = choices.model;
        if (leaderChanged) this.agentEvents?.run(r, 'provider_changed', String(r.revision));
        r.paid = choices.paid;
        r.phase = previousPhase;
      });
    }
    if (body.action === 'plan') return this.start(r, 'planning', (s) => this.plan(r, s));
    if (body.action === 'repair' && r.plan && ['repair', 'paused'].includes(r.phase)) {
      const chosen = validateRepairItems(body.repairItems ?? r.repairProposal?.items, r.plan);
      this.agentEvents?.run(r, 'approval_approved', String(r.revision), { resultCode: 'repair' });
      return this.start(r, 'running', async (s) => {
        r.repairRounds = (r.repairRounds ?? 0) + 1;
        r.repairProposal = null;
        await this.executeRepairs(r, chosen, s);
        await this.verify(r, s);
      });
    }
    if (body.action === 'approve' && r.plan && editablePhase) {
      const proposed = body.plan ?? r.plan;
      return this.start(r, 'running', async (s) => {
        const completed = r.plan!.tasks.filter((t) => r.work[t.id]?.status === 'done');
        const validated = validatePlan(proposed, r, await this.providers.inventory(r.cwd), completed);
        for (const t of r.plan!.tasks) {
          const changed = JSON.stringify(t) !== JSON.stringify(validated.tasks.find((item) => item.id === t.id));
          if (r.work[t.id]?.status === 'done' && changed) throw new Error('A completed task cannot be edited.');
          if (changed) {
            delete r.work[t.id];
            r.accountAssignments = r.accountAssignments?.filter(a => a.taskId !== t.id);
          }
        }
        this.agentEvents?.run(r, 'approval_approved', String(r.revision), { resultCode: 'plan' });
        if (JSON.stringify(r.plan) !== JSON.stringify(validated)) r.checkFailures = undefined;
        r.plan = validated;
        r.verification = undefined;
        r.repairProposal = null;
        r.repairRounds = 0;
        r.exhausted = [];
        r.diff = '';
        await this.execute(r, s);
      });
    }
    if (body.action === 'apply' && r.phase === 'review') {
      if (this.delivering.has(r.cwd)) throw new Error('Another delivery is active in this repository.');
      this.delivering.add(r.cwd);
      this.agentEvents?.run(r, 'approval_approved', String(r.revision), { resultCode: 'delivery' });
      return this.start(r, 'applying', async (signal) => {
        try {
          await this.deliver(r, signal);
        } finally {
          this.delivering.delete(r.cwd);
        }
      });
    }
    throw new Error('Action unavailable in this phase.');
  }

  private async steer(r: InternalRun, body: RunActionRequest): Promise<OrchestrationRun> {
    if (r.phase === 'done' || r.phase === 'cancelled' || r.phase === 'applying') {
      throw new Error('Cannot steer an agent in this phase.');
    }
    const target = typeof body.target === 'string' ? body.target.trim() : '';
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    const mode: DirectiveMode = body.mode === 'next' ? 'next' : 'interrupt';
    if (!target || !text || text.length > 4000) throw new Error('Provide a target agent and steering instructions (up to 4000 chars).');
    if (target !== 'leader' && !r.plan?.tasks.some((t) => t.id === target)) {
      throw new Error('Unknown agent task: ' + target);
    }

    r.directives ??= [];
    const directive: AgentDirective = {
      id: randomUUID(),
      target,
      text,
      mode,
      createdAt: new Date().toISOString(),
      appliedAt: null,
    };
    r.directives.push(directive);

    // Case 1: Run is currently executing — interrupt only the targeted task/leader if requested.
    if (this.active.has(r.id)) {
      const controller = this.taskControllers.get(r.id)?.get(target);
      if (controller && mode === 'interrupt') {
        this.markSteered(r.id, target);
        controller.abort();
      }
      this.flushProgress(r);
      return structuredClone(r);
    }

    // Case 2: Run is waiting (review/paused/repair) and user chooses immediate rework on a completed writable task.
    const task = target !== 'leader' ? r.plan?.tasks.find((t) => t.id === target) : undefined;
    if (mode === 'interrupt' && task && task.owns.length > 0 && r.work[task.id]?.status === 'done' && ['review', 'paused', 'repair'].includes(r.phase)) {
      return this.start(r, 'running', async (signal) => {
        r.repairProposal = null;
        await this.executeRepairs(r, [{ taskId: task.id, reason: 'Direct user steering', brief: text }], signal);
        await this.verify(r, signal);
      });
    }

    this.save(r);
    return structuredClone(r);
  }

  private async prepare(r: InternalRun, task: WorkItem, signal: AbortSignal) {
    const ws = this.ws(r);
    if (r.exhausted.length) {
      const resource = (await this.providers.inventory(r.cwd)).find((v) => v.kind === task.agent);
      if (r.exhausted.includes(resource?.quotaPool ?? 'unverified')) await this.reassign(r, task, signal);
    }
    const from = r.tip;
    const cwd = await ws.checkout(from);
    const state: OrchestrationRun['work'][string] = { status: 'running', workspace: cwd };
    r.work[task.id] = state;
    this.save(r);

    let partialContext = '';
    for (;;) {
      signal.throwIfAborted();
      const taskController = new AbortController();
      const combined = AbortSignal.any([signal, taskController.signal]);
      this.setTaskController(r.id, task.id, taskController);
      try {
        const directives = this.consumeDirectives(r, task.id);
        const payload: Record<string, unknown> = {
          goal: r.goal,
          task: safeTask(task),
          instructions: r.note,
          handoffs: task.dependsOn.map(id => handoff(r, id, task.id)),
        };
        if (directives.length) payload.directUserGuidance = directives;
        if (partialContext) payload.worktreeProgressSoFar = safeText(partialContext, 2000);

        const prompt =
          'Complete this assigned task in the current workspace. Return a concise handoff with changes, evidence and unresolved issues. Do not delegate, switch branches or push.' +
          dataRule + (directives.length ? ' Follow directUserGuidance strictly.' : '') +
          '\n' +
          JSON.stringify(payload);
        const text = await this.turn(r, task.id, task.id, 'worker', {
          kind: task.agent,
          model: task.model,
          effort: task.effort,
          prompt,
          cwd,
          project: r.cwd,
          paid: r.paid,
          readOnly: !task.owns.length,
          signal: combined,
        });
        signal.throwIfAborted();
        const tip = await commit(cwd, task.id);
        const changed = (await git(cwd, ['diff', '--no-renames', '--name-only', '-z', from, tip])).split('\0').filter(Boolean);
        if (changed.some((file) => !task.owns.some((p) => p === '.' || file === p || file.startsWith(p + '/')))) {
          r.pendingDecision = {
            kind: 'resolve_scope',
            title: 'Task exceeded approved file ownership',
            detail: `Task "${task.id}" modified files outside [${task.owns.join(', ')}].`,
            taskId: task.id,
          };
          throw new Error('Task exceeded approved file ownership: ' + task.id);
        }
        // Normalize any worker-created commits into one checkpoint against its actual starting tree.
        const tree = (await git(cwd, ['rev-parse', tip + '^{tree}'])).trim();
        state.commit = (await git(cwd, ['commit-tree', tree, '-p', from, '-m', task.id])).trim();
        await git(ws.repo, ['update-ref', 'refs/agentvan/tasks/' + task.id, state.commit]);
        state.summary = safeText(text);
        state.attemptId = r.activities?.[task.id]?.attemptId;
        state.status = 'prepared';
        this.save(r);
        return;
      } catch (err) {
        if (!signal.aborted && this.consumeSteered(r.id, task.id)) {
          r.reworks = (r.reworks ?? 0) + 1;
          const act = r.activities?.[task.id];
          if (act) act.reworks += 1;
          const status = (await git(cwd, ['status', '--short']).catch(() => '')).trim();
          partialContext = status ? `Uncommitted edits already present in your workspace:\n${status.slice(0, 2000)}` : '';
          continue;
        }
        await ws.remove(cwd).catch(() => {});
        delete r.work[task.id];
        throw err;
      } finally {
        this.setTaskController(r.id, task.id, null);
      }
    }
  }

  /** Runs approved task repairs directly on top of `r.tip`, strictly enforcing each task's approved `owns` paths. */
  private async executeRepairs(r: InternalRun, items: RepairItem[], signal: AbortSignal) {
    const ws = this.ws(r);
    for (const item of items) {
      signal.throwIfAborted();
      const task = r.plan!.tasks.find((t) => t.id === item.taskId)!;
      if (r.exhausted.length) {
        const resource = (await this.providers.inventory(r.cwd)).find((v) => v.kind === task.agent);
        if (r.exhausted.includes(resource?.quotaPool ?? 'unverified')) await this.reassign(r, task, signal);
      }
      const from = r.tip;
      const cwd = await ws.checkout(from);
      r.reworks = (r.reworks ?? 0) + 1;
      const act = this.ensureActivity(r, task.id, {
        role: 'worker',
        taskId: task.id,
        agent: task.agent,
        model: task.model,
        effort: task.effort,
      });
      act.reworks += 1;
      const prior = r.work[task.id];
      r.work[task.id] = { status: 'running', workspace: cwd };
      this.save(r);

      let partialContext = '';
      for (;;) {
        signal.throwIfAborted();
        const taskController = new AbortController();
        const combined = AbortSignal.any([signal, taskController.signal]);
        this.setTaskController(r.id, task.id, taskController);
        try {
          const directives = this.consumeDirectives(r, task.id);
          const prompt =
            'Repair the failing acceptance check in the integrated workspace. Stay strictly within your approved task file ownership (`task.owns`). Return a concise handoff of the fix.' + dataRule + '\n' +
            JSON.stringify({
              goal: r.goal,
              task: safeTask(task),
              repairBrief: safeText(item.brief),
              repairReason: safeText(item.reason),
              failedEvidence: r.evidence.slice(-4).map(value => safeText(value, 4500)),
              instructions: r.note,
              directUserGuidance: directives.length ? directives : undefined,
              worktreeProgressSoFar: safeText(partialContext, 2000) || undefined,
            });
          const text = await this.turn(r, 'repair-' + task.id, task.id, 'repair', {
            kind: task.agent,
            model: task.model,
            effort: task.effort,
            prompt,
            cwd,
            project: r.cwd,
            paid: r.paid,
            readOnly: false,
            signal: combined,
          });
          signal.throwIfAborted();
          const tip = await commit(cwd, 'repair-' + task.id);
          const changed = (await git(cwd, ['diff', '--no-renames', '--name-only', '-z', from, tip])).split('\0').filter(Boolean);
          if (changed.some((file) => !task.owns.some((p) => p === '.' || file === p || file.startsWith(p + '/')))) {
            r.pendingDecision = {
              kind: 'resolve_scope',
              title: 'Repair exceeded approved file ownership',
              detail: `Repair task "${task.id}" modified files outside [${task.owns.join(', ')}].`,
              taskId: task.id,
            };
            throw new Error('Task exceeded approved file ownership: ' + task.id);
          }
          const tree = (await git(cwd, ['rev-parse', tip + '^{tree}'])).trim();
          const normalized = (await git(cwd, ['commit-tree', tree, '-p', from, '-m', 'repair-' + task.id])).trim();
          r.tip = normalized;
          await git(ws.repo, ['update-ref', 'refs/agentvan/tasks/' + task.id, normalized]);
          await git(ws.repo, ['update-ref', 'refs/agentvan/integration', r.tip]);
          r.work[task.id] = { status: 'done', commit: normalized, attemptId: act.attemptId, summary: safeText(text), workspace: cwd };
          this.endActivity(r, task.id, 'done', 'Repair integrated', text);
          await ws.remove(cwd).catch(() => {});
          this.save(r);
          this.agentEvents?.run(r, 'task_completed', String(r.revision),
            { taskId: task.id, attemptId: r.activities?.[task.id]?.attemptId });
          break;
        } catch (err) {
          if (!signal.aborted && this.consumeSteered(r.id, task.id)) {
            r.reworks = (r.reworks ?? 0) + 1;
            act.reworks += 1;
            const status = (await git(cwd, ['status', '--short']).catch(() => '')).trim();
            partialContext = status ? `Uncommitted edits already present in your workspace:\n${status.slice(0, 2000)}` : '';
            continue;
          }
          if (classifyTurnError(err, signal.aborted) === 'quota') {
            await ws.remove(cwd).catch(() => {});
            if (prior) r.work[task.id] = prior;
            await this.reassign(r, task, signal);
            break;
          }
          await ws.remove(cwd).catch(() => {});
          if (prior) r.work[task.id] = prior;
          else delete r.work[task.id];
          throw err;
        } finally {
          this.setTaskController(r.id, task.id, null);
        }
      }
    }
  }

  private async reassign(r: InternalRun, task: WorkItem, signal: AbortSignal) {
    const all = await this.providers.inventory(r.cwd);
    const original = all.find((v) => v.kind === task.agent);
    // Without a known pool, do not presume another unknown account has independent capacity.
    const pool = original?.quotaPool ?? 'unverified';
    if (!r.exhausted.includes(pool)) r.exhausted.push(pool);
    this.save(r);
    const available = all.filter(
      (v) =>
        v.ready &&
        r.allowed.includes(v.kind) &&
        (r.paid || v.billing === 'subscription') &&
        !r.exhausted.includes(v.quotaPool ?? 'unverified'),
    );
    if (!available.length) {
      r.pendingDecision = {
        kind: 'resolve_quota',
        title: 'Quota exhausted across approved pool',
        detail: `Pool "${pool}" hit a usage/rate limit and no independent fallback remains.`,
        taskId: task.id,
      };
      throw new Error('Quota exhausted. Resume after the quota resets or edit pending assignments.');
    }
    let coordinator = available.find((v) => v.kind === r.leader);
    if (!coordinator) {
      coordinator = available[0]!;
      r.leader = coordinator.kind;
      r.model = '';
      this.agentEvents?.run(r, 'provider_changed', String(r.revision));
      this.ensureActivity(r, 'leader', { role: 'leader', taskId: 'leader', agent: r.leader, model: r.model, effort: '' });
    }
    const ws = this.ws(r);
    const cwd = await ws.checkout(r.tip);
    try {
      const text = await this.turn(r, 'reroute-' + task.id, 'leader', 'reroute', {
        kind: r.leader,
        model: r.model,
        effort: '',
        cwd,
        project: r.cwd,
        paid: r.paid,
        readOnly: true,
        signal,
        prompt:
          'Reassign this approved task after a quota limit. Keep its scope. Prefer subscriptions. Return only JSON with agent, model, effort and reason.\n' +
          JSON.stringify({ task: safeTask(task), available }),
      });
      const choice = JSON.parse(stripCodeFence(text));
      const resource = available.find((v) => v.kind === choice.agent);
      if (!resource || typeof choice.model !== 'string' || typeof choice.effort !== 'string' || typeof choice.reason !== 'string') {
        throw new Error('Invalid reassignment.');
      }
      let nextModel = choice.model;
      let nextEffort = choice.effort;
      try {
        validateChoice(resource, nextModel, nextEffort);
      } catch {
        nextModel = '';
        nextEffort = '';
      }
      r.accountAssignments = r.accountAssignments?.filter(a => a.taskId !== task.id);
      Object.assign(task, { agent: choice.agent, model: nextModel, effort: nextEffort, reason: safeText(choice.reason) });
      this.agentEvents?.run(r, 'provider_changed', String(r.revision), { taskId: task.id });
      this.save(r);
    } finally {
      await ws.remove(cwd).catch(() => {});
    }
  }

  private async execute(r: InternalRun, signal: AbortSignal) {
    const ws = this.ws(r);
    const tasks = r.plan!.tasks;
    const stop = new AbortController();
    const workerSignal = AbortSignal.any([signal, stop.signal]);
    type Completion = { task: WorkItem; error?: Error };
    const running = new Map<WorkItem, Promise<Completion>>();
    try {
      while (tasks.some((t) => r.work[t.id]?.status !== 'done')) {
        signal.throwIfAborted();
        for (const task of tasks) {
          if (running.size >= r.parallel) break;
          if (running.has(task) || r.work[task.id]?.status === 'done') continue;
          if (!task.dependsOn.every((id) => r.work[id]?.status === 'done')) continue;
          if ([...running.keys()].some((other) => overlaps(other.owns, task.owns))) continue;
          const prepared = r.work[task.id]?.status === 'prepared' ? Promise.resolve() : this.prepare(r, task, workerSignal);
          running.set(
            task,
            prepared.then(
              () => ({ task }),
              (error) => ({ task, error }),
            ),
          );
        }
        if (!running.size) throw new Error('No runnable tasks.');
        const { task, error } = await Promise.race(running.values());
        running.delete(task);
        if (error) {
          if (classifyTurnError(error, signal.aborted) !== 'quota') throw error;
          await this.reassign(r, task, signal);
          continue;
        }
        signal.throwIfAborted();
        const state = r.work[task.id]!;
        const dir = await ws.checkout(r.tip);
        try {
          const patch = await diff(ws.repo, state.commit + '^', state.commit);
          if (patch.length) await git(dir, ['apply', '--3way', '--index', '-'], patch);
          r.tip = await commit(dir, task.id);
          await git(ws.repo, ['update-ref', 'refs/agentvan/integration', r.tip]);
          state.status = 'done';
          this.endActivity(r, task.id, 'done', 'Completed & integrated', state.summary);
          this.save(r);
          this.agentEvents?.run(r, 'task_completed', String(r.revision),
            { taskId: task.id, attemptId: r.activities?.[task.id]?.attemptId });
        } finally {
          await ws.remove(dir).catch(() => {});
          if (state.workspace) await ws.remove(state.workspace).catch(() => {});
        }
      }
    } finally {
      stop.abort();
      await Promise.all(running.values());
    }
    await this.verify(r, signal);
  }

  private async triageFailure(r: InternalRun, failedCheck: string[], failureOutput: string, signal: AbortSignal) {
    const maxRetries = r.maxRetries ?? DEFAULT_MAX_RETRIES;
    if ((r.repairRounds ?? 0) >= maxRetries) {
      r.pendingDecision = {
        kind: 'resolve_limit',
        title: 'Repair retry limit reached',
        detail: `Acceptance check ${JSON.stringify(failedCheck)} still failed after ${r.repairRounds} repair attempt(s).`,
      };
      throw new Error('Acceptance check failed. Retry limit reached; review evidence and revise the plan.');
    }

    r.phase = 'triaging';
    this.save(r);
    const ws = this.ws(r);
    const cwd = await ws.checkout(r.tip);
    try {
      const directives = this.consumeDirectives(r, 'leader');
      const prompt =
        repairTriageInstructions + dataRule +
        '\n' +
        JSON.stringify({
          goal: r.goal,
          failedCheck: failedCheck.map(arg => safeText(arg, 1024)),
          failureOutput: safeText(failureOutput, 4000),
          tasks: r.plan!.tasks.map((t) => ({
            id: t.id,
            agent: t.agent,
            owns: t.owns,
            brief: safeText(t.brief),
            acceptance: safeText(t.acceptance),
            handoff: handoff(r, t.id, null),
          })),
          diffExcerpt: safeText(r.diff, 10_000),
          instructions: r.note,
          directGuidance: directives.length ? directives : undefined,
        });
      const text = await this.turn(r, 'triage', 'leader', 'triage', {
        kind: r.leader,
        model: r.model,
        effort: '',
        prompt,
        cwd,
        project: r.cwd,
        paid: r.paid,
        readOnly: true,
        signal,
      });
      const proposal = parseRepairProposal(text, r.plan!, failedCheck.map(arg => safeText(arg, 1024)), failureOutput);
      if (proposal) {
        await ws.remove(cwd).catch(() => {});
        r.repairProposal = proposal;
        sanitizeStoredOutput(r);
        r.error = 'Acceptance check failed: ' + proposal.analysis;
        r.phase = 'repair';
        return;
      }
    } catch (err) {
      if (signal.aborted || err instanceof InvalidHandoff) throw err;
    } finally {
      await ws.remove(cwd).catch(() => {});
    }
    throw new Error('Acceptance check failed. Review evidence and revise the plan.');
  }

  private async verify(r: InternalRun, signal: AbortSignal) {
    r.phase = 'verifying';
    this.save(r);
    const ws = this.ws(r);
    const cwd = await ws.checkout(r.tip);
    let checkFailure: { args: string[]; message: string } | null = null;
    try {
      r.diff = (await diff(ws.repo, r.base, r.tip)).toString();
      r.evidence = [];
      const total = r.plan!.checks.length;
      r.verification = { tip: r.tip, results: Array(total).fill('unknown') };
      for (const [index, args] of r.plan!.checks.entries()) {
        signal.throwIfAborted();
        const label = JSON.stringify(args.map(arg => safeText(arg, 1024)));
        this.gate?.check();
        const checkId = randomUUID();
        const key = signature([index, args]);
        this.updateActivity(r, 'leader', { step: `Running check [${index + 1}/${total}]: ${args.join(' ').slice(0, 80)}` });
        try {
          const { stdout, stderr } = await acceptanceCheck(r.checkProfile, args, {
            cwd,
            signal,
            timeout: Math.max(60_000, (r.maxTaskDurationSec ?? DEFAULT_MAX_TASK_DURATION_SEC) * 1000),
            onLine: (line) => this.updateActivity(r, 'leader', { output: line }),
          });
          this.agentEvents?.run(r, 'check_passed', checkId, { attemptId: checkId, resultCode: String(index) });
          if (r.checkFailures?.key === key) r.checkFailures = undefined;
          r.verification.results[index] = 'passed';
          r.evidence.push(label + ' ✓\n' + safeText(stdout + stderr, 4000));
        } catch (err) {
          r.failedChecks++;
          if (!signal.aborted) this.agentEvents?.run(r, 'check_failed', checkId, { attemptId: checkId, resultCode: String(index) });
          if (!signal.aborted) {
            r.verification.results[index] = 'failed';
            r.checkFailures = failure(r.checkFailures, 'check', key, checkId, Date.now(), r.tip);
          }
          const message = safeText((err as Error).message, 4000);
          r.evidence.push(label + ' ✗\n' + message);
          if (err instanceof IsolationUnavailable || r.checkProfile === 'isolated') {
            throw new Error('Isolated check stopped. ' + message);
          }
          checkFailure = { args, message };
          break;
        }
        this.save(r);
      }
      if (!checkFailure) {
        if ((await git(cwd, ['status', '--porcelain'])).trim() || (await git(cwd, ['rev-parse', 'HEAD'])).trim() !== r.tip) {
          throw new Error('Acceptance checks modified the candidate. Revise the checks and retry.');
        }
      }
    } finally {
      await ws.remove(cwd).catch(() => {});
    }
    signal.throwIfAborted();
    if (checkFailure) {
      await this.triageFailure(r, checkFailure.args, checkFailure.message, signal);
      return;
    }
    r.reviews++;
    r.repairProposal = null;
    this.endActivity(r, 'leader', 'done', 'All acceptance checks passed');
    r.phase = 'review';
  }

  private async deliver(r: InternalRun, signal: AbortSignal) {
    const ws = this.ws(r);
    const branch = (await git(r.cwd, ['symbolic-ref', '--short', 'HEAD'])).trim();
    if (branch !== r.branch) throw new Error('Switch back to the reviewed target branch: ' + r.branch);
    if (!r.includeLocal && (await git(r.cwd, ['status', '--porcelain'])).trim()) {
      throw new Error('Local edits were excluded. Commit or stash them before delivery.');
    }
    const patch = await diff(ws.repo, r.base, r.tip);
    const current = await ws.snapshot(r.includeLocal);
    const tree = async (rev: string) => (await git(ws.repo, ['rev-parse', rev + '^{tree}'])).trim();
    if (current.head !== r.head || (await tree(current.base)) !== (await tree(r.base))) {
      const dir = await ws.checkout(current.base);
      try {
        if (patch.length) await git(dir, ['apply', '--3way', '--index', '-'], patch);
        r.tip = await commit(dir, 'Refresh integration on current target');
      } finally {
        await ws.remove(dir).catch(() => {});
      }
      Object.assign(r, current);
      this.save(r);
      await this.verify(r, signal);
      return;
    }
    this.gate?.check();
    r.deliveryPending = true;
    this.save(r);
    if (patch.length) await git(r.cwd, ['apply', '--binary', '--whitespace=nowarn', '-'], patch);
    r.deliveryPending = false;
    r.phase = 'done';
  }

  async stop() {
    for (const id of this.progressTimers.keys()) this.clearProgressTimer(id);
    for (const controller of this.active.values()) controller.abort();
    await Promise.allSettled(this.pending.values());
  }
}
