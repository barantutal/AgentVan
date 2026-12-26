import { canArchiveChat, type ChatSummary } from '@agentvan/shared';
import { useState } from 'react';
import { composerKey, useDesktopDrafts } from '../desktopDrafts.ts';
import { api } from '../api.ts';
import { chatStatusLabel } from '../chatActivity.ts';
import { chatAgentLabel } from '../chatModels.ts';
import { IS_MAC, projectLabels, relativeTime } from '../format.ts';
import { newChatPane, useStore } from '../store.ts';
import { Icon } from './Icon.tsx';
import { chatGroupPage, matchesChat, useChatPins, useCollapsedChatFolders } from '../chatTools.ts';

const action = 'grid size-7 shrink-0 place-items-center rounded-md text-muted hover:bg-hover hover:text-text disabled:opacity-40';

const chatProject = (c: ChatSummary) => c.repoRoot ?? c.cwd;
const chatWorktreeLabel = (c: ChatSummary) =>
  c.repoRoot && c.repoRoot !== c.cwd
    ? (c.worktreeBranch || c.cwd.split('/').filter(Boolean).pop() || c.cwd)
    : undefined;

function DraftList() {
  const entries = useDesktopDrafts();
  const active = useStore(s => s.active);
  const drafts = [...entries.values()].filter(entry => !entry.pane.id);
  if (!drafts.length) return null;
  return <section className="mb-3">
    <h3 className="mb-1 px-2 text-xs font-semibold text-muted">Drafts</h3>
    {drafts.map(({ pane, key, state }) => {
      const { content, summary, busy, retry, cwd } = state.getState();
      const current = active?.kind === 'chat' && composerKey(active) === key;
      return <div key={key} className="flex items-center">
        <button aria-current={current} onClick={() => useStore.getState().activate(pane)}
          className="min-w-0 flex-1 truncate rounded-lg px-2 py-1 text-left text-xs hover:bg-raised aria-[current=true]:bg-hover">
          {retry && 'Retry · '}{content.text.trim() || summary?.trim() || content.files[0]?.name || content.uploads?.[0]?.name || cwd || 'New chat'}
        </button>
        <button className={action} aria-label="Discard draft" disabled={busy} onClick={() => {
          if (!window.confirm(retry ? 'Delivery is uncertain. Discard draft and retry information?' : 'Discard this draft?')) return;
          state.setState({ content: { text: '', files: [] }, summary: undefined, retry: undefined });
          if (current) useStore.getState().activate(newChatPane());
        }}><Icon name="close" size={14} /></button>
      </div>;
    })}
  </section>;
}

