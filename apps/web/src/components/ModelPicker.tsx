import type { AgentModelChoice, ChatAgent } from '@agentvan/shared';
import { type KeyboardEvent, type RefObject, useRef, useState } from 'react';
import {
  agents,
  chatEffort,
  defaultModelChoice,
  effortChoices,
  effortLabel,
  findModelChoice,
  modelMatchesQuery,
  splitModelChoices,
} from '../chatModels.ts';
import { AgentLogo } from './AgentLogo.tsx';
import { Dropdown } from './Dropdown.tsx';
import { Icon } from './Icon.tsx';

export interface ModelChoice { model: string; effort: string; fast: boolean }

const row = 'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-hover focus-visible:bg-hover focus-visible:outline-none aria-checked:bg-hover';
const segment = 'flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted hover:text-text focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent aria-checked:bg-hover aria-checked:font-medium aria-checked:text-text disabled:opacity-40 disabled:hover:text-muted';

/** Agent, model, reasoning effort and speed for a new or existing chat, in one menu. */
export function ModelPicker({
  triggerRef,
  agent,
  models,
  value,
  change,
  selectAgent,
  available,
  missing,
  openGemini,
  disabled,
  allowDefaultModel = true,
  allowDefaultEffort = true,
  footerNote,
}: {
  triggerRef?: RefObject<HTMLButtonElement | null>;
  agent: ChatAgent;
  /** Models of the selected agent, one entry per family */
  models: readonly AgentModelChoice[];
  value: ModelChoice;
  change: (next: ModelChoice) => void;
  selectAgent?: (agent: ChatAgent) => void;
  available?: (agent: ChatAgent) => boolean;
  /** Why an unavailable agent cannot be chosen */
  missing?: (agent: ChatAgent) => string;
  /** Gemini has no chat yet; this continues in a terminal. Absent or false hides or disables the entry. */
  openGemini?: (() => void) | false;
  disabled: boolean;
  allowDefaultModel?: boolean;
  allowDefaultEffort?: boolean;
  footerNote?: string;
}) {
  const [query, setQuery] = useState('');
  const [showOlder, setShowOlder] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const { model, effort, fast } = value;
  const canSwitchAgent = Boolean(selectAgent && available && missing);
  const current = findModelChoice(models, model);
  const defaultChoice = defaultModelChoice(models);
  const isGemini = agent === 'gemini';
  const efforts = effortChoices(agent, models, model);
  const canFast = !isGemini && !!current?.fast;
  const words = query.trim().toLowerCase();
  const { primary, legacy } = splitModelChoices(models);
  const shown = words ? models.filter(m => modelMatchesQuery(m, words)) : primary;
  const modelLabel = model
    ? (current?.label ?? model)
    : isGemini
      ? 'CLI default'
      : (defaultChoice ? `Default (${defaultChoice.label})` : 'Default model');
  const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl ';

  function pick(next: string, close: () => void) {
    const options = effortChoices(agent, models, next);
    change({ model: next, effort: chatEffort(options, effort), fast: fast && !!findModelChoice(models, next)?.fast });
    setQuery('');
    if (!options.length) close();
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>, close: () => void) {
    const inSearch = event.target === search.current;
    const digit = (event.metaKey || event.ctrlKey) && !event.altKey && /^[1-9]$/.test(event.key) ? shown[+event.key - 1] : undefined;
    if (digit) {
      event.preventDefault();
      return pick(digit.value, close);
    }
    if (inSearch && event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (words && shown[0]) pick(shown[0].value, close);
      return;
    }
    const vertical = event.key === 'ArrowDown' || event.key === 'ArrowUp';
    const sideways = !inSearch && (event.key === 'ArrowLeft' || event.key === 'ArrowRight');
    if (!vertical && !sideways) return;
    // Arrow keys stay inside one column; left and right cross between columns.
    event.preventDefault();
    event.stopPropagation();
    const columns = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-column]')];
    const items = (column?: Element | null) => [...column?.querySelectorAll<HTMLElement>('[data-menu-item]:not(:disabled)') ?? []];
    const column = (event.target as HTMLElement).closest('[data-column]');
    if (sideways) {
      const step = event.key === 'ArrowRight' ? 1 : -1;
      for (let at = columns.indexOf(column as HTMLElement) + step; columns[at]; at += step) {
        const list = items(columns[at]);
        if (list.length) return (list.find(i => i.getAttribute('aria-checked') === 'true') ?? list[0])!.focus();
      }
      return;
    }
    const list = items(column);
    const at = list.indexOf(event.target as HTMLElement);
    if (inSearch) list[event.key === 'ArrowDown' ? 0 : list.length - 1]?.focus();
    else if (event.key === 'ArrowUp' && at === 0 && column?.contains(search.current)) search.current?.focus();
    else list[(at + (event.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
  }

  const showEffort = Boolean(effort && (efforts.length || !models.length));
  const showFast = Boolean(fast && (canFast || !models.length));
  const summary = [modelLabel, showEffort ? effortLabel(effort) : ''].filter(Boolean).join(' · ');
  if (disabled) {
    // The popover trigger cannot be disabled in place; show the choice without the menu.
    return <span className="flex min-w-0 items-center gap-1.5 rounded-lg border border-border bg-panel px-2 py-1.5 text-xs opacity-50">
      <AgentLogo agent={agent} />
      <span className="truncate"><span className="hidden @min-[520px]/chat:inline">{agents[agent]} · </span>{summary}</span>
      {showFast && <Icon name="bolt" size={12} className="text-attention" />}
    </span>;
  }
  return (
    <Dropdown
      triggerRef={triggerRef}
      label={canSwitchAgent ? 'Agent and model' : 'Model and reasoning'}
      triggerClassName="flex min-w-0 items-center gap-1.5 rounded-lg border border-border bg-panel px-2 py-1.5 text-xs hover:bg-raised aria-expanded:border-accent/70 aria-expanded:bg-raised"
      menuClassName={(isGemini ? (canSwitchAgent ? 'w-[380px]' : 'w-[332px]') : (canSwitchAgent ? 'w-[560px]' : 'w-[512px]')) + ' max-w-[calc(100vw-16px)] overflow-hidden! p-0!'}
      onOpenChange={opened => {
        setQuery('');
        setShowOlder(opened && Boolean(current?.legacy));
        if (opened) search.current?.focus();
      }}
      trigger={<>
        <AgentLogo agent={agent} />
        <span className="truncate"><span className="hidden @min-[520px]/chat:inline">{agents[agent]} · </span>{summary}</span>
        {showFast && <Icon name="bolt" size={12} className="text-attention" />}
        <Icon name="chevron" size={11} className="rotate-90 text-faint" />
      </>}
    >
      {close => (
        <div onKeyDown={event => onKeyDown(event, close)}>
          <div className="flex h-[288px]">
            {canSwitchAgent && (
              <div data-column role="group" aria-label="Agent" className="flex w-12 shrink-0 flex-col items-center gap-1 border-r border-border py-2">
                {(Object.keys(agents) as ChatAgent[]).map(kind => {
                  if (kind === 'gemini' && !available!('gemini') && openGemini !== undefined) {
                    return (
                      <button key={kind} type="button" role="menuitem" data-menu-item aria-label="Gemini, opens a terminal" title="Gemini · Open terminal…"
                        disabled={!openGemini} onClick={() => { close(); if (openGemini) openGemini(); }}
                        className="mt-auto flex size-9 items-center justify-center rounded-lg hover:bg-hover focus-visible:bg-hover focus-visible:outline-none disabled:opacity-35">
                        <AgentLogo agent="gemini" size={24} />
                      </button>
                    );
                  }
                  return (
                    <button key={kind} type="button" role="menuitemradio" data-menu-item aria-checked={kind === agent}
                      aria-label={agents[kind]} title={available!(kind) ? agents[kind] : `${agents[kind]} ${missing!(kind)}`}
                      disabled={!available!(kind)} onClick={() => { if (kind !== agent) selectAgent!(kind); setQuery(''); setShowOlder(false); search.current?.focus(); }}
                      className="group relative flex size-9 items-center justify-center rounded-lg hover:bg-hover focus-visible:bg-hover focus-visible:outline-none disabled:opacity-35">
                      <AgentLogo agent={kind} size={24} />
                      <span className="absolute -right-1.5 h-5 w-0.5 rounded-full bg-accent opacity-0 group-aria-checked:opacity-100" />
                    </button>
                  );
                })}
              </div>
            )}
            <div data-column className="flex min-w-0 flex-1 flex-col">
              <label className="mx-2 mt-1 flex items-center gap-2 border-b border-border px-1 py-2 text-faint focus-within:border-accent">
                <Icon name="search" size={14} />
                <input ref={search} value={query} onChange={e => setQuery(e.target.value)} aria-label="Search models"
                  placeholder={`Search ${agents[agent]} models…`} spellCheck={false} autoComplete="off"
                  className="focus-visible:outline-none! min-w-0 flex-1 bg-transparent text-[13px] text-text outline-none placeholder:text-faint" />
              </label>
              <div role="group" aria-label="Model" className="min-h-0 flex-1 overflow-y-auto p-1.5">
                {!words && allowDefaultModel && (
                  <button type="button" role="menuitemradio" data-menu-item aria-checked={!model} className={row} onClick={() => pick('', close)}>
                    <span className="min-w-0 flex-1 truncate">{isGemini ? 'CLI default' : 'Default model'}
                      <span className="ml-2 text-[11.5px] text-faint">
                        {isGemini ? 'recommended' : defaultChoice ? `${defaultChoice.label} · CLI default` : 'set in the CLI'}
                      </span></span>
                    {!model && <Icon name="check" size={14} className="text-accent" />}
                  </button>
                )}
                {shown.map((m, index) => {
                  const selected = Boolean(model) && current?.value === m.value;
                  return (
                    <button key={m.value} type="button" role="menuitemradio" data-menu-item aria-checked={selected}
                      className={row} onClick={() => pick(m.value, close)}>
                      <AgentLogo agent={agent} />
                      <span className="min-w-0 flex-1 truncate" title={m.resolvedModel ?? m.value}>{m.label}</span>
                      {words && m.legacy && <span className="shrink-0 text-[10.5px] text-faint">older</span>}
                      {m.fast && <span title="Fast tier available"><Icon name="bolt" size={12} className="text-faint" /></span>}
                      {selected && <Icon name="check" size={14} className="text-accent" />}
                      {index < 9 && <kbd className="shrink-0 rounded bg-raised px-1.5 py-0.5 font-sans text-[10.5px] tabular-nums text-faint">{mod}{index + 1}</kbd>}
                    </button>
                  );
                })}
                {!words && legacy.length > 0 && (
                  <div className="mt-1 border-t border-border/60 pt-1">
                    <button type="button" role="menuitem" data-menu-item aria-expanded={showOlder}
                      onClick={() => setShowOlder(v => !v)}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-muted hover:bg-hover hover:text-text focus-visible:bg-hover focus-visible:outline-none">
                      <Icon name="chevron" size={11} className={`transition-transform ${showOlder ? 'rotate-90' : ''}`} />
                      <span className="flex-1">Older versions</span>
                      <span className="tabular-nums text-[11px] text-faint">{legacy.length}</span>
                    </button>
                    {showOlder && legacy.map(m => {
                      const selected = Boolean(model) && current?.value === m.value;
                      return (
                        <button key={m.value} type="button" role="menuitemradio" data-menu-item aria-checked={selected}
                          className={row} onClick={() => pick(m.value, close)}>
                          <AgentLogo agent={agent} />
                          <span className="min-w-0 flex-1 truncate" title={m.resolvedModel ?? m.value}>{m.label}</span>
                          {selected && <Icon name="check" size={14} className="text-accent" />}
                        </button>
                      );
                    })}
                  </div>
                )}
                {!shown.length && !legacy.length && <p className="px-2 py-3 text-xs leading-relaxed text-faint">
                  {words ? 'No matching models.' : `${agents[agent]} has not reported its models yet. The CLI default is used.`}
                </p>}
                {words && !shown.length && legacy.length > 0 && <p className="px-2 py-3 text-xs leading-relaxed text-faint">
                  No matching models.
                </p>}
              </div>
            </div>
            {!isGemini && <div data-column role="group" aria-label="Reasoning effort" className="flex w-40 shrink-0 flex-col border-l border-border">
              <div className="flex items-baseline justify-between gap-2 px-3 pb-1 pt-3 text-xs">
                <span className="text-muted">Reasoning</span>
                <span className="truncate text-faint" title={modelLabel}>{current?.label ?? defaultChoice?.label ?? 'Default'}</span>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                {efforts.length > 0 && allowDefaultEffort && (
                  <button type="button" role="menuitemradio" data-menu-item aria-checked={!effort} className={row}
                    onClick={() => { change({ ...value, effort: '' }); close(); }}>
                    <span className="flex-1">Default</span>
                    {!effort && <Icon name="check" size={14} className="text-accent" />}
                  </button>
                )}
                {efforts.map(level => (
                  <button key={level} type="button" role="menuitemradio" data-menu-item aria-checked={level === effort} className={row}
                    onClick={() => { change({ ...value, effort: level }); close(); }}>
                    <span className="flex-1">{effortLabel(level)}</span>
                    {level === effort && <Icon name="check" size={14} className="text-accent" />}
                  </button>
                ))}
                {!efforts.length && <p className="px-2 py-2 text-xs leading-relaxed text-faint">
                  {model ? 'This model has a fixed reasoning level.' : 'Choose a model to set its reasoning level.'}
                </p>}
              </div>
            </div>}
          </div>
          <div className="flex items-center gap-3 border-t border-border px-2 py-1.5">
            {!isGemini && <div role="radiogroup" aria-label="Speed" className="flex gap-0.5 rounded-lg border border-border p-0.5"
              title={canFast ? 'Fast runs on the priority tier and uses more of your plan' : 'A faster tier is not available for this choice'}>
              <button type="button" role="radio" aria-checked={!fast || !canFast} className={segment}
                onClick={() => change({ ...value, fast: false })}>Standard</button>
              <button type="button" role="radio" aria-checked={fast && canFast} disabled={!canFast} className={segment}
                onClick={() => change({ ...value, fast: true })}><Icon name="bolt" size={12} /> Fast</button>
            </div>}
            <span className="ml-auto truncate px-1 text-[11.5px] text-faint">
              {footerNote ?? (isGemini ? 'Verified against the live Gemini session before sending' : canSwitchAgent ? 'Can be changed between messages' : 'Applies from the next message')}
            </span>
          </div>
        </div>
      )}
    </Dropdown>
  );
}
