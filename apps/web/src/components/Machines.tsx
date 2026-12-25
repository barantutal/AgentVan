import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { chatStatusLabel } from '../chatActivity.ts';
import { chatAgentLabel } from '../chatModels.ts';
import { matchesChat } from '../chatTools.ts';
import { relativeTime } from '../format.ts';
import type { HostResources } from '@agentvan/shared';
import { api } from '../api.ts';
import { machineCall, machineLabel, problem, watchMachine, watchRead, type Machine, type Snapshot } from '../machines.ts';
import { newChatPane, useStore } from '../store.ts';
import { Icon } from './Icon.tsx';
import { MachineHandoff, handoffEvent, handoffReady, type Origin } from './MachineHandoff.tsx';
import { NewRemoteChat, RemoteChat } from './RemoteChat.tsx';

const primary = 'flex items-center justify-center gap-2 rounded-lg bg-accent px-3 py-2 text-sm font-medium text-accent-text hover:opacity-90 disabled:opacity-40';
const button = 'flex items-center justify-center gap-2 rounded-lg border border-border bg-panel px-3 py-2 text-sm hover:bg-raised disabled:opacity-40';
const input = 'w-full rounded-lg border border-border bg-panel px-3 py-2 text-sm focus:border-accent';
const local = { id: 'local', origin: '', saved: true };
const label = (m: Machine) => m === local ? 'This computer' : machineLabel(m.origin);
type View = { kind: 'pair'; replace?: Machine } | { kind: 'chat'; host: string; chat: string } |
  { kind: 'new'; host: string } | { kind: 'overview' };
type Pairing = { id: string; machines: Machine[] };

// Never store prompts, folder paths, grant tokens or host names in the renderer.
type Link = [source: string, original: string, destination: string, continuation: string];
const linksKey = 'agentvan.machineHandoffs';
function readLinks(): Link[] {
  try {
    const saved = JSON.parse(localStorage.getItem(linksKey) ?? '[]');
    return saved.filter((link: unknown) => Array.isArray(link) && link.length === 4 &&
      link.every(id => typeof id === 'string')).slice(0, 20);
  } catch { return []; }
}

function Pair({ replace, done, cancel }: { replace?: Machine; done: (data: Pairing) => void; cancel: () => void }) {
  const [origin, setOrigin] = useState(replace?.origin ?? '');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const valid = /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net(:\d{1,5})?\/?$/i.test(origin.trim()) && /^\d{8}$/.test(code);
  return <form className="mx-auto flex w-full max-w-lg flex-col gap-5 overflow-auto p-8 text-sm"
    onSubmit={async e => {
      e.preventDefault();
      if (!valid || busy) return;
      setBusy(true);
      try { done(await machineCall<Pairing>({ op: 'pair', origin: origin.trim(), code, replace: replace?.id })); }
      catch (err) { setError(problem(err)); setBusy(false); }
    }}>
    <h2 className="text-xl font-semibold">{replace ? 'Pair again' : 'Add machine'}</h2>
    <p className="leading-relaxed text-muted">Connect both computers to Tailscale. On the other computer, open
      <strong className="text-text"> Settings → Mobile approvals</strong>, enable access and choose <strong className="text-text">Pair phone</strong>.</p>
    <label>Private HTTPS address<input autoFocus={!replace} required readOnly={!!replace} className={input + ' mt-2'}
      autoComplete="off" spellCheck={false} placeholder="https://mac.example.ts.net:8443" value={origin}
      onChange={e => setOrigin(e.target.value)} /></label>
    <label>Eight-digit pairing code<input required autoFocus={!!replace} autoComplete="off" className={input + ' mt-2 tracking-widest'}
      inputMode="numeric" maxLength={8} placeholder="00000000" value={code}
      onChange={e => setCode(e.target.value.replace(/\D/g, ''))} /></label>
    <p className="text-xs leading-relaxed text-muted">Only pair computers you trust. Share folders with <strong>AgentVan Desktop</strong> on the host after pairing. Enable Continue there to send messages.</p>
    {error && <p role="alert" className="text-error">{error}</p>}
    <div className="flex justify-end gap-2">
      <button type="button" className={button} disabled={busy} onClick={cancel}>Cancel</button>
      <button className={primary} disabled={!valid || busy}>{busy ? 'Connecting…' : 'Pair machine'}</button>
    </div>
  </form>;
}

