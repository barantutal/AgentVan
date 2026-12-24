import { useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import type { ChatAgent, ChatSlashCommand, ChatToolProfile, ChatTurn } from '@agentvan/shared';
import { useProviderCommands } from './ProviderCommands.tsx';
import { agents } from '../chatModels.ts';
import { api } from '../api.ts';
import { composerCommands, searchCommands, type AppCommand, type ComposerCommand } from '../chatCommands.ts';
import { fileMention, slashMention } from '../chatTools.ts';

export function useChatShortcuts(cwd: string, turns: ChatTurn[] | undefined, input: RefObject<HTMLTextAreaElement | null>,
  text: string, edit: (value: string) => void, locked: boolean, { live, agent, profile, unavailable, run, limits }: {
    live?: ChatSlashCommand[];
    agent: ChatAgent;
    profile: ChatToolProfile;
    limits: (rest: string) => void;
    unavailable: Partial<Record<AppCommand, string>>;
    run: (name: AppCommand, rest: string) => void;
  }) {
  const [caret, setCaret] = useState(-1);
  const [index, setIndex] = useState(0);
  const [history, setHistory] = useState<{ prompts: string[]; index: number }>();
  const [listing, setListing] = useState<{ cwd: string; files: string[]; failed?: boolean }>();
  const menuId = useId();
  const selected = useRef<HTMLButtonElement>(null);
  const slash = !locked && caret >= 0 ? slashMention(text, caret) : undefined;
  const { commands, hint } = useProviderCommands(agent, cwd, profile, !!slash, !!turns, live);
  const provider = agents[agent];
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
  const slashMatches = slash ? searchCommands(composerCommands(commands, unavailable), slash.query) : [];
  const active = slashMatches[index] ? index : 0;
  useEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest' });
  }, [active, slash?.query, provider]);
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
  function chooseCommand(cmd: ComposerCommand) {
    if (!slash) return;
    const rest = text.slice(slash.end).trimStart();
    if (cmd.source === 'app') {
      if (!cmd.unavailable) run(cmd.name, rest);
      return;
    }
    if (agent !== 'antigravity' && cmd.name === 'usage-limits') return limits(rest);
    const prefix = '/' + cmd.name + ' ';
    const next = prefix + rest;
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
      else if (slashMatches.length && (up || down)) setIndex((active + slashMatches.length + (up ? -1 : 1)) % slashMatches.length);
      else if (slashMatches[active] && (e.key === 'Tab' || e.key === 'Enter')) {
        if (!e.repeat) chooseCommand(slashMatches[active]!);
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
    slashProps: slash ? {
      'aria-controls': menuId,
      'aria-autocomplete': 'list' as const,
      'aria-activedescendant': slashMatches.length ? menuId + '-' + active : undefined,
      onBlur: reset,
    } : {},
    change(value: string, position: number) {
      edit(value);
      setCaret(position);
      setIndex(0);
      setHistory(undefined);
    },
    menu: slash ? <div id={menuId} aria-label="Slash commands" role="listbox"
      className="absolute inset-x-0 bottom-full z-20 mb-2 max-h-[min(38vh,22rem)] overflow-y-auto overscroll-contain rounded-xl border border-border bg-panel p-1.5 text-xs shadow-lg">
      {!slashMatches.length && !hint && <p className="px-2 py-1 text-muted">No matching commands</p>}
      {slashMatches.map((cmd, i) => {
        const reason = cmd.source === 'app' && cmd.unavailable;
        const detail = reason || cmd.description;
        return <button role="option" id={menuId + '-' + i} ref={i === active ? selected : undefined}
          aria-selected={i === active} aria-disabled={!!reason} tabIndex={-1} type="button" key={cmd.name} title={detail}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left hover:bg-hover aria-selected:bg-raised aria-selected:text-accent aria-disabled:opacity-60"
          onMouseDown={e => e.preventDefault()} onClick={() => chooseCommand(cmd)}>
          <span className="max-w-1/2 truncate font-mono font-medium">/{cmd.name}{cmd.hint && <span className="text-muted"> {cmd.hint}</span>}</span>
          <span className="min-w-0 flex-1 truncate text-muted">{detail}</span>
          <span className="shrink-0 rounded-md border border-border px-1.5 py-0.5 text-[10px] text-muted">{cmd.source === 'app' ? 'AgentVan' : provider}</span>
        </button>;
      })}
      {hint && <p role="status" className="px-2 py-1 text-muted">{hint}</p>}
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
