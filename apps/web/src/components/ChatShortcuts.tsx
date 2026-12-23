import { useEffect, useState, type KeyboardEvent, type RefObject } from 'react';
import type { ChatSlashCommand, ChatTurn } from '@agentvan/shared';
import { api } from '../api.ts';
import { fileMention, slashMention } from '../chatTools.ts';

export function useChatShortcuts(cwd: string, turns: ChatTurn[] | undefined, input: RefObject<HTMLTextAreaElement | null>,
  text: string, edit: (value: string) => void, locked: boolean, commands?: readonly ChatSlashCommand[]) {
  const [caret, setCaret] = useState(-1);
  const [index, setIndex] = useState(0);
  const [history, setHistory] = useState<{ prompts: string[]; index: number }>();
  const [listing, setListing] = useState<{ cwd: string; files: string[]; failed?: boolean }>();
  const slash = !locked && commands?.length && caret >= 0 ? slashMention(text, caret) : undefined;
  const mention = !locked && !slash && cwd && caret >= 0 ? fileMention(text, caret) : undefined;
  const open = !!mention;
  useEffect(() => {
    if (!open) return;
    let active = true;
    setListing(undefined);
    api.chatFiles(cwd).then(files => {
      if (active) setListing({ cwd, files });
    }, () => { if (active) setListing({ cwd, files: [], failed: true }); });
    return () => { active = false; };
  }, [open, cwd]);
  const slashQuery = slash?.query.toLowerCase();
  const slashMatches = slashQuery !== undefined && commands
    ? commands.filter(cmd =>
      cmd.name.toLowerCase().includes(slashQuery) ||
      (cmd.description?.toLowerCase().includes(slashQuery) ?? false)).slice(0, 8)
    : [];
  const query = mention?.query.toLowerCase();
  const matches = query !== undefined && listing?.cwd === cwd
    ? listing.files.filter(file => file.toLowerCase().includes(query)).slice(0, 6) : [];
  function choose(file: string) {
    if (!mention) return;
    const path = /[\s"\\]/.test(file) ? JSON.stringify(file) : file;
    const start = text.slice(0, mention.start) + '@' + path + ' ';
    const next = start + text.slice(mention.end);
    if (next.length > 64000) return;
    edit(next);
    setCaret(-1);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(start.length, start.length);
    });
  }
  function chooseCommand(cmd: ChatSlashCommand) {
    if (!slash) return;
    const prefix = '/' + cmd.name + ' ';
    const next = prefix + text.slice(slash.end).replace(/^\s+/, '');
    if (next.length > 64000) return;
    edit(next);
    setCaret(-1);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(prefix.length, prefix.length);
    });
  }
  function keyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (locked || e.nativeEvent.isComposing) return false;
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
      reset();
      return false;
    }
    if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return false;
    const up = e.key === 'ArrowUp';
    const down = e.key === 'ArrowDown';
    if (slash) {
      if (e.key === 'Escape') setCaret(-1);
      else if (slashMatches.length && (up || down)) setIndex(i => (i + slashMatches.length + (up ? -1 : 1)) % slashMatches.length);
      else if (slashMatches[index] && (e.key === 'Tab' || e.key === 'Enter')) {
        if (!e.repeat) chooseCommand(slashMatches[index]!);
      } else return false;
      e.stopPropagation();
      e.preventDefault();
      return true;
    }
    if (mention) {
      if (e.key === 'Escape') setCaret(-1);
      else if (matches.length && (up || down)) setIndex(i => (i + matches.length + (up ? -1 : 1)) % matches.length);
      else if (matches[index] && (e.key === 'Tab' || e.key === 'Enter')) {
        if (!e.repeat) choose(matches[index]!);
      }
      else if (e.key !== 'Enter' || listing?.cwd === cwd) return false;
      e.stopPropagation();
      e.preventDefault();
      return true;
    }
    if (!(up || down) || (!history && (!up || text)) || !turns) return false;
    const prompts = history?.prompts ?? turns.flatMap(t => t.items.flatMap(item =>
      item.kind === 'user' && item.text.trim() ? [item.text] : [])).reverse();
    if (!prompts.length) return false;
    const cursor = Math.min(prompts.length - 1, (history?.index ?? -1) + (up ? 1 : -1));
    setHistory(cursor < 0 ? undefined : { prompts, index: cursor });
    edit(prompts[cursor] ?? '');
    setCaret(-1);
    e.preventDefault();
    return true;
  }
  function reset() { setHistory(undefined); setCaret(-1); }
  return {
    reset, keyDown,
    change(value: string, position: number) {
      edit(value);
      setCaret(position);
      setIndex(0);
      setHistory(undefined);
    },
    menu: slash ? <div aria-label="Slash commands" role="listbox"
      className="mb-2 rounded-lg border border-border bg-panel p-1 text-xs shadow-sm">
      <p className="px-2 py-1 text-muted">{slashMatches.length ? 'Slash commands · Tab or Enter to insert' : 'No matching commands'}</p>
      {slashMatches.map((cmd, i) => <button role="option" aria-selected={i === index} type="button" key={cmd.name}
        className="flex w-full items-baseline gap-2 rounded-md px-2 py-1.5 text-left hover:bg-hover aria-selected:bg-raised aria-selected:text-accent"
        onMouseDown={e => e.preventDefault()} onClick={() => chooseCommand(cmd)}>
        <span className="shrink-0 font-mono font-medium">/{cmd.name}{cmd.hint ? ' ' + cmd.hint : ''}</span>
        {cmd.description && <span className="min-w-0 flex-1 truncate text-faint">{cmd.description}</span>}
      </button>)}
    </div> : mention && <div aria-label="Project files" role="listbox"
      className="mb-2 rounded-lg border border-border bg-panel p-1 text-xs shadow-sm">
      <p className="px-2 py-1 text-muted">{listing?.cwd !== cwd ? 'Finding files…' : listing.failed ? 'Files unavailable' :
        matches.length ? 'Insert a project path · Tab to select' : 'No matching files'}</p>
      {matches.map((file, i) => <button role="option" aria-selected={i === index} type="button" key={file}
        className="block w-full truncate rounded-md px-2 py-1.5 text-left font-mono hover:bg-hover aria-selected:bg-raised aria-selected:text-accent"
        onMouseDown={e => e.preventDefault()} onClick={() => choose(file)}>{file}</button>)}
    </div>,
  };
}
