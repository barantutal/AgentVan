import { compactDismissalHolds, isShellTerminal, LAUNCH_AGENTS, type LaunchAgent, type LoadSelection, needsAttention, OPTIONAL_TOOL_GROUPS, type TerminalDTO } from '@agentvan/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import { effortText, formatContext, formatCost, projectLabels, sessionTitle, shortModel, statusLabel, statusTone } from '../format.ts';
import { sessionLimitTrigger } from '../smartHandoff.ts';
import { contextStamp, currentSession, useStore } from '../store.ts';
import { CompactNotice, ContextNotice, useContextWeight } from './ContextNotice.tsx';
import { Icon } from './Icon.tsx';
import { SmartHandoffCard } from './SmartHandoff.tsx';
import { StatusDot, TONE_BADGE } from './StatusDot.tsx';
import { ContinueInChat, SwitchAgent } from './SwitchAgent.tsx';
import { TerminalView } from './TerminalView.tsx';

interface Props {
  terminal: TerminalDTO;
  focused: boolean;
  /** Whether it's shown as a tile in the grid view */
  tile: boolean;
  /** The side panel supplies its own header and keeps the main selection independent. */
  sidePanel?: boolean;
  /** Display title override for plain shell terminals */
  shellTitle?: string;
}

/** Short summary of what a custom profile loads (tooltip for the header badge) */
function customSummary(load: LoadSelection | null): string {
  if (!load) return 'Custom profile';
  const groups = OPTIONAL_TOOL_GROUPS.filter((g) => g.tools.every((t) => load.tools.includes(t))).map((g) => g.label);
  if (load.otherTools) groups.push('other built-in tools');
  if (load.chrome) groups.push('browser');
  const servers = load.servers.map((n) => n.replace(/^claude\.ai /, ''));
  return [
    'Custom profile',
    `Servers: ${servers.length ? servers.join(', ') : 'AgentVan memory only'}`,
    `Extra tools: ${groups.length ? groups.join(', ') : 'none (core only)'}`,
    ...(load.offPlugins.length ? [`Disabled plugins: ${load.offPlugins.join(', ')}`] : []),
  ].join('\n');
}

