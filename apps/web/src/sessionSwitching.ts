import { isActiveTab, needsAttention, type SessionDTO, type TerminalDTO } from '@agentvan/shared';

export type SwitchMode = 'tabs' | 'recent' | 'waiting';

/** Keep visit order independent of tab order, omitting closed tabs and plain shells. */
export function updateRecent(previous: string[], agents: TerminalDTO[], activeId?: string): string[] {
  const open = new Set(agents.map((t) => t.id));
  const recent = previous.filter((id) => id !== activeId && open.has(id));
  if (activeId && open.has(activeId)) recent.unshift(activeId);
  return recent;
}

// The tab strip, grid and initial selection must agree, including after a restart.
export function activeAgentTabs(agents: TerminalDTO[], sessions: Record<string, SessionDTO>,
  hidden: ReadonlySet<string>, minutes: number, now: number) {
  return agents.filter(terminal => {
    const session = terminal.currentSessionId ? sessions[terminal.currentSessionId] ?? null : null;
    // A hidden tab only returns while work is in progress.
    return isActiveTab(session, hidden.has(terminal.id) ? 0 : minutes, now, terminal.createdAt);
  });
}

export function waitingSessions(agents: TerminalDTO[], sessions: Record<string, SessionDTO>) {
  return agents.filter((t) => {
    const session = t.currentSessionId && sessions[t.currentSessionId];
    return session && needsAttention(session);
  });
}

/** Start at the current position in the full order even if the current session just left the queue. */
export function stepSession(order: TerminalDTO[], from: string | undefined, direction: 1 | -1, candidates = order) {
  const allowed = new Set(candidates.map((t) => t.id));
  const index = order.findIndex((t) => t.id === from);
  const start = index < 0 && direction === -1 ? 0 : index;
  for (let offset = 1; offset <= order.length; offset++) {
    const item = order[(start + offset * direction + order.length) % order.length];
    if (item && allowed.has(item.id)) return item;
  }
  return undefined;
}

export function switchShortcut(event: KeyboardEvent, desktop: boolean) {
  if (event.defaultPrevented || event.isComposing || event.altKey) return;
  if (event.metaKey && !event.ctrlKey) {
    if (!event.shiftKey && event.key.toLowerCase() === 'e') return 'recent';
    if (event.shiftKey && event.key.toLowerCase() === 'j') return 'waiting';
  }
  if (!event.ctrlKey || event.metaKey) return;
  if (desktop && event.key === 'Tab') return event.shiftKey ? 'previous' : 'next';
  if (!event.shiftKey) return;
  switch (event.key) {
    case 'ArrowLeft': return 'previous';
    case 'ArrowRight': return 'next';
    case 'ArrowDown': return 'waiting';
    case ' ': return 'recent';
  }
}
