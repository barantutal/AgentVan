import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import type { AgentTabFilter, TabGroup } from '../store.ts';
import { Icon } from './Icon.tsx';

const COLORS = [
  { name: 'Blue', value: '#4789ee' },
  { name: 'Purple', value: '#9870de' },
  { name: 'Pink', value: '#d95b96' },
  { name: 'Red', value: '#e05d55' },
  { name: 'Orange', value: '#d88135' },
  { name: 'Yellow', value: '#b39625' },
  { name: 'Green', value: '#35a474' },
  { name: 'Teal', value: '#1f9ca8' },
] as const;

export function TabGroupDot({ color }: { color: string }) {
  return <span aria-hidden className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: color }} />;
}

const menuItemClass =
  'flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none';

/**
 * Single compact scope selector for agent tabs: combines All / Active / Hidden views
 * and custom tab groups into one popover instead of two stacked bars.
 */
export function TabScopeMenu({
  totalCount,
  activeCount,
  hiddenCount,
  pinnedCount,
  windowMinutes,
  selectedFilter,
  groups,
  groupCounts,
  selectedGroupId,
  onSelectFilter,
  onSelectGroup,
  onCreateGroup,
  onEditGroup,
}: {
  totalCount: number;
  activeCount: number;
  hiddenCount: number;
  pinnedCount: number;
  windowMinutes: number;
  selectedFilter: AgentTabFilter;
  groups: TabGroup[];
  groupCounts: Map<string, number>;
  selectedGroupId: string | null;
  onSelectFilter: (filter: AgentTabFilter) => void;
  onSelectGroup: (id: string) => void;
  onCreateGroup: () => void;
  onEditGroup: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    const onResize = () => setOpen(false);
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  const selectedGroup = groups.find((g) => g.id === selectedGroupId);
  const activeHint =
    windowMinutes > 0
      ? `Working or last ${windowMinutes}m`
      : 'Working now';

  const triggerCount = selectedGroup
    ? (groupCounts.get(selectedGroup.id) ?? 0)
    : selectedFilter === 'active'
      ? activeCount
      : selectedFilter === 'hidden'
        ? hiddenCount
        : selectedFilter === 'pinned'
          ? pinnedCount
          : totalCount;

  const triggerLabel = selectedGroup
    ? selectedGroup.name
    : selectedFilter === 'active'
      ? 'Active'
      : selectedFilter === 'hidden'
        ? 'Hidden'
        : selectedFilter === 'pinned'
          ? 'Pinned'
          : 'All';

  const narrowed = Boolean(selectedGroup) || selectedFilter !== 'all';

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button[data-scope-item]') ?? []);
    const index = items.indexOf(e.target as HTMLButtonElement);
    if (index < 0) return;
    e.preventDefault();
    const step = e.key === 'ArrowDown' ? 1 : -1;
    items[(index + step + items.length) % items.length]?.focus();
  };

  const allViews: Array<{ value: AgentTabFilter; icon: 'all-tabs' | 'activity' | 'pin' | 'eye-off'; label: string; count: number; title?: string }> = [
    { value: 'all', icon: 'all-tabs', label: 'All sessions', count: totalCount },
    { value: 'active', icon: 'activity', label: 'Active', count: activeCount, title: `Active sessions (${activeHint})` },
    { value: 'pinned', icon: 'pin', label: 'Pinned', count: pinnedCount },
    { value: 'hidden', icon: 'eye-off', label: 'Hidden', count: hiddenCount },
  ];
  const views = allViews.filter(
    (v) => v.value === 'all' || v.value === 'active' || v.count > 0 || (!selectedGroup && selectedFilter === v.value),
  );

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`Tab view: ${triggerLabel} (${triggerCount})`}
        title={selectedFilter === 'active' && !selectedGroup ? `Active tabs · ${activeHint}` : `${triggerLabel} (${triggerCount})`}
        onClick={() => setOpen((v) => !v)}
        className={`flex h-8 max-w-[180px] items-center gap-1.5 rounded-[9px] border px-2.5 text-[12.5px] font-medium transition-colors ${
          open || narrowed
            ? 'border-hover bg-raised text-text hover:bg-hover'
            : 'border-border bg-panel text-text hover:bg-raised'
        }`}
      >
        {selectedGroup ? (
          <TabGroupDot color={selectedGroup.color} />
        ) : selectedFilter === 'active' ? (
          <Icon name="activity" size={14} className="text-working" />
        ) : selectedFilter === 'hidden' ? (
          <Icon name="eye-off" size={14} className="text-muted" />
        ) : selectedFilter === 'pinned' ? (
          <Icon name="pin" size={14} className="text-muted" />
        ) : (
          <span className="relative flex items-center">
            <Icon name="all-tabs" size={14} className="text-muted" />
            {activeCount > 0 && (
              <span aria-hidden className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-working" />
            )}
          </span>
        )}
        <span className="truncate">{triggerLabel}</span>
        <span className="text-[11px] font-normal tabular-nums text-faint">{triggerCount}</span>
        <Icon name="chevron" size={12} className={`ml-0.5 text-muted transition-transform ${open ? '-rotate-90' : 'rotate-90'}`} />
      </button>

      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label="Filter tabs or pick a group"
          onKeyDown={onMenuKeyDown}
          className="fixed z-50 mt-1.5 w-60 rounded-[11px] border border-border bg-panel p-1.5 text-text shadow-2xl"
          style={{
            left: Math.max(8, Math.min(triggerRef.current?.getBoundingClientRect().left ?? 16, window.innerWidth - 248)),
            top: (triggerRef.current?.getBoundingClientRect().bottom ?? 48) + 2,
          }}
        >
          <div className="px-2 pb-1 pt-0.5 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-faint">
            Views
          </div>
          {views.map((view) => {
            const selected = !selectedGroup && selectedFilter === view.value;
            return (
              <button
                key={view.value}
                type="button"
                role="menuitemradio"
                data-scope-item
                aria-checked={selected}
                title={view.title}
                onClick={() => {
                  onSelectFilter(view.value);
                  setOpen(false);
                }}
                className={`${menuItemClass} w-full ${selected ? 'bg-raised font-medium text-text' : 'text-muted hover:text-text'}`}
              >
                <Icon
                  name={view.icon}
                  size={14}
                  className={view.value === 'active' && (selected || activeCount > 0) ? 'text-working' : 'text-muted'}
                />
                <span className="min-w-0 flex-1 truncate">{view.label}</span>
                {view.value === 'active' && activeCount > 0 && (
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-working" />
                )}
                <span className="text-[11px] tabular-nums text-faint">{view.count}</span>
                {selected && <Icon name="check" size={13} className="text-accent" />}
              </button>
            );
          })}

          <div role="separator" className="my-1.5 h-px bg-border" />

          <div className="px-2 pb-1 pt-0.5 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-faint">
            Groups
          </div>
          {groups.map((group) => {
            const selected = selectedGroupId === group.id;
            const count = groupCounts.get(group.id) ?? 0;
            return (
              <div key={group.id} className="group/row flex items-center gap-0.5">
                <button
                  type="button"
                  role="menuitemradio"
                  data-scope-item
                  aria-checked={selected}
                  title={group.name}
                  onClick={() => {
                    onSelectGroup(group.id);
                    setOpen(false);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setOpen(false);
                    onEditGroup(group.id);
                  }}
                  className={`${menuItemClass} ${selected ? 'bg-raised font-medium text-text' : 'text-muted hover:text-text'}`}
                >
                  <TabGroupDot color={group.color} />
                  <span className="min-w-0 flex-1 truncate">{group.name}</span>
                  <span className="text-[11px] tabular-nums text-faint">{count}</span>
                  {selected && <Icon name="check" size={13} className="text-accent" />}
                </button>
                <button
                  type="button"
                  aria-label={`Edit group ${group.name}`}
                  title={`Edit ${group.name}`}
                  onClick={() => {
                    setOpen(false);
                    onEditGroup(group.id);
                  }}
                  className="flex size-7 shrink-0 items-center justify-center rounded-md text-faint opacity-0 transition-opacity hover:bg-hover hover:text-text focus-visible:opacity-100 group-hover/row:opacity-100"
                >
                  <Icon name="edit" size={12} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            role="menuitem"
            data-scope-item
            onClick={() => {
              setOpen(false);
              onCreateGroup();
            }}
            className={`${menuItemClass} mt-0.5 w-full text-accent`}
          >
            <Icon name="plus" size={14} />
            <span>New group…</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function TabGroupDialog({
  group,
  groups,
  onSave,
  onRemove,
  onClose,
}: {
  group?: TabGroup;
  groups: TabGroup[];
  onSave: (details: Pick<TabGroup, 'name' | 'color'>) => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const nameId = useId();
  const [name, setName] = useState(group?.name ?? '');
  const [color, setColor] = useState(() =>
    group?.color ?? (COLORS.find((choice) => groups.every((item) => item.color !== choice.value)) ?? COLORS[0]).value,
  );

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === dialog.current) onClose();
      }}
      className="m-auto w-[min(340px,calc(100vw-32px))] rounded-xl border border-border bg-panel p-0 text-text shadow-2xl backdrop:bg-black/50"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) onSave({ name, color });
        }}
        className="flex flex-col gap-3.5 p-5"
      >
        <h2 id={titleId} className="text-[15px] font-semibold">{group ? 'Edit tab group' : 'New tab group'}</h2>
        <div>
          <label htmlFor={nameId} className="mb-1 block text-xs font-medium text-muted">Name</label>
          <input
            id={nameId}
            required
            maxLength={60}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5"
          />
        </div>
        <fieldset>
          <legend className="mb-1 text-xs font-medium text-muted">Color</legend>
          <div className="flex flex-wrap gap-1.5">
            {COLORS.map((choice) => (
              <button
                key={choice.value}
                type="button"
                aria-pressed={choice.value === color}
                aria-label={choice.name}
                title={choice.name}
                onClick={() => setColor(choice.value)}
                className={`flex size-7 items-center justify-center rounded-md hover:bg-hover ${choice.value === color ? 'bg-hover ring-1 ring-inset ring-accent' : ''}`}
              >
                <TabGroupDot color={choice.value} />
              </button>
            ))}
          </div>
        </fieldset>
        <div className="mt-1 flex items-center justify-end gap-2">
          {group && (
            <button type="button" onClick={onRemove} className="mr-auto rounded-md px-2 py-1.5 text-error hover:bg-error-soft">
              Delete group
            </button>
          )}
          <button type="button" onClick={onClose} className="rounded-md px-2.5 py-1.5 text-muted hover:bg-hover">
            Cancel
          </button>
          <button
            type="submit"
            disabled={!name.trim()}
            className="rounded-md bg-accent px-3 py-1.5 font-medium text-accent-text hover:bg-working disabled:cursor-default disabled:opacity-50"
          >
            {group ? 'Save' : 'Create'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
