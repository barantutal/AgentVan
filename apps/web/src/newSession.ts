import type { ChatAgent, ChatPermission, ChatSummary, ChatToolProfile, SessionDTO, SettingsDTO } from '@agentvan/shared';

type Defaults = Pick<SettingsDTO, 'launchSurface' | 'launchAgent' | 'launchModel'>;

/** Only generic new sessions follow the default. Never substitute another provider. */
export function newChatAgent(settings?: Defaults | null, available?: readonly ChatAgent[]): ChatAgent | undefined {
  if (settings?.launchSurface !== 'chat') return;
  const agent = settings.launchAgent;
  if (agent !== 'gemini' && agent !== 'antigravity' && available?.includes(agent)) return agent;
}

/** The explicit Chat action remains available with a terminal default. */
export function chatDefaults(settings?: Defaults | null, available?: readonly ChatAgent[]) {
  const preferred = settings?.launchAgent;
  const agent = preferred && preferred !== 'gemini' && preferred !== 'antigravity' && available?.includes(preferred)
    ? preferred : available?.[0] ?? 'claude-code';
  return { agent, model: agent === 'claude-code' ? settings?.launchModel ?? '' : '' };
}

// A missing profile on an existing Claude chat represents Files. Never upgrade it implicitly.
export function chatToolProfile(agent: ChatAgent, isNew: boolean, permission: ChatPermission, selected?: ChatToolProfile): ChatToolProfile {
  if (permission === 'deny-edits') return 'files';
  return selected ?? (isNew && agent === 'claude-code' ? 'full' : 'files');
}

/** Chat-owned native sessions return to their writer. A CLI session gets a reviewable draft. */
export function sessionChatPane(session: SessionDTO | null, chats: Record<string, ChatSummary>) {
  const linked = session && (chats[session.id] ?? Object.values(chats).find(c => c.sessionId === session.id));
  if (linked) return { kind: 'chat' as const, id: linked.id };
  return { kind: 'chat' as const, id: '', sourceId: session?.cwd ? session.id : undefined };
}
