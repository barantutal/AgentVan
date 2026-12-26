import { useState } from 'react';
import { compactDismissalHolds, type ChatSummary, type ContextWeight, type PhoneChatPage, type SessionDTO } from '@agentvan/shared';

export function useChatPins() {
  const key = 'agentvan.chatPins';
  const [pins, setPins] = useState<Set<string>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? '[]');
      if (Array.isArray(saved)) return new Set(saved.filter(id => typeof id === 'string'));
    } catch { /* This device may block local storage. */ }
    return new Set();
  });
  function toggle(id: string) {
    const next = new Set(pins);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPins(next);
    try { localStorage.setItem(key, JSON.stringify([...next])); } catch { /* Session only. */ }
  }
  return { pins, toggle };
}

export const CHAT_COLLAPSED_FOLDERS_KEY = 'agentvan.chatCollapsedFolders';

export function loadCollapsedChatFolders(
  storage: Pick<Storage, 'getItem'> | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined,
): Set<string> {
  try {
    const saved = JSON.parse(storage?.getItem(CHAT_COLLAPSED_FOLDERS_KEY) ?? '[]');
    if (Array.isArray(saved)) return new Set(saved.filter((id): id is string => typeof id === 'string'));
  } catch { /* This device may block local storage. */ }
  return new Set();
}

export function toggleCollapsedChatFolder(
  collapsed: ReadonlySet<string>,
  key: string,
  storage: Pick<Storage, 'setItem'> | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined,
): Set<string> {
  const next = new Set(collapsed);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  try {
    storage?.setItem(CHAT_COLLAPSED_FOLDERS_KEY, JSON.stringify([...next]));
  } catch { /* Session only. */ }
  return next;
}

export function useCollapsedChatFolders() {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => loadCollapsedChatFolders());
  function toggle(key: string) {
    setCollapsed(prev => toggleCollapsedChatFolder(prev, key));
  }
  return { collapsed, toggle };
}

/** Chats shown initially in a folder group, and how many "show more" adds. */
export const CHAT_GROUP_PAGE = 5;
export const CHAT_GROUP_MORE = 20;

export function chatGroupPage<T>(items: readonly T[], limit = CHAT_GROUP_PAGE) {
  const safeLimit = Math.max(0, limit);
  const visible = items.slice(0, safeLimit);
  const hidden = Math.max(0, items.length - visible.length);
  const nextCount = Math.min(hidden, CHAT_GROUP_MORE);
  return {
    visible,
    hidden,
    nextLimit: safeLimit + CHAT_GROUP_MORE,
    moreLabel:
      hidden > 0
        ? `Show ${nextCount} more ${nextCount === 1 ? 'chat' : 'chats'}${hidden > CHAT_GROUP_MORE ? ` (${hidden} hidden)` : ''}`
        : null,
  };
}

export function matchesChat(query: string, ...fields: string[]) {
  if (!query.trim()) return true;
  const fold = (value: string) => value.normalize('NFC').toLowerCase().replaceAll('i\u0307', 'i');
  const haystack = fold(fields.join(' '));
  return fold(query).trim().split(/\s+/).every(word => haystack.includes(word));
}

export function quoteText(draft: string, source: string, limit: number) {
  const quote = source.trim().split('\n').map(line => '> ' + line).join('\n');
  const result = (draft ? draft + '\n\n' : '') + quote + '\n\n';
  return result.length <= limit ? result : undefined;
}

export function selectionOrMessage(container: Element, message: string) {
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed && container.contains(selection.anchorNode) && container.contains(selection.focusNode))
    return selection.toString().trim() || message;
  return message;
}

export function fileMention(text: string, caret: number) {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  if (match) return { start: caret - match[1]!.length - 1, end: caret, query: match[1]! };
}

export function pathReference(path: string) {
  return '@' + (/[\s"\\]/.test(path) ? JSON.stringify(path) : path) + ' ';
}

// Read drag metadata synchronously. Chromium also puts directories in the FileList,
// but attempting to read their bytes as attachments fails with NotFoundError.
export function chatDrop(drop: DataTransfer, text: string, pathForFile?: (file: File) => string) {
  const items = Array.from(drop.items).filter(item => item.kind === 'file');
  const files: File[] = [];
  for (const [index, file] of Array.from(drop.files).entries()) {
    if (!items[index]?.webkitGetAsEntry?.()?.isDirectory) {
      files.push(file);
      continue;
    }
    const path = pathForFile?.(file);
    if (!path) throw new Error('Could not get the folder path. Paste its path into the message or drop individual files.');
    if (text && !/\s$/.test(text)) text += ' ';
    text += pathReference(path);
    if (text.length > 64000) throw new Error('Shorten the message before adding folder paths.');
  }
  return { text, files };
}

export function slashMention(text: string, caret: number) {
  const match = /^\/([^\s/]*)$/.exec(text.slice(0, caret));
  if (match) return { start: 0, end: caret, query: match[1]! };
}

// Prepending history must not move the identity of a reply or its expanded activity.
export function messageKeys(messages: PhoneChatPage['messages']) {
  let turn = 'initial', offset = 0;
  return messages.map(message => {
    if (message.turnKey) {
      turn = message.turnKey;
      offset = 0;
    }
    return turn + ':' + offset++;
  });
}

export function mergeChatPage(previous: PhoneChatPage | undefined, next: PhoneChatPage): PhoneChatPage {
  const first = next.messages[0]?.turnKey;
  if (!previous || !first) return next;
  const index = previous.messages.findIndex(m => m.turnKey === first);
  if (index <= 0) return next;
  return { ...next, before: previous.before, messages: [...previous.messages.slice(0, index), ...next.messages] };
}

/**
 * Decides which context banner (if any) to show for an active chat, matching TerminalPane's
 * heavy-context / cache-expiry / compact rules while using live chat status instead of terminal state.
 */
export function chatContextBanner(params: {
  chat: Pick<ChatSummary, 'agent' | 'status' | 'archived' | 'sessionId'> | undefined;
  session: Pick<SessionDTO, 'id' | 'contextTokens' | 'lastActivityAt' | 'lastModelCallAt'> | undefined;
  weight: ContextWeight | null;
  acknowledgedAt: string | undefined;
  compactDismissedAt: number | undefined;
  stamp: string;
}): 'notice' | 'compact' | null {
  const { chat, session, weight, acknowledgedAt, compactDismissedAt, stamp } = params;
  if (!chat || !session || !weight) return null;
  if (chat.agent !== 'claude-code' || chat.archived) return null;
  if (chat.status === 'working' || chat.status === 'approval' || chat.status === 'stopping') return null;
  if (chat.status === 'error' && !chat.sessionId) return null;
  if (weight.level === 'warn' && acknowledgedAt !== stamp) return 'notice';
  if (weight.compact === 'closing' && acknowledgedAt !== stamp) return 'compact';
  if (weight.compact === 'now' && !compactDismissalHolds(compactDismissedAt, weight.tokens)) return 'compact';
  return null;
}
