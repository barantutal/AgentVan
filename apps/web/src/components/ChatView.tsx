import { type ProjectReviewScope, defaultReviewer, type ChatReviewSelection, type ChatReviewerConfig, codexAgentsEnabled, continuationPrompt, nativeChatCommand, phoneChatRestriction, searchTerms, type AgentModelChoice, type ChatReviewFinding, type ChatReviewMode, type ChatReviewRecord, type ChatReviewsResponse, type ChatSlashCommand, type ChatSubagentTranscript, type ChatToolProfile, type ReplyImageRef, type SessionChatPreview, type ChatAgent, type ChatAnswer, type ChatCommand, type ChatPermission, type ChatFrame, type ChatRequest, type ChatSummary, type ChatTurn } from '@agentvan/shared';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useStore as useComposer } from 'zustand';
import { desktopComposer, questionDraftsFor, pruneQuestions } from '../desktopDrafts.ts';
import { api, ApiError, wsUrl } from '../api.ts';
import { chatImageUrl, hasReplyImageCandidates, NO_REPLY_IMAGES } from '../replyImages.ts';
import { ReplyImagesProvider, type ReplyImageAdapter } from './ReplyImageCard.tsx';
import { activityLabel, chatStatusLabel, groupActivity, toolTitle } from '../chatActivity.ts';
import { collectChatSubagents } from '../chatSubagents.ts';
import { chatDefaults, chatToolProfile, needsNewChat, projectPermissionKey, resolvedNewChatPermission, resolvedNewChatToolProfile, switchedPermission } from '../newSession.ts';
import { agents, chatAgentLabel, chatEffort, effortChoices, effortLabel, useAgentModels } from '../chatModels.ts';
import { EarlierMessages, OriginalSession, SourceEditor, type SessionDraft } from './SessionChat.tsx';
import { chatCostUsd, formatContext, formatCost, IS_MAC, sessionTitle } from '../format.ts';
import { contextStamp, newChatPane, type Find, useStore } from '../store.ts';
import { CompactNotice, ContextNotice, useContextWeight } from './ContextNotice.tsx';
import {
  AttachButton,
  InsertPathButton,
  CheckoutPicker,
  ChatTools,
  DraftFiles,
  ExternalPathHintBanner,
  FileNameMismatchBanner,
  PermissionPicker,
  UploadProgressBanner,
  useAttachments,
  useChatCheckouts,
  type PendingNameMismatch,
} from './ChatComposer.tsx';
import {
  detectExternalPathHint,
  supportsExternalUploads,
  uploadDraftFilesForTurn,
  type ExternalPathHint,
  type UploadProgress,
} from '../chatExternalFiles.ts';
import { ChatReviewCard } from './ChatReviewCard.tsx';
import { SecondOpinionControl } from './SecondOpinionControl.tsx';
import { projectDisclosure, appendFindingsToDraft, expireReviewExcerpts, hasActiveReviews } from '../chatReview.ts';
import { ChatSubagentBar, SubagentContextView } from './ChatSubagents.tsx';
import { ChatScroller } from './ChatScroller.tsx';
import { ChatPanel, ChatShell, type ChatTab } from './ChatWorkspace.tsx';
import { FindBar, useConversationFind } from './FindBar.tsx';
import { HighlightTerms } from './Highlight.tsx';
import { Icon } from './Icon.tsx';
import { AgentLogo } from './AgentLogo.tsx';
import { ProjectPermissions, useProjectPermissions } from './ProjectPermissions.tsx';
import { ProjectDirectory } from './ProjectDirectory.tsx';
import { PromptTemplates } from './PromptTemplates.tsx';
import { ModelPicker, type ModelChoice } from './ModelPicker.tsx';
import { ChatQuestions, type QuestionDraft } from './ChatQuestions.tsx';
import { Item, TranscriptProject } from './TranscriptView.tsx';
import { chatContextBanner, quoteText, selectionOrMessage } from '../chatTools.ts';
import { typedAppCommand, type AppCommand } from '../chatCommands.ts';
import { useChatShortcuts } from './ChatShortcuts.tsx';
import { UsageLimits } from './ProviderCommands.tsx';
import { ContinueOnPhone } from './MobilePanel.tsx';
import { SmartHandoffCard } from './SmartHandoff.tsx';
import { SmartRoutingPanel } from './SmartRoutingPanel.tsx';
import { chatLimitTrigger } from '../smartHandoff.ts';
import type { RankedChatRoute } from '../smartRouting.ts';
import { computeSmartRouteApplyTransition, formatApplyFailure } from '../smartRoutingView.ts';
import { canSuggestChatRoute, useSmartRouting } from '../useSmartRouting.ts';


const column = 'mx-auto w-full max-w-[clamp(48rem,76cqi,76rem)] px-3 @min-[560px]/chat:px-5';
const button = 'rounded-lg border border-border bg-panel px-3 py-2 text-xs font-medium hover:bg-raised disabled:opacity-50';
const primary = 'rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-accent-text hover:opacity-90 disabled:opacity-50';
const open = (id: string) => useStore.getState().activate(id ? { kind: 'chat', id } : newChatPane());

function openSelect(select: HTMLSelectElement | null) {
  if (!select || select.disabled) return;
  select.focus();
  // Browsers without native picker support still allow keyboard selection.
  try { select.showPicker?.(); } catch { /* Focus stays on the select. */ }
}

interface Conversation { chat: ChatSummary; turns: ChatTurn[]; pending?: ChatRequest; pendingCount?: number; commands?: ChatSlashCommand[]; canSteer?: boolean }
function useConversation(id: string) {
  const [data, setData] = useState<Conversation>();
  const [online, setOnline] = useState(false);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    if (!id) return;
    let timer: number;
    let socket: WebSocket;
    let active = true;
    function connect() {
      socket = new WebSocket(wsUrl('/ws/chat/' + encodeURIComponent(id)));
      socket.onmessage = event => {
        if (!active) return;
        const frame = JSON.parse(event.data) as ChatFrame;
        setData(previous => {
          if (frame.type === 'snapshot') return frame;
          if (!previous) return;
          const turns = previous.turns.slice();
          const index = turns.findIndex(t => t.id === frame.turn.id);
          turns[index < 0 ? turns.length : index] = frame.turn;
          return { chat: frame.chat, turns, canSteer: frame.canSteer, pending: frame.pending, pendingCount: frame.pendingCount, commands: frame.commands ?? previous.commands };
        });
        setOnline(true);
      };
      socket.onclose = e => {
        if (!active) return;
        setOnline(false);
        if (e.code === 1008) setMissing(true);
        else timer = window.setTimeout(connect, 1200);
      };
    }
    connect();
    return () => { active = false; clearTimeout(timer); socket.close(); };
  }, [id]);
  return { data, online, missing };
}

function SubagentDetails({ chatId, childId }: { chatId: string; childId: string }) {
  const [transcript, setTranscript] = useState<ChatSubagentTranscript>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  async function load() {
    setLoading(true);
    setError('');
    try { setTranscript(await api.chatSubagent(chatId, childId)); }
    catch (e) { setError(e instanceof Error ? e.message : 'Subagent activity unavailable.'); }
    finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, [chatId, childId]);
  return <div className="border-t border-border p-3 space-y-2 text-xs">
    <div className="flex items-center justify-between gap-2 text-muted">
      <span>Subagent work{transcript?.model ? ' · ' + transcript.model : ''}</span>
      <button type="button" disabled={loading} className="text-accent hover:underline disabled:opacity-50" onClick={() => void load()}>
        {loading ? 'Loading…' : 'Refresh'}
      </button>
    </div>
    {error && <p className="text-faint">{error}</p>}
    {transcript && !transcript.items.length && <p className="text-faint">No recorded steps yet.</p>}
    {transcript && transcript.items.length > 0 && (
      <ol className="max-h-60 space-y-1.5 overflow-y-auto border-l border-border pl-3">
        {transcript.items.map(entry => (
          <li key={entry.id} className="leading-5">
            {entry.kind === 'tool' ? (
              <span className="font-mono text-faint"><span className="font-sans font-medium text-muted">{entry.name}</span> {entry.summary}</span>
            ) : entry.kind === 'assistant' ? (
              <span className="whitespace-pre-wrap text-text">{entry.text.slice(0, 600)}{entry.text.length > 600 ? '…' : ''}</span>
            ) : entry.kind === 'user' ? (
              <span className="text-muted">Prompt: {entry.text.slice(0, 240)}{entry.text.length > 240 ? '…' : ''}</span>
            ) : (
              <span className="text-faint">{entry.label}</span>
            )}
          </li>
        ))}
      </ol>
    )}
  </div>;
}

function ToolDetails({
  item,
  chatId,
  onOpenSubagent,
  terms = [],
}: {
  item: Extract<ChatTurn['items'][number], { kind: 'tool' }>;
  chatId?: string;
  onOpenSubagent?: (subagentId: string) => void;
  terms?: string[];
}) {
  const [open, setOpen] = useState(false);
  return (
    <details open={open} onToggle={e => setOpen(e.currentTarget.open)} className="mx-3 rounded-lg border border-border bg-bg text-xs text-muted">
      <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 font-medium">
        <span className="min-w-0 flex-1 truncate">
          {item.status && <span className={'mr-2 ' + (['Completed', 'Applied'].includes(item.status) ? 'text-done' : 'text-attention')}>{item.status}</span>}
          <HighlightTerms text={item.name} terms={terms} /> <span className="ml-2 font-mono font-normal text-faint"><HighlightTerms text={toolTitle(item) ?? ''} terms={terms} /></span>
        </span>
        {item.subagentId && (
          onOpenSubagent ? (
            <button
              type="button"
              onClick={e => {
                e.preventDefault();
                e.stopPropagation();
                onOpenSubagent(item.subagentId!);
              }}
              className="shrink-0 rounded bg-raised px-2 py-0.5 text-[10.5px] font-medium text-accent hover:bg-hover"
            >
              Open context →
            </button>
          ) : (
            <span className="shrink-0 rounded bg-raised px-1.5 py-0.5 text-[10.5px] font-normal text-accent">Subagent work</span>
          )
        )}
      </summary>
      <pre className="overflow-x-auto whitespace-pre-wrap break-all border-t border-border p-3"><HighlightTerms text={item.files?.join('\n') || item.summary || item.name} terms={terms} /></pre>
      {open && item.subagentId && chatId && <SubagentDetails chatId={chatId} childId={item.subagentId} />}
    </details>
  );
}

function turnModelBadge(turn: ChatTurn, previous: ChatTurn | undefined, models: readonly AgentModelChoice[]): string | undefined {
  if (!previous || previous.model === undefined || turn.model === undefined) return;
  if (turn.model === previous.model && (turn.effort ?? '') === (previous.effort ?? '') && !!turn.fast === !!previous.fast) return;
  return [
    models.find(m => m.value === turn.model)?.label ?? (turn.model || 'Default model'),
    turn.effort && effortLabel(turn.effort),
    turn.fast && 'Fast',
  ].filter(Boolean).join(' · ');
}

