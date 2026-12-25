import { useRef, useState } from 'react';
import { chatDrop } from '../chatTools.ts';
import { CHAT_BYTE_LIMIT, CHAT_FILE_LIMIT, CHAT_TEXT_LIMIT, type ChatAttachment } from '@agentvan/shared';

export type DraftFile = ChatAttachment & { bytes: number; image?: string };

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

export async function readFiles(existing: DraftFile[], list: FileList | File[] | DataTransfer) {
  // Answer and phone inputs only accept attachments, never local folder paths.
  const incoming = 'items' in list ? chatDrop(list, '').files : Array.from(list);
  if (incoming.length + existing.length > CHAT_FILE_LIMIT) throw new Error('Attach up to four files in total.');
  const total = existing.reduce((n, f) => n + f.bytes, 0) + incoming.reduce((n, f) => n + f.size, 0);
  if (total > CHAT_BYTE_LIMIT) throw new Error('Attachments exceed 4 MiB.');
  const added = await Promise.all(incoming.map(readFile));
  if ([...existing, ...added].reduce((n, f) => n + (f.image ? 0 : f.bytes), 0) > CHAT_TEXT_LIMIT) {
    throw new Error('Text attachments exceed 128 KiB.');
  }
  return added;
}

export function payload(files: DraftFile[] | undefined) {
  return files?.length ? files.map(({ name, data }) => ({ name, data })) : undefined;
}

export function FileInput({ value, edit, files = [], all, change, reading, busy, disabled, message = false, id, children }: {
  children?: React.ReactNode;
  message?: boolean; id?: string;
  value: string; edit: (value: string) => void; files?: DraftFile[]; all: DraftFile[];
  change: (files: DraftFile[]) => void; reading: boolean; busy: (reading: boolean) => void; disabled: boolean;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  async function add(source: FileList | DataTransfer) {
    if (disabled || reading || !('items' in source ? source.files : source).length) return;
    busy(true);
    setError('');
    try {
      const added = await readFiles(all, source);
      if (picker.current) change([...files, ...added]);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not read files.'); }
    finally { busy(false); }
  }
  return <div className="answer-files mt-1 space-y-1" onDragOver={e => e.preventDefault()}
    onDrop={e => { e.preventDefault(); void add(e.dataTransfer); }}>
    <textarea id={id} rows={id ? 5 : 2} maxLength={message ? 4000 : 1000} aria-label={message ? 'Message' : 'Your answer'}
      disabled={disabled} placeholder={message ? 'Write a message or attach a file…' : 'Write your answer or attach a file…'}
      className="block w-full resize-y rounded-lg border border-border bg-bg px-3 py-2 focus:border-accent"
      onPaste={e => {
        if (e.clipboardData.files.length) { e.preventDefault(); void add(e.clipboardData); }
      }} value={value} onChange={e => edit(e.target.value)} />
    <input type="file" ref={picker} multiple hidden onChange={e => {
      if (e.currentTarget.files) void add(e.currentTarget.files);
      e.currentTarget.value = '';
    }} />
    {files.map((f, index) => <div key={index} className="flex items-center gap-2 px-2 text-xs wrap-anywhere">
      {f.image && <img width="36" height="36" className="size-9 rounded object-cover" src={'data:' + f.image + ';base64,' + f.data} alt="" />}
      <span>{f.name} · {Math.ceil(f.bytes / 1024)} KiB</span>
      <button type="button" className="ml-auto p-2 text-muted hover:text-text" aria-label={'Remove ' + f.name}
        disabled={disabled} onClick={() => { setError(''); change(files.filter((_, i) => i !== index)); }}>Remove</button>
    </div>)}
    <div className="flex flex-wrap items-center gap-x-2 px-2 text-xs">
      <button type="button" className="custom py-2 font-medium text-accent disabled:opacity-50" disabled={disabled || all.length >= CHAT_FILE_LIMIT}
        onClick={() => picker.current?.click()}>{reading ? 'Reading…' : message ? 'Attach files' : 'Attach to answer'}</button>
      {children}
      <small className="text-[11px] text-muted">Images or text · 4 files, 4 MiB total</small>
    </div>
    {error && <p role="alert" className="px-2 text-xs text-error">{error}</p>}
  </div>;
}

export { FileInput as CustomAnswer };