export function ChatList() {
  const chats = useStore(s => s.chats);
  const active = useStore(s => s.active);
  const activate = useStore(s => s.activate);
  const connected = useStore(s => s.connected);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [folderLimits, setFolderLimits] = useState<Record<string, number>>({});
  const [archivedOpen, setArchivedOpen] = useState(false);
  const { pins, toggle } = useChatPins();
  const { collapsed, toggle: toggleFolder } = useCollapsedChatFolders();
  const ordered = Object.values(chats).filter(c =>
    matchesChat(query, c.title, c.cwd, c.repoRoot ?? '', c.worktreeBranch ?? '', chatAgentLabel(c.agent)))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const pending = ordered.filter(c => c.status === 'approval');
  const projects = projectLabels(ordered.map(chatProject));
  const current = ordered.filter(c => !c.archived && c.status !== 'approval');
  const pinned = current.filter(c => pins.has(c.id));
  const unpinned = current.filter(c => !pins.has(c.id));
  const archived = ordered.filter(c => c.archived);
  const showArchived = archivedOpen || !!query.trim();

  async function move(selection: ChatSummary[], archive: boolean) {
    setBusy(true);
    setError('');
    try {
      await api.archiveChats({ chats: selection.map(({ id, turnId }) => ({ id, turnId })), archived: archive });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update the archive.');
    } finally {
      setBusy(false);
    }
  }

  function renderChatRow(c: ChatSummary, archive: boolean, folderName?: string) {
    const verb = archive ? 'Archive' : 'Restore';
    const icon = archive ? 'archive' : 'restore';
    const worktree = chatWorktreeLabel(c);
    return (
      <div key={c.id} className={'group flex items-center rounded-lg pr-1 ' + (active?.id === c.id ? 'bg-hover' : 'hover:bg-raised')}>
        <button
          onClick={() => activate({ kind: 'chat', id: c.id })}
          title={folderName || worktree ? `${c.title}\n${c.cwd}` : c.title}
          aria-current={active?.id === c.id}
          className="min-w-0 flex-1 rounded-lg py-2 pr-1 pl-3 text-left"
        >
          <span className="block truncate text-[13px]">{c.title}</span>
          {(folderName || worktree) && (
            <span className="mt-0.5 flex items-center gap-1 text-[11px] text-muted" title={c.cwd}>
              {folderName && (
                <>
                  <Icon name="folder" size={11} className="shrink-0 text-faint" />
                  <span className="truncate">{folderName}</span>
                </>
              )}
              {folderName && worktree && <span className="shrink-0 text-faint">·</span>}
              {worktree && (
                <>
                  <Icon name="branch" size={11} className="shrink-0 text-faint" />
                  <span className="truncate">{worktree}</span>
                </>
              )}
            </span>
          )}
          <span className="mt-1 flex justify-between gap-1 text-[11px] text-faint">
            <span className={'truncate ' + (c.status === 'error' ? 'text-error' : c.status === 'working' ? 'text-accent' : '')}>
              {chatAgentLabel(c.agent ?? 'claude-code')} · {chatStatusLabel[c.status]}
            </span>
            <span className="shrink-0">{relativeTime(c.updatedAt)}</span>
          </span>
        </button>
        {archive && <button type="button" aria-pressed={pins.has(c.id)} onClick={() => toggle(c.id)}
          title={pins.has(c.id) ? 'Unpin chat' : 'Pin chat'} aria-label={(pins.has(c.id) ? 'Unpin ' : 'Pin ') + c.title}
          className={action + ' pointer-fine:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 aria-pressed:text-accent aria-pressed:opacity-100'}>
          <Icon name="pin" size={14} />
        </button>}
        {canArchiveChat(c.status) && <button type="button" disabled={!connected || busy} onClick={() => void move([c], archive)}
          aria-label={verb + ' ' + c.title} title={verb + ' chat'}
          className={action + (archive ? ' pointer-fine:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100' : '')}>
          <Icon name={icon} size={14} />
        </button>}
      </div>
    );
  }

  function folders(list: ChatSummary[], archive: boolean, section: 'recent' | 'archived') {
    const groups = new Map<string, ChatSummary[]>();
    for (const chat of list) {
      const groupCwd = chatProject(chat);
      if (!groups.has(groupCwd)) groups.set(groupCwd, []);
      groups.get(groupCwd)!.push(chat);
    }
    const verb = archive ? 'Archive' : 'Restore';
    const icon = archive ? 'archive' : 'restore';
    const filtering = !!query.trim();
    return [...groups].map(([cwd, group]) => {
      const name = projects.get(cwd);
      const eligible = group.filter(c => canArchiveChat(c.status));
      const count = eligible.length;
      const label = verb + ' ' + count + (count === 1 ? ' chat in ' : ' chats in ') + name;
      const folderKey = `${section}:${cwd}`;
      const isCollapsed = !filtering && collapsed.has(folderKey);
      const page = chatGroupPage(group, folderLimits[folderKey]);
      return (
        <section key={cwd} className={isCollapsed ? 'mb-1' : 'mb-4'}>
          <div className="mb-1 flex items-center gap-0.5 pr-1">
            <h3 className="min-w-0 flex-1">
              <button
                type="button"
                onClick={() => { if (!filtering) toggleFolder(folderKey); }}
                aria-expanded={!isCollapsed}
                title={cwd}
                className="flex w-full min-w-0 items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs font-medium text-muted hover:bg-raised hover:text-text"
              >
                <Icon
                  name="chevron"
                  size={12}
                  className={`shrink-0 text-faint transition-transform ${isCollapsed ? '' : 'rotate-90'}`}
                />
                <Icon name="folder" size={15} className="shrink-0" />
                <span className="truncate">{name}</span>
                <span className="shrink-0 tabular-nums text-faint">{group.length}</span>
              </button>
            </h3>
            {count > 0 && !filtering && <button type="button" disabled={!connected || busy} className={action} title={label} aria-label={label}
              onClick={() => {
                if (window.confirm(label + '?\n\n' + (archive
                  ? 'Active chats stay in the list. You can restore archived chats at any time.'
                  : 'These chats will return to the project list.'))) void move(eligible, archive);
              }}>
              <Icon name={icon} size={15} />
            </button>}
            <button type="button" className={action} title={'New chat in ' + name} aria-label={'New chat in ' + name}
              onClick={() => activate(newChatPane(cwd))}>
              <Icon name="plus" size={17} />
            </button>
          </div>
          {!isCollapsed && (
            <div className="ml-[13px] border-l border-border pl-1.5">
              {page.visible.map(c => renderChatRow(c, archive))}
              {page.moreLabel && (
                <button
                  type="button"
                  onClick={() => setFolderLimits(prev => ({ ...prev, [folderKey]: page.nextLimit }))}
                  className="mt-0.5 w-full rounded-md px-3 py-1 text-left text-[11.5px] text-muted hover:bg-raised hover:text-text"
                >
                  {page.moreLabel}
                </button>
              )}
            </div>
          )}
        </section>
      );
    });
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3">
      <button onClick={() => activate(newChatPane())} className="mb-4 flex w-full items-center gap-2 rounded-lg bg-lime px-3 py-2 text-[13px] font-semibold text-ink hover:opacity-90">
        <Icon name="plus" size={16} /> New chat
      </button>
      <DraftList />
      {error && <p role="alert" className="sticky top-0 z-10 mb-2 rounded-lg bg-error-soft p-2 text-xs text-error">{error}</p>}
      <input type="search" aria-label="Filter chats" placeholder="Filter chats, folders, agents" value={query}
        onChange={e => setQuery(e.target.value)} className="mb-2 w-full rounded-lg border border-border bg-panel px-3 py-2 text-xs" />
      {query.trim() && (
        <button
          type="button"
          onClick={() => useStore.getState().openGlobalSearch({ tab: 'all', query })}
          className="mb-3 flex w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-bg px-2.5 py-1.5 text-[11.5px] text-accent hover:bg-raised"
        >
          <Icon name="search" size={13} />
          Search messages & code ({IS_MAC ? '⌘K' : 'Ctrl K'})
        </button>
      )}
      {!ordered.length && <p className="px-2 text-xs leading-relaxed text-muted">{query ? 'No matching chat titles.' : 'Your chats will appear here, grouped by project.'}</p>}
      {pending.length > 0 && (
        <section className="mb-4">
          <h3 className="mb-1 px-2 text-xs font-semibold text-attention">Needs you · {pending.length}</h3>
          {pending.map(c => {
            const worktree = chatWorktreeLabel(c);
            return (
            <button key={c.id} onClick={() => activate({ kind: 'chat', id: c.id })} aria-current={active?.id === c.id}
              title={worktree ? `${c.title}\n${c.cwd}` : c.title}
              className="block w-full rounded-lg px-3 py-2 text-left hover:bg-raised aria-[current=true]:bg-hover">
              <span className="block truncate text-xs text-attention">
                {[chatAgentLabel(c.agent ?? 'claude-code'), projects.get(chatProject(c)), worktree].filter(Boolean).join(' · ')}
              </span>
              <span className="block truncate text-[13px]">{c.title}</span>
            </button>
            );
          })}
        </section>
      )}
      {pinned.length > 0 && (
        <section className="mb-4">
          <h3 className="mb-1 px-2 text-xs font-semibold text-accent">Pinned</h3>
          {pinned.map(c => renderChatRow(c, true, projects.get(chatProject(c))))}
        </section>
      )}
      {pinned.length > 0 && unpinned.length > 0 && (
        <h3 className="mb-2 px-2 text-xs font-semibold text-muted">Recent</h3>
      )}
      {folders(unpinned, true, 'recent')}
      {archived.length > 0 && <details
        open={showArchived}
        onToggle={e => {
          if (!query.trim()) setArchivedOpen(e.currentTarget.open);
        }}
        className="group/archive border-t border-border pb-3"
      >
        <summary className="flex cursor-pointer list-none items-center gap-2 px-2 py-3 text-xs font-medium text-muted hover:text-text">
          <Icon name="archive" size={15} /> Archived
          <span className="text-faint">{archived.length}</span>
          <Icon name="chevron" size={14} className="ml-auto transition-transform group-open/archive:rotate-90" />
        </summary>
        {showArchived && folders(archived, false, 'archived')}
      </details>}
    </div>
  );
}
