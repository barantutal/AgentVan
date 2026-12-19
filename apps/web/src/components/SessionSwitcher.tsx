import { fold, searchTerms, type TerminalDTO } from '@agentvan/shared';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { projectLabels, sessionTitle, statusLabel, statusTone } from '../format.ts';
import { stepSession, switchShortcut, updateRecent, waitingSessions, type SwitchMode } from '../sessionSwitching.ts';
import { currentSession, useStore } from '../store.ts';
import { Icon } from './Icon.tsx';
import { AGENTS } from './Launcher.tsx';
import { StatusDot, TONE_BADGE } from './StatusDot.tsx';

const modes = { tabs: 'Visible tabs', recent: 'Recent', waiting: 'Waiting on you' };
const agentName = (t: TerminalDTO) => AGENTS.find((a) => a.value === t.agentKind)?.label ?? t.agentKind;
const mac = !!window.agentvanDesktop && /Mac/.test(navigator.platform);
const recentKeys = mac ? '⌘E' : 'Ctrl ⇧ Space';
const waitingKeys = mac ? '⌘⇧J' : 'Ctrl ⇧ ↓';

interface Props {
  agents: TerminalDTO[];
  visible: TerminalDTO[];
  activeId?: string;
}

export function SessionSwitcher({ agents, visible, activeId }: Props) {
  const sessions = useStore((s) => s.sessions);
  const [mode, setMode] = useState<SwitchMode | null>(null);
  const [recentIds, setRecentIds] = useState<string[]>([]);
  const terminals = useStore((s) => s.terminals);
  const waiting = waitingSessions(agents, sessions);

  // Covers sidebar clicks, notifications, launches and grid focus as well as switches.
  useEffect(() => {
    setRecentIds((ids) => updateRecent(ids, agents, activeId));
  }, [agents, activeId]);

  function open(terminal: TerminalDTO) {
    setMode(null);
    const state = useStore.getState();
    if (!state.terminals[terminal.id]) return;
    if (!visible.some((t) => t.id === terminal.id)) {
      state.setTabFilter(state.hiddenTabs.includes(terminal.id) ? 'hidden' : 'all');
    }
    state.activate({ kind: 'terminal', id: terminal.id });
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const action = switchShortcut(event, !!window.agentvanDesktop);
      if (!action || mode || document.querySelector('dialog[open], [role="menu"]')) return;
      const target = event.target;
      if (target instanceof HTMLElement && !target.closest('.xterm') &&
        (target.isContentEditable || target.matches('input, textarea, select'))) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (action === 'recent') {
        setMode('recent');
      } else if (action === 'waiting') {
        const next = stepSession(agents, activeId, 1, waiting);
        if (next && next.id !== activeId) open(next);
        else setMode('waiting');
      } else {
        const next = stepSession(visible, activeId, action === 'next' ? 1 : -1);
        if (next) open(next);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  return (
    <>
      <button
        type="button"
        aria-label="Session switcher"
        aria-haspopup="dialog"
        title={`Session switcher · Recent (${recentKeys}) · Next waiting (${waitingKeys})`}
        onClick={() => setMode('tabs')}
        className="relative flex size-8 items-center justify-center rounded-[8px] text-muted hover:bg-raised hover:text-text"
      >
        <Icon name="switch" size={16} />
        {waiting.length > 0 && <span className="absolute top-1 right-1 size-1.5 rounded-full bg-attention" />}
      </button>
      {mode && (
        <SwitcherDialog
          mode={mode}
          onMode={setMode}
          onClose={() => setMode(null)}
          onOpen={open}
          activeId={activeId}
          lists={{
            tabs: visible,
            waiting,
            recent: recentIds.flatMap((id) => terminals[id] ?? []),
          }}
        />
      )}
    </>
  );
}

function SwitcherDialog({ mode, lists, activeId, onMode, onOpen, onClose }: {
  mode: SwitchMode;
  lists: Record<SwitchMode, TerminalDTO[]>;
  activeId?: string;
  onMode: (mode: SwitchMode) => void;
  onOpen: (terminal: TerminalDTO) => void;
  onClose: () => void;
}) {
  const sessions = useStore((s) => s.sessions);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const selectedRow = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState<string>();
  const terms = searchTerms(query);
  const items = lists[mode].filter((t) => {
    if (!terms.length) return true;
    const s = currentSession(t, sessions);
    const text = fold([s ? sessionTitle(s) : 'New session', t.cwd, agentName(t), s?.gitBranch].join(' '));
    return terms.every((term) => text.includes(term));
  });
  const labels = projectLabels(items.map((t) => t.cwd));
  const initial = terms.length ? items[0] : items.find((t) => mode === 'tabs' ? t.id === activeId : t.id !== activeId);
  const selected = items.find((t) => t.id === cursor) ?? initial ?? items[0];
  const session = selected && currentSession(selected, sessions);
  const preview = session?.attention?.message || session?.lastAssistantText;

  function changeMode(next: SwitchMode) {
    onMode(next);
    setCursor(undefined);
    input.current?.focus();
  }

  function move(direction: 1 | -1) {
    setCursor(stepSession(items, selected?.id, direction)?.id);
  }

  function choose(terminal: TerminalDTO) {
    // Closing the modal can focus the previous xterm and reactivate it. Finish that before switching.
    dialog.current?.close();
    onOpen(terminal);
  }

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    input.current?.focus();
    return () => el.close();
  }, []);
  useLayoutEffect(() => {
    selectedRow.current?.scrollIntoView({ block: 'nearest' });
  }, [selected?.id, mode, query]);

  return (
    <dialog
      ref={dialog}
      data-session-switcher
      aria-label="Session switcher"
      onCancel={onClose}
      onKeyDown={(e) => {
        const action = switchShortcut(e.nativeEvent, !!window.agentvanDesktop);
        if (!action) return;
        e.preventDefault();
        if (action === 'next' || action === 'previous' || action === mode) {
          move(action === 'previous' ? -1 : 1);
          input.current?.focus();
        } else {
          changeMode(action);
        }
      }}
      onClick={(e) => { if (e.target === dialog.current) onClose(); }}
      className="m-auto w-[min(560px,calc(100vw-24px))] rounded-2xl border border-border bg-panel p-0 text-text shadow-2xl backdrop:bg-black/45"
    >
      <div className="flex max-h-[85dvh] flex-col">
        <div className="flex items-center gap-3 border-b border-border px-4 py-3">
          <Icon name="search" size={17} className="shrink-0 text-faint" />
          <input
            ref={input}
            role="combobox"
            aria-label="Search sessions"
            aria-expanded="true"
            aria-controls="switcher-list"
            aria-activedescendant={selected ? `switch-${selected.id}` : undefined}
            placeholder="Search sessions, projects or agents…"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setCursor(undefined); }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                move(e.key === 'ArrowDown' ? 1 : -1);
              } else if (e.key === 'Enter' && selected) {
                e.preventDefault();
                choose(selected);
              }
            }}
            className="min-w-0 flex-1 text-sm outline-none placeholder:text-faint"
          />
          <button type="button" aria-label="Close switcher" onClick={onClose} className="rounded-md p-1 text-faint hover:bg-raised">
            <Icon name="close" size={15} />
          </button>
        </div>
        <div className="flex flex-wrap gap-1 px-3 py-2">
          {(Object.keys(modes) as SwitchMode[]).map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={mode === key}
              onClick={() => changeMode(key)}
              className={`rounded-lg px-2.5 py-1.5 text-xs font-medium hover:bg-hover ${mode === key ? 'bg-working-soft text-accent' : 'text-muted'}`}
            >
              {modes[key]} <span className="ml-1 tabular-nums">{lists[key].length}</span>
            </button>
          ))}
        </div>
        <div role="listbox" aria-label={modes[mode]} id="switcher-list" className="max-h-[40dvh] min-h-0 overflow-y-auto px-2 pb-2">
          {items.map((t) => {
            const s = currentSession(t, sessions);
            const chosen = t.id === selected?.id;
            return (
              <div
                key={t.id}
                id={`switch-${t.id}`}
                ref={chosen ? selectedRow : null}
                role="option"
                aria-selected={chosen}
                onPointerMove={() => { if (!chosen) setCursor(t.id); }}
                onClick={() => choose(t)}
                className={`flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 ${chosen ? 'bg-hover' : ''}`}
              >
                <StatusDot session={s} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-[13px] font-medium">
                    <span className="truncate">{s ? sessionTitle(s) : 'New session'}</span>
                    {t.id === activeId && <span className="text-[11px] text-faint">Current</span>}
                  </div>
                  <div className="truncate text-xs text-muted">{agentName(t)} · {labels.get(t.cwd)}{s?.gitBranch && ` · ${s.gitBranch}`}</div>
                </div>
                {s && <span className={`max-w-[40%] truncate rounded-full px-2 py-1 text-[11px] font-medium ${TONE_BADGE[statusTone(s)]}`}>{statusLabel(s)}</span>}
              </div>
            );
          })}
        </div>
        {!items.length && (
          <p role="status" className="px-4 py-8 text-center text-sm text-muted">
            {terms.length ? 'No matching sessions' : mode === 'waiting' ? 'No sessions waiting for you' : mode === 'recent' ? 'No recent sessions' : 'No visible sessions'}
          </p>
        )}
        {selected && (
          <div className="h-26 shrink-0 border-t border-border px-5 py-3 [@media(max-height:480px)]:hidden">
            <div className="mb-1 text-[11px] font-semibold text-faint">{session?.attention?.message ? 'Request' : 'Last response'}</div>
            <p className="line-clamp-3 text-[13px] break-words text-muted">{preview || 'No response yet'}</p>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border bg-raised px-4 py-2.5 text-[11px] text-muted">
          <span>↑ ↓ Select</span><span>↵ Open</span><span>Esc Cancel</span>
          <span className="ml-auto">{window.agentvanDesktop ? 'Ctrl Tab' : 'Ctrl ⇧ ← →'} Cycle</span>
        </div>
      </div>
    </dialog>
  );
}