const Turn = memo(function Turn({
  turn,
  quote,
  chatId,
  modelBadge,
  onOpenSubagent,
  terms = [],
  targetItemId,
}: {
  turn: ChatTurn;
  quote: React.RefObject<(source: string) => void>;
  chatId?: string;
  modelBadge?: string;
  onOpenSubagent?: (subagentId: string) => void;
  terms?: string[];
  targetItemId?: string;
}) {
  return (
    <article data-turn-id={turn.id} className="space-y-3">
      {turn.history && <EarlierMessages messages={turn.history} terms={terms} />}
      {modelBadge && <div className="mx-3 flex items-center gap-2 text-[11px] text-faint" aria-label={'Switched to ' + modelBadge}>
        <span className="h-px flex-1 bg-border" />
        <span>{modelBadge}</span>
        <span className="h-px flex-1 bg-border" />
      </div>}
      {!!turn.attachments?.length && <div className="mx-3 flex flex-wrap justify-end gap-2">
        {turn.attachments.map((f, i) => <span key={i} title={f.name} className="flex min-w-0 items-center gap-1.5 rounded-lg border border-border bg-bg px-2 py-1.5 text-xs text-muted">
          <Icon name="paperclip" size={14} /><span className="truncate">{f.name}</span>
        </span>)}
      </div>}
      {groupActivity(turn.items).filter(i => i.kind !== 'user' || i.text.trim()).map(item => item.kind === 'activity' ? (
        <details key={item.id} className="group mx-3 text-xs text-muted">
          <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md py-1 hover:text-text">
            <Icon name="chevron" size={14} className="shrink-0 transition-transform group-open:rotate-90" />
            <span className="shrink-0 font-medium">{activityLabel(item)}</span>
            <span className="truncate font-mono text-faint">{item.tools.at(-1)?.summary.split('/').pop()}</span>
          </summary>
          <ol className="mt-1 ml-1.5 max-h-44 space-y-1.5 overflow-y-auto overscroll-contain border-l border-border py-1 pl-4">
            {item.tools.map(tool => (
              <li key={tool.id} className="flex gap-3 leading-5">
                <span className="w-9 shrink-0 font-medium"><HighlightTerms text={tool.name} terms={terms} /></span>
                <span className="min-w-0 font-mono break-all text-faint"><HighlightTerms text={tool.summary} terms={terms} /></span>
              </li>
            ))}
          </ol>
        </details>
      ) : item.kind === 'tool' ? (
        <ToolDetails key={item.id} item={item} chatId={chatId} onOpenSubagent={onOpenSubagent} terms={terms} />
      ) : item.kind === 'marker' && item.responses ? (
        <section key={item.id} aria-label="Question history" className="mx-3 divide-y divide-border rounded-xl border border-border bg-bg px-4 text-[13px]">
          {item.responses.map((r, index) => <div className="space-y-1 py-3 wrap-anywhere" key={index}>
            <p className="text-muted"><HighlightTerms text={r.question} terms={terms} /></p>
            <p className="font-medium whitespace-pre-wrap"><span className="mr-2 text-xs text-accent">{r.answer || r.attachments ? 'You' : item.label}</span>{r.answer && <HighlightTerms text={r.answer} terms={terms} />}</p>
            {r.attachments?.map((file, i) => <p className="flex items-center gap-2 text-xs text-muted" key={i}>
              <Icon name="paperclip" size={14} />{file.name} · {Math.ceil(file.bytes / 1024)} KiB
            </p>)}
          </div>)}
        </section>
      ) : item.kind === 'assistant' ? (
        <div key={item.id} className="group/reply">
          <Item item={item} terms={terms} target={item.id === targetItemId} />
          <button type="button" title="Quote this reply or the selected text" onMouseDown={e => e.preventDefault()}
            className="ml-3 mt-1 rounded px-1 py-1 text-xs text-muted hover:text-accent pointer-fine:opacity-0 group-hover/reply:opacity-100 focus:opacity-100"
            onClick={e => quote.current(selectionOrMessage(e.currentTarget.previousElementSibling!, item.text))}>Quote</button>
        </div>
      ) : <Item key={item.id} item={item} terms={terms} target={item.id === targetItemId} />)}
      {turn.error && <p role="alert" className="mx-3 rounded-lg bg-error-soft px-3 py-2 text-sm text-error"><HighlightTerms text={turn.error} terms={terms} /></p>}
    </article>
  );
});

function ToolReview({ request }: { request: Extract<ChatRequest, { tool: 'ClaudeTool' | 'CodexTool' | 'AntigravityTool' }> }) {
  const { command, ...options } = request.input;
  const provider = request.tool === 'ClaudeTool' ? 'Claude' : request.tool === 'AntigravityTool' ? 'Antigravity' : 'Codex';
  const bash = request.tool === 'ClaudeTool' && request.name === 'Bash' && typeof command === 'string';
  const args = bash ? options : request.input;
  const code = 'rounded-md border border-border bg-bg px-3 py-2 font-mono text-xs whitespace-pre-wrap';
  return <>
    <h3 className="bg-attention-soft px-4 py-3 font-semibold wrap-anywhere">
      {bash ? 'Allow Claude to run this command?' : `Allow ${provider} to use ${request.name}?`}
    </h3>
    <div className="space-y-2 px-4 py-3 wrap-anywhere">
      {request.reason && <p dir="auto">{request.reason}</p>}
      {request.warning && <p role="alert" className="rounded-md bg-attention-soft px-3 py-2 text-xs text-attention">{request.warning}</p>}
      {request.environment && <p className="text-xs text-muted">Environment · <code>{request.environment}</code></p>}
      {bash && <pre dir="ltr" className={code}>{command}</pre>}
      {Object.keys(args).length > 0 && <pre dir="ltr" className={code}>{JSON.stringify(args, null, 2)}</pre>}
      <p className="text-xs text-muted">Project folder · <code dir="ltr">{request.cwd}</code></p>
      <p className="text-xs text-attention">This action can affect files outside the project or send data over the network.</p>
    </div>
  </>;
}

function Permission({ request, disabled, decide, label, drafts }: {
  label: string;
  drafts: Map<string, QuestionDraft>; request: ChatRequest; disabled: boolean; decide: (allow: boolean, answers?: ChatAnswer[], remember?: boolean) => void;
}) {
  if (request.tool === 'AskUserQuestion') {
    return <ChatQuestions id={request.id} questions={request.questions} drafts={drafts} disabled={disabled} decide={decide} />;
  }
  const scope = request.tool === 'Permissions' ? 'Allow for this turn' : 'Allow once';
  return (
    <section className="mb-3 max-h-[44vh] overflow-auto rounded-xl border border-attention/40 bg-panel text-[13px]"
      aria-label={request.tool === 'CodexTool' ? 'Codex tool approval' : request.tool === 'ClaudeTool' ? 'Claude tool approval' : request.tool === 'AntigravityTool' ? 'Antigravity tool approval' : request.tool === 'Command' ? 'Command approval' : request.tool === 'Permissions' ? 'Access approval' : 'File approval'}>
      {request.tool === 'ClaudeTool' || request.tool === 'CodexTool' || request.tool === 'AntigravityTool' ? (
        <ToolReview request={request} />
      ) : request.tool === 'Command' || request.tool === 'Permissions' ? (
        <>
          <h3 className="bg-attention-soft px-4 py-3 font-semibold">
            {request.tool === 'Command' ? `Allow ${label} to run this command?` : `Allow ${label} extra access for this turn?`}
          </h3>
          <div className="space-y-2 px-4 py-3 wrap-anywhere">
            {request.reason && <p dir="auto">{request.reason}</p>}
            {request.warning && <p role="alert" className="rounded-md bg-attention-soft px-3 py-2 text-xs text-attention">{request.warning}</p>}
            {request.tool === 'Command' ? (
              <>
                <pre dir="ltr" className="rounded-md border border-border bg-bg px-3 py-2 font-mono text-xs whitespace-pre-wrap">{request.command}</pre>
                {request.network && <p>Network · <code>{request.network.protocol} · {request.network.host}</code></p>}
                <p className="text-xs text-attention">This command may run outside the sandbox and change files or use the network.</p>
              </>
            ) : (
              <>
                <ul className="divide-y divide-border rounded-md border border-border bg-bg px-3 text-xs">
                  {request.network && <li className="py-2 font-medium">Network access</li>}
                  {request.files.map((file, i) => <li key={i} className="flex gap-3 py-2">
                    <span className="w-10 shrink-0 font-medium capitalize">{file.access}</span>
                    <code dir="ltr" className="whitespace-pre-wrap">{file.path}</code>
                  </li>)}
                  {request.globScanMaxDepth != null && <li className="py-2">Maximum glob scan depth · {request.globScanMaxDepth}</li>}
                </ul>
                <p className="text-xs text-attention">{label} can use this access without asking again until this turn ends.</p>
              </>
            )}
            <p className="text-xs text-muted">Working folder · <code dir="ltr" className="whitespace-pre-wrap">{request.cwd}</code></p>
            {request.environment && <p className="text-xs text-muted">Environment · <code>{request.environment}</code></p>}
          </div>
        </>
      ) : request.tool === 'Patch' ? (
        <>
          <h3 className="bg-attention-soft px-4 py-3 font-semibold">Allow {label} to apply this patch? · {request.changes.length} {request.changes.length === 1 ? 'file' : 'files'}</h3>
          {request.changes.map((change, index) => (
            <details key={index} open={request.changes.length === 1} className="border-t border-border font-mono text-xs">
              <summary className="cursor-pointer break-all bg-raised px-4 py-2 hover:bg-hover">{change.kind} · {change.path}{change.moveTo && ' → ' + change.moveTo}</summary>
              <pre className="whitespace-pre-wrap break-all py-1">{change.diff.split('\n').map((line, i) => {
                const add = change.kind === 'add' || (change.kind === 'update' && line.startsWith('+'));
                const remove = change.kind === 'delete' || (change.kind === 'update' && line.startsWith('-'));
                return <span key={i} className={'block px-4 ' + (add ? 'bg-done-soft text-done' : remove ? 'bg-error-soft text-error' : 'text-muted')}>{line}</span>;
              })}</pre>
            </details>
          ))}
        </>
      ) : (
        <>
          <div className="border-b border-border bg-attention-soft px-4 py-3">
            <h3 className="font-semibold">{request.tool === 'Edit' ? `Allow ${label} to edit this file?` : `Allow ${label} to write this file?`}</h3>
            <p className="mt-1 break-all font-mono text-xs">{request.path}</p>
          </div>
          <div className="font-mono text-xs">
            {request.replaceAll && <div className="px-4 py-2 text-attention">Replace all matches</div>}
            {request.tool === 'Edit' && <pre className="whitespace-pre-wrap break-words bg-error-soft px-4 py-2 text-error">− {request.before}</pre>}
            <pre className="whitespace-pre-wrap break-words bg-done-soft px-4 py-2 text-done">+ {request.after}</pre>
          </div>
        </>
      )}
      <div className="sticky bottom-0 flex flex-wrap justify-end gap-2 border-t border-border bg-panel p-3">
        {request.projectRule && <button type="button" className={button + ' mr-auto'} disabled={disabled} onClick={() => {
          const warning = request.tool === 'Command' ? 'This exact command may run outside the sandbox, even if project scripts change.' :
            'Future edits to this file may change any of its contents.';
          if (window.confirm('Save this rule for ' + label + ' in this project?\n\n' + request.projectRule + '\n\n' + warning +
            ' You can revoke it under Project permissions.')) decide(true, undefined, true);
        }}>Always allow in project</button>}
        <button className={button} disabled={disabled} onClick={() => decide(false)}>Deny</button>
        <button className={primary} disabled={disabled} onClick={() => decide(true)}>{scope}</button>
      </div>
    </section>
  );
}

