import { type Ref, type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  CHAT_FILE_LIMIT, type ChatAgent, type ChatCheckout, type ChatPermission, type ChatToolProfile,
} from '@agentvan/shared';
import { payload, type DraftFile } from './AnswerFiles.tsx';
import type { ChatDraft } from '../chatDrafts.ts';
import {
  formatAttachmentSize,
  isPathMismatch,
  prepareComposerFiles,
  replacePathWithAttachmentLabel,
  validateAndPartitionChatFiles,
  type ExternalPathHint,
  type StagedDraftUpload,
  type UploadProgress,
} from '../chatExternalFiles.ts';
import { api } from '../api.ts';
import { Icon } from './Icon.tsx';

export interface PendingNameMismatch {
  hint: ExternalPathHint;
  selectedName: string;
  bytes: number;
  prepared: { inline: DraftFile[]; uploads: StagedDraftUpload[] };
}

export function useAttachments(setError: (message: string) => void, content: ChatDraft, setDraft: (next: ChatDraft) => void,
  agent: ChatAgent, allowLargeText: boolean, input: RefObject<HTMLTextAreaElement | null>) {
  const draft = { ...content, setDraft, setText: (text: string) => setDraft({ ...content, text }) };
  const { files, uploads = [] } = draft;
  const setFiles = (files: DraftFile[]) => setDraft({ ...content, files });
  const setUploads = (uploads: StagedDraftUpload[]) => setDraft({ ...content, uploads });
  const [reading, setReading] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const hintPicker = useRef<HTMLInputElement>(null);
  const totalCount = files.length + uploads.length;

  const pending = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    setReading(false);
    return () => { pending.current = null; };
  }, [agent]);

  async function add(source: FileList | DataTransfer, pathsOnly = false) {
    if (reading || pending.current) return;
    const request = pending.current = Symbol();
    setReading(true);
    setError('');
    try {
      const { next, caret } = await prepareComposerFiles(content, source, {
        agent, pathsOnly, allowLargeText, pathForFile: window.agentvanDesktop?.pathForFile,
        selectionStart: input.current?.selectionStart, selectionEnd: input.current?.selectionEnd,
      });
      if (pending.current !== request) return;
      draft.setDraft(next);
      if (caret !== undefined) requestAnimationFrame(() => {
        if (input.current?.value !== next.text) return;
        input.current.focus();
        input.current.setSelectionRange(caret, caret);
      });
    } catch (e) {
      if (pending.current === request) setError(e instanceof Error ? e.message : 'Could not read the selected file.');
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setReading(false);
      }
    }
  }

  async function pickForHint(file: File, hint: ExternalPathHint): Promise<{ mismatch?: PendingNameMismatch; attached?: boolean }> {
    if (reading) return {};
    setReading(true);
    setError('');
    try {
      const prepared = await validateAndPartitionChatFiles(files, uploads, [file], { allowLargeText });
      if (isPathMismatch(hint.expectedName, file.name)) {
        return {
          mismatch: {
            hint,
            selectedName: file.name,
            bytes: file.size,
            prepared,
          },
        };
      }
      draft.setDraft({
        ...content,
        text: replacePathWithAttachmentLabel(draft.text, hint, file.name),
        files: [...files, ...prepared.inline],
        uploads: [...uploads, ...prepared.uploads],
      });
      return { attached: true };
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not read the selected file.');
      return {};
    } finally {
      setReading(false);
    }
  }

  function confirmMismatch(pending: PendingNameMismatch) {
    draft.setDraft({
      ...content,
      text: replacePathWithAttachmentLabel(draft.text, pending.hint, pending.selectedName),
      files: [...files, ...pending.prepared.inline],
      uploads: [...uploads, ...pending.prepared.uploads],
    });
    setError('');
  }

  return {
    ...draft,
    uploads,
    totalCount,
    hasFiles: totalCount > 0,
    hasUploads: uploads.length > 0,
    reading,
    picker,
    hintPicker,
    add,
    pickForHint,
    confirmMismatch,
    remove: (index: number) => { setFiles(files.filter((_, i) => i !== index)); setError(''); },
    removeUpload: (index: number) => { setUploads(uploads.filter((_, i) => i !== index)); setError(''); },
    clearUploads: () => { setUploads([]); setError(''); },
    payload: payload(files),
  };
}

