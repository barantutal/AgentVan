import { useSyncExternalStore } from 'react';

export type ThemePref = 'system' | 'light' | 'dark';

/** The early script in index.html reads the same key; change both together. */
const KEY = 'agentvan.theme';
const media = window.matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();

function read(): ThemePref {
  try {
    const value = localStorage.getItem(KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

let pref = read();

function apply() {
  const dark = pref === 'dark' || (pref === 'system' && media.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

export function setThemePref(next: ThemePref) {
  pref = next;
  try {
    if (next === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, next);
  } catch {
    // If storage is unavailable, the preference only lasts for this session.
  }
  apply();
  for (const listener of listeners) listener();
}

media.addEventListener('change', () => {
  if (pref === 'system') apply();
});
apply();

export function useThemePref(): ThemePref {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => pref,
  );
}
