import { useEffect, useRef, useState } from 'react';
import {
  CHAT_BYTE_LIMIT, CHAT_FILE_LIMIT, CHAT_TEXT_LIMIT,
  type ChatAttachment, type ChatCheckout, type ChatPermission,
} from '@agentvan/shared';
import { api } from '../api.ts';
import { Icon } from './Icon.tsx';

type DraftFile = ChatAttachment & { bytes: number; image?: string };

async function readFile(file: File): Promise<DraftFile> {
  if (!file.size) throw new Error('Empty files cannot be attached.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const image = ['image/png', 'image/jpeg', 'image/webp'].includes(file.type) ? file.type : undefined;
  if (!image) {
    if (bytes.length > CHAT_TEXT_LIMIT || bytes.includes(0)) throw new Error('Use PNG, JPEG, WebP or UTF-8 text up to 128 KiB.');
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new Error('Use PNG, JPEG, WebP or UTF-8 text files.'); }
  }
  let raw = '';
  for (let i = 0; i < bytes.length; i += 16384) raw += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return { name: file.name, data: btoa(raw), bytes: bytes.length, image };
}

export function useAttachments(setError: (message: string) => void) {
  const [files, setFiles] = useState<DraftFile[]>([]);
  const [reading, setReading] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  async function add(list: FileList) {
    if (!list.length || reading) return;
    const incoming = Array.from(list);
    if (incoming.length + files.length > CHAT_FILE_LIMIT) return setError('Attach up to four files per message.');
    const total = files.reduce((n, f) => n + f.bytes, 0) + incoming.reduce((n, f) => n + f.size, 0);
    if (total > CHAT_BYTE_LIMIT) return setError('Attachments exceed 4 MiB.');
    setReading(true);
    setError('');
    try {
      const next = [...files, ...await Promise.all(incoming.map(readFile))];
      if (next.reduce((n, f) => n + (f.image ? 0 : f.bytes), 0) > CHAT_TEXT_LIMIT) throw new Error('Text attachments exceed 128 KiB.');
      setFiles(next);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not read the selected file.'); }
    finally { setReading(false); }
  }
  return { files, reading, picker, add, clear: () => setFiles([]),
    remove: (index: number) => { setFiles(current => current.filter((_, i) => i !== index)); setError(''); },
    payload: files.length ? files.map(({ name, data }) => ({ name, data })) : undefined };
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
        <button disabled={disabled || draft.reading} aria-label={'Remove ' + f.name} onClick={() => draft.remove(i)}
          className="rounded p-1 hover:bg-raised hover:text-text"><Icon name="close" size={13} /></button>
      </div>
    ))}
    {draft.reading && <span>Reading files…</span>}
  </div>;
}

const control = 'relative flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-muted hover:bg-hover hover:text-text focus-within:ring-1 focus-within:ring-accent';
const select = 'absolute inset-0 h-full w-full cursor-pointer appearance-none opacity-0 disabled:cursor-default';

export function CheckoutPicker({ cwd, change, browse, disabled }: {
  cwd: string; change?: (path: string) => void; browse: () => void; disabled: boolean;
}) {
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
    const debounce = setTimeout(refresh, 300);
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
  const choices = result?.folder === cwd ? result.choices : [];
  const current = choices.find(c => c.current);
  const label = current ? 'Current checkout · ' + current.branch : cwd ? cwd.split('/').filter(Boolean).pop() || cwd : 'Current checkout';
  return <div className={control} title={cwd || 'Select a project folder'}>
    <Icon name="branch" size={14} className="shrink-0" />
    <span className="truncate">{label}</span>
    {change && <>
      <Icon name="chevron" size={11} className="shrink-0 rotate-90" />
      <select aria-label="Checkout" className={select} disabled={disabled} value=""
        onChange={e => e.target.value === 'browse' ? browse() : change(e.target.value)}>
        <option value="">{label}</option>
        {choices.filter(c => !c.current).map(c => <option key={c.path} value={c.path}>{c.branch} · {c.path}</option>)}
        <option value="browse">Choose folder…</option>
      </select>
    </>}
  </div>;
}

export function PermissionPicker({ value, change, disabled }: {
  value: ChatPermission; change: (mode: ChatPermission) => void; disabled: boolean;
}) {
  const deny = 'Read only';
  return <div className={control + ' shrink-0'} title="Permissions for the next message and follow-ups">
    <Icon name="shield" size={14} className="shrink-0" />
    <span>{value === 'ask' ? 'Ask before edits' : deny}</span>
    <Icon name="chevron" size={11} className="rotate-90" />
    <select aria-label="Permissions" className={select} disabled={disabled} value={value}
      onChange={e => change(e.target.value as ChatPermission)}>
      <option value="ask">Ask before edits</option>
      <option value="deny-edits">{deny}</option>
    </select>
  </div>;
}