type Files = { draft: ReturnType<typeof useAttachments>; disabled: boolean; allowLargeText?: boolean };

export function InsertPathButton({ draft, disabled }: Files) {
  const picker = useRef<HTMLInputElement>(null);
  return <>
    <input hidden ref={picker} multiple type="file" disabled={disabled}
      onChange={e => {
        if (e.currentTarget.files?.length) void draft.add(e.currentTarget.files, true);
        e.currentTarget.value = '';
      }} />
    <button type="button" aria-label="Insert file path" title="Insert file path · Shares the path as text without uploading a copy"
      className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-raised hover:text-text disabled:opacity-40"
      disabled={disabled} onClick={() => picker.current?.click()}>
      <Icon name="link" size={17} />
    </button>
  </>;
}

export function AttachButton({ draft, disabled, allowLargeText }: Files) {
  const title = allowLargeText
    ? 'Attach images (up to 4 MiB) or UTF-8 text files (up to 20 MiB) · Up to 4 files'
    : 'Attach images or text files · Up to 4 files, 4 MiB total';
  return <>
    <input hidden ref={draft.picker} multiple type="file" disabled={disabled || draft.reading}
      onChange={e => {
        if (e.currentTarget.files) void draft.add(e.currentTarget.files);
        e.currentTarget.value = '';
      }} />
    <button type="button" aria-label="Attach files" title={title}
      className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-raised hover:text-text disabled:opacity-40"
      disabled={disabled || draft.reading || draft.totalCount >= CHAT_FILE_LIMIT} onClick={() => draft.picker.current?.click()}>
      <Icon name="paperclip" size={18} />
    </button>
  </>;
}

export function DraftFiles({ draft, disabled }: Files) {
  if (!draft.hasFiles && !draft.reading) return null;
  return <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted">
    {draft.files.map((f, i) => (
      <div key={'inline-' + i} className="flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-border bg-panel p-1 pr-2">
        {f.image ? <img src={'data:' + f.image + ';base64,' + f.data} alt="" className="size-9 rounded object-cover" />
          : <Icon name="paperclip" size={15} className="ml-1 shrink-0" />}
        <span className="max-w-44 truncate text-text" title={f.name}>{f.name}</span>
        <span className="shrink-0 text-[11px]">{formatAttachmentSize(f.bytes)}</span>
        <button type="button" disabled={disabled || draft.reading} aria-label={'Remove ' + f.name} onClick={() => draft.remove(i)}
          className="rounded p-1 hover:bg-raised hover:text-text"><Icon name="close" size={13} /></button>
      </div>
    ))}
    {draft.uploads.map((f, i) => (
      <div key={'upload-' + i} className="flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-accent/40 bg-panel p-1 pr-2">
        <Icon name="paperclip" size={15} className="ml-1 shrink-0 text-accent" />
        <span className="max-w-44 truncate text-text" title={f.name}>{f.name}</span>
        <span className="shrink-0 text-[11px]">{formatAttachmentSize(f.bytes)}</span>
        <span className="shrink-0 rounded bg-raised px-1.5 py-0.5 text-[10px] text-accent">Private copy</span>
        <button type="button" disabled={disabled || draft.reading} aria-label={'Remove ' + f.name} onClick={() => draft.removeUpload(i)}
          className="rounded p-1 hover:bg-raised hover:text-text"><Icon name="close" size={13} /></button>
      </div>
    ))}
    {draft.reading && <span>Reading files…</span>}
  </div>;
}