/** No provider process is started until the user sends from the composer. */
export function SessionChat({ id, useSummary }: { id: string; useSummary?: boolean }) {
  const session = useStore(s => s.sessions[id]);
  const [preview, setPreview] = useState<SessionChatPreview>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setError('');
    api.sessionChat(id).then(data => {
      if (live) setPreview(data);
    }, e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [id, attempt]);
  if (preview && session) return <ChatView id="" origin={{ session, preview, useSummary }} />;
  return <main className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-muted">
    {error || 'Opening session…'}
    {error && <button className="text-accent" onClick={() => setAttempt(n => n + 1)}>Try again</button>}
    <button className="text-accent" onClick={() => useStore.getState().showSidebar('sessions')}>Back to Sessions</button>
  </main>;
}

export function ChatView({
  id,
  draftKey,
  origin,
  initialCwd,
  initialPrompt,
  find,
}: {
  id: string;
  draftKey?: string;
  origin?: SessionDraft;
  initialCwd?: string;
  initialPrompt?: string;
  find?: Find;
}) {
  const { data, online, missing } = useConversation(id);
  const connected = useStore(s => s.connected);
  const [activeFind, setActiveFind] = useState<Find | undefined>(find);
  useEffect(() => { setActiveFind(find); }, [id, find?.query, find?.turnId, find?.itemId]);
  const scrolledFindKey = useRef<string>('');
  const findScopeRef = useRef<HTMLDivElement>(null);
  const [subagentRev, setSubagentRev] = useState(0);
  const onSubagentContentChange = useCallback(() => setSubagentRev(n => n + 1), []);
  const [summarizing, setSummarizing] = useState(false);
  // Snapshot once so changing preferences in another window cannot redirect a draft.
  const [initial] = useState(() => {
    const { settings, chatAgents } = useStore.getState();
    const eligible = origin ? chatAgents?.filter(a => a !== 'gemini') : chatAgents;
    const defaults = chatDefaults(settings, eligible);
    const source = eligible?.find(a => a === origin?.session.agentKind);
    return source ? { agent: source, model: source === 'claude-code' ? settings?.launchModel ?? '' : '' } : defaults;
  });
  const [composer] = useState(() => desktopComposer({
    kind: 'chat', id, draftKey, cwd: origin?.preview.cwd ?? initialCwd,
    sourceId: origin?.session.id, useSummary: origin?.useSummary, initialPrompt,
  }, initial.agent, initial.model));
  const { state } = composer;
  const { content, busy: submitting, uploading, retry, cwd, choice, selected, mode, tools,
    summary = origin?.preview.prompt ?? '', preferSummary = origin?.useSummary ?? false } = useComposer(state);
  const busy = submitting || !!uploading;
  const setCwd = (cwd: string) => state.setState({ cwd });
  const setSelected = (selected: ChatAgent) => state.setState({ selected });
  const setChoice = (choice: ModelChoice) => state.setState({ choice });
  const setMode = (mode?: { turnId?: string; key: string; value: ChatPermission }) => state.setState({ mode });
  const setTools = (tools?: { turnId?: string; key: string; value: ChatToolProfile }) => state.setState({ tools });
  const setSummary = (summary: string) => state.setState({ summary });
  const setPreferSummary = (preferSummary: boolean) => state.setState({ preferSummary });
  const [modelOverride, setModelOverride] = useState<{ chatId: string; turnId?: string; value: ModelChoice }>();
  const installed = useStore(s => s.chatAgents);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState('');
  const [uploadProgress, setUploadProgress] = useState<UploadProgress>();
  const [dismissedPath, setDismissedPath] = useState<{ raw: string; mode: 'text' | 'cancel' }>();
  const [sendPromptHint, setSendPromptHint] = useState(false);
  const [pendingMismatch, setPendingMismatch] = useState<PendingNameMismatch>();
  const hintForPickerRef = useRef<ExternalPathHint | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const sendingRef = useRef(false);
  const chat = data?.chat;
  const agent: ChatAgent = chat?.agent ?? selected;
  const input = useRef<HTMLTextAreaElement>(null);
  const localPaths = !!window.agentvanDesktop?.pathForFile;
  const draft = useAttachments(setError, content, next => {
    composer.edit(content, next);
  }, agent, agent === 'claude-code' && !origin, input);
  const { text, setText } = draft;
  useEffect(() => {
    setDismissedPath(undefined);
    setSendPromptHint(false);
    setPendingMismatch(undefined);
    setUploadProgress(undefined);
    return () => {
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
    };
  }, [id]);
  useLayoutEffect(() => {
    if (!id && initialPrompt) {
      composer.sync();
      requestAnimationFrame(() => input.current?.focus());
    }
  }, [id, initialPrompt, composer]);
  const [dragging, setDragging] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const [tab, setTab] = useState<ChatTab>();
  const [handoffTarget, setHandoffTarget] = useState<ChatAgent>();
  const [dismissedLimitKey, setDismissedLimitKey] = useState<string>('');
  const [shell, setShell] = useState(false);
  const [activeSubagentId, setActiveSubagentId] = useState<string | null>(null);
  const [contextScrollSeq, setContextScrollSeq] = useState(0);
  const selectSubagent = useCallback((nextId: string | null) => {
    pinned.current = true;
    setActiveSubagentId(nextId);
    setContextScrollSeq(seq => seq + 1);
  }, []);
  useEffect(() => { setActiveSubagentId(null); setHandoffTarget(undefined); }, [id]);
  const limitTrigger = chatLimitTrigger(chat, data?.turns);
  const limitKey = chat && limitTrigger ? `${chat.id}:${limitTrigger.turnId}` : '';
  const session = useStore(s => chat?.sessionId ? s.sessions[chat.sessionId] : undefined);
  const costUsd = chatCostUsd(chat, session);
  const weight = useContextWeight(session ?? null);
  const acknowledge = useStore(s => s.acknowledge);
  const acknowledgedAt = useStore(s => (session ? s.acknowledged[session.id] : undefined));
  const dismissCompact = useStore(s => s.dismissCompact);
  const compactDismissedAt = useStore(s => (session ? s.compactDismissed[session.id] : undefined));
  const banner = chatContextBanner({
    chat,
    session,
    weight,
    acknowledgedAt,
    compactDismissedAt,
    stamp: session ? contextStamp(session) : '',
  });
  const hideCompact = () => {
    if (!session || !weight) return;
    if (weight.compact === 'closing') acknowledge(session);
    else dismissCompact(session);
  };
  const subagents = useMemo(() => collectChatSubagents(data?.turns ?? []), [data?.turns]);
  const activeSubagent = activeSubagentId
    ? subagents.find(s => s.id === activeSubagentId || s.childId === activeSubagentId)
    : undefined;
  const [replyImageState, setReplyImageState] = useState<{
    chatId: string;
    settledSig: string;
    items: Record<string, ReplyImageRef[]>;
  }>({ chatId: '', settledSig: '', items: {} });
  const replyImageMap = replyImageState.chatId === id ? replyImageState.items : NO_REPLY_IMAGES;

  const chatFind = useConversationFind({
    enabled: Boolean(id || origin),
    containerRef: findScopeRef,
    resetKey: id || (origin ? 'origin:' + origin.session.id : 'new'),
    initialQuery: activeFind?.query,
    contentDeps: [data?.turns, origin?.preview.messages, activeSubagent?.id, subagentRev, replyImageMap],
    onBeforeScroll: () => { pinned.current = false; },
    onClose: () => { setActiveFind(undefined); },
  });
  const globalFindTerms = useMemo(
    () => (activeFind?.query ? searchTerms(activeFind.query).filter(t => t.length >= 2) : []),
    [activeFind?.query],
  );
  const highlightTerms = chatFind.open ? chatFind.terms : globalFindTerms;
  useEffect(() => {
    if (!activeSubagent) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || chatFind.open || document.querySelector('[data-reply-image-lightbox]')) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.isContentEditable)) return;
      selectSubagent(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeSubagent, chatFind.open, selectSubagent]);
  const subagentsRef = useRef(subagents);
  subagentsRef.current = subagents;
  const openSubagent = useRef((subId: string) => {
    const match = subagentsRef.current.find(s => s.id === subId || s.childId === subId);
    if (match) selectSubagent(match.id);
  }).current;
  const pending = data?.pending;
  const questionDrafts = useMemo(() => chat?.turnId && pending
    ? questionDraftsFor(id, chat.turnId) : new Map<string, QuestionDraft>(), [id, chat?.turnId, !!pending]);
  useEffect(() => {
    if (chat) pruneQuestions(id, chat.turnId, !!pending);
  }, [id, chat, pending]);
  const queued = data?.turns.flatMap(turn => turn.queued?.map(m => ({ ...m, turnId: turn.id })) ?? []);
  const sidebarOpen = useStore(s => s.sidebarOpen);
  const closeSidebar = () => useStore.getState().setSidebarOpen(false);
  const locked = busy || picking || !!retry || draft.reading || summarizing || !!uploadProgress;
  const isGemini = agent === 'gemini';
  const [limits, setLimits] = useState<{ agent: ChatAgent; key: string }>();
  const quote = useRef<(source: string) => void>(() => {});
  quote.current = source => {
    if (locked) return;
    const next = quoteText(text, source, 64000);
    if (!next) return setError('Select a shorter passage to quote.');
    shortcuts.reset();
    setText(next);
    input.current?.focus();
  };
  const settings = useStore(s => s.settings);
  const supervisedCapable = agent === 'codex' || agent === 'antigravity';
  const activeCwd = chat?.cwd ?? cwd.trim();
  const checkouts = useChatCheckouts(activeCwd);
  const project = useProjectPermissions(activeCwd, agent);
  // Only the validated preference scope may carry permission and tool overrides between checkouts.
  const repoRoot = project.data?.defaultScopePath;
  const projectDisplayCwd = repoRoot ?? (!project.data && !project.error ? checkouts.repoRoot : undefined) ?? cwd;
  const permissionKey = projectPermissionKey(repoRoot ?? activeCwd, agent);
  const matchesPermissionScope = (key: string) => key === permissionKey || key === project.key;
  const override = mode && mode.turnId === chat?.turnId && matchesPermissionScope(mode.key) ? mode.value : undefined;
  const permission: ChatPermission = id
    ? (isGemini ? 'deny-edits' : (override ?? chat?.permission ?? 'ask'))
    : resolvedNewChatPermission(agent, settings, project.data, override);
  const savedTools = agent === 'codex'
    ? (chat?.status === 'working' ? data?.turns.at(-1)?.codexProfile : chat?.codexProfile)
    : agent === 'antigravity'
      ? chat?.antigravityProfile
      : chat?.claudeProfile;
  const selectedTools = tools && tools.turnId === chat?.turnId && matchesPermissionScope(tools.key) ? tools.value : savedTools;
  const toolProfile = id
    ? chatToolProfile(false, permission, selectedTools)
    : resolvedNewChatToolProfile(agent, permission, settings, project.data, selectedTools);
  const restriction = phoneChatRestriction(toolProfile, permission);
  const claudeProfile = agent === 'claude-code' ? toolProfile : undefined;
  const codexProfile = agent === 'codex' && toolProfile !== 'files' ? toolProfile : undefined;
  const antigravityProfile = agent === 'antigravity' ? toolProfile : undefined;
  const label = chat ? chatAgentLabel(chat.agent) : agents[agent];
  const canFork = origin?.preview.canFork && agent === origin.session.agentKind;
  const fork = !!canFork && !preferSummary;
  const message = origin && !fork ? [summary.trim(), text.trim()].filter(Boolean).join('\n\n') : text;
  const available = (kind: ChatAgent) => !(origin && kind === 'gemini') && (installed?.includes(kind) ?? kind === 'claude-code');
  const models = useAgentModels(agent, !id || !!chat);
  const [reviewConfig, setReviewConfig] = useState<ChatReviewerConfig[]>([]);
  const [loadedReviews, setReviewData] = useState<ChatReviewsResponse>();
  const reviewData = loadedReviews?.preference.chatId === id ? loadedReviews : undefined;
  const [reviewBusy, setReviewBusy] = useState(false);
  const [localReview, setLocalReview] = useState<{ mode: ChatReviewMode; selection: ChatReviewSelection }>();

  useEffect(() => {
    setLocalReview(undefined);
  }, [id, agent]);

  useEffect(() => {
    if (id || isGemini) return;
    let live = true;
    void api.chatReviewConfig().then(cfg => {
      if (live) setReviewConfig(cfg.reviewers ?? []);
    }).catch(() => {});
    return () => { live = false; };
  }, [id, isGemini]);

  const reviewRequest = useRef(0);
  const refreshReviews = useCallback(async (chatId: string) => {
    const request = ++reviewRequest.current;
    try {
      const next = await api.chatReviews(chatId);
      if (request === reviewRequest.current) setReviewData(next);
    } catch {
      // Keep last known review state on transient network error.
    }
  }, []);

  useEffect(() => {
    if (!id || !chat || chat.agent === 'gemini') return;
    void refreshReviews(id);
  }, [id, chat?.agent, chat?.turnId, chat?.status, refreshReviews]);

  useEffect(() => {
    if (!id || !chat || chat.agent === 'gemini') return;
    const onFocus = () => { if (!document.hidden) void refreshReviews(id); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [id, chat?.agent, refreshReviews]);

  const reviewsActive = Boolean(reviewData && hasActiveReviews(reviewData.reviews));
  useEffect(() => {
    if (!reviewData) return;
    let earliest = Infinity;
    for (const review of reviewData.reviews) {
      for (const finding of review.findings) earliest = Math.min(earliest, finding.excerptExpiresAt ?? Infinity);
    }
    if (!Number.isFinite(earliest)) return;
    const timer = window.setTimeout(() => {
      setReviewData(prev => prev && { ...prev, reviews: expireReviewExcerpts(prev.reviews, Date.now()) });
    }, Math.max(0, earliest - Date.now()));
    return () => window.clearTimeout(timer);
  }, [reviewData]);

  useEffect(() => {
    if (!id || !chat || chat.agent === 'gemini' || !reviewsActive) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshReviews(id);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [id, chat?.agent, reviewsActive, refreshReviews]);

  const reviewByTurn = useMemo(() => {
    const map = new Map<string, ChatReviewRecord[]>();
    if (reviewData?.reviews) {
      for (const r of reviewData.reviews) {
        const list = map.get(r.turnId) ?? [];
        list.push(r);
        map.set(r.turnId, list);
      }
    }
    return map;
  }, [reviewData]);

  const reviewers = (reviewData?.reviewers ?? reviewConfig).filter(r => r.reviewer !== agent);
  const fallback = reviewers.find(r => r.reviewer === defaultReviewer(agent) && r.available)
    ?? reviewers.find(r => r.available) ?? reviewers[0];
  const autoReview = reviewData?.preference.mode === 'auto';
  const effectiveReviewMode = autoReview ? 'auto' : localReview?.mode ?? 'off';
  const savedReview = reviewData?.preference;
  const reviewSelection = (!autoReview && localReview?.selection) || (savedReview?.updatedAt && savedReview) || {
    reviewer: fallback?.reviewer ?? defaultReviewer(agent), model: fallback?.defaultModel ?? '',
  };

  async function saveReview(mode: ChatReviewMode, selection: ChatReviewSelection) {
    if (!id) {
      setLocalReview({ mode, selection });
      return;
    }
    setReviewBusy(true);
    setError('');
    try {
      if (mode !== 'next-turn' || autoReview) {
        const sameReviewer = reviewData?.preference.reviewer === selection.reviewer;
        const saved = await api.setChatReviewPreference(id, {
          ...selection,
          expectedUpdatedAt: savedReview?.updatedAt ?? null,
          effort: selection.effort ?? '',
          mode: mode !== 'auto' ? 'off' : autoReview && sameReviewer ? 'update-model' : 'auto',
        });
        ++reviewRequest.current;
        setReviewData(prev => prev?.preference.chatId === id ? { ...prev, preference: saved } : prev);
        void refreshReviews(id);
      }
      setLocalReview(mode === 'next-turn' ? { mode, selection } : undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update second opinion setting.');
      void refreshReviews(id);
    } finally {
      setReviewBusy(false);
    }
  }

  async function reviewNow(scope: ProjectReviewScope, choice: ChatReviewSelection) {
    if (!chat || !id || reviewBusy) return;
    setError('');
    setReviewBusy(true);
    try {
      const result = await api.startManualReview(id, {
        ...choice, scope, turnId: chat.turnId, requestId: crypto.randomUUID(),
      });
      ++reviewRequest.current;
      setReviewData(prev => prev?.preference.chatId === id && !prev.reviews.some(r => r.id === result.id)
        ? { ...prev, reviews: [...prev.reviews, result] } : prev);
      void refreshReviews(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start review.');
    } finally {
      setReviewBusy(false);
    }
  }

  function reviewTree({ reviewer, model, effort }: ChatReviewRecord) {
    if (window.confirm(projectDisclosure(reviewer, 'working-tree') + '\n\nReview the current working tree now?')) {
      void reviewNow('working-tree', { reviewer, model, effort });
    }
  }

  async function handleCancelReview(review: ChatReviewRecord) {
    if (!id) return;
    setReviewBusy(true);
    try {
      const updated = await api.cancelChatReview(id, review.id, review.turnId);
      setReviewData(prev => prev ? { ...prev, reviews: prev.reviews.map(r => r.id === updated.id ? updated : r) } : prev);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not cancel review.');
    } finally {
      setReviewBusy(false);
    }
  }

  async function handleDismissFinding(review: ChatReviewRecord, findingId: string, dismissed: boolean) {
    if (!id) return;
    setReviewBusy(true);
    try {
      const updated = await api.dismissChatReviewFinding(id, review.id, review.turnId, findingId, dismissed);
      setReviewData(prev => prev ? { ...prev, reviews: prev.reviews.map(r => r.id === updated.id ? updated : r) } : prev);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update finding.');
    } finally {
      setReviewBusy(false);
    }
  }

  function handleAddFindingsToDraft(findings: ChatReviewFinding[]) {
    if (locked) return;
    const res = appendFindingsToDraft(text, findings, 64000);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    shortcuts.reset();
    setError('');
    setText(res.text);
    requestAnimationFrame(() => input.current?.focus());
  }
  const savedChoice: ModelChoice | undefined = chat
    ? { model: chat.model, effort: chat.effort ?? '', fast: !!chat.fast }
    : undefined;
  const overrideChoice = chat && modelOverride?.chatId === chat.id && modelOverride.turnId === chat.turnId
    ? modelOverride.value
    : undefined;
  const rawChoice = overrideChoice ?? savedChoice ?? choice;
  // Models load after the first render, so settle the effort and speed against the list once available.
  const settleModels = !chat || !!overrideChoice;
  const effort = settleModels && (agent === 'claude-code' || models.length > 0)
    ? chatEffort(effortChoices(agent, models, rawChoice.model), rawChoice.effort)
    : rawChoice.effort;
  const fast = settleModels && models.length > 0
    ? rawChoice.fast && !!models.find(m => m.value === rawChoice.model)?.fast
    : rawChoice.fast;
  const activeChoice: ModelChoice = { model: rawChoice.model, effort, fast };
  const modelChanged = !!chat && !!overrideChoice && (
    activeChoice.model !== chat.model ||
    activeChoice.effort !== (chat.effort ?? '') ||
    activeChoice.fast !== !!chat.fast
  );
  const missingSession = needsNewChat(chat);
  const running = chat && ['working', 'approval', 'stopping'].includes(chat.status);
  const disabled = busy || (id ? !online : !connected);
  const largeUploadsSupported = supportsExternalUploads({ agent, isOrigin: Boolean(origin), text });
  const incompatibleUploads = draft.hasUploads && !largeUploadsSupported;
  const detectedPathHint = useMemo(
    () => (largeUploadsSupported && !running ? detectExternalPathHint(text, activeCwd, content.pathTokens) : null),
    [largeUploadsSupported, running, text, activeCwd, content.pathTokens],
  );
  useEffect(() => {
    if (dismissedPath && detectedPathHint?.raw !== dismissedPath.raw) {
      setDismissedPath(undefined);
    }
    if (!detectedPathHint) {
      setSendPromptHint(false);
    }
  }, [detectedPathHint, dismissedPath]);
  const visiblePathHint = detectedPathHint && !pendingMismatch && dismissedPath?.raw !== detectedPathHint.raw
    ? detectedPathHint
    : null;
  const canDirect = !!running && chat.status !== 'stopping' && !disabled && !locked && !!text.trim() && !draft.hasFiles;
  const steerable = data?.canSteer && !nativeChatCommand(agent, text) &&
    (!pending || (pending.tool === 'AskUserQuestion' && pending.blocking === false));
  const ready = !!(id || override || isGemini || project.data) && available(agent) && !missingSession && !disabled && !running && !locked && !!(id || cwd.trim()) && !incompatibleUploads;
  const canSend = (input: string) => ready && !reviewBusy && (!isGemini || !draft.hasFiles) && (!!input.trim() || draft.hasFiles) && input.length <= 64000;
  const failedGeminiPrompt = chat?.agent === 'gemini' && chat.status === 'error'
    ? (() => {
        const lastTurn = data?.turns.at(-1);
        const firstUser = lastTurn?.items.find((i): i is Extract<ChatTurn['items'][number], { kind: 'user' }> => i.kind === 'user');
        return firstUser?.text ?? '';
      })()
    : '';
  const suggestTrigger = useRef<HTMLButtonElement>(null);
  const canSuggest = canSuggestChatRoute({
    isNewChat: !id,
    hasOrigin: Boolean(origin),
    isSeededHandoff: Boolean(initialPrompt),
    hasAttachments: draft.hasFiles,
    draftText: text,
    connected,
    availableAgents: installed,
  });
  const routing = useSmartRouting({
    eligible: canSuggest,
    draftText: text,
    cwd: cwd.trim(),
    availableAgents: installed,
    current: {
      agent,
      model: activeChoice.model,
      effort: activeChoice.effort,
      fast: activeChoice.fast,
    },
    settings: {
      permission,
      toolProfile,
    },
  });
  const [applyingSuggestion, setApplyingSuggestion] = useState(false);
  const [applyError, setApplyError] = useState('');
  useEffect(() => {
    setApplyError('');
  }, [routing.state.revision, routing.state.task]);

  async function handleApplySuggestion(route: RankedChatRoute, expectedRevision: number) {
    setApplyingSuggestion(true);
    setApplyError('');
    try {
      const checked = routing.verifyApply(route, expectedRevision);
      if (!checked.ok) {
        setApplyError(formatApplyFailure(checked.reason));
        return;
      }
      const { selection } = checked;
      const trimmedCwd = cwd.trim();
      let targetScope = repoRoot ?? trimmedCwd;
      if (selection.agent !== agent && trimmedCwd) {
        try {
          const targetPrefs = await api.chatPreferences({ action: 'read', cwd: trimmedCwd, agent: selection.agent });
          targetScope = targetPrefs.defaultScopePath ?? trimmedCwd;
        } catch {
          setApplyError(formatApplyFailure('preferences_unavailable'));
          return;
        }
        // Recheck eligibility and revision after the async target project preference lookup.
        const rechecked = routing.verifyApply(route, expectedRevision);
        if (!rechecked.ok) {
          setApplyError(formatApplyFailure(rechecked.reason));
          return;
        }
      }

      const transition = computeSmartRouteApplyTransition(agent, selection, targetScope);
      if (transition.switchedAgent) {
        setLimits(undefined);
        setSelected(transition.agent);
        if (transition.mode) setMode({ turnId: undefined, key: transition.mode.key, value: transition.mode.value });
        if (transition.tools) setTools({ turnId: undefined, key: transition.tools.key, value: transition.tools.value });
      }
      setChoice(transition.choice);
      setError('');
      routing.dismiss();
      requestAnimationFrame(() => input.current?.focus());
    } finally {
      setApplyingSuggestion(false);
    }
  }
  const modelTrigger = useRef<HTMLButtonElement>(null);
  const permissionSelect = useRef<HTMLSelectElement>(null);
  const toolsSelect = useRef<HTMLSelectElement>(null);
  const waiting = running ? 'Wait for the current turn to finish' : id && !online ? 'Reconnect to the chat first' : undefined;
  const modelDisabled = locked || !!waiting || (!!id && (missingSession || !available(agent)));
  const unavailable = {
    model: waiting ?? (modelDisabled ? 'Model selection is unavailable' : undefined),
    permissions: waiting ?? (isGemini ? 'Gemini Chat currently supports Read only mode' : undefined),
    tools: waiting ?? (isGemini ? 'Tool profiles are unavailable for Gemini Chat' : permission === 'deny-edits' ? 'Change read-only permissions first' : undefined),
    handoff: !chat ? 'Start a chat before handing off' : waiting,
    new: undefined,
  };
  const replyImageSignature = useMemo(() => {
    if (!id || !data?.turns.length) return '';
    const parts: string[] = [];
    for (const turn of data.turns) {
      for (const item of turn.items) {
        if (item.kind === 'assistant' && hasReplyImageCandidates(item.text)) {
          parts.push(`${item.id}:${item.text.length}`);
        }
      }
    }
    return parts.length ? `${id}|${data.chat.status}|${parts.join(',')}` : '';
  }, [id, data]);

  const replyImagesLoading =
    Boolean(id && replyImageSignature) &&
    (replyImageState.chatId !== id || replyImageState.settledSig !== replyImageSignature);

  useEffect(() => {
    if (!id || !replyImageSignature) return;
    let cancelled = false;
    const delay = data?.chat.status === 'working' ? 250 : 0;
    const timer = window.setTimeout(() => {
      api.chatImages(id).then(
        (res) => {
          if (cancelled) return;
          setReplyImageState({ chatId: id, settledSig: replyImageSignature, items: res.items });
        },
        () => {
          if (cancelled) return;
          setReplyImageState((prev) => ({
            chatId: id,
            settledSig: replyImageSignature,
            items: prev.chatId === id ? prev.items : {},
          }));
        },
      );
    }, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [id, replyImageSignature]);

  const importChatImage = useCallback(async (itemId: string, imageId: string, file: File) => {
    if (!id) return;
    const bytes = await file.arrayBuffer();
    const updated = await api.importChatImage(id, imageId, bytes);
    setReplyImageState((prev) => {
      const currentItems = prev.chatId === id ? prev.items : {};
      return {
        ...prev,
        chatId: id,
        items: {
          ...currentItems,
          [itemId]: (currentItems[itemId] ?? []).map((r) => (r.id === imageId ? updated : r)),
        },
      };
    });
  }, [id]);

  const replyImagesAdapter = useMemo<ReplyImageAdapter>(
    () => ({
      byItem: replyImageMap,
      loading: replyImagesLoading,
      imageUrl: (imageId, opts) => (id ? chatImageUrl(id, imageId, opts) : ''),
      importImage: id ? importChatImage : undefined,
    }),
    [replyImageMap, replyImagesLoading, id, importChatImage],
  );

  const shortcuts = useChatShortcuts(chat?.cwd ?? cwd.trim(), data?.turns, input, text, setText, locked, {
    live: data?.commands, agent, profile: toolProfile, unavailable, run: runAppCommand, limits: showLimits,
  });

  function showLimits(rest: string) {
    if (locked) return;
    shortcuts.reset();
    setText(rest);
    setLimits({ agent, key: crypto.randomUUID() });
  }

  function runAppCommand(name: AppCommand, rest: string) {
    if (locked) return;
    if (unavailable[name]) return setError(unavailable[name]);
    if (name === 'new' && !id && (origin || draft.hasFiles || rest) &&
        !window.confirm('Discard this draft and start a new chat?')) return;
    shortcuts.reset();
    setError('');
    if (name === 'new' && !id) state.setState({ content: { text: '', files: [] }, summary: undefined });
    else setText(rest);
    switch (name) {
      case 'model': return modelTrigger.current?.click();
      case 'permissions': return openSelect(permissionSelect.current);
      case 'tools': return openSelect(toolsSelect.current);
      case 'new': return useStore.getState().activate(newChatPane(chat?.cwd ?? (cwd.trim() || undefined)));
      case 'handoff': return setTab('Handoff');
    }
  }

  function runTypedCommand(value: string) {
    const native = nativeChatCommand(agent, value);
    if (native?.kind === 'usage-limits') {
      showLimits(native.args);
      return true;
    }
    if (native && origin) {
      setError('Start the chat before using provider commands.');
      return true;
    }
    if (native?.kind === 'goal' && !running && permission === 'full') {
      setError('Use /permissions to switch off one-turn Full access before starting a goal.');
      return true;
    }
    const app = typedAppCommand(value);
    if (!app) return false;
    runAppCommand(app.name, app.rest);
    return true;
  }
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (activeFind && data?.turns.length) {
      const key = `${id}:${activeFind.query}:${activeFind.turnId ?? ''}:${activeFind.itemId ?? ''}`;
      if (scrolledFindKey.current !== key) {
        const target =
          (activeFind.itemId && el.querySelector(`[data-item-id="${CSS.escape(activeFind.itemId)}"]`)) ||
          (activeFind.turnId && el.querySelector(`[data-turn-id="${CSS.escape(activeFind.turnId)}"]`)) ||
          el.querySelector('mark');
        if (target) {
          scrolledFindKey.current = key;
          pinned.current = false;
          target.scrollIntoView({ block: 'center' });
          return;
        }
      }
    }
    if (pinned.current) el.scrollTop = el.scrollHeight;
  }, [data, shell, tab, activeFind, id, activeSubagent?.id, contextScrollSeq]);

  async function pick() {
    setPicking(true);
    setError('');
    try {
      const start = projectDisplayCwd || undefined;
      const choose = window.agentvanDesktop?.pickDirectory;
      const path = choose ? await choose(start) : (await api.pickDirectory(start)).path;
      if (path) setCwd(path);
    } catch { setError('Could not open the folder picker. Enter a project path.'); }
    finally { setPicking(false); }
  }

  async function command(cmd: ChatCommand) {
    const pane = useStore.getState().active;
    if (state.getState().busy || state.getState().uploading) return;
    state.setState({ busy: true });
    setError('');
    try {
      const response = await api.chat(cmd);
      if (['send', 'create', 'queue', 'steer'].includes(cmd.action)) shortcuts.reset();
      if (cmd.action === 'decide') {
        questionDrafts.delete(cmd.requestId);
        if (cmd.grant === 'project') void project.update();
      } else if (cmd.action === 'queue' || cmd.action === 'steer') {
        setText('');
        input.current?.focus();
      } else if (cmd.action === 'create' || cmd.action === 'send') {
        selectSubagent(null);
        if (!composer.finishSend(content)) return;
        setDismissedPath(undefined);
        setSendPromptHint(false);
        setPendingMismatch(undefined);
        setMode(undefined);
        setTools(undefined);
        setModelOverride(undefined);
        if (cmd.review || cmd.action === 'create') setLocalReview(undefined);
        const active = useStore.getState().active;
        if (cmd.action === 'create' && active === pane && active?.kind === 'chat' && !active.id && active.sourceId === origin?.session.id) open(response.id);
        else input.current?.focus();
      }
    } catch (e) {
      if (!(e instanceof ApiError) && (cmd.action === 'create' || cmd.action === 'send')) {
        state.setState({ retry: cmd });
      } else {
        if ((cmd.action === 'create' || cmd.action === 'send') && cmd.uploads?.length) {
          void Promise.allSettled(cmd.uploads.map(uploadId => api.cancelChatUpload(uploadId)));
        }
        if (cmd === retry) state.setState({ retry: undefined });
        setError(e instanceof Error ? e.message : 'Request failed.');
      }
    } finally { state.setState({ busy: false }); }
  }

  function openHintPicker(hint: ExternalPathHint) {
    hintForPickerRef.current = hint;
    draft.hintPicker.current?.click();
  }

  function direct(action: 'queue' | 'steer') {
    if (runTypedCommand(text)) return;
    if (chat && canDirect) void command({ action, id, turnId: chat.turnId, messageId: crypto.randomUUID(), text });
  }
  function fillCompact(commandText: string): boolean {
    if (locked) return false;
    if (text.trim() && text.trim() !== commandText && !window.confirm('Replace your current draft with /compact?')) return false;
    shortcuts.reset();
    setError('');
    setText(commandText);
    requestAnimationFrame(() => input.current?.focus());
    return true;
  }
  async function submit(template?: string, skipPathHint = false) {
    if (sendingRef.current || state.getState().uploading || state.getState().busy) return;
    if (canDirect) return direct('queue');
    if (runTypedCommand(template ?? text)) return;
    const content = template ?? message;
    if (!canSend(content)) return;
    if (!skipPathHint && !template && detectedPathHint && !(dismissedPath?.raw === detectedPathHint.raw && dismissedPath.mode === 'text')) {
      setDismissedPath(undefined);
      setSendPromptHint(true);
      return;
    }
    if (pendingMismatch) return;
    if (permission === 'full' && !window.confirm(`Allow ${label} full access for this turn? It can run commands, change files outside the project and use the network without prompts.`)) return;

    sendingRef.current = true;
    const turnId = crypto.randomUUID();
    let uploadedIds: string[] | undefined;
    try {
      if (draft.uploads.length) {
        const controller = new AbortController();
        uploadAbortRef.current = controller;
        state.setState({ uploading: true });
        setError('');
        try {
          uploadedIds = await uploadDraftFilesForTurn({
            client: api,
            uploads: draft.uploads,
            turnId,
            target: chat ? { action: 'send', chatId: id } : { action: 'create', cwd: cwd.trim() },
            signal: controller.signal,
            onProgress: setUploadProgress,
          });
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            setError('Upload cancelled. Your draft and attachments were kept.');
          } else {
            setError(err instanceof Error ? err.message : 'Could not upload the attached file.');
          }
          return;
        } finally {
          state.setState({ uploading: false });
          uploadAbortRef.current = null;
          setUploadProgress(undefined);
        }
      }

      const isSlash = Boolean(nativeChatCommand(agent, content));
      const reviewIntent = !isGemini && !isSlash && localReview && localReview.mode !== 'off' && !autoReview
        ? { ...localReview.selection, mode: localReview.mode }
        : undefined;
      const prompt = {
        confirmFull: permission === 'full',
        turnId,
        text: content,
        attachments: isGemini ? undefined : draft.payload,
        ...(uploadedIds?.length ? { uploads: uploadedIds } : {}),
        permission,
        claudeProfile,
        codexProfile,
        antigravityProfile,
        ...(reviewIntent ? { review: reviewIntent } : {}),
      };
      const source = origin && { id: origin.session.id, revision: origin.preview.revision,
        mode: fork ? 'fork' as const : 'summary' as const };
      const modelUpdate = modelChanged ? {
        model: activeChoice.model,
        effort: isGemini ? undefined : activeChoice.effort,
        ...(agent === 'codex' ? { fast: activeChoice.fast } : {}),
      } : {};
      await command(chat ? { action: 'send', id, previous: chat.turnId, ...modelUpdate, ...prompt } :
        { action: 'create', agent, cwd: cwd.trim(), projectId: project.data?.projectId, model: activeChoice.model,
          effort: isGemini ? undefined : (activeChoice.effort || undefined), fast: agent === 'codex' ? (activeChoice.fast || undefined) : undefined, source, ...prompt });
    } finally {
      sendingRef.current = false;
    }
  }

  return (
    <div className="@container/workspace relative flex min-w-0 flex-1">
      <main className="@container/chat flex min-w-0 flex-1 flex-col overflow-auto bg-panel">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
          <Icon name="chat" size={16} className="shrink-0 text-muted" />
          <h1 className="truncate text-sm font-semibold" title={chat?.title}>{origin ? sessionTitle(origin.session) : chat?.title ?? label}</h1>
          {chat?.archived && <span title="Sending a message restores this chat" className="flex items-center gap-1 rounded-md bg-raised px-2 py-1 text-xs text-muted">
            <Icon name="archive" size={14} /><span className="hidden @min-[540px]/chat:inline">Archived</span>
          </span>}
          {origin && <div className="ml-auto flex shrink-0 items-center gap-1">
            <button
              type="button"
              aria-label="Find in chat"
              aria-pressed={chatFind.open}
              title={`Find in chat (${IS_MAC ? '⌘F' : 'Ctrl F'})`}
              onClick={() => (chatFind.open ? chatFind.closeBar() : chatFind.openBar())}
              className="rounded-md p-2 hover:bg-hover aria-pressed:bg-hover aria-pressed:text-accent"
            >
              <Icon name="search" size={15} />
            </button>
            <OriginalSession id={origin.session.id} />
          </div>}
          {!id && !origin && <button className="ml-auto flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium hover:bg-raised"
            title={draft.hasFiles ? 'Remove attachments to open a terminal' : 'Review terminal settings before starting'}
            disabled={locked || draft.hasFiles} onClick={() => useStore.getState().openLauncher({ agent, cwd: cwd || undefined, prompt: text })}>
            <Icon name="terminal" size={15} /> Open in terminal
          </button>}
          {id && <div className="ml-auto flex shrink-0 items-center gap-1 text-xs font-medium">
            {chat && (session?.contextTokens != null || costUsd != null) && (
              <div className="mr-1.5 flex shrink-0 items-center gap-2.5 text-xs font-normal text-muted">
                {session?.contextTokens != null && (
                  chat.agent === 'claude-code' && session.hasTranscript ? (
                    <button
                      type="button"
                      onClick={() => useStore.getState().activate({ kind: 'session', id: session.id, view: 'context' })}
                      title={
                        session.contextEstimated
                          ? 'Estimated context size after compaction; the next model call measures it. Click to see the breakdown.'
                          : 'Context size at the last model call. Click to see the breakdown.'
                      }
                      className="flex items-center gap-1.5 rounded-lg border border-border bg-raised px-2 py-1 text-text hover:border-hover hover:bg-hover"
                    >
                      <span className="font-mono">{formatContext(session)}</span>
                      <span className="hidden text-faint @min-[480px]/chat:inline">tokens</span>
                    </button>
                  ) : (
                    <span
                      title={
                        session.contextEstimated
                          ? 'Estimated context size after compaction; the next model call measures it.'
                          : 'Context size at the last model call'
                      }
                      className="flex items-center gap-1.5 rounded-lg border border-border bg-raised px-2 py-1 text-muted"
                    >
                      <span className="font-mono">{formatContext(session)}</span>
                      <span className="hidden text-faint @min-[480px]/chat:inline">tokens</span>
                    </span>
                  )
                )}
                {costUsd != null && (
                  <span
                    title="Reported cost for this chat"
                    className="hidden tabular-nums @min-[600px]/chat:inline"
                  >
                    {formatCost(costUsd)}
                  </span>
                )}
              </div>
            )}
            {chat?.source && <OriginalSession id={chat.source.id} />}
            {chat?.from && <button aria-label="Original chat" title="Original chat" onClick={() => open(chat.from!.id)}
              className="rounded-md p-2 hover:bg-hover"><Icon name="restore" size={15} /></button>}
            <button
              type="button"
              aria-label="Find in chat"
              aria-pressed={chatFind.open}
              title={`Find in chat (${IS_MAC ? '⌘F' : 'Ctrl F'})`}
              onClick={() => (chatFind.open ? chatFind.closeBar() : chatFind.openBar())}
              className="rounded-md p-2 hover:bg-hover aria-pressed:bg-hover aria-pressed:text-accent"
            >
              <Icon name="search" size={15} />
            </button>
            {chat && <>
              <button
                type="button"
                aria-label="Live Routes"
                title={`Live Routes (${IS_MAC ? '⌘⇧O' : 'Ctrl ⇧ O'})`}
                onClick={() => useStore.getState().openRoutes(chat.repoRoot ?? chat.checkoutRoot ?? chat.cwd)}
                className="flex items-center gap-1.5 rounded-md p-2 hover:bg-hover"
              >
                <Icon name="routes" size={15} />
                <span className="hidden @min-[640px]/chat:inline">Routes</span>
              </button>
              {chat.agent !== 'gemini' && <ContinueOnPhone chat={chat} />}
              <button aria-label="Shell" title="Shell" aria-pressed={shell} onClick={() => setShell(!shell)}
                className="rounded-md p-2 hover:bg-hover aria-pressed:bg-hover aria-pressed:text-accent"><Icon name="terminal" size={15} /></button>
              <button
                type="button"
                aria-label="Handoff"
                title="Hand off to another agent or machine"
                aria-expanded={tab === 'Handoff'}
                onClick={() => setTab(tab === 'Handoff' ? undefined : 'Handoff')}
                className="flex items-center gap-1.5 rounded-md p-2 hover:bg-hover aria-expanded:bg-hover aria-expanded:text-accent"
              >
                <Icon name="switch" size={15} /><span className="hidden @min-[480px]/chat:inline">Handoff</span>
              </button>
              <button
                type="button"
                aria-label="Changes"
                title="Changes and context"
                aria-expanded={!!tab && tab !== 'Handoff'}
                onClick={() => setTab(tab && tab !== 'Handoff' ? undefined : 'Changes')}
                className="flex items-center gap-1.5 rounded-md p-2 hover:bg-hover aria-expanded:bg-hover aria-expanded:text-accent"
              >
                <Icon name="panel-right" size={15} /><span className="hidden @min-[410px]/chat:inline">Changes</span>
              </button>
            </>}
            <button aria-label="New chat" title="New chat" onClick={() => open('')} className="flex items-center gap-1 rounded-lg p-2 hover:bg-raised">
              <Icon name="plus" size={14} /><span className="hidden @min-[560px]/chat:inline">New chat</span>
            </button>
          </div>}
        </header>
        {(id || origin) && <FindBar find={chatFind} label="Find in chat" placeholder="Find in chat…" />}
        {!activeSubagent && banner === 'notice' && session && chat && (
          <div className="shrink-0 border-b border-border bg-panel px-4 py-2">
            <div className={column + ' px-0!'}>
              <ContextNotice
                session={session}
                variant="chat"
                onSummary={(content) => useStore.getState().activate(newChatPane(chat.cwd, continuationPrompt(content)))}
                onDismiss={() => acknowledge(session)}
                onCompact={(commandText) => {
                  if (fillCompact(commandText)) acknowledge(session);
                }}
              />
            </div>
          </div>
        )}
        {!activeSubagent && banner === 'compact' && session && weight && (
          <div className="shrink-0 border-b border-border bg-panel px-4 py-2">
            <div className={column + ' px-0!'}>
              <CompactNotice
                weight={weight}
                variant="chat"
                onCompact={(commandText) => {
                  if (fillCompact(commandText)) hideCompact();
                }}
                onDismiss={hideCompact}
              />
            </div>
          </div>
        )}
        {id || origin ? (
          <TranscriptProject value={chat?.cwd ?? origin?.preview.cwd}>
            <ReplyImagesProvider adapter={replyImagesAdapter}>
            <div ref={findScopeRef} className="flex min-h-0 flex-1 flex-col">
          {activeSubagent && chat ? (
            <SubagentContextView
              chatId={chat.id}
              subagent={activeSubagent}
              columnClass={column}
              onBack={() => selectSubagent(null)}
              terms={highlightTerms}
              onContentChange={onSubagentContentChange}
              scrollSeq={contextScrollSeq}
            />
          ) : (
          <ChatScroller scroller={scroller} pinned={pinned}>
            {activeFind && !chatFind.open && (
              <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-border bg-raised/95 px-4 py-1.5 text-xs backdrop-blur">
                <span className="truncate text-muted">
                  Highlighting matches for <strong className="font-medium text-text">“{activeFind.query}”</strong>
                </span>
                <div className="flex shrink-0 items-center gap-3">
                  <button
                    type="button"
                    onClick={() => chatFind.openBar(activeFind.query)}
                    className="text-muted hover:text-text hover:underline"
                  >
                    Step through ({IS_MAC ? '⌘F' : 'Ctrl F'})
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveFind(undefined)}
                    className="text-accent hover:underline"
                  >
                    Clear
                  </button>
                </div>
              </div>
            )}
            <div className={column + ' space-y-6 py-6 @min-[900px]/chat:space-y-8'}>
              {origin && <EarlierMessages messages={origin.preview.messages} terms={highlightTerms} />}
              {data?.turns.map((turn, index) => {
                const turnReview = reviewByTurn.get(turn.id);
                return (
                  <div key={turn.id} className="space-y-3">
                    <Turn
                      turn={turn}
                      quote={quote}
                      chatId={chat?.id}
                      modelBadge={turnModelBadge(turn, index > 0 ? data.turns[index - 1] : undefined, models)}
                      onOpenSubagent={subagents.length ? openSubagent : undefined}
                      terms={highlightTerms}
                      targetItemId={chatFind.open ? undefined : activeFind?.itemId}
                    />
                    {turnReview?.map(record => (
                      <ChatReviewCard
                        key={record.id}
                        review={record}
                        onReviewTree={!running && online && index === data.turns.length - 1 &&
                          reviewers.some(r => r.reviewer === record.reviewer && r.available) ? reviewTree : undefined}
                        isOlderTurn={index < data.turns.length - 1}
                        busy={reviewBusy}
                        onCancel={r => void handleCancelReview(r)}
                        onDismiss={(r, fid, d) => void handleDismissFinding(r, fid, d)}
                        onAddToDraft={handleAddFindingsToDraft}
                      />
                    ))}
                  </div>
                );
              })}
              {id && <div role="status" className="flex items-center gap-2 px-3 text-xs text-muted">
                {running && <span className="size-2 animate-pulse rounded-full bg-accent" />}
                {missing ? 'Chat unavailable. Start a new chat.' : !online ? 'Connecting…' : chat?.archived ? 'Sending a message will restore this chat.' : chat && chatStatusLabel[chat.status]}
              </div>}
            </div>
          </ChatScroller>
          )}
            </div>
            </ReplyImagesProvider>
          </TranscriptProject>
        ) : (
          <div className={column + ' flex flex-1 flex-col justify-end pb-5 pt-8'}>
            <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-accent"><AgentLogo agent={agent} size={22} /> {label}</div>
            <h2 className="text-2xl font-semibold tracking-tight">What are we working on?</h2>
            <p className="mt-2 text-[13px] text-muted">{['auto', 'full', 'accept-edits'].includes(permission) ? 'Choose a trusted project and review the permission mode below.' :
              permission === 'supervised' ? `${label} can inspect this project. Review edits, commands that need extra permissions and tool requests here.` :
              permission === 'deny-edits' ? `Choose a project. ${label} can read files but cannot edit them.` :
              `Choose a project. ${label} can read its files and will ask before editing.`}</p>
            <div className="mt-5">
              <ProjectDirectory label="Project folder" cwd={projectDisplayCwd} change={path => { setError(''); setCwd(path); }}
                browse={pick} picking={picking} disabled={locked} />
            </div>
          </div>
        )}
        <div className={column + ' pb-5 ' + (id || origin ? 'pt-2' : 'flex-1')}>
          {!activeSubagent && chat && limitTrigger && dismissedLimitKey !== limitKey && (
            <div className="mb-3">
              <SmartHandoffCard
                sourceKind="chat"
                sourceId={chat.id}
                sourceAgent={chat.agent}
                trigger={limitTrigger.kind}
                onChooseAgent={(option, pkg) => {
                  if (option.surface === 'chat') {
                    setHandoffTarget(option.agent as ChatAgent);
                    setTab('Handoff');
                  } else {
                    useStore.getState().openLauncher({
                      agent: option.agent,
                      cwd: chat.cwd,
                      prompt: pkg?.prompt,
                    });
                  }
                }}
                onDismiss={() => setDismissedLimitKey(limitKey)}
              />
            </div>
          )}
          {origin && <SourceEditor origin={origin} fork={fork} target={label} disabled={locked} onBusy={setSummarizing}
            toggle={canFork ? () => setPreferSummary(!preferSummary) : undefined} text={summary} change={setSummary}
            extraChars={text.trim() ? text.trim().length + (summary.trim() ? 2 : 0) : 0} />}
          {message.length > 64000 && <p role="alert" className="mb-2 text-xs text-error">Shorten the summary or message to 64,000 characters combined.</p>}
          {chat?.source?.mode === 'fork' && chat.status === 'error' && <button className={button + ' mb-2'}
            onClick={() => useStore.getState().activate({ kind: 'chat', id: '', sourceId: chat.source!.id, useSummary: true })}>
            Start from the original session summary
          </button>}
          {connected && !installed && <p className="mb-2 text-xs text-attention">Restart AgentVan to enable the new agent selector.</p>}
          {!available(agent) && <p role="alert" className="mb-2 text-xs text-error">
            {agent === 'gemini'
              ? 'Gemini Chat is currently disabled or unavailable. Existing messages stay readable here.'
              : `Install ${label} and restart AgentVan to use this agent.`}
          </p>}
          {chat?.agent === 'gemini' && chat.status === 'error' && !running && (
            <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-bg px-3 py-2 text-xs">
              <span className="text-muted">Review your message, retry after fixing sign-in or model selection, or continue in a terminal.</span>
              <div className="ml-auto flex flex-wrap items-center gap-2">
                {failedGeminiPrompt && text.trim() !== failedGeminiPrompt.trim() && (
                  <button type="button" className={button} disabled={locked} onClick={() => {
                    shortcuts.reset();
                    setText(failedGeminiPrompt);
                    input.current?.focus();
                  }}>Load failed prompt</button>
                )}
                {available('gemini') && (text.trim() || failedGeminiPrompt) && (
                  <button type="button" className={primary} disabled={locked || disabled} onClick={() => {
                    const retryText = text.trim() || failedGeminiPrompt;
                    if (chat.sessionId) {
                      void command({
                        action: 'send',
                        id: chat.id,
                        previous: chat.turnId,
                        turnId: crypto.randomUUID(),
                        text: retryText,
                        permission: 'deny-edits',
                        ...(modelChanged ? { model: activeChoice.model } : {}),
                      });
                    } else {
                      void command({
                        action: 'create',
                        agent: 'gemini',
                        cwd: chat.cwd,
                        model: activeChoice.model,
                        permission: 'deny-edits',
                        turnId: crypto.randomUUID(),
                        text: retryText,
                      });
                    }
                  }}>Retry</button>
                )}
                <button type="button" className={button} disabled={locked} onClick={() => useStore.getState().openLauncher({
                  agent: 'gemini',
                  cwd: chat.cwd,
                  prompt: text.trim() || failedGeminiPrompt,
                })}>Open terminal…</button>
              </div>
            </div>
          )}
          {missingSession && chat?.agent !== 'gemini' && <button className={button + ' mb-2'} onClick={() => open('')}>Start a new chat</button>}
          {chat && subagents.length > 0 && (
            <ChatSubagentBar
              subagents={subagents}
              selectedId={activeSubagent?.id ?? null}
              onSelect={selectSubagent}
            />
          )}
          {pending && chat && <>
            <p role="status" className="mb-2 px-1 text-xs text-muted">
              {pending.tool === 'AskUserQuestion' ? pending.blocking === false ? 'Question · Work can continue' : 'Waiting for your answer' : 'Waiting for approval'}
              {(data.pendingCount ?? 0) > 1 && ' · ' + data.pendingCount + ' pending'}
            </p>
            {sidebarOpen && <div className="mb-3 hidden justify-end max-[700px]:flex">
              <button className={button} onClick={closeSidebar}>Close sidebar to review</button>
            </div>}
            <div className={sidebarOpen ? 'max-[700px]:hidden' : undefined}>
              <Permission drafts={questionDrafts} label={label} key={pending.id} request={pending} disabled={disabled}
                decide={(allow, answers, remember) => void command({ action: 'decide', id, turnId: chat.turnId, requestId: pending.id, allow, answers,
                  grant: !allow ? undefined : remember ? 'project' : pending.tool === 'Permissions' ? 'turn' :
                    pending.tool === 'Command' || pending.tool === 'ClaudeTool' || pending.tool === 'CodexTool' || pending.tool === 'AntigravityTool' ? 'once' : undefined })} />
            </div>
          </>}
          {chat && !!queued?.length && <section aria-label="Message queue" className="mb-2 max-h-28 overflow-auto rounded-lg border border-border bg-bg text-xs">
            {queued.map(m => {
              const active = running && m.turnId === chat.turnId;
              return <div className="flex items-center gap-2 px-3 py-2" key={m.turnId + m.id}>
              <span className="text-accent">{active ? 'Queued' : 'Unsent'}</span>
              <span className="min-w-0 flex-1 truncate" title={m.text}>{m.text}</span>
              {!active && <button className="text-accent" disabled={disabled || locked} onClick={() => {
                const next = [text, m.text].filter(Boolean).join('\n');
                if (next.length > 64000) return setError('Send or shorten the current draft first.');
                shortcuts.reset();
                setText(next);
                input.current?.focus();
              }}>Add to draft</button>}
              <button className="text-muted hover:text-text" disabled={disabled || (active && chat.status === 'stopping')}
                onClick={() => void command({ action: active ? 'dequeue' : 'dismiss-unsent', id, turnId: m.turnId, messageId: m.id })}>Remove</button>
            </div>})}
          </section>}
          {error && <div role="alert" className="mb-2 text-xs text-error">{error}</div>}
          {retry && <div role="alert" className="mb-2 text-xs text-error">
            Delivery is uncertain. Retry with the same message ID to avoid sending twice.
            <button disabled={disabled} className={button} onClick={() => void command(retry)}>Retry</button>
          </div>}
          {limits?.agent === agent && <UsageLimits key={limits.key} agent={agent} close={() => setLimits(undefined)} />}
          {canSuggest && (
            <SmartRoutingPanel
              state={routing.state}
              applying={applyingSuggestion}
              applyError={applyError}
              triggerRef={suggestTrigger}
              onOverrideTask={task => {
                setApplyError('');
                routing.overrideTask(task);
              }}
              onApply={(route, rev) => void handleApplySuggestion(route, rev)}
              onRefresh={() => {
                setApplyError('');
                void routing.refresh();
              }}
              onDismiss={() => {
                setApplyError('');
                routing.dismiss();
              }}
            />
          )}
          {!id && !origin && <PromptTemplates draft={text} attached={draft.hasFiles} locked={locked}
            ready={ready} insert={value => { shortcuts.reset(); setText(value); input.current?.focus(); }} start={value => void submit(value)} />}
          {incompatibleUploads && <p role="alert" className="mb-2 text-xs text-error">
            Large text attachments are supported only in regular local Claude Chat turns. Remove them before using slash commands, another provider, or session handoff.
          </p>}
          <div className={'relative rounded-2xl border bg-bg p-3 shadow-sm transition-colors focus-within:border-accent/70 focus-within:ring-3 focus-within:ring-accent/10 @min-[900px]/chat:p-4 ' + (dragging ? 'border-accent' : 'border-border')}
            onDragOver={e => {
              if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(!locked && (!isGemini || localPaths)); }
            }}
            onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
            onDrop={e => {
              e.preventDefault();
              setDragging(false);
              if (!locked) {
                shortcuts.reset();
                void draft.add(e.dataTransfer);
                input.current?.focus();
              }
            }}>
            {dragging && <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center rounded-2xl bg-panel/95 text-sm text-accent">
              {!localPaths ? 'Drop images or text files to attach' : isGemini
                ? 'Drop PDFs or folders to insert their paths'
                : 'Drop PDFs or folders to insert paths · Images and text attach as files'}
            </div>}
            <input
              hidden
              ref={draft.hintPicker}
              type="file"
              disabled={locked}
              onChange={async e => {
                const picked = e.currentTarget.files?.[0];
                e.currentTarget.value = '';
                const hint = hintForPickerRef.current;
                hintForPickerRef.current = null;
                if (!picked || !hint) return;
                const result = await draft.pickForHint(picked, hint);
                if (result.mismatch) {
                  setPendingMismatch(result.mismatch);
                  setSendPromptHint(false);
                } else if (result.attached) {
                  setPendingMismatch(undefined);
                  setSendPromptHint(false);
                  setDismissedPath(undefined);
                  input.current?.focus();
                }
              }}
            />
            {uploadProgress && <UploadProgressBanner progress={uploadProgress} onCancel={() => uploadAbortRef.current?.abort()} />}
            {pendingMismatch && (
              <FileNameMismatchBanner
                mismatch={pendingMismatch}
                disabled={locked}
                onConfirm={() => {
                  draft.confirmMismatch(pendingMismatch);
                  setPendingMismatch(undefined);
                  setSendPromptHint(false);
                  input.current?.focus();
                }}
                onRepick={() => openHintPicker(pendingMismatch.hint)}
                onCancel={() => {
                  setPendingMismatch(undefined);
                  setSendPromptHint(false);
                  input.current?.focus();
                }}
              />
            )}
            {visiblePathHint && (
              <ExternalPathHintBanner
                hint={visiblePathHint}
                onSendPrompt={sendPromptHint}
                disabled={locked}
                onAttach={() => openHintPicker(visiblePathHint)}
                onSendAsText={() => {
                  const shouldSend = sendPromptHint;
                  setDismissedPath({ raw: visiblePathHint.raw, mode: 'text' });
                  setSendPromptHint(false);
                  if (shouldSend) void submit(undefined, true);
                  else input.current?.focus();
                }}
                onCancel={() => {
                  setDismissedPath({ raw: visiblePathHint.raw, mode: 'cancel' });
                  setSendPromptHint(false);
                  input.current?.focus();
                }}
              />
            )}
            {!!content.pathTokens?.length && <p role="status" className="mb-2 text-xs text-muted">
              Sending shares the full file path in chat. The agent may need permission to read the file.
            </p>}
            <DraftFiles draft={draft} disabled={locked} />
            {isGemini && draft.files.length > 0 && (
              <p role="alert" className="mb-2 text-xs text-attention">
                Attachments are not supported in Gemini Chat yet. Remove attached files or switch agents to send them.
              </p>
            )}
            {shortcuts.menu}
            <textarea ref={input} {...shortcuts.slashProps} rows={3} maxLength={64000} aria-label={'Message ' + (agent === 'claude-code' ? 'Claude' : label)} placeholder={running ? 'Queue a follow-up with Enter…' : 'Ask ' + label + ' anything or type / for commands…'}
              title="/ for slash commands · @ to reference a project file · ↑ in an empty draft to recall previous prompts"
              className="focus-visible:outline-none! max-h-52 min-h-16 w-full resize-y bg-transparent px-1 text-sm leading-6 outline-none placeholder:text-faint"
              onPaste={e => {
                if (!e.clipboardData.files.length) return;
                e.preventDefault();
                if (!locked) {
                  shortcuts.reset();
                  void draft.add(e.clipboardData);
                }
              }}
              value={text} readOnly={busy || draft.reading || !!retry} onChange={e => shortcuts.change(e.target.value, e.target.selectionStart)}
              onClick={shortcuts.reset}
              onKeyDown={e => {
                if (shortcuts.keyDown(e)) return;
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (!e.repeat) void submit();
                }
              }} />
            <div className="flex items-center gap-1.5">
              {!isGemini && <AttachButton draft={draft} disabled={locked} allowLargeText={largeUploadsSupported} />}
              {localPaths && <InsertPathButton draft={draft} disabled={locked} />}
              {!id ? <ModelPicker triggerRef={modelTrigger} agent={agent} models={models} value={activeChoice} change={setChoice} disabled={modelDisabled}
                available={available} missing={kind => kind !== 'claude-code' && !installed ? '(restart required)' : '(not installed)'}
                selectAgent={kind => {
                  if (kind !== 'claude-code' && draft.hasUploads) {
                    if (!window.confirm(`Switch to ${agents[kind]}? Large text attachments are supported only in local Claude Chat and will be removed.`)) {
                      return;
                    }
                    draft.clearUploads();
                  }
                  setLimits(undefined);
                  setSelected(kind);
                  setTools(undefined);
                  setMode(switchedPermission(repoRoot ?? activeCwd, kind, override));
                  setChoice({ model: '', effort: '', fast: false });
                  setError('');
                }}
                openGemini={origin ? undefined : !draft.hasFiles && (() => useStore.getState().openLauncher({ agent: 'gemini', cwd: cwd || undefined, prompt: text,
                  note: 'Gemini Chat is awaiting live verification. Continue in an interactive terminal.' }))} />
              : chat ? <ModelPicker
                triggerRef={modelTrigger}
                agent={agent}
                models={models}
                value={activeChoice}
                change={value => {
                  const next = agent === 'antigravity' && chat.effort && value.model === chat.model && !value.effort
                    ? { ...value, effort: chat.effort }
                    : value;
                  setModelOverride({ chatId: chat.id, turnId: chat.turnId, value: next });
                }}
                disabled={modelDisabled}
                allowDefaultModel={agent !== 'antigravity' || !chat.model}
                allowDefaultEffort={agent !== 'antigravity' || !chat.effort || activeChoice.model !== chat.model}
              /> : <span className="truncate px-1 text-xs text-muted">{label}</span>}
              {canSuggest && (
                <button
                  ref={suggestTrigger}
                  type="button"
                  aria-expanded={routing.state.status !== 'idle'}
                  aria-controls="smart-routing-panel"
                  disabled={locked || routing.state.status === 'loading'}
                  onClick={() => {
                    setApplyError('');
                    if (routing.state.status === 'idle') void routing.suggest();
                    else routing.dismiss();
                  }}
                  title="Suggest an agent and model based on your draft and current usage limits"
                  className="flex shrink-0 items-center gap-1.5 rounded-lg border border-border bg-panel px-2.5 py-1.5 text-xs font-medium text-muted hover:bg-raised hover:text-text focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent aria-expanded:border-accent/70 aria-expanded:text-text disabled:opacity-50"
                >
                  <Icon name="sessions" size={13} className="text-accent" />
                  <span>{routing.state.status === 'loading' ? 'Checking…' : 'Suggest agent'}</span>
                </button>
              )}
              <div className="ml-auto flex shrink-0 items-center gap-2">
                {running && !!text.trim() && <>
                  {steerable && <button className={button} title={'Send to the current ' + label + ' turn'} disabled={!canDirect} onClick={() => direct('steer')}>Steer</button>}
                  <button className={primary} title="Send when the current turn finishes" disabled={!canDirect} onClick={() => direct('queue')}>Queue</button>
                </>}
                {running ? <button className={button} disabled={disabled || chat.status === 'stopping'} onClick={() => void command({ action: 'stop', id, turnId: chat.turnId })}>Stop</button> :
                  <button disabled={!canSend(message)} onClick={() => void submit()} className={primary}>{uploadProgress ? 'Uploading…' : chat?.status === 'error' ? 'Resume & send' : 'Send'} <span aria-hidden>↑</span></button>}
              </div>
            </div>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1">
            <CheckoutPicker cwd={activeCwd} checkouts={checkouts} change={id || origin ? undefined : setCwd} browse={() => void pick()} disabled={locked} />
            <div className="ml-auto flex shrink-0 items-center">
              {!isGemini && (
                <SecondOpinionControl
                  key={id + agent + (savedReview?.updatedAt ?? '')}
                  author={agent}
                  mode={effectiveReviewMode}
                  selection={reviewSelection}
                  onReviewNow={chat && !running ? reviewNow : undefined}
                  reviewers={reviewers}
                  disabled={locked || reviewBusy || (!!id && (!online || !reviewData))}
                  onOpen={() => { if (id) void refreshReviews(id); }}
                  onSave={(mode, choice) => void saveReview(mode, choice)}
                />
              )}
              {!isGemini && <ChatTools ref={toolsSelect} agent={agent} value={toolProfile} readOnly={permission === 'deny-edits'}
                change={value => setTools({ turnId: chat?.turnId, key: permissionKey, value })}
                disabled={locked || !!waiting} />}
              <PermissionPicker ref={permissionSelect} supervisedCapable={supervisedCapable} planCapable={agent === 'claude-code'} readOnlyOnly={isGemini} value={permission} change={value => setMode({ turnId: chat?.turnId, value, key: permissionKey })}
                disabled={locked || !!waiting} />
              {!isGemini && <ProjectPermissions key={project.key} project={project} disabled={locked || (!!id && !online)} />}
            </div>
          </div>
          <p className="mt-1 px-2 text-[11px] text-muted">
            {isGemini
              ? 'Desktop and web · Read-only text chat. Mobile control and attachments are not enabled for Gemini yet.'
              : restriction ? 'Phone · With Allow Continue, use “Continue with safe permissions” after this turn to switch to ' +
                (agent === 'codex' ? 'Local' : 'Files') + ' tools and Ask before edits.'
                : 'Phone · Replies supported with folder sharing and Allow Continue.'}
          </p>
          {!id && project.error && !override && <p role="alert" className="px-2 text-xs text-error">{project.error}
            <button className="ml-2 underline" onClick={() => void project.update()}>Retry</button></p>}
          {!id && ((project.data?.mode && !override) || (project.data?.toolProfile && !selectedTools && permission !== 'deny-edits')) && <p className="px-2 text-xs text-muted">Using the project default for {label}</p>}
          {chat && !running && codexAgentsEnabled(codexProfile) && !codexAgentsEnabled(chat.codexProfile) &&
            <p className="mt-1 px-2 text-xs text-attention">Enabling subagents starts a new Codex thread in this chat. It receives excerpts from the first and last five turns. Reattach any files you still need.</p>}
          {fork && codexAgentsEnabled(codexProfile) && <p className="mt-1 px-2 text-xs text-attention">
            A full-history copy keeps the original thread’s subagent restrictions. Choose Use summary instead to start with subagents enabled.
          </p>}
          {codexProfile && <p className="mt-1 px-2 text-xs text-muted">
            Live web search{codexProfile !== 'core' && ' and subagents'}{codexProfile === 'full' && ' · Browser, apps, plugins and MCP use your Codex configuration.'}
          </p>}
          {claudeProfile && claudeProfile !== 'files' && <p className="mt-1 px-2 text-xs text-muted">
            Shell and web{claudeProfile !== 'core' && ', subagents and Chrome'}{claudeProfile === 'full' && ', configured MCP servers'} · {permission === 'auto' ? 'Auto mode reviews eligible tool requests automatically.' : 'Review tool requests here.'}
          </p>}
          {antigravityProfile && antigravityProfile !== 'files' && <p className="mt-1 px-2 text-xs text-muted">
            Shell and web{antigravityProfile !== 'core' && ', subagents'}{antigravityProfile === 'full' && ', skills, rules and configured MCP servers'} · Review tool requests here.
          </p>}
          {permission === 'full' && <p className="mt-1 px-2 text-xs text-attention">Full access · Commands, files and network without sandbox restrictions for this turn only.</p>}
          {permission === 'plan' && <p className="mt-1 px-2 text-xs text-muted">Plan mode · {label} explores and proposes a plan without editing files. Switch modes to implement.</p>}
          {permission === 'auto' && <p className="mt-1 px-2 text-xs text-muted">{label} reviews requests automatically. It may approve commands and access without asking you.</p>}
          {permission === 'accept-edits' && <p className="mt-1 px-2 text-xs text-muted">Project file edits are applied automatically. Other requests still need review.</p>}
          {running && draft.hasFiles && <p className="mt-1 px-2 text-xs text-muted">Send attachments after this turn finishes.</p>}
          {draft.hasFiles && <p className="mt-1 px-2 text-[11px] text-muted">
            {draft.hasUploads
              ? 'Large text files are uploaded on Send as temporary private copies for this turn only.'
              : `File contents will be sent to ${label} with your message.`}
          </p>}
          {!id && agent !== 'claude-code' && !models.length && <p className="mt-1 px-2 text-[11px] text-faint">
            Using the CLI default until models are available.
          </p>}
        </div>
        {shell && chat && <ChatShell cwd={chat.cwd} hide={() => setShell(false)} />}
      </main>
      {chat && <ChatPanel chat={chat} tab={tab} setTab={setTab} disabled={disabled} preferredHandoffAgent={handoffTarget} />}
    </div>
  );
}
