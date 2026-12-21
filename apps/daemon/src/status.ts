import type { AgentEvent, Attention, SessionStatus } from '@agentvan/shared';

export interface StatusState {
  status: SessionStatus;
  unread: boolean;
  attention: Attention | null;
}

/**
 * Status machine. Transition table: docs/01-adapter-and-event-model.md, section 4.2.
 * A pure function; status can be rebuilt from scratch by replaying events.
 */
export function reduceStatus(state: StatusState, event: AgentEvent, at: string): StatusState {
  switch (event.kind) {
    case 'session.started':
      // A CLI can reload its context in the middle of a turn, including while asking permission.
      if (event.source === 'compact') return state;
      if (event.source === 'new' && (state.status === 'working' || state.status === 'needs_permission')) return state;
      return { status: 'waiting', unread: false, attention: null };

    case 'turn.started':
      return { status: 'working', unread: false, attention: null };

    case 'turn.delegated':
      if (state.status === 'ended' || state.status === 'error' || state.status === 'needs_permission') return state;
      return { status: 'working', unread: false, attention: null };

    case 'attention.needed':
      if (event.reason === 'idle') return state;
      // A late event for an ended session doesn't reopen it.
      if (state.status === 'ended') return state;
      return {
        status: 'needs_permission',
        unread: state.unread,
        attention: { reason: event.reason, tool: event.tool, message: event.message, since: at },
      };

    case 'tool.finished':
      // Sole purpose: leave needs_permission once permission has been granted.
      if (state.status === 'needs_permission' || state.status === 'starting' || state.status === 'unknown') {
        return { status: 'working', unread: false, attention: null };
      }
      return state;

    case 'turn.ended':
      if (state.status === 'ended') return state;
      return { status: 'waiting', unread: true, attention: null };

    case 'turn.failed':
      return { status: 'error', unread: true, attention: null };

    case 'session.ended':
      return { status: 'ended', unread: state.unread, attention: null };

    case 'context.compacted':
    case 'subagent.started':
    case 'subagent.ended':
      return state;
  }
}

/**
 * A case hooks miss: if the user interrupts the turn with Esc, no `Stop` arrives.
 * Called when an interrupt entry is seen in the transcript.
 */
export function applyInterrupt(state: StatusState): StatusState {
  if (state.status === 'working' || state.status === 'needs_permission') {
    return { status: 'waiting', unread: false, attention: null };
  }
  return state;
}

/**
 * The user answered a permission request with Enter in the panel terminal.
 * There is no hook event between approval and the tool finishing; the transition is
 * optimistic so that long-running tools don't leave the status stuck on "needs permission".
 */
export function applyUserAnswered(state: StatusState): StatusState {
  if (state.status === 'needs_permission') {
    return { status: 'working', unread: false, attention: null };
  }
  return state;
}
