import type { PhoneChat, PhoneState } from '@agentvan/shared';

type Feedback = 'selection' | 'success' | 'error';
type HapticHandler = { postMessage(event: Feedback): void };

// The iOS shell advertises support by installing this handler, including in Demo.
export function iosFeedback(host: Window & { webkit?: { messageHandlers?: { agentvanHaptic?: HapticHandler } } }) {
  const handler = host.webkit?.messageHandlers?.agentvanHaptic;
  if (!handler) return;
  return (event: Feedback) => {
    try {
      handler.postMessage(event);
    } catch {
      // A detached web view must never turn a completed action into a failed one.
    }
  };
}

export const native = typeof window !== 'undefined' && navigator.userAgent.includes('AgentVanMobile/1');
export const feedback = native ? iosFeedback(window) : undefined;
export const isIOS = !!feedback;

// Undefined marks the first render, null an already displayed empty transcript.
export function isAppendedMessage(keys: string[], previousTail: string | null | undefined, index: number) {
  if (previousTail === undefined || index < 0 || index >= keys.length) return false;
  if (previousTail === null) return true;
  const anchor = keys.lastIndexOf(previousTail);
  return anchor >= 0 && index > anchor;
}

// Native readers poll independently. Keep the latest event across unchanged snapshots.
export function foregroundAlerts() {
  let previous: Map<string, string> | undefined;
  let latest: { kind: string; sequence: number } | undefined;
  return (state?: Pick<PhoneState, 'chats' | 'approvals'>) => {
    if (!state) {
      previous = undefined;
      latest = undefined;
      return;
    }
    const next = new Map<string, string>();
    let decision: string | undefined, outcome: string | undefined;
    for (const request of state.approvals) {
      const key = 'request/' + request.id;
      next.set(key, 'pending');
      if (!previous?.has(key)) decision = request.questions ? 'question' : 'approval';
    }
    for (const chat of state.chats) {
      if (chat.archived) continue;
      const key = [chat.id, chat.grant, chat.turnId].join('/');
      const before = previous?.get(key);
      const status = chat.action === 'decide' ? (chat.question ? 'question' : 'permission') : chat.status;
      next.set(key, status);
      if (chat.action === 'decide' && status !== before) decision = chat.question ? 'question' : 'approval';
      else if (before && ['working', 'stopping', 'question', 'permission', 'approval'].includes(before) &&
          ['ready', 'error', 'stopped'].includes(status) && !chat.queuedCount) outcome = status;
    }
    const kind = decision ?? outcome;
    if (previous && kind) latest = { kind, sequence: (latest?.sequence ?? 0) + 1 };
    previous = next;
    return latest;
  };
}

// The native chat switcher reads this value from the foreground page. No native
// methods, cookies, messages or project grants are exposed through this interface.
export function mobileSnapshot(chats: PhoneChat[], updated: number) {
  const active = chats.filter(c => !c.archived);
  return {
    updated,
    working: active.filter(c => c.status === 'working').length,
    // An approval may require the desktop. Counting it grants no decision rights.
    waiting: active.filter(c => c.status === 'approval').length,
    rows: active.map(c => ({
      id: c.id, title: c.title || c.project,
      status: c.action === 'decide' ? 'Needs you' : c.status === 'approval' ? 'On desktop' : c.status,
    })),
  };
}
