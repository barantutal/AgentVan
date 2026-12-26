import type { ChatSummary, OrchestrationPhase, SessionDTO, TerminalDTO } from './index.ts';

export type AgentSource = 'chat' | 'subagent' | 'terminal' | 'external' | 'orchestration';
export type AgentEventKind =
  | 'subagent_ended'
  | 'attempt_completed'
  | 'task_started' | 'task_completed' | 'task_failed' | 'task_stopped'
  | 'approval_requested' | 'approval_approved' | 'approval_denied'
  | 'question_received' | 'question_answered' | 'request_resolved'
  | 'handoff' | 'provider_changed' | 'stop_requested' | 'terminal_closed'
  | 'run_waiting' | 'run_completed' | 'run_cancelled' | 'check_passed' | 'check_failed';

export interface AgentIdentity {
  source: AgentSource;
  agentInstanceId: string;
  parentAgentId?: string;
  runId?: string;
  taskId?: string;
}

export interface AgentLifecycleEvent extends AgentIdentity {
  seq: number;
  eventId: string;
  occurredAt: string;
  projectId: string;
  kind: AgentEventKind;
  provider: string;
  model?: string;
  attemptId?: string;
  fromAgentId?: string;
  resultCode?: string;
}

export interface AgentCursor { epoch: string; seq: number }
export interface AgentEventPage {
  cursor: AgentCursor;
  reset: boolean;
  more: boolean;
  events: AgentLifecycleEvent[];
}

// These are correlation keys, never credentials. The terminal is a container and
// may run several unrelated sessions during its lifetime.
export function chatIdentity(chatId: string): AgentIdentity {
  return { source: 'chat', agentInstanceId: 'chat:' + chatId };
}

export function childIdentity(chatId: string, turnId: string, childId: string): AgentIdentity {
  return {
    source: 'subagent', agentInstanceId: 'child:' + JSON.stringify([chatId, turnId, childId]),
    parentAgentId: chatIdentity(chatId).agentInstanceId,
  };
}

export function sessionIdentity(session: Pick<SessionDTO, 'origin' | 'id'>): AgentIdentity {
  return { source: session.origin === 'panel' ? 'terminal' : 'external', agentInstanceId: 'session:' + session.id };
}

export function runIdentity(runId: string, taskId?: string): AgentIdentity {
  const leader = 'run:' + runId;
  return taskId === undefined
    ? { source: 'orchestration', agentInstanceId: leader, runId }
    : { source: 'orchestration', agentInstanceId: leader + ':task:' + taskId, runId, taskId, parentAgentId: leader };
}

type Target =
  | { source: 'chat'; chat: Pick<ChatSummary, 'status'> }
  | { source: 'terminal'; session: Pick<SessionDTO, 'id' | 'terminalId' | 'origin' | 'agentKind' | 'status'> | null;
      terminal?: Pick<TerminalDTO, 'id' | 'agentKind' | 'closedAt' | 'currentSessionId'> }
  | { source: 'orchestration'; phase: OrchestrationPhase }
  | { source: 'external' | 'subagent' };

// UI hints only. Every action must revalidate ownership and the current target on the daemon.
export function agentCapabilities(target: Target) {
  const canInterrupt = target.source === 'chat' && ['working', 'approval'].includes(target.chat.status);
  const canPauseRun = target.source === 'orchestration' &&
    ['planning', 'running', 'verifying', 'triaging'].includes(target.phase);
  const canTerminate = target.source === 'terminal' && !!target.session && !!target.terminal && !target.terminal.closedAt &&
    target.session.origin === 'panel' && target.session.status !== 'ended' &&
    target.terminal.agentKind !== 'shell' && target.terminal.agentKind === target.session.agentKind &&
    target.terminal.id === target.session.terminalId && target.terminal.currentSessionId === target.session.id;
  const reason = canInterrupt || canPauseRun || canTerminate ? null :
    target.source === 'external' || target.source === 'subagent' ? 'observe_only' :
    target.source === 'terminal' ? 'unmanaged_or_stale' : 'inactive_or_busy';
  return { canObserve: true, canInterrupt, canPauseRun, canTerminate, reason };
}