const metrics = [
  ['cpu', 'CPU', 'Average CPU usage across all cores'],
  ['ram', 'RAM', 'Physical memory in use, including cache'],
  ['disk', 'Disk', 'Space used on the volume storing AgentVan data'],
] as const;

function ResourceMeters({ resources }: { resources?: HostResources }) {
  return <dl className="grid grid-cols-3 gap-4 text-xs">
    {metrics.map(([key, label, hint]) => {
      const value = resources?.[key];
      return <div key={key} title={hint} className="grid grid-cols-[1fr_auto] items-center gap-y-1.5">
        <dt className="text-muted">{label}</dt>
        <dd className="contents">
          <span className="font-medium tabular-nums">{value == null ? '—' : value + '%'}</span>
          <span aria-hidden="true" className="col-span-2 h-1 overflow-hidden rounded-full bg-raised">
            {value != null && <span className={'block h-full rounded-full ' + (value >= 90 ? 'bg-attention' : 'bg-accent')}
              style={{ width: value + '%' }} />}
          </span>
        </dd>
      </div>;
    })}
  </dl>;
}

function MachineDialog({ close, drafts, initial }: { close: () => void; drafts: Map<string, string>; initial?: Origin }) {
  const [transfer, setTransfer] = useState<Origin>();
  const [links, setLinks] = useState(readLinks);
  function saveLinks(next: Link[]) {
    setLinks(next);
    try { localStorage.setItem(linksKey, JSON.stringify(next)); } catch { /* session only */ }
  }
  const dialog = useRef<HTMLDialogElement>(null);
  const chats = useStore(s => s.chats);
  const connected = useStore(s => s.connected);
  const [resources, setResources] = useState<HostResources>();
  useEffect(() => {
    if (!connected) return;
    const watcher = watchRead(api.hostResources, state => setResources(state.overview));
    return () => { watcher.stop(); setResources(undefined); };
  }, [connected]);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [states, setStates] = useState<Record<string, Snapshot>>({});
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [query, search] = useState('');
  const [view, select] = useState<View>({ kind: 'overview' });
  const watchers = useRef(new Map<string, ReturnType<typeof watchMachine>>());
  const visible = [local, ...machines].filter(m => !filter || m.id === filter);
  const current = 'host' in view ? machines.find(m => m.id === view.host) : undefined;
  const chosen = current && view.kind === 'chat' ? states[current.id]?.overview?.chats.find(c => c.id === view.chat) : undefined;
  const localChats = Object.values(chats);
  function linkedChat(host: string, id: string) {
    const machine = host === local.id ? local : machines.find(m => m.id === host);
    const chat = machine === local ? chats[id] : states[host]?.overview?.chats.find(c => c.id === id);
    if (!machine || !chat || chat.archived) return;
    return <button className="min-w-0 flex-1 truncate text-left hover:underline"
      onClick={() => { overview(host); open(machine, id); }}>
      <span className="block truncate text-xs text-muted">{label(machine)}</span>
      {chat.title || 'Untitled chat'}
    </button>;
  }
  const recent = links.flatMap(([from, original, to, next]) => {
    if (filter && from !== filter && to !== filter) return [];
    const a = linkedChat(from, original), b = linkedChat(to, next);
    return a && b ? [<div key={to + '/' + next} className="flex items-center gap-4 text-sm">
      {a}<span className="text-muted">→</span>{b}
    </div>] : [];
  });
  const rows = visible.flatMap(machine => {
    const list = machine === local ? localChats.map(c => ({ ...c, project: c.cwd.split(/[\\/]/).pop() || c.cwd })) :
      states[machine.id]?.overview?.chats ?? [];
    return list.filter(c => !c.archived && matchesChat(query, c.title, c.project, label(machine), chatAgentLabel(c.agent)))
      .map(chat => ({ machine, chat }));
  }).sort((a, b) => Number(b.chat.status === 'approval') - Number(a.chat.status === 'approval') ||
    b.chat.updatedAt.localeCompare(a.chat.updatedAt));

  useEffect(() => {
    dialog.current?.showModal();
    setTransfer(initial);
    let live = true;
    machineCall<Machine[]>({ op: 'list' }).then(data => {
      if (live) setMachines(data);
    }, e => { if (live) setError(problem(e)); });
    return () => {
      live = false;
      for (const watcher of watchers.current.values()) watcher.stop();
      watchers.current.clear();
    };
  }, []);
  useEffect(() => {
    const polling = watchers.current;
    for (const [id, watcher] of polling) {
      if (!machines.some(m => m.id === id)) {
        watcher.stop();
        polling.delete(id);
        setStates(old => { const copy = { ...old }; delete copy[id]; return copy; });
      }
    }
    for (const { id } of machines) {
      if (polling.has(id)) continue;
      polling.set(id, watchMachine(id, snapshot => {
        if (snapshot.overview) {
          const allowed = new Set(snapshot.overview.chats.map(c => [id, c.grant, c.id].join('/')));
          for (const key of drafts.keys()) {
            if (key.startsWith(id + '/') && key !== id + '/new' && !allowed.has(key)) drafts.delete(key);
          }
        }
        setStates(old => ({ ...old, [id]: snapshot }));
      }));
    }
  }, [machines]);

  function overview(id = '') {
    select({ kind: 'overview' });
    setFilter(id);
    search('');
  }
  function removeDrafts(id: string) {
    saveLinks(links.filter(([from, , to]) => from !== id && to !== id));
    for (const key of drafts.keys()) if (key.startsWith(id + '/')) drafts.delete(key);
  }
  async function forget(machine: Machine) {
    if (!window.confirm('Forget ' + label(machine) + ' and discard its local drafts? Revoke AgentVan Desktop on that computer too.')) return;
    try {
      setMachines(await machineCall<Machine[]>({ op: 'forget', id: machine.id }));
      removeDrafts(machine.id);
      overview();
    } catch (err) { setError(problem(err)); }
  }
  function open(machine: Machine, chat?: string) {
    if (machine === local) {
      close();
      useStore.getState().activate(chat ? { kind: 'chat', id: chat } : newChatPane());
    } else select(chat ? { kind: 'chat', host: machine.id, chat } : { kind: 'new', host: machine.id });
  }
  function card(m: Machine) {
    const state = states[m.id];
    const online = m === local ? connected : !!state?.overview;
    const list = (m === local ? localChats : state?.overview?.chats ?? []).filter(c => !c.archived);
    const waiting = list.filter(c => c.status === 'approval').length;
    const working = list.filter(c => c.status === 'working').length;
    return <article key={m.id} className="space-y-3 rounded-xl border border-border bg-panel p-4">
      <div className="flex items-center gap-3">
        <span className="rounded-lg bg-raised p-2 text-muted"><Icon name="monitor" size={19} /></span>
        <button title={label(m)} className="min-w-0 flex-1 truncate text-left text-sm font-semibold hover:underline" onClick={() => overview(m.id)}>{label(m)}</button>
        <span className={'flex items-center gap-1.5 text-xs ' + (online ? 'text-done' : 'text-muted')}>
          <span className="size-2 rounded-full bg-current" />
          {online ? 'Online' : !state && m !== local ? 'Connecting' : 'Unavailable'}
        </span>
      </div>
      <ResourceMeters resources={online ? (m === local ? resources : state?.overview?.resources) : undefined} />
      {online && <p className="flex gap-4 text-xs text-muted">
        <span>{list.length} {list.length === 1 ? 'chat' : 'chats'}</span><span className={working ? 'text-working' : ''}>{working} working</span>
        <span className={waiting ? 'text-attention' : ''}>{waiting} waiting</span>
        {m !== local && !state?.overview?.canContinue && <span>Read only</span>}
      </p>}
      {state?.error && <p className="text-xs text-error">{state.error}</p>}
      {!m.saved && <p className="text-xs text-attention">Session only · Secure storage unavailable</p>}
      {m !== local && online && !state?.overview?.canCreate && <p className="text-xs leading-relaxed text-muted">
        On the host, use Settings → Mobile approvals → AgentVan Desktop → Chats to share a folder or allow new chats.</p>}
      <div className="flex flex-wrap gap-2">
        {online && (m === local || state?.overview?.canCreate) &&
          <button className={button} onClick={() => open(m)}><Icon name="plus" size={14} />New chat</button>}
        {m !== local && <>
          {state?.error && <button className={button} onClick={() => watchers.current.get(m.id)?.refresh()}>Retry</button>}
          {state?.error && <button className={button} onClick={() => select({ kind: 'pair', replace: m })}>Pair again</button>}
          <button className="ml-auto px-2 text-xs text-muted hover:text-error" onClick={() => forget(m)}>Forget</button>
        </>}
      </div>
    </article>;
  }

  return createPortal(<dialog ref={dialog} aria-label="Machines" onCancel={e => { if (e.target === e.currentTarget) close(); }}
    className="fixed inset-0 m-auto h-[88vh] max-h-[900px] w-[94vw] max-w-[1200px] overflow-hidden rounded-2xl border border-border bg-bg text-text shadow-2xl backdrop:bg-black/50">
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 border-b border-border bg-panel px-4 py-3">
        <Icon name="machines" size={21} /><h1 className="text-base font-semibold">Machines</h1>
        {view.kind !== 'overview' && <button className="text-sm text-accent hover:underline" onClick={() => overview(filter)}>Overview</button>}
        <div className="flex-1" />
        <button className={primary} onClick={() => select({ kind: 'pair' })}><Icon name="plus" size={15} />Add machine</button>
        <button aria-label="Close machines" className="rounded-lg p-2 hover:bg-raised" onClick={close}><Icon name="close" size={18} /></button>
      </header>
      {error && <p role="alert" className="bg-attention-soft px-5 py-2 text-sm text-error">{error}</p>}
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(265px,30%)_1fr]">
        <aside className="flex min-h-0 flex-col border-r border-border bg-panel">
          <div className="space-y-2 p-3">
            <select className={input} aria-label="Filter by machine" value={filter} onChange={e => overview(e.target.value)}>
              <option value="">All machines</option>
              {[local, ...machines].map(m => <option key={m.id} value={m.id}>{label(m)}</option>)}
            </select>
            <input type="search" className={input} value={query} placeholder="Search chats and projects" onChange={e => search(e.target.value)} />
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-2 pb-3">
            {!rows.length && <p className="p-3 text-sm text-muted">{query ? 'No matches' : 'No active chats'}</p>}
            {rows.map(({ machine, chat }) => {
              const selected = machine === current && chat.id === chosen?.id;
              return <div key={machine.id + '/' + chat.id} className="mb-1 flex items-center gap-1">
              <button aria-current={selected} onClick={() => open(machine, chat.id)}
                className={'min-w-0 flex-1 rounded-lg p-3 text-left ' + (selected ? 'bg-working-soft' : 'hover:bg-raised')}>
                <span className="flex items-center gap-2 text-xs text-muted">
                  <span className="min-w-0 flex-1 truncate" title={label(machine)}>{label(machine)}</span>
                  <span>{relativeTime(chat.updatedAt)}</span>
                </span>
                <span className="my-1 block truncate text-sm font-medium">{chat.title || chat.project}</span>
                <span className="flex gap-2 text-xs text-muted"><span className="flex-1 truncate">{chat.project} · {chatAgentLabel(chat.agent)}</span>
                  <span className={chat.status === 'approval' ? 'text-attention' : chat.status === 'working' ? 'text-working' : ''}>{chatStatusLabel[chat.status]}</span>
                </span>
              </button>
              {machine === local && handoffReady(chat.status) && <button title="Continue on another machine"
                aria-label={'Hand off ' + chat.title} className="rounded-lg p-2 text-muted hover:bg-raised hover:text-text"
                onClick={() => setTransfer({ host: machine.id, chat })}><Icon name="machines" size={16} /></button>}
              </div>;
            })}
          </div>
        </aside>
        <main className="flex min-h-0 min-w-0 flex-col">
          {view.kind === 'pair' ? <Pair key={view.replace?.id ?? 'pair'} replace={view.replace} cancel={() => overview(filter)}
            done={({ machines: next, id }) => {
              if (view.replace) removeDrafts(view.replace.id);
              setMachines(next);
              overview(id);
            }} /> :
          current && chosen ? <RemoteChat key={[current.id, chosen.grant, chosen.id].join('/')} machine={current}
            handoff={states[current.id]?.overview?.canContinue && handoffReady(chosen.status)
              ? () => setTransfer({ host: current.id, chat: chosen, grant: chosen.grant }) : undefined}
            chat={chosen} drafts={drafts} refresh={() => void watchers.current.get(current.id)?.refresh()} /> :
          current && view.kind === 'new' && states[current.id]?.overview?.canCreate ?
            <NewRemoteChat key={current.id} machine={current} drafts={drafts} opened={id => {
              if (!dialog.current) return;
              watchers.current.get(current.id)?.refresh();
              select(last => last === view ? { kind: 'chat', host: current.id, chat: id } : last);
            }} /> :
            <section className="space-y-4 overflow-auto p-6">
              <h2 className="text-lg font-semibold">{filter ? 'Machine details' : 'Machine overview'}</h2>
              {current && <p className="text-sm text-muted">Waiting for this shared chat. Check access on the host if it does not appear.</p>}
              {recent.length > 0 && <section className="space-y-3 rounded-xl border border-border bg-panel p-4">
                <h3 className="text-sm font-semibold">Recent handoffs</h3>
                {recent.slice(0, 5)}
              </section>}
              {visible.map(card)}
              {!machines.length && !filter && <div className="rounded-xl border border-dashed border-border p-6">
                <h3 className="font-medium">Connect another computer</h3>
                <p className="mt-2 mb-4 max-w-md text-sm leading-relaxed text-muted">See shared chats from your other computers here. Each agent keeps running on its own machine.</p>
                <button className={button} onClick={() => select({ kind: 'pair' })}>Pair over Tailscale</button>
              </div>}
            </section>}
        </main>
      </div>
    </div>
    {transfer && <MachineHandoff source={transfer} machines={[local, ...machines]} states={states}
      cancel={() => initial === transfer ? close() : setTransfer(undefined)} opened={(machine, id) => {
        saveLinks([[transfer.host, transfer.chat.id, machine.id, id], ...links.slice(0, 19)]);
        setTransfer(undefined);
        setFilter(machine.id);
        search('');
        watchers.current.get(machine.id)?.refresh();
        open(machine, id);
      }} />}
  </dialog>, document.body);
}

export function Machines() {
  const [open, setOpen] = useState<Origin | boolean>(false);
  useEffect(() => {
    const start = (e: Event) => setOpen((e as CustomEvent<Origin>).detail);
    window.addEventListener(handoffEvent, start);
    return () => window.removeEventListener(handoffEvent, start);
  }, []);
  const drafts = useRef(new Map<string, string>());
  return <>
    <button aria-label="Machines" data-tip="Machines" onClick={() => setOpen(true)}
      className="flex size-10 items-center justify-center rounded-xl text-muted hover:bg-raised hover:text-text">
      <Icon name="machines" size={19} />
    </button>
    {open && <MachineDialog initial={open === true ? undefined : open} close={() => setOpen(false)} drafts={drafts.current} />}
  </>;
}
