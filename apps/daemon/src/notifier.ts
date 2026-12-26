import { execFile } from 'node:child_process';
import { type ChatRequest, type ChatSummary, type AgentVanNotification, type AgentEvent, needsAttention, type NotificationKind } from '@agentvan/shared';
import type { Settings } from './settings.ts';
import type { StatusState } from './status.ts';
import { type SessionRow, type Store, toSessionDTO } from './store.ts';

// Desktop notifications when a session needs the user: a permission request, a question,
// a finished turn or an error. The daemon decides once; connected panels show the
// notification (and skip it if the user is looking at that session). If no panel can
// show it (none open, or notification permission not granted), the daemon shows a
// native macOS notification itself.

const MAX_BODY_LINE = 180;

export interface Decision {
  kind: NotificationKind;
  /** What the user is asked or what was done; the session title is shown above it */
  detail?: string;
  repeat: boolean;
}

function kindOf(state: StatusState): NotificationKind {
  if (state.status === 'needs_permission') return state.attention?.reason === 'question' ? 'question' : 'permission';
  if (state.status === 'error') return 'error';
  return 'done';
}

/**
 * Whether an event that moved a session from `prev` to `next` deserves a notification.
 * Only entering an attention state counts, plus the agent's idle reminder (60 seconds
 * after the turn ends) while the session is still unanswered.
 */
export function decide(prev: StatusState, next: StatusState, event: AgentEvent): Decision | null {
  if (!needsAttention(next)) return null;
  const kind = kindOf(next);

  if (event.kind === 'attention.needed' && event.reason === 'idle') {
    return { kind, detail: next.attention?.message ?? next.attention?.tool, repeat: true };
  }

  const entered =
    !needsAttention(prev) ||
    prev.status !== next.status ||
    // A new permission request right after another one (parallel tool calls).
    (next.attention !== null && next.attention.since !== prev.attention?.since);
  if (!entered) return null;

  let detail: string | undefined;
  if (kind === 'permission' || kind === 'question') detail = next.attention?.message ?? next.attention?.tool;
  else if (kind === 'done' && event.kind === 'turn.ended') detail = event.lastMessage;
  else if (kind === 'error' && event.kind === 'turn.failed') detail = event.error;
  return { kind, detail, repeat: false };
}

/** A single readable line: markdown markers and line breaks removed, clipped. */
export function oneLine(text: string, max = MAX_BODY_LINE): string {
  const line = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[`*#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const LABEL: Record<NotificationKind, string> = {
  permission: 'Needs permission',
  question: 'Asking a question',
  done: 'Done',
  error: 'Error',
};

export function buildNotification(row: SessionRow, decision: Decision, externalHost?: string | null): AgentVanNotification {
  const session = toSessionDTO(row, externalHost);
  const project = session.cwd?.split('/').filter(Boolean).pop() ?? 'AgentVan';
  const sourceTag = row.origin === 'external' ? ` (${externalHost || 'External'})` : '';
  const tool = decision.kind === 'permission' ? row.attention?.tool : undefined;
  const title = `${project}${sourceTag} · ${LABEL[decision.kind]}${tool ? `: ${tool}` : ''}`;
  const sessionTitle = session.title ?? session.firstPrompt ?? 'New session';
  const lines = [oneLine(sessionTitle, 80)];
  // For a permission request the tool name is already in the title.
  if (decision.detail && decision.detail !== tool) lines.push(oneLine(decision.detail));
  return {
    sessionId: row.id,
    terminalId: row.terminalId,
    kind: decision.kind,
    title,
    body: lines.filter(Boolean).join('\n'),
    repeat: decision.repeat,
  };
}

export type NativeNotify = (n: AgentVanNotification) => void;

/** Native desktop notification (macOS osascript, Linux notify-send); arguments are passed as argv. */
export const osascriptNotify: NativeNotify = (n) => {
  if (process.platform === 'darwin') {
    const [subtitle = '', ...rest] = n.body.split('\n');
    const script = [
      'on run argv',
      'display notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv) sound name "Glass"',
      'end run',
    ];
    execFile('osascript', [...script.flatMap((line) => ['-e', line]), n.title, subtitle, rest.join(' ')], { timeout: 5000 }, () => {
      // A notification that couldn't be shown is not worth failing over.
    });
    return;
  }
  if (process.platform === 'linux') {
    execFile('notify-send', ['--app-name=AgentVan', n.title, n.body], { timeout: 5000 }, () => {
      // notify-send may not be installed on headless Linux.
    });
  }
};

export class Notifier {
  /** Connected panels and whether each can show notifications itself */
  private readonly panels = new Map<object, boolean>();

  constructor(
    private readonly store: Store,
    private readonly settings: Settings,
    private readonly native: NativeNotify = osascriptNotify,
  ) {}

  panelConnected(key: object): void {
    this.panels.set(key, false);
  }

  panelCapability(key: object, canNotify: boolean): void {
    if (this.panels.has(key)) this.panels.set(key, canNotify);
  }

  panelClosed(key: object): void {
    this.panels.delete(key);
  }

  chatRequest(chat: ChatSummary, request: ChatRequest): void {
    if (!this.settings.get().notifyAttention) return;
    const kind = request.tool === 'AskUserQuestion' ? 'question' : 'permission';
    const project = chat.cwd.split('/').filter(Boolean).pop() ?? 'AgentVan';
    const agent = chat.agent === 'codex' ? 'Codex' : chat.agent === 'antigravity' ? 'Antigravity' : chat.agent === 'gemini' ? 'Gemini' : 'Claude Code';
    // Keep patch contents and answers out of OS notification previews.
    const notification: AgentVanNotification = {
      chatId: chat.id, sessionId: chat.sessionId ?? chat.id, terminalId: null, kind, repeat: false,
      title: agent + ' · ' + LABEL[kind], body: oneLine(project + ' · ' + chat.title, 100),
    };
    this.store.emit('change', { type: 'notify', notification });
    if (![...this.panels.values()].some(Boolean)) this.native(notification);
  }

  /** Called by the session service after each live event has been applied. */
  sessionEvent(prev: StatusState, row: SessionRow, event: AgentEvent): void {
    const prefs = this.settings.get();
    if (row.origin === 'external') {
      if (!prefs.monitorExternalSessions || !prefs.notifyExternal) return;
      if (this.store.ownsChat(row.id)) return;
    }
    const decision = decide(prev, { status: row.status, unread: row.unread, attention: row.attention }, event);
    if (!decision) return;
    if (decision.kind === 'done' ? !prefs.notifyDone : !prefs.notifyAttention) return;

    const notification = buildNotification(row, decision, this.store.getExternalHost(row.id));
    this.store.emit('change', { type: 'notify', notification });
    // Panels replace a repeat in place; a native notification would pop up again, so repeats stay quiet here.
    if (!decision.repeat && ![...this.panels.values()].some(Boolean)) this.native(notification);
  }
}