export function ExternalPathHintBanner({
  hint,
  onSendPrompt,
  disabled,
  onAttach,
  onSendAsText,
  onCancel,
}: {
  hint: ExternalPathHint;
  onSendPrompt?: boolean;
  disabled: boolean;
  onAttach: () => void;
  onSendAsText: () => void;
  onCancel: () => void;
}) {
  return (
    <div role="region" aria-label="External file path detected" className="mb-3 rounded-xl border border-accent/40 bg-panel px-3 py-2.5 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium text-text">
            Attach external file <span className="font-mono text-accent">{hint.expectedName}</span>?
          </p>
          <p className="text-muted">
            {onSendPrompt
              ? 'Claude Chat runs in restricted mode and cannot read files outside this project directly. Choose the file to share a temporary private copy for this turn, or send the path as plain text.'
              : 'Claude runs in restricted mode. Select this file to attach a temporary private copy for this turn — pasting a path never reads disk.'}
          </p>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" disabled={disabled} onClick={onAttach}
          className="rounded-lg bg-accent px-2.5 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90 disabled:opacity-50">
          Attach file
        </button>
        <button type="button" disabled={disabled} onClick={onSendAsText}
          className="rounded-lg border border-border bg-bg px-2.5 py-1.5 text-xs font-medium text-text hover:bg-raised disabled:opacity-50">
          Send as text
        </button>
        <button type="button" disabled={disabled} onClick={onCancel}
          className="rounded-lg px-2 py-1.5 text-xs text-muted hover:bg-raised hover:text-text disabled:opacity-50">
          Cancel
        </button>
      </div>
    </div>
  );
}

export function FileNameMismatchBanner({
  mismatch,
  disabled,
  onConfirm,
  onRepick,
  onCancel,
}: {
  mismatch: PendingNameMismatch;
  disabled: boolean;
  onConfirm: () => void;
  onRepick: () => void;
  onCancel: () => void;
}) {
  return (
    <div role="alertdialog" aria-label="Different file selected" className="mb-3 rounded-xl border border-attention/50 bg-panel px-3 py-2.5 text-xs">
      <p className="font-medium text-text">
        Selected <span className="font-mono">{mismatch.selectedName}</span> ({formatAttachmentSize(mismatch.bytes)}), which differs from <span className="font-mono">{mismatch.hint.expectedName}</span> in your message.
      </p>
      <p className="mt-1 text-muted">
        Confirming replaces the pasted path with an attachment label for <span className="font-mono">{mismatch.selectedName}</span>.
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" disabled={disabled} onClick={onConfirm}
          className="rounded-lg bg-accent px-2.5 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90 disabled:opacity-50">
          Use {mismatch.selectedName}
        </button>
        <button type="button" disabled={disabled} onClick={onRepick}
          className="rounded-lg border border-border bg-bg px-2.5 py-1.5 text-xs font-medium text-text hover:bg-raised disabled:opacity-50">
          Choose another file
        </button>
        <button type="button" disabled={disabled} onClick={onCancel}
          className="rounded-lg px-2 py-1.5 text-xs text-muted hover:bg-raised hover:text-text disabled:opacity-50">
          Cancel
        </button>
      </div>
    </div>
  );
}

export function UploadProgressBanner({
  progress,
  onCancel,
}: {
  progress: UploadProgress;
  onCancel: () => void;
}) {
  return (
    <div role="status" className="mb-3 flex items-center gap-3 rounded-xl border border-border bg-panel px-3 py-2 text-xs">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-center justify-between gap-2 text-muted">
          <span className="truncate text-text">
            Uploading {progress.name}{progress.count > 1 ? ` (${progress.index}/${progress.count})` : ''}…
          </span>
          <span className="shrink-0 tabular-nums">{progress.percent}%</span>
        </div>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-raised">
          <div className="h-full bg-accent transition-[width] duration-150" style={{ width: `${progress.percent}%` }} />
        </div>
      </div>
      <button type="button" onClick={onCancel}
        className="shrink-0 rounded-lg border border-border bg-bg px-2.5 py-1 text-xs font-medium text-text hover:bg-raised">
        Cancel
      </button>
    </div>
  );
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
