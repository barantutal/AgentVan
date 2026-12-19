import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import type { TabGroup } from '../store.ts';
import { Icon } from './Icon.tsx';
import { TabGroupDot } from './TabGroups.tsx';

const menuClass = 'rounded-[9px] border border-border bg-panel p-1 text-[13px] text-text shadow-2xl';
const itemClass = 'flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left hover:bg-hover focus-visible:bg-hover focus-visible:outline-none';
const MENU_WIDTH = 180;
const GROUP_MENU_WIDTH = 200;
const MARGIN = 8;

export function TabContextMenu({
  x,
  y,
  shell,
  inPanel,
  onTogglePanel,
  pinned,
  onTogglePin,
  hidden,
  groups,
  groupId,
  onToggleHidden,
  onAssignGroup,
  onNewGroup,
  onClose,
}: {
  x: number;
  y: number;
  shell: boolean;
  /** Shell terminals only: whether the terminal is in the right panel */
  inPanel: boolean;
  onTogglePanel: () => void;
  /** Agent terminals only: whether the session is pinned */
  pinned: boolean;
  onTogglePin: () => void;
  hidden: boolean;
  groups: TabGroup[];
  groupId?: string;
  onToggleHidden: () => void;
  onAssignGroup: (id: string | null) => void;
  onNewGroup: () => void;
  onClose: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const mainItems = useRef<HTMLDivElement>(null);
  const assignItem = useRef<HTMLButtonElement>(null);
  const groupMenu = useRef<HTMLDivElement>(null);
  const previousFocus = useRef(document.activeElement);
  const shouldFocusGroup = useRef(false);
  const [groupMenuOpen, setGroupMenuOpen] = useState(false);
  const groupMenuId = useId();

  useEffect(() => {
    mainItems.current?.querySelector('button')?.focus();
    const onPointer = (e: globalThis.MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
      if (previousFocus.current instanceof HTMLElement) previousFocus.current.focus();
    };
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Node) || !root.current?.contains(e.target)) onClose();
    };
    window.addEventListener('mousedown', onPointer, true);
    window.addEventListener('contextmenu', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    return () => {
      window.removeEventListener('mousedown', onPointer, true);
      window.removeEventListener('contextmenu', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
    };
  }, [onClose]);

  useEffect(() => {
    if (groupMenuOpen && shouldFocusGroup.current) {
      (groupMenu.current?.querySelector<HTMLElement>('[aria-checked="true"]')
        ?? groupMenu.current?.querySelector('button'))?.focus();
      shouldFocusGroup.current = false;
    }
  }, [groupMenuOpen]);

  const openGroups = (focus: boolean) => {
    if (focus && groupMenuOpen) {
      (groupMenu.current?.querySelector<HTMLElement>('[aria-checked="true"]')
        ?? groupMenu.current?.querySelector('button'))?.focus();
    } else {
      shouldFocusGroup.current = focus;
      setGroupMenuOpen(true);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowRight' && e.target === assignItem.current) {
      e.preventDefault();
      openGroups(true);
    } else if (e.key === 'ArrowLeft' && groupMenu.current?.contains(e.target as Node)) {
      e.preventDefault();
      setGroupMenuOpen(false);
      assignItem.current?.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const menu = groupMenu.current?.contains(e.target as Node) ? groupMenu.current : mainItems.current;
      const items = Array.from(menu?.querySelectorAll('button') ?? []);
      const index = items.indexOf(e.target as HTMLButtonElement);
      if (index < 0) return;
      e.preventDefault();
      const direction = e.key === 'ArrowDown' ? 1 : -1;
      items[(index + direction + items.length) % items.length]?.focus();
    }
  };

  const stacked = window.innerWidth < MENU_WIDTH + GROUP_MENU_WIDTH + MARGIN * 2;
  const opensLeft = !stacked && x + MENU_WIDTH + GROUP_MENU_WIDTH + MARGIN > window.innerWidth;
  const minLeft = opensLeft ? MARGIN + GROUP_MENU_WIDTH : MARGIN;
  const maxLeft = window.innerWidth - MARGIN - MENU_WIDTH - (opensLeft || stacked ? 0 : GROUP_MENU_WIDTH);
  const groupMenuTop = stacked ? 106 : 69;
  const top = Math.max(MARGIN, Math.min(y, window.innerHeight - groupMenuTop - 98));

  return (
    <div
      ref={root}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={onKeyDown}
      style={{ left: Math.max(minLeft, Math.min(x, maxLeft)), top, width: MENU_WIDTH }}
      className="fixed z-50"
    >
      <div ref={mainItems} role="menu" aria-label="Tab actions" className={menuClass}>
        {shell ? (
          <button
            type="button"
            role="menuitem"
            className={itemClass}
            onClick={() => {
              onTogglePanel();
              onClose();
            }}
          >
            <Icon name="panel-right" size={14} className="text-muted" />
            {inPanel ? 'Open in main area' : 'Open in right panel'}
          </button>
        ) : (
          <>
            <button
              type="button"
              role="menuitem"
              className={itemClass}
              onMouseEnter={() => setGroupMenuOpen(false)}
              onClick={() => {
                onTogglePin();
                onClose();
              }}
            >
              <Icon name="pin" size={14} className="text-muted" />
              {pinned ? 'Unpin session' : 'Pin session'}
            </button>
            <button
              type="button"
              role="menuitem"
              onMouseEnter={() => setGroupMenuOpen(false)}
              onClick={() => {
                onToggleHidden();
                onClose();
              }}
              className={itemClass}
            >
              <Icon name={hidden ? 'all-tabs' : 'eye-off'} size={14} className="text-muted" />
              {hidden ? 'Unhide tab' : 'Hide tab'}
            </button>
            <button
              ref={assignItem}
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={groupMenuOpen}
              aria-controls={groupMenuOpen ? groupMenuId : undefined}
              onMouseEnter={() => openGroups(false)}
              onClick={() => openGroups(true)}
              className={`${itemClass} ${groupMenuOpen ? 'bg-hover' : ''}`}
            >
              <Icon name="folder" size={14} className="text-muted" />
              <span className="flex-1">Assign to group</span>
              <Icon name="chevron" size={13} className="text-muted" />
            </button>
          </>
        )}
      </div>
      {groupMenuOpen && (
        <div
          ref={groupMenu}
          id={groupMenuId}
          role="menu"
          aria-label="Assign to group"
          className={`absolute overflow-y-auto ${menuClass}`}
          style={{
            left: stacked ? 0 : opensLeft ? -GROUP_MENU_WIDTH : MENU_WIDTH,
            top: groupMenuTop,
            width: GROUP_MENU_WIDTH,
            maxWidth: 'calc(100vw - 16px)',
            maxHeight: Math.min(360, window.innerHeight - top - groupMenuTop - MARGIN),
          }}
        >
          {groups.map((group) => (
            <button
              key={group.id}
              type="button"
              role="menuitemradio"
              aria-checked={group.id === groupId}
              title={group.name}
              onClick={() => {
                onAssignGroup(group.id);
                onClose();
              }}
              className={itemClass}
            >
              <TabGroupDot color={group.color} />
              <span className="min-w-0 flex-1 truncate">{group.name}</span>
              {group.id === groupId && <Icon name="check" size={13} className="text-accent" />}
            </button>
          ))}
          {groupId && (
            <button
              type="button"
              role="menuitem"
              className={itemClass}
              onClick={() => {
                onAssignGroup(null);
                onClose();
              }}
            >
              <Icon name="close" size={14} className="text-muted" />
              Remove from group
            </button>
          )}
          {groups.length > 0 && <div role="separator" className="my-1 h-px bg-border" />}
          <button
            type="button"
            role="menuitem"
            className={itemClass}
            onClick={() => {
              onNewGroup();
              onClose();
            }}
          >
            <Icon name="plus" size={14} className="text-muted" />
            New tab group
          </button>
        </div>
      )}
    </div>
  );
}
