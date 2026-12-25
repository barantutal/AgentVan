import type { ChatSlashCommand, UsageWindow } from '@agentvan/shared';
import { usageWindow } from '../adapters/usage.ts';

const safeName = /^[\w][\w.:-]{0,127}$/;
const clip = (raw: unknown) => typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 240) : undefined;

// Keep paths inside the daemon. Resolve a selection against a fresh listing in the
// same process that starts the turn, even if the browser still has an older menu.
export function codexSkills(result: any, cwd: string) {
  const rows = Array.isArray(result?.data) ? result.data.find((row: any) => row?.cwd === cwd)?.skills : undefined;
  const skills = new Map<string, { path: string; description?: string }>();
  if (Array.isArray(rows)) for (const row of rows) {
    if (row?.enabled !== true || typeof row.name !== 'string' || !safeName.test(row.name) ||
        typeof row.path !== 'string' || !row.path || skills.has(row.name)) continue;
    skills.set(row.name, { path: row.path,
      description: clip(row.interface?.shortDescription) || clip(row.shortDescription) || clip(row.description) });
    if (skills.size >= 256) break;
  }
  return skills;
}

// Claude's initialize catalog mixes skills with terminal and account operations.
// Expose reviewed bundled skills and user-invocable custom commands in Full only.
const bundled = new Set(['code-review', 'simplify', 'verify', 'debug', 'claude-api', 'run', 'security-review']);
export function claudeCommands(raw: unknown, full: boolean): ChatSlashCommand[] {
  const list: ChatSlashCommand[] = [];
  if (!Array.isArray(raw)) return list;
  for (const cmd of raw) {
    if (typeof cmd?.name !== 'string' || !safeName.test(cmd.name) || cmd.name.startsWith('_')) continue;
    const builtin = cmd.builtin === true;
    const native = cmd.name === 'compact' || cmd.name === 'goal';
    if (native && !builtin) continue;
    if (!native && (builtin ? !bundled.has(cmd.name) : !full || cmd.builtin !== false)) continue;
    list.push({ name: native ? cmd.name : 'skill:' + cmd.name,
      description: clip(cmd.menuDescription) || clip(cmd.description), hint: clip(cmd.argumentHint)?.slice(0, 60) });
    if (list.length >= 256) break;
  }
  return list;
}

export function providerLimits(agent: 'codex' | 'claude-code', data: any): UsageWindow[] {
  if (agent === 'codex') return [data?.rateLimits?.primary, data?.rateLimits?.secondary]
    .flatMap(w => usageWindow(w?.windowDurationMins, w?.usedPercent, w?.resetsAt));
  const seconds = (raw: unknown) => typeof raw === 'string' ? Math.floor(Date.parse(raw) / 1000) : raw;
  const limits = data?.rate_limits;
  const account = (['five_hour', 'seven_day'] as const).flatMap(key =>
    usageWindow(key === 'five_hour' ? 300 : 10080, limits?.[key]?.utilization, seconds(limits?.[key]?.resets_at)));
  // Weekly limits scoped to one model (e.g. Fable) arrive in a separate list. Keep the model name only.
  const scoped = (Array.isArray(limits?.limits) ? limits.limits.slice(0, 32) : []).flatMap((row: any) => {
    const label = clip(row?.scope?.model?.display_name)?.slice(0, 40);
    if (row?.kind !== 'weekly_scoped' || !label) return [];
    return usageWindow(10080, row.percent, seconds(row.resets_at)).map(w => ({ ...w, label }));
  });
  return [...account, ...scoped.slice(0, 8)];
}
