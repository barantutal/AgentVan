import type { OrchestrationResource, RepairItem, RepairProposal, RunOptions, WorkItem, WorkPlan } from '@agentvan/shared';
import { validateChoice } from './providers.ts';

function string(value: unknown, max = 8000): value is string {
  return typeof value === 'string' && value.length <= max && !value.includes('\0');
}
function strings(value: unknown, max = 60): value is string[] {
  return Array.isArray(value) && value.length <= max && value.every((v) => string(v, 1024) && v.trim());
}

export function stripCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
  if (fenced?.[1]) return fenced[1].trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

export function validatePlan(input: WorkPlan, run: RunOptions, resources: OrchestrationResource[], completed: WorkItem[] = []): WorkPlan {
  if (!Array.isArray(input?.tasks) || !input.tasks.length || input.tasks.length > 32) throw new Error('Plan must contain 1–32 tasks.');
  if (!Array.isArray(input.checks) || !input.checks.length || input.checks.length > 12 || !input.checks.every((c) => strings(c, 64) && c.length)) {
    throw new Error('Provide at least one acceptance command as an argument array.');
  }
  const ids = new Set<string>();
  const tasks: WorkItem[] = [];
  for (const t of input.tasks) {
    if (!t || t.id === 'leader' || !string(t.id, 40) || !/^[a-z][a-z0-9-]*$/.test(t.id) || ids.has(t.id) || t.id in Object.prototype) {
      throw new Error('Task IDs must be unique lowercase identifiers. “leader” is reserved.');
    }
    if (!strings(t.dependsOn) || !t.dependsOn.every((id) => ids.has(id))) throw new Error('List dependencies before their consumers.');
    if (
      !strings(t.owns) ||
      t.owns.some((p) => p !== '.' && (p.startsWith('/') || p.split('/').some((s) => !s || s === '.' || s === '..' || s === '.git')))
    ) {
      throw new Error('Ownership must use relative file or directory paths.');
    }
    if (![t.brief, t.reason, t.acceptance].every((v) => string(v) && v.trim())) {
      throw new Error('Each task needs a brief, reason and acceptance criteria.');
    }
    if (!string(t.model) || !string(t.effort)) throw new Error('Invalid model or effort.');
    const locked = completed.find((item) => item.id === t.id);
    if (locked && JSON.stringify(t) === JSON.stringify(locked)) {
      ids.add(t.id);
      tasks.push(locked);
      continue;
    }
    const resource = resources.find((r) => r.kind === t.agent && r.ready && (run.paid || r.billing === 'subscription'));
    if (!resource || !run.allowed.includes(t.agent)) throw new Error('Unavailable or excluded resource: ' + t.agent);
    validateChoice(resource, t.model, t.effort);
    ids.add(t.id);
    tasks.push({
      id: t.id,
      agent: t.agent,
      model: t.model,
      effort: t.effort,
      brief: t.brief,
      reason: t.reason,
      acceptance: t.acceptance,
      owns: t.owns,
      dependsOn: t.dependsOn,
    });
  }
  return { tasks, checks: input.checks };
}

export function overlaps(first: string[], second: string[]) {
  return first.some((a) => second.some((b) => a === '.' || b === '.' || a === b || a.startsWith(b + '/') || b.startsWith(a + '/')));
}

export function validateRepairItems(items: unknown, plan: WorkPlan): RepairItem[] {
  if (!Array.isArray(items) || !items.length || items.length > 8) {
    throw new Error('Select at least one existing task for repair.');
  }
  const seen = new Set<string>();
  const validated: RepairItem[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') throw new Error('Invalid repair item.');
    const entry = raw as Record<string, unknown>;
    if (!string(entry.taskId, 40) || seen.has(entry.taskId)) throw new Error('Invalid or duplicate repair task ID.');
    const task = plan.tasks.find((t) => t.id === entry.taskId);
    if (!task) throw new Error('Repair task must belong to the approved plan: ' + entry.taskId);
    if (!task.owns.length) throw new Error('Read-only task cannot perform file repairs: ' + entry.taskId);
    const brief = string(entry.brief, 8000) && entry.brief.trim() ? entry.brief.trim() : 'Fix the failing acceptance check within your owned files.';
    const reason = string(entry.reason, 2000) && entry.reason.trim() ? entry.reason.trim() : 'Owns files related to the failing check.';
    seen.add(task.id);
    validated.push({ taskId: task.id, reason, brief });
  }
  return validated;
}

export function parseRepairProposal(rawText: string, plan: WorkPlan, failedCheck: string[], output: string): RepairProposal | null {
  let data: any;
  try {
    data = JSON.parse(stripCodeFence(rawText));
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data.tasks)) return null;
  const outOfScope = Boolean(data.outOfScope);
  const analysis = string(data.analysis, 4000) && data.analysis.trim() ? data.analysis.trim() : 'Acceptance check failed.';
  if (outOfScope) {
    return { failedCheck, output: output.slice(-4000), analysis, outOfScope: true, items: [] };
  }
  if (!Array.isArray(data.items) || !data.items.length) return null;
  try {
    const items = validateRepairItems(data.items, plan);
    return { failedCheck, output: output.slice(-4000), analysis, outOfScope: false, items };
  } catch {
    return null;
  }
}

export const plannerInstructions = `Plan software development. Return ONLY JSON with tasks and checks.
Each task has id (short lowercase slug, "leader" is reserved), agent (CLI kind), model and effort (empty string for CLI default),
brief, reason, acceptance, owns (repo-relative literal paths; "." for entire repository, [] for read-only),
dependsOn (earlier task IDs). checks is a nonempty array of executable argv arrays run in the integrated repository.
Prefer subscription resources. Minimize time and consumption while meeting acceptance criteria.
Size the team to decomposability: for a small fix, single-module edit, or tightly coupled sequential change, assign one task to yourself.
Split into multiple parallel tasks (up to maxConcurrent) only when modules have disjoint file ownership and independent deliverables.
Choose setup and acceptance commands suitable for a fresh Git worktree without installed dependencies.
Do not delegate or edit files while planning. Address user instructions as the goal below.`;

export const repairTriageInstructions = `An acceptance check failed on the integrated repository. Diagnose the failure and return ONLY JSON:
{"analysis":"concise root cause","outOfScope":false,"items":[{"taskId":"<existing task id>","reason":"why this task owns the fix","brief":"concrete fix instructions within this task's owned paths"}]}
Rules:
1. Choose taskId ONLY from existing writable tasks whose approved "owns" paths cover the needed fix.
2. Never expand file ownership or invent new task IDs.
3. Set "outOfScope": true (with "items": []) ONLY if fixing the failure requires editing files outside every existing task's "owns" scope or changing the acceptance command itself.
4. Do not edit files during triage.`;
