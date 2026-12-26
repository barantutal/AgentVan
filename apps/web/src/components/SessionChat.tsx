import {
  continuationPrompt,
  HANDOFF_BUDGETS,
  type HandoffMode,
  type SessionChatPreview,
  type SessionDTO,
} from '@agentvan/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import type { GeneratedDraftPayload } from '../handoffDraft.ts';
import { useStore } from '../store.ts';
import { useFreshStart } from './ContextNotice.tsx';
import { HandoffDraftEditor } from './HandoffDraftEditor.tsx';
import { Icon } from './Icon.tsx';
import { ReplyImagesContext } from './ReplyImageCard.tsx';
import { Item } from './TranscriptView.tsx';

export interface SessionDraft {
  session: SessionDTO;
  preview: SessionChatPreview;
  useSummary?: boolean;
}

export function EarlierMessages({ messages, terms = [] }: { messages: SessionChatPreview['messages']; terms?: string[] }) {
  if (!messages.length) return null;
  return <ReplyImagesContext.Provider value={null}><div className="space-y-3">
    <p className="text-center text-xs text-faint">Recent messages from Sessions</p>
    {messages.map(m => <Item key={m.id} terms={terms} target={false}
      item={{ kind: m.kind, text: m.text + (m.truncated ? '…' : ''), at: null, id: 'source-' + m.id }} />)}
    <div className="flex items-center gap-2 text-xs text-faint">
      <span className="h-px flex-1 bg-border" />Continued in Chat<span className="h-px flex-1 bg-border" />
    </div>
  </div></ReplyImagesContext.Provider>;
}

export function SourceEditor({ origin, fork, toggle, text, change, disabled, target, onBusy, extraChars = 0 }: {
  origin: SessionDraft; fork: boolean; toggle?: () => void; text: string; change: (value: string) => void;
  disabled: boolean; target: string; onBusy: (value: boolean) => void; extraChars?: number;
}) {
  const [mode, setMode] = useState<HandoffMode>('smart');
  const [generatedText, setGeneratedText] = useState(origin.preview.prompt);
  const [pending, setPending] = useState<GeneratedDraftPayload | null>(null);
  const [loadingMode, setLoadingMode] = useState(false);
  const [modeError, setModeError] = useState('');
  const reqSeq = useRef(0);
  const currentTextRef = useRef(text);
  const generatedTextRef = useRef(generatedText);
  currentTextRef.current = text;
  generatedTextRef.current = generatedText;

  const deliverGenerated = (nextPrompt: string, nextMode?: HandoffMode) => {
    const edited = currentTextRef.current !== generatedTextRef.current;
    if (edited) {
      setPending({ prompt: nextPrompt, mode: nextMode ?? mode, destination: 'chat' });
    } else {
      setGeneratedText(nextPrompt);
      setPending(null);
      change(nextPrompt);
    }
  };

  const fresh = useFreshStart(origin.session, content => deliverGenerated(continuationPrompt(content)));
  const busy = fresh.phase !== 'idle' || loadingMode;
  useEffect(() => onBusy(busy), [busy, onBusy]);

  const loadMode = async (nextMode: HandoffMode) => {
    setMode(nextMode);
    const seq = ++reqSeq.current;
    setLoadingMode(true);
    setModeError('');
    try {
      const next = await api.sessionChat(origin.session.id, { mode: nextMode });
      if (reqSeq.current !== seq) return;
      deliverGenerated(next.prompt, nextMode);
    } catch (err) {
      if (reqSeq.current === seq) {
        setModeError(err instanceof Error ? err.message : 'Could not refresh session context.');
      }
    } finally {
      if (reqSeq.current === seq) setLoadingMode(false);
    }
  };

  const lastChat = useStore(s => Object.values(s.chats).filter(c => c.source?.id === origin.session.id &&
    c.status !== 'error').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]);

  return <section aria-label="Session context" className="mb-3 rounded-xl border border-border bg-bg px-3 py-2.5 text-xs text-muted">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="flex items-center gap-1.5 font-medium text-text">
        <Icon name={fork ? 'branch' : 'chat'} size={14} />
        {fork ? 'Continue with full history' : 'Review context for ' + target}
      </span>
      <div className="flex items-center gap-3">
        {!fork && <button disabled={disabled || busy} className="text-accent disabled:opacity-50"
          title="Uses the configured summarizer when a current summary is unavailable"
          onClick={() => void fresh.start()}>{fresh.phase !== 'idle' ? 'Summarizing…' : 'Use AI summary'}</button>}
        {toggle && <button disabled={disabled || busy} className="text-accent disabled:opacity-50" onClick={toggle}>
          {fork ? 'Use summary instead' : 'Use full history'}
        </button>}
      </div>
    </div>
    {lastChat && <button type="button" disabled={disabled || busy}
      className="mt-2 flex max-w-full items-center gap-1.5 text-accent hover:underline"
      onClick={() => useStore.getState().activate({ kind: 'chat', id: lastChat.id })}>
      <Icon name="chat" size={13} /><span className="shrink-0">Reopen last chat</span>
      <span className="truncate text-muted">· {lastChat.title}</span>
    </button>}
    {fork ? <p className="mt-1.5">Sending creates an independent copy in the same folder. The original session stays intact.</p> : <div className="mt-2 space-y-2">
      <p>{!toggle && 'Full history is unavailable for this selection. '}
        {origin.preview.hasSummary ? 'The draft includes the saved summary. ' : ''}
        Review the text below before sharing it with {target}.</p>
      <HandoffDraftEditor
        label="Session summary"
        text={text}
        generatedText={generatedText}
        destination="chat"
        mode={mode}
        onModeChange={nextMode => void loadMode(nextMode)}
        onChange={change}
        pending={pending}
        onAcceptPending={() => {
          if (!pending) return;
          setGeneratedText(pending.prompt);
          change(pending.prompt);
          setPending(null);
        }}
        onDismissPending={() => setPending(null)}
        onResetToGenerated={() => {
          change(generatedText);
          setPending(null);
        }}
        extraChars={extraChars}
        maxCharsOverride={HANDOFF_BUDGETS.chat.combinedMaxChars}
        readOnly={disabled || busy}
        rows={5}
        placeholder="No indexed messages yet. Add context here or wait for indexing."
        compact
        allowShortenToFit
      />
      {(fresh.error || modeError) && <p role="alert" className="mt-1 text-error">{fresh.error || modeError}</p>}
    </div>}
  </section>;
}

export function OriginalSession({ id }: { id: string }) {
  const session = useStore(s => s.sessions[id]);
  const terminal = useStore(s => session?.terminalId ? s.terminals[session.terminalId] : undefined);
  const live = terminal?.currentSessionId === id;
  if (!session) return null;
  return <button className="flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-accent hover:bg-hover"
    title={live ? 'Back to terminal' : 'Original session'} aria-label={live ? 'Back to terminal' : 'Original session'}
    onClick={() => useStore.getState().activate(live ? { kind: 'terminal', id: terminal.id } : { kind: 'session', id })}>
    <Icon name={live ? 'terminal' : 'sessions'} size={15} />
    <span className="hidden @min-[610px]/chat:inline">{live ? 'Back to terminal' : 'Original session'}</span>
  </button>;
}
