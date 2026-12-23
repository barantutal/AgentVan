import type { ChatSubagent, ChatTurn } from '@agentvan/shared';

/**
 * Collects subagents across turns in chronological order, deduplicating by ID
 * while keeping the most recent state for each subagent.
 */
export function collectChatSubagents(turns: readonly ChatTurn[]): ChatSubagent[] {
  const byId = new Map<string, ChatSubagent>();
  for (const turn of turns) {
    if (!turn.subagents?.length) continue;
    for (const sub of turn.subagents) {
      byId.set(sub.id, sub);
    }
  }
  return [...byId.values()];
}

/** Formats elapsed duration like "42s", "8m 31s", or "1h 05m". */
export function formatSubagentDuration(startedAt: string, endedAt?: string, now = Date.now()): string {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return '';
  const end = endedAt ? Date.parse(endedAt) : now;
  const seconds = Math.max(0, Math.floor(((Number.isFinite(end) ? end : now) - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  if (minutes < 60) return `${minutes}m ${String(remSeconds).padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h ${String(remMinutes).padStart(2, '0')}m`;
}

/** Formats token counts like "263.0k tokens", "1.2M tokens", or "850 tokens". */
export function formatSubagentTokens(tokens?: number): string {
  if (tokens == null || !Number.isFinite(tokens) || tokens <= 0) return '';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M tokens`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k tokens`;
  return `${Math.round(tokens)} tokens`;
}

/**
 * Returns only subagents that belong in the bottom switcher bar:
 * currently running tasks, plus the currently viewed subagent if it just finished
 * while the user is inspecting it.
 */
export function visibleBarSubagents(subagents: readonly ChatSubagent[], selectedId: string | null): ChatSubagent[] {
  return subagents.filter(s => s.status === 'running' || (selectedId !== null && (s.id === selectedId || s.childId === selectedId)));
}

export function subagentSummaryLabel(subagents: readonly ChatSubagent[]): string {
  const running = subagents.filter(s => s.status === 'running').length;
  if (running > 0) {
    return `${running} background ${running === 1 ? 'task' : 'tasks'}`;
  }
  return subagents.length === 1 ? 'Viewing finished subagent' : `${subagents.length} subagents`;
}
