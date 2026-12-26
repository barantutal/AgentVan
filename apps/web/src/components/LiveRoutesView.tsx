import type { ChatAnswer, ChatChanges, ChatFrame, ChatRequest, ChatSummary, ChatTurn } from '@agentvan/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, wsUrl } from '../api.ts';
import { relativeTime } from '../format.ts';
import {
  ALL_PROJECTS_KEY,
  MAX_VISIBLE_ROUTES,
  collectLiveRoutes,
  computeRouteTracks,
  describeChatRequest,
  filterProjectRoutes,
  partitionVisibleRoutes,
  pendingQueueInfo,
  reconcileRouteSelection,
  resolveActiveRoutesProject,
  routeStationMark,
  summarizeChatTurns,
  type RouteItem,
  type RouteStatus,
} from '../liveRoutes.ts';
import { newChatPane, useStore } from '../store.ts';
import { AgentLogo } from './AgentLogo.tsx';
import { ChatDiff } from './ChatDiff.tsx';
import { ChatQuestions, type QuestionDraft } from './ChatQuestions.tsx';
import { Icon } from './Icon.tsx';
import { Logo } from './Logo.tsx';
import { dismissWarning, LoopNotice, readDismissed, RouteTasks } from './RouteTasks.tsx';
import './LiveRoutes.css';

interface LiveChatStream {
  chat: ChatSummary;
  turns: ChatTurn[];
  pending?: ChatRequest;
  pendingCount?: number;
}

/**
 * Subscribes to the selected chat's live frame stream so Live Routes can show exact structured
 * approvals, questions, and verified turn events without duplicating daemon logic.
 */
function useLiveChatStream(chatId: string | null) {
  const [stream, setStream] = useState<LiveChatStream | null>(null);
  const [online, setOnline] = useState(false);
  const [reconnectSeq, setReconnectSeq] = useState(0);

  const reconnect = useCallback(() => setReconnectSeq((n) => n + 1), []);

  useEffect(() => {
    if (!chatId) {
      setStream(null);
      setOnline(false);
      return;
    }
    let active = true;
    let timer: number | undefined;
    let socket: WebSocket | undefined;

    function connect() {
      if (!active) return;
      socket = new WebSocket(wsUrl('/ws/chat/' + encodeURIComponent(chatId!)));
      socket.onmessage = (event) => {
        if (!active) return;
        const frame = JSON.parse(String(event.data)) as ChatFrame;
        setStream((prev) => {
          if (frame.type === 'snapshot') {
            return {
              chat: frame.chat,
              turns: frame.turns,
              pending: frame.pending,
              pendingCount: frame.pendingCount,
            };
          }
          if (!prev || prev.chat.id !== frame.chat.id) {
            return {
              chat: frame.chat,
              turns: [frame.turn],
              pending: frame.pending,
              pendingCount: frame.pendingCount,
            };
          }
          const turns = prev.turns.slice();
          const idx = turns.findIndex((t) => t.id === frame.turn.id);
          turns[idx < 0 ? turns.length : idx] = frame.turn;
          return {
            chat: frame.chat,
            turns,
            pending: frame.pending,
            pendingCount: frame.pendingCount,
          };
        });
        setOnline(true);
      };
      socket.onclose = (event) => {
        if (!active) return;
        setOnline(false);
        if (event.code !== 1008) {
          timer = window.setTimeout(connect, 1200);
        }
      };
    }

    setStream(null);
    setOnline(false);
    connect();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
      socket?.close();
    };
  }, [chatId, reconnectSeq]);

  return { stream, online, reconnect };
}

function toneClass(status: RouteStatus): string {
  return `av-route-tone-${status}`;
}

function sourceLabel(source: RouteItem['source']): string {
  switch (source) {
    case 'chat':
      return 'Chat';
    case 'terminal':
      return 'Terminal';
    case 'external':
      return 'External';
    case 'orchestration':
      return 'Orchestrator';
  }
}

