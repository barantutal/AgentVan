import {
  defaultChatPermission,
  defaultChatToolProfile,
  type ChatAgent,
  type ChatPermission,
  type ChatPreferences,
  type ChatSummary,
  type ChatToolProfile,
  type SessionDTO,
  type SettingsDTO,
} from '@agentvan/shared';

type Defaults = Pick<SettingsDTO, 'launchSurface' | 'launchAgent' | 'launchModel'>;

export function projectPermissionKey(cwd: string, agent: ChatAgent): string {
  return JSON.stringify([cwd.trim(), agent]);
}

export function isPermissionCompatible(agent: ChatAgent, permission: ChatPermission): boolean {
  if (agent === 'gemini') return permission === 'deny-edits';
  if (agent === 'claude-code' && (permission === 'supervised' || permission === 'full')) return false;
  if (agent !== 'claude-code' && permission === 'plan') return false;
  return true;
}

export function switchedPermission(cwd: string, agent: ChatAgent, override?: ChatPermission) {
  if (!override || !isPermissionCompatible(agent, override)) return;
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
export function chatToolProfile(
  isNew: boolean,
  permission: ChatPermission,
  selected?: ChatToolProfile,
  defaultProfile: ChatToolProfile = 'full',
): ChatToolProfile {
  if (permission === 'deny-edits') return 'files';
  return selected ?? (isNew ? defaultProfile : 'files');
}

export function resolvedNewChatPermission(
  agent: ChatAgent,
  settings?: Pick<SettingsDTO, 'chatDefaults'> | null,
  project?: Pick<ChatPreferences, 'mode'> | null,
  override?: ChatPermission,
): ChatPermission {
  if (agent === 'gemini') return 'deny-edits';
  return override ?? project?.mode ?? defaultChatPermission(agent, settings?.chatDefaults);
}

export function resolvedNewChatToolProfile(
  agent: ChatAgent,
  permission: ChatPermission,
  settings?: Pick<SettingsDTO, 'chatDefaults'> | null,
  project?: Pick<ChatPreferences, 'toolProfile'> | null,
  override?: ChatToolProfile,
): ChatToolProfile {
  const fallback = project?.toolProfile ?? defaultChatToolProfile(agent, permission, settings?.chatDefaults);
  return chatToolProfile(true, permission, override, fallback);
}

export function handoffPermission(
  agent: ChatAgent,
  source: ChatPermission | undefined,
  selected?: ChatPermission,
  antigravityTools?: ChatToolProfile,
): ChatPermission {
  if (agent === 'gemini') return 'deny-edits';
  if (selected && isPermissionCompatible(agent, selected)) return selected;
  if (source === 'deny-edits') return 'deny-edits';
  if (agent === 'claude-code') return 'ask';
  if (agent === 'antigravity') {
    return chatToolProfile(true, source ?? 'ask', antigravityTools) === 'files' ? 'ask' : 'supervised';
  }
  return 'supervised';
}

export function antigravityHandoff(
  source: ChatPermission | undefined,
  selected?: ChatToolProfile,
  selectedPermission?: ChatPermission,
) {
  const permission = handoffPermission('antigravity', source, selectedPermission, selected);
  const antigravityProfile = chatToolProfile(true, permission, selected);
  return { antigravityProfile, permission };
}

/** Chat-owned native sessions return to their writer. A CLI session gets a reviewable draft. */
export function sessionChatPane(session: SessionDTO | null, chats: Record<string, ChatSummary>) {
  const linked = session && (chats[session.id] ?? Object.values(chats).find(c => c.sessionId === session.id));
  if (linked) return { kind: 'chat' as const, id: linked.id };
  return { kind: 'chat' as const, id: '', sourceId: session?.cwd ? session.id : undefined };
}
