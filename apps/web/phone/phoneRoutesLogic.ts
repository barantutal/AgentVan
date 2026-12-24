import type { PhoneApproval, PhoneChat, PhoneSession } from '@agentvan/shared';

export type PhoneRouteTone = 'approval' | 'working' | 'done' | 'error' | 'idle';

export interface PhoneRouteItem {
  id: string;
  kind: 'approval' | 'chat' | 'session';
  targetId: string;
  title: string;
  subtitle: string;
  tone: PhoneRouteTone;
  statusLabel: string;
  stationMark: string;
  pending: boolean;
}

const STATION_MARK: Record<PhoneRouteTone, string> = {
  approval: 'Ⅱ',
  working: '›',
  done: '✓',
  error: '!',
  idle: '·',
};

const AGENT_NAMES: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity',
};

function chatTone(chat: PhoneChat): { tone: PhoneRouteTone; label: string; pending: boolean } {
  if (chat.action === 'decide') {
    return {
      tone: 'approval',
      label: chat.question ? 'Asking a question' : 'Awaiting approval',
      pending: true,
    };
  }
  switch (chat.status) {
    case 'approval':
      return { tone: 'approval', label: 'Awaiting approval', pending: true };
    case 'working':
    case 'stopping':
      return { tone: 'working', label: chat.status === 'stopping' ? 'Stopping' : 'Working', pending: false };
    case 'error':
      return { tone: 'error', label: 'Error', pending: false };
    case 'ready':
      return { tone: 'done', label: 'Done', pending: false };
    case 'stopped':
      return { tone: 'idle', label: 'Stopped', pending: false };
  }
}

function sessionTone(session: PhoneSession, hasApproval: boolean): { tone: PhoneRouteTone; label: string; pending: boolean } {
  if (hasApproval || session.status === 'needs_permission') {
    return { tone: 'approval', label: 'Awaiting approval', pending: true };
  }
  switch (session.status) {
    case 'starting':
    case 'working':
      return { tone: 'working', label: 'Working', pending: false };
    case 'error':
      return { tone: 'error', label: 'Error', pending: false };
    case 'waiting':
      return { tone: 'done', label: 'Done', pending: false };
    default:
      return { tone: 'idle', label: 'Stopped', pending: false };
  }
}

export function buildPhoneRoutes(
  approvals: readonly PhoneApproval[],
  chats: readonly PhoneChat[],
  sessions: readonly PhoneSession[],
  agentNames: Readonly<Record<string, string>> = AGENT_NAMES,
): PhoneRouteItem[] {
  const items: PhoneRouteItem[] = [];
  const approvalSessionIds = new Set<string>();

  for (const approval of approvals) {
    const session = sessions.find((s) => s.id === approval.sessionId);
    if (!session) continue;
    approvalSessionIds.add(session.id);
    items.push({
      id: `approval:${approval.id}`,
      kind: 'approval',
      targetId: approval.id,
      title: session.title || session.project,
      subtitle: `${agentNames[session.agent] ?? session.agent} · ${approval.tool} · ${session.project}`,
      tone: 'approval',
      statusLabel: approval.questions ? 'Asking a question' : 'Awaiting approval',
      stationMark: STATION_MARK.approval,
      pending: true,
    });
  }

  for (const chat of chats) {
    if (chat.archived && chat.action !== 'decide') continue;
    const { tone, label, pending } = chatTone(chat);
    if (!pending && tone !== 'working' && tone !== 'error') continue;
    items.push({
      id: `chat:${chat.id}`,
      kind: 'chat',
      targetId: chat.id,
      title: chat.title || chat.project,
      subtitle: `${agentNames[chat.agent] ?? chat.agent} · ${chat.project}`,
      tone,
      statusLabel: label,
      stationMark: STATION_MARK[tone],
      pending,
    });
  }

  for (const session of sessions) {
    if (approvalSessionIds.has(session.id)) continue;
    const { tone, label, pending } = sessionTone(session, false);
    if (!pending && tone !== 'working' && tone !== 'error') continue;
    items.push({
      id: `session:${session.id}`,
      kind: 'session',
      targetId: session.id,
      title: session.title || session.project,
      subtitle: `${agentNames[session.agent] ?? session.agent} · ${session.project}`,
      tone,
      statusLabel: label,
      stationMark: STATION_MARK[tone],
      pending,
    });
  }

  const rank: Record<PhoneRouteTone, number> = { approval: 0, working: 1, error: 2, done: 3, idle: 4 };
  items.sort((a, b) => rank[a.tone] - rank[b.tone]);
  return items.slice(0, 6);
}
