import type { ChatAgent, ChatPermission, ChatSummary, ChatToolProfile, SessionDTO, SettingsDTO } from '@agentvan/shared';

type Defaults = Pick<SettingsDTO, 'launchSurface' | 'launchAgent' | 'launchModel'>;

export function projectPermissionKey(cwd: string, agent: ChatAgent): string {
  return JSON.stringify([cwd.trim(), agent]);
}

export function switchedPermission(cwd: string, agent: ChatAgent, override?: ChatPermission) {
  if (!override) return;
  if (agent === 'gemini') return override === 'deny-edits' ? { key: projectPermissionKey(cwd, agent), value: override } : undefined;
  if (agent === 'claude-code' && (override === 'supervised' || override === 'full')) return;
  if (agent !== 'claude-code' && override === 'plan') return;
  return { key: projectPermissionKey(cwd, agent), value: override };
}

export function needsNewChat(chat?: Pick<ChatSummary, 'status' | 'sessionId'> | null) {
  return !!chat && !chat.sessionId && (chat.status === 'error' || chat.status === 'stopped');
}

/** Only generic new sessions follow the default. Never substitute another provider. */
export function newChatAgent(settings?: Defaults | null, available?: readonly ChatAgent[]): ChatAgent | undefined {
  if (settings?.launchSurface !== 'chat') return;
  const agent = settings.launchAgent;
  if (available?.includes(agent)) return agent;
}

/** The explicit Chat action remains available with a terminal default. */
export function chatDefaults(settings?: Defaults | null, available?: readonly ChatAgent[]) {
  const preferred = settings?.launchAgent;
  const agent = preferred && available?.includes(preferred)
    ? preferred : available?.[0] ?? 'claude-code';
  return { agent, model: agent === 'claude-code' ? settings?.launchModel ?? '' : '' };
}

// A missing profile on an existing chat represents Claude Files or Codex Local.
export function chatToolProfile(isNew: boolean, permission: ChatPermission, selected?: ChatToolProfile): ChatToolProfile {
  if (permission === 'deny-edits') return 'files';
  return selected ?? (isNew ? 'full' : 'files');
}

export function antigravityHandoff(source: ChatPermission | undefined, selected?: ChatToolProfile) {
  const antigravityProfile = chatToolProfile(true, source ?? 'ask', selected);
  const permission: ChatPermission = source === 'deny-edits' ? 'deny-edits'
    : antigravityProfile === 'files' ? 'ask' : 'supervised';
  return { antigravityProfile, permission };
}

/** Chat-owned native sessions return to their writer. A CLI session gets a reviewable draft. */
export function sessionChatPane(session: SessionDTO | null, chats: Record<string, ChatSummary>) {
  const linked = session && (chats[session.id] ?? Object.values(chats).find(c => c.sessionId === session.id));
  if (linked) return { kind: 'chat' as const, id: linked.id };
  return { kind: 'chat' as const, id: '', sourceId: session?.cwd ? session.id : undefined };
}