function RouteDiffPanel({
  chat,
  tree,
  selectedFile,
  loading,
  error,
  onSelectFile,
  onRefresh,
}: {
  chat: ChatSummary;
  tree: (ChatChanges & { selected: string }) | undefined;
  selectedFile: string;
  loading: boolean;
  error: string;
  onSelectFile: (file: string) => void;
  onRefresh: () => void;
}) {
  const diff = !loading && tree?.selected === selectedFile ? tree.diff : undefined;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
        <span className="min-w-0 break-all font-mono" title={tree?.root ?? chat.cwd}>
          Working tree · {tree?.root ?? chat.cwd}
        </span>
        <button type="button" disabled={loading} onClick={onRefresh} className="av-routes-btn px-3 py-1.5 text-xs">
          {loading ? 'Refreshing…' : 'Refresh diff'}
        </button>
      </div>
      {error && (
        <p role="alert" className="rounded-lg bg-error-soft px-3 py-2 text-xs text-error">
          {error}
        </p>
      )}
      {loading && !tree && <p className="text-xs text-muted">Reading working tree…</p>}
      {tree && tree.files.length === 0 && (
        <p className="rounded-lg border border-border bg-bg px-3.5 py-3 text-xs text-muted">
          No uncommitted file changes in this checkout.
        </p>
      )}
      {tree && tree.files.length > 0 && (
        <div className="grid gap-3 @min-[760px]:grid-cols-[minmax(220px,34%)_1fr]">
          <div className="max-h-72 overflow-y-auto rounded-lg border border-border bg-bg p-1.5">
            {tree.files.map((file) => {
              const active = selectedFile === file.path;
              return (
                <button
                  key={file.path}
                  type="button"
                  aria-current={active ? 'true' : undefined}
                  onClick={() => onSelectFile(active ? '' : file.path)}
                  className={`flex w-full items-start gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors ${
                    active ? 'bg-hover text-text' : 'hover:bg-raised text-text'
                  }`}
                >
                  <span className="w-5 shrink-0 whitespace-pre font-mono text-accent" title="Git status">
                    {file.status}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block break-all font-mono text-[12px]">{file.path}</span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                      {file.preexisting && (
                        <span className="rounded border border-border bg-panel px-1.5 py-px text-muted">
                          Pre-existing
                        </span>
                      )}
                      {file.edited && (
                        <span className="rounded bg-done-soft px-1.5 py-px font-medium text-done">
                          Edited in this chat
                        </span>
                      )}
                      {!file.preexisting && !file.edited && <span>Working tree</span>}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
          <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-bg">
            {!selectedFile ? (
              <p className="p-4 text-xs text-muted">
                Select a file to inspect its read-only diff. Pre-existing working tree changes are labeled separately
                from edits made in this chat.
              </p>
            ) : (
              <div className="max-h-80 overflow-auto">
                <div className="sticky top-0 z-10 break-all border-b border-border bg-panel px-3 py-2 font-mono text-xs font-medium text-text">
                  {selectedFile}
                </div>
                {loading && <p className="p-3 text-xs text-faint">Loading diff…</p>}
                {diff?.notice && <p className="p-3 text-xs text-muted">{diff.notice}</p>}
                {diff?.staged && (
                  <>
                    <div className="px-3 pt-2 text-[11px] font-semibold uppercase tracking-wide text-faint">Staged</div>
                    <ChatDiff text={diff.staged} />
                  </>
                )}
                {diff?.unstaged && (
                  <>
                    <div className="px-3 pt-2 text-[11px] font-semibold uppercase tracking-wide text-faint">
                      Unstaged
                    </div>
                    <ChatDiff text={diff.unstaged} />
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function StructuredApprovalBody({ request }: { request: ChatRequest }) {
  if (request.tool === 'Command') {
    return (
      <div className="space-y-2.5">
        {request.reason && <p className="m-0 text-sm text-text">{request.reason}</p>}
        {request.warning && (
          <p role="alert" className="m-0 rounded-lg bg-attention-soft px-3 py-2 text-xs text-attention">
            {request.warning}
          </p>
        )}
        <pre dir="ltr" className="av-routes-code">
          <span className="av-routes-code-prompt">$</span>
          {request.command}
        </pre>
        {request.network && (
          <p className="m-0 text-xs text-muted">
            Network · <code className="font-mono text-text">{request.network.protocol} · {request.network.host}</code>
          </p>
        )}
        {request.environment && (
          <p className="m-0 text-xs text-muted">
            Environment · <code className="font-mono text-text">{request.environment}</code>
          </p>
        )}
        <p className="m-0 text-xs text-attention">
          This command may run outside the sandbox and change files or use the network.
        </p>
      </div>
    );
  }

  if (request.tool === 'ClaudeTool' || request.tool === 'CodexTool' || request.tool === 'AntigravityTool') {
    const { command, ...rest } = request.input;
    const bash = request.tool === 'ClaudeTool' && request.name === 'Bash' && typeof command === 'string';
    const extraArgs = bash ? rest : request.input;
    return (
      <div className="space-y-2.5">
        {request.reason && <p className="m-0 text-sm text-text">{request.reason}</p>}
        {request.warning && (
          <p role="alert" className="m-0 rounded-lg bg-attention-soft px-3 py-2 text-xs text-attention">
            {request.warning}
          </p>
        )}
        {bash && (
          <pre dir="ltr" className="av-routes-code">
            <span className="av-routes-code-prompt">$</span>
            {command}
          </pre>
        )}
        {Object.keys(extraArgs).length > 0 && (
          <pre dir="ltr" className="av-routes-code">
            {JSON.stringify(extraArgs, null, 2)}
          </pre>
        )}
        {request.environment && (
          <p className="m-0 text-xs text-muted">
            Environment · <code className="font-mono text-text">{request.environment}</code>
          </p>
        )}
        <p className="m-0 text-xs text-attention">
          This action can affect files outside the project or send data over the network.
        </p>
      </div>
    );
  }

  if (request.tool === 'Permissions') {
    return (
      <div className="space-y-2.5">
        {request.reason && <p className="m-0 text-sm text-text">{request.reason}</p>}
        {request.warning && (
          <p role="alert" className="m-0 rounded-lg bg-attention-soft px-3 py-2 text-xs text-attention">
            {request.warning}
          </p>
        )}
        <ul className="m-0 list-none divide-y divide-border rounded-lg border border-border bg-bg p-0 px-3 text-xs">
          {request.network && <li className="py-2 font-medium text-text">Network access</li>}
          {request.files.map((file, i) => (
            <li key={i} className="flex gap-3 py-2">
              <span className="w-12 shrink-0 font-semibold capitalize text-muted">{file.access}</span>
              <code dir="ltr" className="break-all font-mono text-text">
                {file.path}
              </code>
            </li>
          ))}
          {request.globScanMaxDepth != null && (
            <li className="py-2 text-muted">Maximum glob scan depth · {request.globScanMaxDepth}</li>
          )}
        </ul>
      </div>
    );
  }

  if (request.tool === 'Patch') {
    return (
      <div className="space-y-2">
        {request.changes.map((change, index) => (
          <details
            key={index}
            open={request.changes.length === 1}
            className="overflow-hidden rounded-lg border border-border bg-bg font-mono text-xs"
          >
            <summary className="cursor-pointer break-all bg-raised px-3 py-2 text-text hover:bg-hover">
              {change.kind} · {change.path}
              {change.moveTo ? ` → ${change.moveTo}` : ''}
            </summary>
            <pre className="m-0 max-h-60 overflow-auto whitespace-pre-wrap break-all py-1.5">
              {change.diff.split('\n').map((line, i) => {
                const add = change.kind === 'add' || (change.kind === 'update' && line.startsWith('+'));
                const remove = change.kind === 'delete' || (change.kind === 'update' && line.startsWith('-'));
                return (
                  <span
                    key={i}
                    className={`block px-3 ${add ? 'bg-done-soft text-done' : remove ? 'bg-error-soft text-error' : 'text-muted'}`}
                  >
                    {line || ' '}
                  </span>
                );
              })}
            </pre>
          </details>
        ))}
      </div>
    );
  }

  if (request.tool === 'Edit' || request.tool === 'Write') {
    return (
      <div className="overflow-hidden rounded-lg border border-border bg-bg font-mono text-xs">
        <div className="break-all border-b border-border bg-raised px-3 py-2 text-text">{request.path}</div>
        {request.replaceAll && <div className="px-3 py-1.5 text-attention">Replace all matches</div>}
        {request.tool === 'Edit' && request.before !== undefined && (
          <pre className="m-0 whitespace-pre-wrap break-words bg-error-soft px-3 py-2 text-error">
            − {request.before}
          </pre>
        )}
        <pre className="m-0 whitespace-pre-wrap break-words bg-done-soft px-3 py-2 text-done">+ {request.after}</pre>
      </div>
    );
  }

  return null;
}

export function LiveRoutesView({
  preferredProject,
  onSelectProject,
  onOpenTerminal,
  onOpenChat,
  onOpenSession,
  onOpenOrchestration,
}: {
  preferredProject: string | null;
  onSelectProject: (projectKey: string) => void;
  onOpenTerminal: (terminalId: string) => void;
  onOpenChat: (chatId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenOrchestration: (runId: string) => void;
}) {
  const chats = useStore((s) => s.chats);
  const terminals = useStore((s) => s.terminals);
  const tabOrder = useStore((s) => s.tabOrder);
  const sessions = useStore((s) => s.sessions);
  const removedHistory = useStore((s) => s.removedHistory);
  const orchestrationRuns = useStore((s) => s.orchestrationRuns);
  const connected = useStore((s) => s.connected);
  const activate = useStore((s) => s.activate);
  const openLauncher = useStore((s) => s.openLauncher);
  const [dismissed, setDismissed] = useState(readDismissed);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const { routes: allRoutes, projects } = useMemo(
    () =>
      collectLiveRoutes({
        chats,
        terminals,
        tabOrder,
        sessions,
        removedHistory,
        orchestrationRuns,
        dismissed,
      }),
    [chats, terminals, tabOrder, sessions, removedHistory, orchestrationRuns, dismissed],
  );

  // Choose an active project key cleanly: preferredProject if valid (or ALL_PROJECTS_KEY), else top project.
  const activeProjectKey = useMemo(
    () => resolveActiveRoutesProject(preferredProject ?? allRoutes.find(r => r.id === selectedId)?.projectKey, projects),
    [preferredProject, projects, allRoutes, selectedId],
  );

  const projectRoutes = useMemo(
    () => filterProjectRoutes(allRoutes, activeProjectKey),
    [allRoutes, activeProjectKey],
  );

  const [visibleLimit, setVisibleLimit] = useState(MAX_VISIBLE_ROUTES);
  const [detailTab, setDetailTab] = useState<'request' | 'diff'>('request');
  const [traceSeq, setTraceSeq] = useState(0);

  useEffect(() => {
    setVisibleLimit(MAX_VISIBLE_ROUTES);
    setDetailTab('request');
  }, [activeProjectKey]);

  // Reconcile selection under the Single-Focus rule (never steal selection when a new approval arrives).
  const resolvedSelectedId = useMemo(
    () => reconcileRouteSelection(selectedId, projectRoutes),
    [selectedId, projectRoutes],
  );

  useEffect(() => {
    if (resolvedSelectedId !== selectedId) {
      setSelectedId(resolvedSelectedId);
      setDetailTab('request');
    }
  }, [resolvedSelectedId, selectedId]);

  const selectedRoute = useMemo(
    () => projectRoutes.find((r) => r.id === resolvedSelectedId) ?? null,
    [projectRoutes, resolvedSelectedId],
  );

  const { visible: visibleRoutes, collapsed: collapsedRoutes } = useMemo(
    () => partitionVisibleRoutes(projectRoutes, false, resolvedSelectedId, visibleLimit),
    [projectRoutes, resolvedSelectedId, visibleLimit],
  );

  const queue = useMemo(
    () => pendingQueueInfo(projectRoutes, resolvedSelectedId),
    [projectRoutes, resolvedSelectedId],
  );

  // Subscribe to the selected chat stream for live structured approvals, questions & verified events.
  const selectedChatId = selectedRoute?.source === 'chat' ? selectedRoute.sourceId : null;
  const { stream, online: chatOnline, reconnect: reconnectChat } = useLiveChatStream(selectedChatId);
  const livePending = stream?.chat.id === selectedChatId ? stream?.pending : undefined;
  const liveTurnSummary = useMemo(
    () => (stream?.chat.id === selectedChatId ? summarizeChatTurns(stream.turns) : null),
    [stream, selectedChatId],
  );

  // Trigger a crisp 260ms track draw animation when the selected route's verified state advances.
  const stateSignature = `${resolvedSelectedId ?? ''}:${selectedRoute?.status ?? ''}:${livePending?.id ?? ''}:${liveTurnSummary?.verifiedEventCount ?? 0}`;
  const prevSigRef = useRef(stateSignature);
  useEffect(() => {
    if (prevSigRef.current !== stateSignature) {
      prevSigRef.current = stateSignature;
      setTraceSeq((n) => n + 1);
    }
  }, [stateSignature]);

  // Decision submission state — strictly scoped to `{ chatId, requestId }` to prevent double-submit or stale carry-over.
  const [submitting, setSubmitting] = useState<{ chatId: string; requestId: string } | null>(null);
  const [decisionNotice, setDecisionNotice] = useState<{ tone: 'error' | 'uncertain' | 'ok'; text: string } | null>(
    null,
  );
  const questionDrafts = useRef(new Map<string, QuestionDraft>());

  useEffect(() => {
    setDecisionNotice(null);
    setSubmitting(null);
  }, [selectedChatId, livePending?.id]);

  const decideChat = useCallback(
    async (allow: boolean, answers?: ChatAnswer[], remember?: boolean) => {
      if (!selectedChatId || !stream || !livePending || !connected) return;
      const requestId = livePending.id;
      const turnId = stream.chat.turnId;
      if (submitting) return;
      setSubmitting({ chatId: selectedChatId, requestId });
      setDecisionNotice(null);
      try {
        await api.chat({
          action: 'decide',
          id: selectedChatId,
          turnId,
          requestId,
          allow,
          answers,
          grant: remember ? 'project' : allow && livePending.tool === 'Permissions' ? 'turn' : 'once',
        });
        questionDrafts.current.delete(requestId);
        setDecisionNotice({
          tone: 'ok',
          text: allow
            ? livePending.tool === 'AskUserQuestion'
              ? 'Answer sent.'
              : remember
                ? 'Allowed and saved for this project.'
                : livePending.tool === 'Permissions'
                  ? 'Allowed for this turn.'
                  : 'Allowed once.'
            : 'Request denied.',
        });
      } catch (err) {
        if (err instanceof ApiError) {
          setDecisionNotice({ tone: 'error', text: err.message });
        } else {
          // Timeout or network ambiguity: show uncertain state and re-read live stream instead of guessing.
          setDecisionNotice({
            tone: 'uncertain',
            text: 'Decision delivery is uncertain. Re-reading live state from the daemon…',
          });
          reconnectChat();
        }
      } finally {
        setSubmitting((current) =>
          current && current.chatId === selectedChatId && current.requestId === requestId ? null : current,
        );
      }
    },
    [selectedChatId, stream, livePending, connected, submitting, reconnectChat],
  );

  // Read-only git diff for the selected chat (shared `api.chatChanges`).
  const [changes, setChanges] = useState<(ChatChanges & { selected: string; chatId: string }) | undefined>();
  const [selectedDiffFile, setSelectedDiffFile] = useState('');
  const [diffRefresh, setDiffRefresh] = useState(0);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState('');

  useEffect(() => {
    setSelectedDiffFile('');
    setDiffError('');
  }, [selectedChatId]);

  const selectedChatUpdatedAt = selectedRoute?.chat?.updatedAt ?? '';
  useEffect(() => {
    if (!selectedChatId) {
      setChanges(undefined);
      return;
    }
    if (!connected) {
      setDiffLoading(false);
      return;
    }
    let live = true;
    setDiffLoading(true);
    setDiffError('');
    api
      .chatChanges(selectedChatId, detailTab === 'diff' ? selectedDiffFile : '')
      .then(
        (result) => {
          if (!live) return;
          setChanges({ ...result, selected: detailTab === 'diff' ? selectedDiffFile : '', chatId: selectedChatId });
          if (detailTab === 'diff' && !selectedDiffFile && result.files.length > 0) {
            const preferred = result.files.find((f) => f.edited) ?? result.files[0]!;
            setSelectedDiffFile(preferred.path);
          }
        },
        (err: unknown) => {
          if (!live) return;
          if (selectedDiffFile) setSelectedDiffFile('');
          else {
            setChanges(undefined);
            setDiffError(err instanceof Error ? err.message : 'Could not read working tree changes.');
          }
        },
      )
      .finally(() => {
        if (live) setDiffLoading(false);
      });
    return () => {
      live = false;
    };
  }, [selectedChatId, selectedChatUpdatedAt, detailTab, selectedDiffFile, diffRefresh, connected]);

  const chatDiffCount = changes?.chatId === selectedChatId ? changes.files.length : undefined;

  // Measure the SVG track container width so station ellipses stay circular and adapt on narrow screens.
  const tracksRef = useRef<HTMLDivElement>(null);
  const [tracksWidth, setTracksWidth] = useState(400);
  useEffect(() => {
    const el = tracksRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) setTracksWidth(w);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [visibleRoutes.length]);

  const rowHeight = 72;
  const eventCounts = useMemo(
    () =>
      visibleRoutes.map((route) => {
        if (route.id === resolvedSelectedId && liveTurnSummary) {
          return Math.max(route.eventCount, liveTurnSummary.verifiedEventCount);
        }
        return route.eventCount;
      }),
    [visibleRoutes, resolvedSelectedId, liveTurnSummary],
  );

  const trackGeometry = useMemo(
    () => computeRouteTracks(visibleRoutes.length, rowHeight, eventCounts, tracksWidth < 250),
    [visibleRoutes.length, eventCounts, tracksWidth],
  );

  // Keep relative timestamps gently refreshed.
  const [, setClockTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setClockTick((n) => n + 1), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const laneRefs = useRef(new Map<string, HTMLButtonElement>());
  const selectLane = (id: string, focusButton = false) => {
    setSelectedId(id);
    setDetailTab('request');
    setTraceSeq((n) => n + 1);
    if (focusButton) {
      requestAnimationFrame(() => laneRefs.current.get(id)?.focus({ preventScroll: true }));
    }
  };

  const handleLaneKeyDown = (index: number, e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (visibleRoutes.length <= 1) return;
    let nextIndex = -1;
    if (e.key === 'ArrowDown') nextIndex = (index + 1) % visibleRoutes.length;
    else if (e.key === 'ArrowUp') nextIndex = (index - 1 + visibleRoutes.length) % visibleRoutes.length;
    else if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = visibleRoutes.length - 1;
    if (nextIndex === -1) return;
    e.preventDefault();
    const target = visibleRoutes[nextIndex];
    if (target) selectLane(target.id, true);
  };

  const activeProject = projects.find((p) => p.key === activeProjectKey);
  const headingTitle =
    activeProjectKey === ALL_PROJECTS_KEY
      ? projects.length === 1
        ? projects[0]!.label
        : 'All active projects'
      : activeProject?.label ?? 'Workspace';

  const activeProjectCwd =
    activeProjectKey !== ALL_PROJECTS_KEY
      ? activeProjectKey
      : selectedRoute?.cwd ?? projects[0]?.key ?? undefined;

  const isSingleRoute = projectRoutes.length === 1;
  const rxScale = 400 / Math.max(120, tracksWidth);
  const ryScale = 1;

  // Detail presentation for selected route
  const requestPresentation =
    selectedRoute && livePending ? describeChatRequest(livePending, selectedRoute.agentLabel) : null;
  const isSubmittingThis = Boolean(
    submitting && selectedChatId === submitting.chatId && livePending?.id === submitting.requestId,
  );
  const decisionDisabled = !connected || !chatOnline || isSubmittingThis;
  const warningCount = projectRoutes.filter(r => r.warning).length;
  const children = stream?.chat.id === selectedChatId
    ? stream.turns.find(t => t.id === stream.chat.turnId)?.subagents : undefined;

  return (
    <section className="av-routes" aria-label="Live Routes workspace">
      <div className="av-routes-stage">
        <header className="av-routes-head">
          <div className="min-w-0">
            <div className="av-routes-eyebrow">
              <span className="av-routes-live" data-offline={!connected}>
                {connected ? 'Live' : 'Offline'}
              </span>
              <span aria-hidden>/</span>
              <span>Live Routes</span>
            </div>
            <h2 className="av-routes-title">{headingTitle}</h2>
          </div>

          <div className="av-routes-summary">
            <span className="tabular-nums text-muted">
              {projectRoutes.length} {projectRoutes.length === 1 ? 'route' : 'routes'}
            </span>
            {warningCount > 0 && <span className="text-attention">{warningCount} {warningCount === 1 ? 'warning' : 'warnings'}</span>}
            {projectRoutes.length > 0 && (
              <span className="av-routes-count-badge" data-pending={queue.total > 0}>
                {queue.total > 0
                  ? `${queue.total} ${queue.total === 1 ? 'awaiting decision' : 'awaiting decisions'}`
                  : 'No pending approvals'}
              </span>
            )}
            {queue.nextPendingId && (
              <button
                type="button"
                className="av-routes-next-btn"
                onClick={() => selectLane(queue.nextPendingId!, true)}
              >
                <span>Next pending</span>
                <span className="font-mono text-[11px] text-attention">
                  {queue.currentPosition > 0 ? `${queue.currentPosition}/${queue.total}` : `${queue.total}`}
                </span>
              </button>
            )}
          </div>
        </header>

        {projects.length > 1 && (
          <div className="av-routes-project-bar" role="group" aria-label="Filter by project">
            <button
              type="button"
              className="av-routes-project-pill"
              aria-pressed={activeProjectKey === ALL_PROJECTS_KEY}
              onClick={() => onSelectProject(ALL_PROJECTS_KEY)}
            >
              <span>All projects</span>
              <span className="font-mono text-[11px] text-faint">{allRoutes.length}</span>
            </button>
            {projects.map((project) => (
              <button
                key={project.key}
                type="button"
                className="av-routes-project-pill"
                aria-pressed={activeProjectKey === project.key}
                title={project.key}
                onClick={() => onSelectProject(project.key)}
              >
                <span>{project.label}</span>
                {project.warningCount > 0 && <span className="text-attention">{project.warningCount} ⚠</span>}
                {project.pendingCount > 0 ? (
                  <span className="rounded-full bg-attention-soft px-1.5 py-px font-mono text-[10.5px] font-bold text-attention">
                    {project.pendingCount}
                  </span>
                ) : (
                  <span className="font-mono text-[11px] text-faint">{project.total}</span>
                )}
              </button>
            ))}
          </div>
        )}

        {!connected && (
          <div role="status" className="mx-8 mb-3 rounded-lg border border-error/30 bg-error-soft px-3.5 py-2 text-xs text-error">
            Disconnected from AgentVan daemon. Waiting to reconnect before sending decisions.
          </div>
        )}

        {projectRoutes.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-16 text-center">
            <div className="rounded-2xl border border-border bg-panel p-2 shadow-card">
              <Logo size={44} />
            </div>
            <div className="max-w-md space-y-1.5">
              <h3 className="m-0 text-base font-semibold text-text">No active agents in this project</h3>
              <p className="m-0 text-sm text-muted">
                Start a structured chat or open an agent terminal to see live routes, file diffs, and pending approvals
                here.
              </p>
            </div>
            <div className="av-routes-btn-row justify-center">
              <button
                type="button"
                className="av-routes-btn av-routes-btn-primary"
                disabled={!connected}
                onClick={() => activate(newChatPane(activeProjectCwd))}
              >
                <Icon name="chat" size={15} />
                New chat
              </button>
              <button
                type="button"
                className="av-routes-btn"
                disabled={!connected}
                onClick={() => openLauncher({ cwd: activeProjectCwd })}
              >
                <Icon name="terminal" size={15} />
                New terminal
              </button>
            </div>
          </div>
        ) : (
          <>
            {isSingleRoute && selectedRoute ? (
              <div className={`av-routes-single ${toneClass(selectedRoute.status)}`}>
                <div className="av-routes-single-card">
                  <span className="av-routes-station" style={{ marginRight: 0 }} aria-hidden="true">
                    {selectedRoute.stationMark}
                  </span>
                  {selectedRoute.agent ? (
                    <AgentLogo agent={selectedRoute.agent} size={24} />
                  ) : (
                    <Icon name="orchestration" size={20} className="text-muted" />
                  )}
                  <div className="min-w-0 flex-1">
                    <span className="av-routes-task">{selectedRoute.title}</span>
                    <span className="av-routes-agent">
                      {selectedRoute.warning && <strong className="text-attention">Warning · </strong>}
                      {selectedRoute.agentLabel} · {sourceLabel(selectedRoute.source)}
                      {selectedRoute.updatedAt ? ` · ${relativeTime(selectedRoute.updatedAt)}` : ''}
                    </span>
                  </div>
                  <span className="av-routes-status">{selectedRoute.statusLabel}</span>
                </div>
              </div>
            ) : (
              <>
                <div className="av-routes-map">
                  <div
                    ref={tracksRef}
                    className="av-routes-tracks"
                    style={{ height: `${trackGeometry.height}px` }}
                    aria-hidden="true"
                  >
                    <svg viewBox={`0 0 400 ${trackGeometry.height}`} preserveAspectRatio="none">
                      {visibleRoutes.map((route, i) => {
                        const geom = trackGeometry.tracks[i]!;
                        const selected = route.id === resolvedSelectedId;
                        const statusColor =
                          route.status === 'approval'
                            ? 'var(--attention)'
                            : route.status === 'working'
                              ? 'var(--working)'
                              : route.status === 'done'
                                ? 'var(--done)'
                                : route.status === 'error'
                                  ? 'var(--error)'
                                  : 'var(--muted)';
                        return (
                          <g
                            key={route.id}
                            fill="none"
                            stroke={statusColor}
                            opacity={selected ? 1 : route.pending ? 0.85 : 0.56}
                          >
                            <path
                              d={geom.path}
                              strokeWidth={selected ? 14 : 8}
                              vectorEffect="non-scaling-stroke"
                              opacity={selected ? 0.13 : 0.07}
                            />
                            <path
                              key={selected ? `${route.id}:${traceSeq}` : route.id}
                              d={geom.path}
                              strokeWidth={selected ? 3.8 : 2.4}
                              vectorEffect="non-scaling-stroke"
                              pathLength={1}
                              className={selected ? 'av-routes-traced' : undefined}
                            />
                            {geom.dotXs.map((cx, dotIdx) => (
                              <ellipse
                                key={dotIdx}
                                cx={cx}
                                cy={geom.targetY}
                                rx={rxScale * (selected ? 4.4 : 3.4)}
                                ry={ryScale * (selected ? 4.4 : 3.4)}
                                fill="var(--routes-paper)"
                                strokeWidth={2.2}
                                vectorEffect="non-scaling-stroke"
                              />
                            ))}
                          </g>
                        );
                      })}
                    </svg>
                    <div className="av-routes-origin">
                      <Logo size={52} />
                    </div>
                  </div>

                  <div className="av-routes-rows" role="group" aria-label="Active agent routes">
                    {visibleRoutes.map((route, i) => {
                      const selected = route.id === resolvedSelectedId;
                      return (
                        <div
                          key={route.id}
                          className={`av-routes-lane ${toneClass(route.status)}`}
                          data-selected={selected}
                          data-pending={route.pending}
                        >
                          <span className="av-routes-station" aria-hidden="true">
                            {route.stationMark}
                          </span>
                          <button
                            ref={(el) => {
                              if (el) laneRefs.current.set(route.id, el);
                              else laneRefs.current.delete(route.id);
                            }}
                            type="button"
                            className="av-routes-lane-btn"
                            aria-pressed={selected}
                            onClick={() => selectLane(route.id)}
                            onKeyDown={(e) => handleLaneKeyDown(i, e)}
                          >
                            {route.agent ? (
                              <AgentLogo agent={route.agent} size={24} />
                            ) : (
                              <Icon name="orchestration" size={20} className="shrink-0 text-muted" />
                            )}
                            <span className="min-w-0 flex-1">
                              <span className="av-routes-task">{route.title}</span>
                              <span className="av-routes-agent">
                                {route.warning && <strong className="text-attention">Warning · </strong>}
                                {route.agentLabel} · {sourceLabel(route.source)}
                                {activeProjectKey === ALL_PROJECTS_KEY && projects.length > 1
                                  ? ` · ${route.projectName}`
                                  : ''}
                                {route.updatedAt ? ` · ${relativeTime(route.updatedAt)}` : ''}
                              </span>
                            </span>
                            <span className="av-routes-status">{route.statusLabel}</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {(collapsedRoutes.length > 0 || visibleLimit > MAX_VISIBLE_ROUTES) &&
                  projectRoutes.length > MAX_VISIBLE_ROUTES && (
                    <div className="av-routes-collapse-row gap-2">
                      {collapsedRoutes.length > 0 && (
                        <button
                          type="button"
                          className="av-routes-btn px-3 py-1.5 text-xs"
                          onClick={() => setVisibleLimit((n) => n + 8)}
                        >
                          {collapsedRoutes.length <= 8
                            ? `Show ${collapsedRoutes.length} more ${collapsedRoutes.length === 1 ? 'route' : 'routes'}`
                            : `Show 8 more (${collapsedRoutes.length} hidden)`}
                        </button>
                      )}
                      {visibleLimit > MAX_VISIBLE_ROUTES && (
                        <button
                          type="button"
                          className="av-routes-btn px-3 py-1.5 text-xs"
                          onClick={() => setVisibleLimit(MAX_VISIBLE_ROUTES)}
                        >
                          Show fewer
                        </button>
                      )}
                    </div>
                  )}
              </>
            )}

            {selectedRoute && (
              <div
                className={`av-routes-detail ${toneClass(selectedRoute.status)}`}
                aria-live="polite"
                aria-label={`Details for ${selectedRoute.title}`}
              >
                <div className="av-routes-detail-head">
                  <div className="min-w-0 flex-1">
                    <div className="av-routes-detail-eyebrow">
                      <span>{selectedRoute.agentLabel}</span>
                      <span aria-hidden>/</span>
                      <span>
                        {requestPresentation?.isQuestion
                          ? 'Asking a question'
                          : selectedRoute.statusLabel}
                      </span>
                      <span aria-hidden>·</span>
                      <span className="text-faint">{sourceLabel(selectedRoute.source)}</span>
                    </div>
                    <h3 className="av-routes-detail-title">
                      {requestPresentation ? requestPresentation.heading : selectedRoute.title}
                    </h3>
                  </div>

                  {selectedRoute.source === 'chat' && (
                    <div className="av-routes-switch" role="group" aria-label="Detail view">
                      <button
                        type="button"
                        aria-pressed={detailTab === 'request'}
                        onClick={() => setDetailTab('request')}
                      >
                        {selectedRoute.pending ? 'Request' : 'Latest'}
                      </button>
                      <button
                        type="button"
                        aria-pressed={detailTab === 'diff'}
                        onClick={() => setDetailTab('diff')}
                      >
                        <span>File diff</span>
                        {chatDiffCount !== undefined && (
                          <span className="font-mono text-[11px] tabular-nums opacity-80">{chatDiffCount}</span>
                        )}
                      </button>
                    </div>
                  )}
                </div>

                {decisionNotice && (
                  <p
                    role="status"
                    className={`m-0 rounded-lg px-3.5 py-2 text-xs font-medium ${
                      decisionNotice.tone === 'ok'
                        ? 'bg-done-soft text-done'
                        : decisionNotice.tone === 'uncertain'
                          ? 'bg-attention-soft text-attention'
                          : 'bg-error-soft text-error'
                    }`}
                  >
                    {decisionNotice.text}
                  </p>
                )}

                {selectedRoute.warning && <LoopNotice key={selectedRoute.warning.id} warning={selectedRoute.warning}
                  dismiss={() => setDismissed(dismissWarning(dismissed, selectedRoute.warning!.id))} />}
                {children?.length && detailTab !== 'diff' ? (
                  <details className="text-xs">
                    <summary className="cursor-pointer font-semibold">Subagents of this chat ({children.length})</summary>
                    <ul className="mt-2 grid gap-1">
                      {children.map(child => <li key={child.id}>{child.role} · {child.status}
                        {child.model && ' · ' + child.model}
                        {child.tokens != null && ' · ' + child.tokens.toLocaleString() + ' tokens'}
                      </li>)}
                    </ul>
                  </details>
                ) : null}
                {selectedRoute.orchestration ? (
                  <RouteTasks key={selectedRoute.id} run={selectedRoute.orchestration} connected={connected} />
                ) : selectedRoute.source === 'chat' && detailTab === 'diff' && selectedRoute.chat ? (
                  <fieldset disabled={!connected} className="min-w-0">
                    <RouteDiffPanel
                      chat={selectedRoute.chat}
                      tree={changes?.chatId === selectedChatId ? changes : undefined}
                      selectedFile={selectedDiffFile}
                      loading={diffLoading}
                      error={diffError}
                      onSelectFile={setSelectedDiffFile}
                      onRefresh={() => setDiffRefresh((n) => n + 1)}
                    />
                  </fieldset>
                ) : selectedRoute.source === 'chat' && livePending ? (
                  livePending.tool === 'AskUserQuestion' ? (
                    <ChatQuestions
                      key={livePending.id}
                      id={livePending.id}
                      questions={livePending.questions}
                      drafts={questionDrafts.current}
                      disabled={decisionDisabled}
                      decide={(allow, answers) => void decideChat(allow, answers)}
                    />
                  ) : (
                    <StructuredApprovalBody request={livePending} />
                  )
                ) : (
                  <div className="space-y-3">
                    <p className="m-0 text-sm leading-relaxed text-text">
                      {liveTurnSummary?.latestMessage
                        ? liveTurnSummary.latestMessage.slice(0, 600) +
                          (liveTurnSummary.latestMessage.length > 600 ? '…' : '')
                        : selectedRoute.summary}
                    </p>
                    {(liveTurnSummary?.latestCommand || selectedRoute.commandPreview) && (
                      <pre dir="ltr" className="av-routes-code">
                        <span className="av-routes-code-prompt">
                          {selectedRoute.status === 'done' ? routeStationMark('done') : '$'}
                        </span>
                        {liveTurnSummary?.latestCommand ?? selectedRoute.commandPreview}
                      </pre>
                    )}
                    {selectedRoute.source === 'chat' && selectedRoute.pending && !livePending && (
                      <p className="m-0 text-xs text-muted">
                        {chatOnline
                          ? 'Syncing approval details…'
                          : 'Connecting to live chat stream to load approval details…'}
                      </p>
                    )}
                  </div>
                )}

                <div className="av-routes-actions">
                  <div className="av-routes-meta">
                    <span className="inline-flex items-center gap-1.5 font-medium text-text">
                      <Icon name="monitor" size={13} className="text-muted" />
                      {selectedRoute.machine}
                    </span>
                    <span aria-hidden>·</span>
                    <code dir="ltr" className="font-mono text-[12px] text-muted">
                      {requestPresentation?.cwd ?? selectedRoute.cwd}
                    </code>
                    {selectedRoute.handoffLink && (
                      <>
                        <span aria-hidden>·</span>
                        <button
                          type="button"
                          onClick={() => onOpenChat(selectedRoute.handoffLink!.chatId)}
                          disabled={!connected}
                          className="inline-flex items-center gap-1 text-accent hover:underline"
                        >
                          <Icon name="switch" size={12} />
                          {selectedRoute.handoffLink.direction === 'from' ? 'From' : 'Handed off to'}:{' '}
                          {selectedRoute.handoffLink.title}
                        </button>
                      </>
                    )}
                  </div>

                  <fieldset className="av-routes-btn-row min-w-0" disabled={!connected}>
                    {selectedRoute.source === 'chat' && detailTab === 'diff' ? (
                      <>
                        <button type="button" className="av-routes-btn" onClick={() => setDetailTab('request')}>
                          {selectedRoute.pending ? 'Back to request' : 'Back to status'}
                        </button>
                        <button
                          type="button"
                          className="av-routes-btn"
                          onClick={() => onOpenChat(selectedRoute.sourceId)}
                        >
                          <Icon name="chat" size={14} />
                          Open chat
                        </button>
                      </>
                    ) : selectedRoute.source === 'chat' && livePending && livePending.tool !== 'AskUserQuestion' ? (
                      <>
                        {livePending.projectRule && (
                          <button
                            type="button"
                            className="av-routes-btn"
                            disabled={decisionDisabled}
                            onClick={() => {
                              const warning =
                                livePending.tool === 'Command'
                                  ? 'This exact command may run outside the sandbox, even if project scripts change.'
                                  : 'Future edits to this file may change any of its contents.';
                              if (
                                window.confirm(
                                  `Save this rule for ${selectedRoute.agentLabel} in this project?\n\n${livePending.projectRule}\n\n${warning} You can revoke it under Project permissions.`,
                                )
                              ) {
                                void decideChat(true, undefined, true);
                              }
                            }}
                          >
                            Always allow in project
                          </button>
                        )}
                        <button
                          type="button"
                          className="av-routes-btn"
                          onClick={() => onOpenChat(selectedRoute.sourceId)}
                        >
                          Open chat
                        </button>
                        <button
                          type="button"
                          className="av-routes-btn av-routes-btn-danger"
                          disabled={decisionDisabled}
                          onClick={() => void decideChat(false)}
                        >
                          Deny
                        </button>
                        <button
                          type="button"
                          className="av-routes-btn av-routes-btn-primary"
                          disabled={decisionDisabled}
                          onClick={() => void decideChat(true)}
                        >
                          {isSubmittingThis ? 'Sending…' : requestPresentation?.approveLabel ?? 'Allow once'}
                        </button>
                      </>
                    ) : selectedRoute.source === 'terminal' ? (
                      <>
                        {selectedRoute.sessionId && (
                          <button
                            type="button"
                            className="av-routes-btn"
                            onClick={() => onOpenSession(selectedRoute.sessionId!)}
                          >
                            Open transcript
                          </button>
                        )}
                        <button
                          type="button"
                          className={`av-routes-btn ${selectedRoute.pending ? 'av-routes-btn-primary' : ''}`}
                          onClick={() => onOpenTerminal(selectedRoute.sourceId)}
                        >
                          <Icon name="terminal" size={14} />
                          {selectedRoute.pending ? 'Jump to terminal' : 'Open terminal'}
                        </button>
                      </>
                    ) : selectedRoute.source === 'external' ? (
                      <button
                        type="button"
                        className={`av-routes-btn ${selectedRoute.pending ? 'av-routes-btn-primary' : ''}`}
                        onClick={() => onOpenSession(selectedRoute.sourceId)}
                      >
                        <Icon name="external" size={14} />
                        Open transcript
                      </button>
                    ) : selectedRoute.source === 'orchestration' ? (
                      <button
                        type="button"
                        className={`av-routes-btn ${selectedRoute.pending ? 'av-routes-btn-primary' : ''}`}
                        onClick={() => onOpenOrchestration(selectedRoute.sourceId)}
                      >
                        <Icon name="orchestration" size={14} />
                        {selectedRoute.pending ? 'Review in orchestrator' : 'Open orchestrator'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="av-routes-btn"
                        onClick={() => onOpenChat(selectedRoute.sourceId)}
                      >
                        <Icon name="chat" size={14} />
                        Open chat
                      </button>
                    )}
                  </fieldset>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
