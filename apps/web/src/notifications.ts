import type { AgentVanNotification } from '@agentvan/shared';
import { announceNotificationSupport, useStore } from './store.ts';
import type { DesktopUpdateBridge } from './updates.ts';
import type { MenuBarBridge } from './menuBar.ts';

declare global {
  interface Window {
    /** Provided by the preload script in the desktop app */
    agentvanDesktop?: {
      menuBar?: MenuBarBridge;
      machines?: (input: object) => Promise<{ data?: unknown; error?: string }>;
      focus(): void;
      /** On-disk path of a dropped file; empty if it has no file on disk */
      pathForFile?(file: File): string;
      /** Opens the native folder picker; null if cancelled */
      pickDirectory?(defaultPath?: string): Promise<string | null>;
      /** Writes text to the system clipboard via Electron's native API */
      copy?(text: string): Promise<void>;
      /** Opens a file inside a known project in the user's editor or default handler */
      openFile?(projectPath: string, relPath: string, line?: number): Promise<{ ok: boolean; error?: string }>;
      /** Desktop-only auto-update IPC bridge (undefined in browser and mobile clients) */
      updates?: DesktopUpdateBridge;
    };
  }
}

export function notificationState(): NotificationPermission | 'unsupported' {
  return 'Notification' in window ? Notification.permission : 'unsupported';
}

export async function enableNotifications(): Promise<NotificationPermission | 'unsupported'> {
  if (!('Notification' in window)) return 'unsupported';
  const state = await Notification.requestPermission();
  // Tell the daemon, so it stops showing native notifications in this panel's place.
  announceNotificationSupport();
  return state;
}

/** The notification currently shown for each session; a newer one replaces it. */
const shown = new Map<string, Notification>();

/**
 * Shows a notification decided by the daemon, unless the user is already looking at
 * that session.
 */
export function showNotification(n: AgentVanNotification): void {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;

  const { active } = useStore.getState();
  const looking =
    !document.hidden &&
    document.hasFocus() &&
    ((active?.kind === 'chat' && n.chatId === active.id) ||
      (n.terminalId && active?.kind === 'terminal' && active.id === n.terminalId) ||
      (active?.kind === 'session' && active.id === n.sessionId));
  if (looking) return;

  // A newer notification for the same session replaces the old one instead of stacking.
  // This is done by closing the old one, not with a shared `tag`: in the desktop app (Electron on
  // macOS) a notification that replaces another with the same tag receives the close event meant
  // for the old one, so a click on it never reaches onclick and only brings the window forward.
  shown.get(n.sessionId)?.close();
  // A repeat (the idle reminder) replaces the earlier one quietly; a new state alerts again.
  const notification = new Notification(n.title, { body: n.body, silent: n.repeat });
  shown.set(n.sessionId, notification);
  notification.onclose = () => {
    if (shown.get(n.sessionId) === notification) shown.delete(n.sessionId);
  };
  notification.onclick = () => {
    window.focus();
    window.agentvanDesktop?.focus();
    const terminalOpen = n.terminalId && useStore.getState().terminals[n.terminalId];
    useStore
      .getState()
      .activate(n.chatId ? { kind: 'chat', id: n.chatId } : terminalOpen && n.terminalId ? { kind: 'terminal', id: n.terminalId } : { kind: 'session', id: n.sessionId });
    notification.close();
  };
}
