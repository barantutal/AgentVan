import { EFFORT_CHOICES, type ChatSummary, type MemoryProjectDTO, type SessionDTO } from '@agentvan/shared';

export const IS_MAC = typeof navigator !== 'undefined' && /Mac/.test(navigator.userAgent);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function relativeTime(iso: string | null, now = Date.now()): string {
  if (!iso) return '';
  const diff = now - Date.parse(iso);
  if (!Number.isFinite(diff)) return '';
  if (diff < MINUTE) return 'now';
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)}m`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h`;
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)}d`;
  return new Date(iso).toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
}

export function clockTime(iso: string | null): string {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
}

export function formatCost(usd: number | null): string {
  if (usd === null) return '';
  if (usd < 0.01) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}

/** Best reported cost for a chat: prefers transcript cost-state if present, else cumulative per-turn chat cost. */
export function chatCostUsd(
  chat: Pick<ChatSummary, 'costUsd'> | undefined,
  session: Pick<SessionDTO, 'costUsd'> | undefined,
): number | null {
  if (session?.costUsd != null) return session.costUsd;
  if (chat?.costUsd != null) return chat.costUsd;
  return null;
}

export function formatTokens(tokens: number | null): string {
  if (tokens === null) return '';
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`;
  return String(tokens);
}

/** Context size of a session; `≈` marks an estimate (e.g. right after a compaction). */
export function formatContext(session: Pick<SessionDTO, 'contextTokens' | 'contextEstimated'>): string {
  const tokens = formatTokens(session.contextTokens);
  return tokens && session.contextEstimated ? `≈ ${tokens}` : tokens;
}

/** "High effort", "Extra high effort"; values unknown to the picker are shown as they are. */
export function effortText(effort: string | null): string {
  if (!effort) return '';
  const label = EFFORT_CHOICES.find((e) => e.value === effort)?.label ?? effort.charAt(0).toUpperCase() + effort.slice(1);
  return `${label} effort`;
}

const baseName = (p: string) => p.split('/').filter(Boolean).pop() ?? p;
const parentName = (p: string) => p.split('/').filter(Boolean).slice(-2, -1)[0] ?? '';

/**
 * Gives directory paths a short project name. If two directories share a name
 * (e.g. `src` in two separate repos), the parent directory is prepended.
 */
export function projectLabels(paths: Iterable<string>): Map<string, string> {
  const byName = new Map<string, string[]>();
  for (const p of new Set(paths)) {
    const name = baseName(p);
    byName.set(name, [...(byName.get(name) ?? []), p]);
  }
  const labels = new Map<string, string>();
  for (const [name, group] of byName) {
    for (const p of group) labels.set(p, group.length > 1 && parentName(p) ? `${parentName(p)}/${name}` : name);
  }
  return labels;
}

/** Short name of a memory project: the working directory's name if known, otherwise the agent's directory name */
export function memoryProjectLabel(project: Pick<MemoryProjectDTO, 'dir' | 'path'>): string {
  if (project.path) return baseName(project.path);
  return project.dir.split('-').filter(Boolean).pop() ?? project.dir;
}

export function sessionTitle(s: SessionDTO): string {
  return s.title ?? s.firstPrompt ?? 'New session';
}

export function statusLabel(s: Pick<SessionDTO, 'status' | 'unread' | 'attention'>): string {
  switch (s.status) {
    case 'starting':
      return 'Starting';
    case 'working':
      return 'Working';
    case 'needs_permission':
      if (s.attention?.reason === 'question') return 'Asking a question';
      return s.attention?.tool ? `Needs permission: ${s.attention.tool}` : 'Needs permission';
    case 'waiting':
      return s.unread ? 'Done, waiting for you' : 'Waiting';
    case 'error':
      return 'Error';
    case 'ended':
      return 'Ended';
    case 'unknown':
      return 'Status unknown';
  }
}

export type Tone = 'working' | 'attention' | 'done' | 'error' | 'idle' | 'off';

export function statusTone(s: Pick<SessionDTO, 'status' | 'unread'>): Tone {
  switch (s.status) {
    case 'working':
    case 'starting':
      return 'working';
    case 'needs_permission':
      return 'attention';
    case 'waiting':
      return s.unread ? 'done' : 'idle';
    case 'error':
      return 'error';
    case 'ended':
      return 'off';
    case 'unknown':
      return 'idle';
  }
}

export const MODEL_LABELS: Record<string, string> = {
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
};

export function shortModel(model: string | null): string {
  if (!model) return '';
  return model.replace(/^claude-/, '').replace(/-(\d+)-(\d+)$/, ' $1.$2');
}
