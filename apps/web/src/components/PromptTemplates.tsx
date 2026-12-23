import { useMemo, useState, useSyncExternalStore } from 'react';
import { readTemplates, starters, templateError, type PromptTemplate } from '../promptTemplates.ts';
import './PromptTemplates.css';

const key = 'agentvan.promptTemplates.v1';
const changed = 'agentvan:templates';

function snapshot() {
  try { return localStorage.getItem(key); }
  catch { return null; }
}

function subscribe(refresh: () => void) {
  window.addEventListener('storage', refresh);
  window.addEventListener(changed, refresh);
  return () => {
    window.removeEventListener('storage', refresh);
    window.removeEventListener(changed, refresh);
  };
}

export function PromptTemplates({ draft, attached, locked, ready, insert, start }: {
  draft: string; attached?: boolean; locked: boolean; ready: boolean;
  insert: (text: string) => void; start: (text: string) => void;
}) {
  const raw = useSyncExternalStore(subscribe, snapshot);
  const saved = useMemo(() => readTemplates(raw), [raw]);
  const [open, setOpen] = useState(false);
  const occupied = !!draft.trim() || attached;

  return <section aria-label="Prompt templates" className="prompt-templates">
    <div className="template-heading">
      <span>Prompt templates</span>
      <button type="button" disabled={locked} aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Close' : draft.trim() ? 'Save prompt…' : 'Manage'}
      </button>
    </div>
    {open ? <Editor key={raw} saved={saved} draft={draft} locked={locked} close={() => setOpen(false)} insert={insert} />
      : <div className="template-list">
        {[...saved, ...starters].map(({ name, prompt }) =>
          <button type="button" key={name} title={prompt} aria-label={'Start ' + name}
            disabled={locked || !ready || occupied} onClick={() => start(prompt)}>
            <span aria-hidden="true">▶</span> {name}
          </button>)}
      </div>}
  </section>;
}

function Editor({ saved, draft, locked, close, insert }: {
  saved: PromptTemplate[]; draft: string; locked: boolean; close: () => void; insert: (text: string) => void;
}) {
  const choices = [...saved, ...starters];
  const [original, setOriginal] = useState(draft.trim() ? undefined : choices[0]);
  const [name, setName] = useState(original?.name ?? '');
  const [prompt, setPrompt] = useState(original?.prompt ?? draft);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const builtin = !!original && starters.includes(original);
  const others = saved.filter(item => item !== original);

  function persist(next: PromptTemplate[]) {
    try {
      if (next.length) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
    } catch {
      setError('Could not save templates. Check device storage and browser permissions.');
      return;
    }
    window.dispatchEvent(new Event(changed));
    close();
  }

  function save() {
    const item = { name: name.trim(), prompt: prompt.trim() };
    const problem = templateError(item, others);
    if (problem) return setError(problem);
    persist([item, ...others]);
  }

  return <fieldset className="template-editor" disabled={locked}
    onKeyDown={event => {
      // The desktop launcher wraps this editor in its own submit form.
      event.stopPropagation();
      if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault();
    }}>
    <select aria-label="Choose template" value={original?.name ?? ''} onChange={event => {
      const selected = choices.find(item => item.name === event.target.value);
      setOriginal(selected);
      setName(selected?.name ?? '');
      setPrompt(selected?.prompt ?? draft);
      setDeleting(false);
      setError('');
    }}>
      <option value="">+ New template</option>
      {choices.map(item => <option key={item.name}>{item.name}</option>)}
    </select>
    {!builtin && <input aria-label="Template name" placeholder="Template name" maxLength={40} value={name}
      onChange={event => setName(event.target.value)} />}
    <textarea aria-label="Template prompt" placeholder="What should the agent do?" rows={4} maxLength={4000}
      readOnly={builtin} value={prompt} onChange={event => setPrompt(event.target.value)} />
    {!builtin && <div>Saved as plain text on this device across projects. Leave out secrets.</div>}
    {error && <div role="alert">{error}</div>}
    <div className="template-actions">
      {!builtin && <button type="button" onClick={save}>Save template</button>}
      {!draft.trim() && <button type="button" disabled={!prompt.trim()} onClick={() => {
        insert(prompt);
        close();
      }}>Use in draft</button>}
      {original && !builtin && <button type="button" className="template-delete"
        onClick={() => deleting ? persist(others) : setDeleting(true)}>{deleting ? 'Confirm delete' : 'Delete'}</button>}
    </div>
  </fieldset>;
}
