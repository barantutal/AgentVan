import type { WorkItem, WorkPlan } from '@agentvan/shared';

const TASK_ID_RE = /^[a-z][a-z0-9-]*$/;

/**
 * Splits a shell-style command string into an argv array, supporting single quotes,
 * double quotes, and backslash escapes.
 */
export function parseCommandArgs(raw: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let tokenStarted = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < raw.length && ['"', '\\', '$', '`'].includes(raw[i + 1]!)) {
        i += 1;
        current += raw[i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (tokenStarted) {
        args.push(current);
        current = '';
        tokenStarted = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      tokenStarted = true;
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      i += 1;
      current += raw[i]!;
      tokenStarted = true;
      continue;
    }
    current += ch;
    tokenStarted = true;
  }
  if (tokenStarted) args.push(current);
  return args;
}

/** Formats an argv array as a readable shell command string. */
export function formatCommandArgs(argv: readonly string[]): string {
  return argv
    .map((part) => {
      if (!part) return '""';
      return /[\s"'`$\\]/.test(part) ? JSON.stringify(part) : part;
    })
    .join(' ');
}

/** Parses comma- or newline-separated repo-relative paths into a deduplicated list. */
export function parseOwnsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,]+/)) {
    const trimmed = part.trim().replace(/\/+$/, '') || (part.trim() === '/' ? '/' : '');
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function isValidOwnedPath(p: string): boolean {
  if (!p || p.includes('\0')) return false;
  if (p === '.') return true;
  if (p.startsWith('/')) return false;
  return !p.split('/').some((seg) => !seg || seg === '.' || seg === '..' || seg === '.git');
}

export function pathsOverlap(first: readonly string[], second: readonly string[]): boolean {
  return first.some((a) =>
    second.some((b) => a === '.' || b === '.' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)),
  );
}

/**
 * Finds pairs of writable tasks that could execute concurrently (neither transitively depends on the other)
 * while owning overlapping paths.
 */
export function findOverlappingPairs(tasks: readonly WorkItem[]): Array<[string, string]> {
  const depsMap = new Map<string, Set<string>>();
  for (const task of tasks) {
    const all = new Set<string>();
    const stack = [...task.dependsOn];
    while (stack.length) {
      const dep = stack.pop()!;
      if (all.has(dep)) continue;
      all.add(dep);
      const upstream = depsMap.get(dep);
      if (upstream) for (const d of upstream) stack.push(d);
    }
    depsMap.set(task.id, all);
  }

  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < tasks.length; i += 1) {
    for (let j = i + 1; j < tasks.length; j += 1) {
      const a = tasks[i]!;
      const b = tasks[j]!;
      if (!a.owns.length || !b.owns.length) continue;
      if (depsMap.get(b.id)?.has(a.id) || depsMap.get(a.id)?.has(b.id)) continue;
      if (pathsOverlap(a.owns, b.owns)) pairs.push([a.id, b.id]);
    }
  }
  return pairs;
}

/** Client-side validation mirroring `apps/daemon/src/orchestration/plan.ts#validatePlan`. */
export function validatePlanDraft(
  plan: WorkPlan,
  allowedAgents: readonly string[],
  lockedTaskIds: ReadonlySet<string> = new Set(),
): string[] {
  const errors: string[] = [];
  if (!Array.isArray(plan.tasks) || plan.tasks.length === 0) {
    errors.push('Plan must contain at least 1 task.');
  } else if (plan.tasks.length > 32) {
    errors.push('Plan can contain at most 32 tasks.');
  }

  const seen = new Set<string>();
  for (let i = 0; i < plan.tasks.length; i += 1) {
    const t = plan.tasks[i]!;
    const label = t.id || `Task #${i + 1}`;
    if (!t.id || t.id.length > 40 || !TASK_ID_RE.test(t.id)) {
      errors.push(`${label}: ID must start with a lowercase letter and use only a-z, 0-9, and hyphens.`);
    } else if (seen.has(t.id)) {
      errors.push(`Duplicate task ID "${t.id}".`);
    }
    if (!t.dependsOn.every((dep) => seen.has(dep))) {
      errors.push(`${label}: Dependencies must reference earlier tasks in the list.`);
    }
    if (t.owns.some((p) => !isValidOwnedPath(p))) {
      errors.push(`${label}: Owned paths must be repo-relative (no leading "/", "..", or ".git").`);
    }
    if (!t.brief.trim()) errors.push(`${label}: Brief is required.`);
    if (!t.reason.trim()) errors.push(`${label}: Rationale is required.`);
    if (!t.acceptance.trim()) errors.push(`${label}: Acceptance criteria is required.`);
    if (!lockedTaskIds.has(t.id) && allowedAgents.length > 0 && !allowedAgents.includes(t.agent)) {
      errors.push(`${label}: Agent "${t.agent}" is not enabled for this run.`);
    }
    if (t.id) seen.add(t.id);
  }

  if (!Array.isArray(plan.checks) || plan.checks.length === 0) {
    errors.push('Provide at least 1 acceptance command.');
  } else if (plan.checks.length > 12) {
    errors.push('Plan can contain at most 12 acceptance commands.');
  } else if (plan.checks.some((c) => !Array.isArray(c) || c.length === 0 || c.some((a) => !a.trim()))) {
    errors.push('Every acceptance command must be non-empty.');
  }

  return errors;
}

/** Creates a new task with a unique lowercase slug and sensible defaults. */
export function createEmptyTask(existing: readonly WorkItem[], defaultAgent: string): WorkItem {
  const taken = new Set(existing.map((t) => t.id));
  let n = existing.length + 1;
  while (taken.has(`task-${n}`)) n += 1;
  return {
    id: `task-${n}`,
    agent: defaultAgent,
    model: '',
    effort: '',
    brief: '',
    reason: 'Added by user in plan review',
    owns: [],
    dependsOn: [],
    acceptance: 'Changes pass acceptance commands',
  };
}

/** Updates a task's ID and cascades the rename to any downstream `dependsOn` entries. */
export function renameTaskId(tasks: readonly WorkItem[], index: number, nextRawId: string): WorkItem[] {
  const prevId = tasks[index]?.id;
  if (prevId === undefined) return [...tasks];
  const nextId = nextRawId.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 40);
  return tasks.map((task, idx) => {
    if (idx === index) return { ...task, id: nextId };
    if (prevId && task.dependsOn.includes(prevId)) {
      return {
        ...task,
        dependsOn: task.dependsOn.map((dep) => (dep === prevId ? nextId : dep)).filter(Boolean),
      };
    }
    return task;
  });
}

/** Moves a task from `fromIndex` to `toIndex` and drops any dependencies that would become invalid forward references. */
export function reorderTasks(tasks: readonly WorkItem[], fromIndex: number, toIndex: number): WorkItem[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= tasks.length ||
    toIndex >= tasks.length
  ) {
    return [...tasks];
  }
  const next = [...tasks];
  const [moved] = next.splice(fromIndex, 1);
  if (!moved) return [...tasks];
  next.splice(toIndex, 0, moved);

  const earlier = new Set<string>();
  return next.map((task) => {
    const validDeps = task.dependsOn.filter((dep) => earlier.has(dep));
    earlier.add(task.id);
    return validDeps.length === task.dependsOn.length ? task : { ...task, dependsOn: validDeps };
  });
}
