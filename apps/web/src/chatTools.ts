import { useState } from 'react';
import type { PhoneChatPage } from '@agentvan/shared';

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
