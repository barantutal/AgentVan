import { fold } from '@agentvan/shared';

export interface KeyComboEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** Matches Cmd+F on macOS and Ctrl+F elsewhere (leaving Ctrl+F free on macOS). */
export function isFindShortcut(event: KeyComboEvent, isMac: boolean): boolean {
  if (event.altKey || event.shiftKey) return false;
  const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return mod && event.key.toLowerCase() === 'f';
}

/** Matches Cmd+G / Cmd+Shift+G on macOS (Ctrl+G / Ctrl+Shift+G elsewhere) for next/previous match. */
export function findStepShortcut(event: KeyComboEvent, isMac: boolean): 1 | -1 | null {
  if (event.altKey) return null;
  const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod || event.key.toLowerCase() !== 'g') return null;
  return event.shiftKey ? -1 : 1;
}

/**
 * Converts an in-conversation find query into a single folded phrase term so
 * multi-word queries match the exact substring (case- and Turkish-letter-folded)
 * rather than highlighting each word independently.
 */
export function findQueryToTerms(query: string): string[] {
  if (!query.trim()) return [];
  const folded = fold(query);
  return folded ? [folded] : [];
}

/** Wraps around match indices when stepping forward (+1) or backward (-1). */
export function stepMatchIndex(current: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) return delta > 0 ? 0 : total - 1;
  return (current + delta + total) % total;
}

/** Keeps an active match index within bounds as content streams or updates. */
export function clampMatchIndex(current: number, total: number): number {
  if (total <= 0) return -1;
  if (current < 0) return 0;
  if (current >= total) return total - 1;
  return current;
}

/** Extracts a short single-line selection suitable for pre-filling the find box. */
export function selectionToFindQuery(selection: string | null | undefined, maxLength = 120): string {
  if (!selection) return '';
  const trimmed = selection.trim();
  if (!trimmed || trimmed.length > maxLength || /[\r\n]/.test(trimmed)) return '';
  return trimmed;
}
