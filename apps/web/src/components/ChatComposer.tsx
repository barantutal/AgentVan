import { type Ref, useEffect, useRef, useState } from 'react';
import {
  CHAT_FILE_LIMIT, type ChatAgent, type ChatCheckout, type ChatPermission, type ChatToolProfile,
} from '@agentvan/shared';
import { payload, readFiles } from './AnswerFiles.tsx';
import type { ChatDraft } from '../chatDrafts.ts';
import { chatDrop } from '../chatTools.ts';
import { api } from '../api.ts';
import { Icon } from './Icon.tsx';

export function useAttachments(setError: (message: string) => void, content: ChatDraft, setDraft: (next: ChatDraft) => void) {
  const draft = { ...content, setDraft, setText: (text: string) => setDraft({ ...content, text }) };
  const { files } = draft;
  const [reading, setReading] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  async function add(source: FileList | DataTransfer) {
    if (reading) return;
    setReading(true);
    setError('');
    try {
      const incoming = 'items' in source
        ? chatDrop(source, draft.text, window.agentvanDesktop?.pathForFile)
        : { text: draft.text, files: source };
      if (incoming.files.length) {
        const added = await readFiles(files, incoming.files);
        draft.setDraft({ text: incoming.text, files: [...files, ...added] });
      } else if (incoming.text !== draft.text) draft.setText(incoming.text);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not read the selected file.'); }
    finally { setReading(false); }
  }
  return { ...draft, reading, picker, add,
    remove: (index: number) => { setDraft({ ...content, files: files.filter((_, i) => i !== index) }); setError(''); },
    payload: payload(files) };
}

type Files = { draft: ReturnType<typeof useAttachments>; disabled: boolean };

export function AttachButton({ draft, disabled }: Files) {
  return <>
    <input hidden ref={draft.picker} multiple type="file" disabled={disabled || draft.reading}
      onChange={e => {
        if (e.currentTarget.files) void draft.add(e.currentTarget.files);
        e.currentTarget.value = '';
      }} />
    <button type="button" aria-label="Attach files" title="Attach images or text files · Up to 4 files, 4 MiB total"
      className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-raised hover:text-text disabled:opacity-40"
      disabled={disabled || draft.reading || draft.files.length >= CHAT_FILE_LIMIT} onClick={() => draft.picker.current?.click()}>
      <Icon name="paperclip" size={18} />
    </button>
  </>;
}

export function DraftFiles({ draft, disabled }: Files) {
  if (!draft.files.length && !draft.reading) return null;
  return <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted">
    {draft.files.map((f, i) => (
      <div key={i} className="flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-border bg-panel p-1 pr-2">
        {f.image ? <img src={'data:' + f.image + ';base64,' + f.data} alt="" className="size-9 rounded object-cover" />
          : <Icon name="paperclip" size={15} className="ml-1 shrink-0" />}
        <span className="max-w-36 truncate text-text" title={f.name}>{f.name}</span>
        <span className="shrink-0 text-[11px]">{Math.ceil(f.bytes / 1024)} KiB</span>
        <button type="button" disabled={disabled || draft.reading} aria-label={'Remove ' + f.name} onClick={() => draft.remove(i)}
          className="rounded p-1 hover:bg-raised hover:text-text"><Icon name="close" size={13} /></button>
      </div>
    ))}
    {draft.reading && <span>Reading files…</span>}
  </div>;
}

const control = 'relative flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-muted hover:bg-hover hover:text-text focus-within:ring-1 focus-within:ring-accent';
const select = 'absolute inset-0 h-full w-full cursor-pointer appearance-none opacity-0 disabled:cursor-default';

export function useChatCheckouts(cwd: string) {
  const [result, setResult] = useState<{ folder: string; choices: ChatCheckout[] }>();
  useEffect(() => {
    if (!cwd) return;
    let live = true;
    let pending = false;
    // Git can switch branches inside the same folder, including from the chat shell.
    async function refresh() {
      if (document.hidden || pending) return;
      pending = true;
      try {
        const choices = await api.chatCheckouts(cwd);
        if (live) setResult({ folder: cwd, choices });
      } catch { /* Keep the last checkout during a temporary disconnect. */ }
      finally { pending = false; }
    }
    const debounce = setTimeout(refresh, 150);
    const poll = setInterval(refresh, 5000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      live = false;
      clearTimeout(debounce);
      clearInterval(poll);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [cwd]);
  const exact = result?.folder === cwd;
  const matched = !exact ? result?.choices.find(c => c.path === cwd) : undefined;
  const choices = exact
    ? result!.choices
    : matched
      ? result!.choices.map(c => ({ ...c, current: c.path === cwd }))
      : [];
  const current = choices.find(c => c.current);
  const repoRoot = current && current.main === false && current.repoRoot ? current.repoRoot : undefined;
  return { choices, current, repoRoot };
}

export function CheckoutPicker({ cwd, checkouts, change, browse, disabled }: {
  cwd: string; checkouts?: ReturnType<typeof useChatCheckouts>; change?: (path: string) => void; browse: () => void; disabled: boolean;
}) {
  const internal = useChatCheckouts(checkouts ? '' : cwd);
  const { choices, current } = checkouts ?? internal;
  const label = current
    ? (current.main === false ? 'Worktree · ' : 'Current checkout · ') + current.branch
    : cwd ? cwd.split('/').filter(Boolean).pop() || cwd : 'Current checkout';
  return <div className={control} title={cwd || 'Select a project folder'}>
    <Icon name="branch" size={14} className="shrink-0" />
    <span className="truncate">{label}</span>
    {change && <>
      <Icon name="chevron" size={11} className="shrink-0 rotate-90" />
      <select aria-label="Checkout" className={select} disabled={disabled} value=""
        onChange={e => e.target.value === 'browse' ? browse() : change(e.target.value)}>
        <option value="">{label}</option>
        {choices.filter(c => !c.current).map(c => (
          <option key={c.path} value={c.path}>
            {(c.main ? 'Main · ' : 'Worktree · ') + c.branch + ' · ' + c.path}
          </option>
        ))}
        <option value="browse">Choose folder…</option>
      </select>
    </>}
  </div>;
}

export function toolProfileShortLabel(agent: ChatAgent, profile: ChatToolProfile): string {
  if (agent === 'codex' && profile === 'files') return 'Local';
  return profile[0]!.toUpperCase() + profile.slice(1);
}

export function toolProfileOptions(agent: ChatAgent): ReadonlyArray<{ value: ChatToolProfile; label: string }> {
  const codex = agent === 'codex';
  return [
    { value: 'files', label: codex ? 'Local · Files and shell' : 'Files · Files and questions' },
    { value: 'core', label: 'Core · Files, shell and web search' },
    { value: 'lean', label: `Lean · Core plus subagents${agent === 'claude-code' ? ' and Chrome' : ''}` },
    {
      value: 'full',
      label: `Full · Lean plus ${codex ? 'browser, apps, plugins and MCP' : agent === 'antigravity' ? 'skills, rules and configured MCP servers' : 'configured MCP servers'}`,
    },
  ];
}

export function ChatTools({ ref, value, change, disabled, readOnly, agent }: {
  ref?: Ref<HTMLSelectElement>;
  agent: ChatAgent;
  value: ChatToolProfile; change: (profile: ChatToolProfile) => void; disabled: boolean; readOnly: boolean;
}) {
  const label = agent === 'codex' ? 'Codex' : agent === 'antigravity' ? 'Antigravity' : agent === 'gemini' ? 'Gemini' : 'Claude';
  return <div className={control + ' shrink-0'} title={readOnly ? 'Read only limits tools to local inspection' : label + ' tools for this chat'}>
    <Icon name="terminal" size={14} />
    <span>{toolProfileShortLabel(agent, value)}</span>
    <Icon name="chevron" size={11} className="rotate-90" />
    <select ref={ref} aria-label={label + ' tool profile'} className={select} disabled={disabled || readOnly} value={value}
      onChange={e => change(e.target.value as ChatToolProfile)}>
      {toolProfileOptions(agent).map(option => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  </div>;
}

export const modes: Record<ChatPermission, string> = {
  supervised: 'Supervised',
  ask: 'Ask before edits',
  plan: 'Plan',
  'deny-edits': 'Read only',
  'accept-edits': 'Accept edits',
  auto: 'Auto',
  full: 'Full access',
};

export function PermissionPicker({ ref, value, change, disabled, supervisedCapable, planCapable, readOnlyOnly, label = 'Permissions' }: {
  ref?: Ref<HTMLSelectElement>;
  value: ChatPermission; change: (mode: ChatPermission) => void; disabled: boolean; supervisedCapable: boolean; planCapable?: boolean; readOnlyOnly?: boolean; label?: string;
}) {

  const hint = readOnlyOnly ? 'Gemini Chat currently runs in Read only mode.'
    : supervisedCapable && value === 'ask' ? 'Only edits can be approved. Choose Supervised to review commands and extra access.'
    : 'Permissions for the next message and follow-ups';
  return <div className={control + ' shrink-0'} title={hint}>
    <Icon name="shield" size={14} className="shrink-0" />
    <span>{modes[value]}</span>
    {!readOnlyOnly && <>
      <Icon name="chevron" size={11} className="rotate-90" />
      <select ref={ref} aria-label={label} className={select} disabled={disabled} value={value}
        onChange={e => change(e.target.value as ChatPermission)}>
        {supervisedCapable && <option value="supervised">{modes.supervised}</option>}
        <option value="ask">{modes.ask}</option>
        {planCapable && <option value="plan">{modes.plan}</option>}
        <option value="deny-edits">{modes['deny-edits']}</option>
        <option value="accept-edits">{modes['accept-edits']}</option>
        <option value="auto">{modes.auto}</option>
        {supervisedCapable && <option value="full">{modes.full} · one turn</option>}
      </select>
    </>}
  </div>;
}