export function TerminalPane({ terminal, focused, tile, shellTitle, sidePanel = false }: Props) {
  const shell = isShellTerminal(terminal);
  const sessions = useStore((s) => s.sessions);
  const activate = useStore((s) => s.activate);
  const setMode = useStore((s) => s.setMode);
  const session = currentSession(terminal, sessions);
  const confirming = useStore((s) => s.confirmClose === terminal.id);
  const closing = useStore((s) => s.closing[terminal.id] === true);
  const requestClose = useStore((s) => s.requestClose);
  // A heavy session that has been idle for a long time: the next message rewrites the whole context to the cache.
  // If the warning is dismissed, it doesn't reappear during the same idle period.
  const weight = useContextWeight(session);
  const acknowledge = useStore((s) => s.acknowledge);
  const acknowledgedAt = useStore((s) => (session ? s.acknowledged[session.id] : undefined));
  const showNotice =
    !tile &&
    terminal.agentKind === 'claude-code' &&
    session !== null &&
    weight?.level === 'warn' &&
    (session.status === 'waiting' || session.status === 'unknown') &&
    acknowledgedAt !== contextStamp(session);
  // Compact suggestion: when the turn has ended and the cache is still valid. Dismissing the "closing"
  // suggestion is tied to the idle period, dismissing the "now" suggestion to the context size.
  const dismissCompact = useStore((s) => s.dismissCompact);
  const compactDismissedAt = useStore((s) => (session ? s.compactDismissed[session.id] : undefined));
  const showCompact =
    !tile &&
    terminal.agentKind === 'claude-code' &&
    session !== null &&
    weight !== null &&
    session.status === 'waiting' &&
    (weight.compact === 'closing'
      ? acknowledgedAt !== contextStamp(session)
      : weight.compact === 'now' && !compactDismissalHolds(compactDismissedAt, weight.tokens));
  const hideCompact = () => {
    if (!session || !weight) return;
    if (weight.compact === 'closing') acknowledge(session);
    else dismissCompact(session);
  };
  const [dismissedLimitKey, setDismissedLimitKey] = useState<string>('');
  const limitTrigger = !tile && !shell ? sessionLimitTrigger(session) : null;
  const limitKey = session && limitTrigger ? `${session.id}:${limitTrigger.at}` : '';
  const sourceLaunchAgent = (LAUNCH_AGENTS as readonly string[]).includes(terminal.agentKind)
    ? (terminal.agentKind as LaunchAgent)
    : null;
  const showLimitHandoff = Boolean(session && sourceLaunchAgent && limitTrigger && dismissedLimitKey !== limitKey);
  const typeInto = useRef<((text: string) => void) | null>(null);

  // If the user is looking at this terminal, the "unread" mark is cleared.
  const unread = session?.unread ?? false;
  const sessionId = session?.id;
  useEffect(() => {
    if (!focused || !unread || !sessionId) return;
    const mark = () => {
      if (!document.hidden) void api.markSeen(sessionId).catch(() => {});
    };
    mark();
    document.addEventListener('visibilitychange', mark);
    return () => document.removeEventListener('visibilitychange', mark);
  }, [focused, unread, sessionId]);

  const label = projectLabels([terminal.cwd]).get(terminal.cwd) ?? terminal.cwd;
  const heading = shell ? (shellTitle ?? label) : (session ? sessionTitle(session) : 'New session');
  const waiting = session !== null && needsAttention(session);
  const focus = sidePanel ? undefined : () => activate({ kind: 'terminal', id: terminal.id });

  const close = () => requestClose(terminal.id);

  return (
    <section
      className={`@container/pane flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-term ${sidePanel ? '' : 'rounded-[14px] border shadow-card'} ${
        tile && waiting
          ? 'border-attention/55 ring-4 ring-attention/10'
          : tile && focused
            ? 'border-accent'
            : 'border-border'
      }`}
      aria-label={heading}
    >
      {!sidePanel && (
        <header
          className={`flex shrink-0 items-center gap-2.5 overflow-x-auto [scrollbar-width:none] border-b border-border bg-panel ${tile ? 'h-[46px] pl-3.5 pr-2.5' : 'h-[52px] pl-4 pr-3'}`}
          onMouseDown={focus}
          onDoubleClick={() => {
            focus?.();
            if (tile) setMode('tabs');
          }}
        >
          {shell && <Icon name="terminal" size={tile ? 14 : 15} className="shrink-0 text-muted" />}
          <span className={`min-w-0 truncate font-display font-semibold tracking-[-0.01em] text-text ${tile ? 'text-sm' : 'text-[15px]'}`}>
            {heading}
          </span>
          {terminal.agentKind === 'codex' && <span className="shrink-0 rounded-full border border-hover px-2 text-[11px] text-muted">Codex</span>}
          {terminal.agentKind === 'gemini' && <span className="shrink-0 rounded-full border border-hover px-2 text-[11px] text-muted">Gemini</span>}
          {terminal.agentKind === 'antigravity' && <span className="shrink-0 rounded-full border border-hover px-2 text-[11px] text-muted">Antigravity</span>}
          {session && (
            <span
              className={`flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold ${TONE_BADGE[statusTone(session)]}`}
            >
              <StatusDot session={session} />
              {statusLabel(session)}
            </span>
          )}
          {!shell && terminal.profile !== 'full' && (
            <span
              className="shrink-0 rounded-full border border-hover px-2 text-[11px] text-muted"
              title={
                terminal.profile === 'lean'
                  ? 'Lean profile: MCP servers not loaded'
                  : terminal.profile === 'core'
                    ? 'Core profile: MCP servers and most built-in tools not loaded'
                    : customSummary(terminal.load)
              }
            >
              {terminal.profile === 'lean' ? 'lean' : terminal.profile === 'core' ? 'core' : 'custom'}
            </span>
          )}
          <span className="ml-auto flex shrink-0 items-center gap-3.5 text-xs text-muted">
            {!tile && (
              <span title={terminal.cwd} className="hidden items-center gap-1.5 @min-[560px]/pane:flex">
                <Icon name="folder" size={14} />
                {shell ? (
                  <span className="max-w-[280px] truncate font-mono text-[11.5px]" dir="rtl">
                    <bdi>{terminal.cwd}</bdi>
                  </span>
                ) : (
                  label
                )}
              </span>
            )}
            {!tile && session?.model && <span className="hidden @min-[560px]/pane:inline">{shortModel(session.model)}</span>}
            {!tile && session?.effort && (
              <span className="hidden @min-[560px]/pane:inline" title="Reasoning effort of the last model call">{effortText(session.effort)}</span>
            )}
            {session?.contextTokens != null && (
              terminal.agentKind === 'claude-code' ? (
                <button
                  type="button"
                  onClick={() => activate({ kind: 'session', id: session.id, view: 'context' })}
                  title={
                    session.contextEstimated
                      ? 'Estimated context size after compaction; the next model call measures it. Click to see the breakdown.'
                      : 'Context size at the last model call. Click to see the breakdown.'
                  }
                  className="flex items-center gap-1.5 rounded-lg border border-border bg-raised px-2 py-1 text-text hover:border-hover hover:bg-hover"
                >
                  <span className="font-mono">{formatContext(session)}</span>
                  <span className="text-faint">tokens</span>
                </button>
              ) : (
                <span
                  title="Context size at the last model call"
                  className="flex items-center gap-1.5 rounded-lg border border-border bg-raised px-2 py-1 text-muted"
                >
                  <span className="font-mono">{formatContext(session)}</span>
                  <span className="text-faint">tokens</span>
                </span>
              )
            )}
            {!tile && session?.costUsd != null && <span className="hidden tabular-nums @min-[560px]/pane:inline">{formatCost(session.costUsd)}</span>}
            {!shell && session && <ContinueInChat session={session} compact={tile} />}
            {!shell && session && <SwitchAgent session={session} compact={tile} />}
            <button
              type="button"
              onClick={close}
              disabled={closing}
              aria-label={closing ? 'Closing' : confirming ? 'Are you sure? Close' : 'Close terminal'}
              className={`flex h-7 items-center justify-center rounded-lg text-xs ${
                confirming || closing
                  ? 'bg-error-soft px-2.5 font-semibold text-error'
                  : 'w-7 text-muted hover:bg-hover hover:text-text'
              }`}
              title={shell ? 'Close terminal' : 'Close the terminal and its session'}
            >
              {closing ? 'Closing…' : confirming ? 'Are you sure? Close' : <Icon name="close" size={15} />}
            </button>
          </span>
        </header>
      )}
      {showLimitHandoff && session && sourceLaunchAgent && limitTrigger && (
        <div className="shrink-0 border-b border-border bg-panel px-3 py-2">
          <SmartHandoffCard
            sourceKind="session"
            sourceId={session.id}
            sourceAgent={sourceLaunchAgent}
            trigger={limitTrigger.kind}
            onChooseAgent={(option) => {
              useStore.getState().openLauncher({
                cwd: session.cwd ?? terminal.cwd,
                handoff: { id: session.id, source: sourceLaunchAgent, target: option.agent },
              });
            }}
            onDismiss={() => setDismissedLimitKey(limitKey)}
          />
        </div>
      )}
      {showNotice && session && (
        <div className="shrink-0 border-b border-border bg-panel px-3 py-2">
          <ContextNotice
            session={session}
            variant="terminal"
            onDismiss={() => acknowledge(session)}
            onCompact={(command) => {
              typeInto.current?.(command);
              acknowledge(session);
            }}
          />
        </div>
      )}
      {showCompact && weight && (
        <div className="shrink-0 border-b border-border bg-panel px-3 py-2">
          <CompactNotice
            weight={weight}
            onCompact={(command) => {
              typeInto.current?.(command);
              hideCompact();
            }}
            onDismiss={hideCompact}
          />
        </div>
      )}
      <div className="min-h-0 flex-1" onMouseDown={focus}>
        <TerminalView terminalId={terminal.id} focused={focused} onFocus={focus} inputRef={typeInto} />
      </div>
    </section>
  );
}
