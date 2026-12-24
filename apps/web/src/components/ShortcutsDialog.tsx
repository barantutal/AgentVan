import { useEffect, useRef } from 'react';
import { IS_MAC } from '../format.ts';
import { Icon } from './Icon.tsx';

interface ShortcutRow {
  label: string;
  keys: string[];
}

export function ShortcutsDialog({ onClose }: { onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const desktop = Boolean(window.agentvanDesktop);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  const mod = IS_MAC ? '⌘' : 'Ctrl';
  const sections: Array<{ title: string; items: ShortcutRow[] }> = [
    {
      title: 'Workspace',
      items: [
        { label: 'New session, chat or shell in the current view', keys: [`${mod} T`] },
        { label: 'Close active terminal (press twice to confirm)', keys: [`${mod} W`] },
        { label: 'Cross-project search (projects, chats, memory, code)', keys: [`${mod} K`] },
        { label: 'Search code across projects', keys: [IS_MAC ? '⌘ ⇧ F' : 'Ctrl ⇧ F'] },
        { label: 'Toggle sidebar', keys: [IS_MAC ? '⌘ B' : 'Ctrl ⇧ B'] },
        { label: 'Toggle Live Routes view', keys: [IS_MAC ? '⌘ ⇧ O' : 'Ctrl ⇧ O'] },
        ...(desktop && IS_MAC ? [{ label: 'Open settings', keys: ['⌘ ,'] }] : []),
        { label: 'Keyboard shortcuts', keys: [`${mod} /`] },
      ],
    },
    {
      title: 'Chat & transcript',
      items: [
        { label: 'Find in current chat or transcript', keys: [`${mod} F`] },
        { label: 'Next / previous search match (while finding)', keys: ['↵', '⇧ ↵'] },
        { label: 'Open slash commands (AgentVan & agent)', keys: ['/'] },
        { label: 'Reference a project file in chat', keys: ['@'] },
        { label: 'Recall previous prompts (in an empty draft)', keys: ['↑'] },
        { label: 'Insert newline without submitting', keys: ['Shift ↵'] },
        { label: 'Close find bar, menus, or return from subagent', keys: ['Esc'] },
      ],
    },
    {
      title: 'Session switcher',
      items: [
        { label: 'Next / previous visible session', keys: [desktop ? 'Ctrl Tab' : 'Ctrl ⇧ →', desktop ? 'Ctrl ⇧ Tab' : 'Ctrl ⇧ ←'] },
        { label: 'Open recent sessions', keys: [desktop && IS_MAC ? '⌘ E' : 'Ctrl ⇧ Space'] },
        { label: 'Jump to next session waiting on you', keys: [desktop && IS_MAC ? '⌘ ⇧ J' : 'Ctrl ⇧ ↓'] },
      ],
    },
    {
      title: 'Terminal & launcher tips',
      items: [
        { label: 'Select & copy text while tmux captures mouse', keys: [IS_MAC ? 'Option + Drag' : 'Alt + Drag'] },
        { label: 'Insert newline without submitting (Claude Code)', keys: ['Shift ↵'] },
        { label: 'Submit launcher prompt immediately', keys: [IS_MAC ? '⌘ ↵' : 'Ctrl ↵'] },
      ],
    },
  ];

  return (
    <dialog
      ref={ref}
      aria-label="Keyboard shortcuts"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      className="m-auto max-h-[calc(100dvh-32px)] w-[min(480px,calc(100vw-32px))] overflow-auto rounded-xl border border-border bg-panel p-0 text-text shadow-2xl backdrop:bg-black/50"
    >
      <div className="flex flex-col gap-4 p-5">
        <header className="flex items-center justify-between gap-2">
          <h2 className="text-[15px] font-semibold">Keyboard shortcuts & tips</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex size-7 items-center justify-center rounded-md text-faint hover:bg-raised hover:text-text"
          >
            <Icon name="close" size={15} />
          </button>
        </header>

        {sections.map((section) => (
          <div key={section.title}>
            <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-faint">{section.title}</h3>
            <div className="divide-y divide-border rounded-lg border border-border bg-bg">
              {section.items.map((item) => (
                <div key={item.label} className="flex items-center justify-between gap-3 px-3 py-2 text-[12.5px]">
                  <span className="text-muted">{item.label}</span>
                  <span className="flex shrink-0 items-center gap-1">
                    {item.keys.map((k) => (
                      <kbd
                        key={k}
                        className="rounded border border-border bg-panel px-1.5 py-0.5 font-mono text-[11px] text-text"
                      >
                        {k}
                      </kbd>
                    ))}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </dialog>
  );
}
