import type { AgentEvent, EventEnvelope, SessionStartSource } from '@agentvan/shared';

// Hook mapping: docs/01-adapter-and-event-model.md, section 7.1.
// Field names verified against real Claude Code 2.1.326 sessions.

interface HookPayload {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  transcript_path?: string;
  source?: string;
  reason?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: unknown;
  notification_type?: string;
  message?: string;
  last_assistant_message?: string;
  background_tasks?: { type?: string; status?: string }[];
  trigger?: string;
  compact_summary?: string;
  agent_id?: string;
  agent_type?: string;
  agent_transcript_path?: string;
  context_tokens?: number;
  error?: string;
}

const START_SOURCES: Record<string, SessionStartSource> = {
  startup: 'new',
  resume: 'resume',
  clear: 'clear',
  compact: 'compact',
  fork: 'fork',
};

const END_REASONS: Record<string, 'exit' | 'clear' | 'resume' | 'other'> = {
  prompt_input_exit: 'exit',
  logout: 'exit',
  clear: 'clear',
  resume: 'resume',
};

/** Tools that ask the user a question arrive as permission requests; used to tell them apart. */
const QUESTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

const MAX_DETAIL = 300;

/** One line telling the user what a permission request is about: the question, the command, the file. */
export function describeRequest(tool: string | undefined, input: unknown): string | undefined {
  const o = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  let detail: string | undefined;
  switch (tool) {
    case 'AskUserQuestion': {
      const first = Array.isArray(o.questions) ? (o.questions[0] as Record<string, unknown> | undefined) : undefined;
      detail = str(first?.question);
      break;
    }
    case 'ExitPlanMode':
      detail = 'Plan ready for review';
      break;
    case 'Bash':
      detail = str(o.command);
      break;
    case 'WebFetch':
      detail = str(o.url);
      break;
    case 'WebSearch':
      detail = str(o.query);
      break;
    default:
      detail = str(o.file_path) ?? str(o.notebook_path) ?? str(o.path);
  }
  if (!detail) return undefined;
  const line = detail.replace(/\s+/g, ' ');
  return line.length > MAX_DETAIL ? `${line.slice(0, MAX_DETAIL - 1)}…` : line;
}

function toEvent(p: HookPayload): AgentEvent | null {
  switch (p.hook_event_name) {
    case 'SessionStart':
      return {
        kind: 'session.started',
        source: START_SOURCES[p.source ?? ''] ?? 'new',
        transcriptPath: p.transcript_path,
        contextTokens: typeof p.context_tokens === 'number' ? p.context_tokens : undefined,
      };
    case 'UserPromptSubmit':
      return { kind: 'turn.started', prompt: p.prompt };
    case 'PostToolUse':
      return { kind: 'tool.finished', tool: p.tool_name ?? '', ok: true };
    case 'PostToolUseFailure':
      return { kind: 'tool.finished', tool: p.tool_name ?? '', ok: false };
    case 'PermissionRequest': {
      const message = describeRequest(p.tool_name, p.tool_input);
      return {
        kind: 'attention.needed',
        reason: QUESTION_TOOLS.has(p.tool_name ?? '') ? 'question' : 'permission',
        tool: p.tool_name,
        ...(message ? { message } : {}),
      };
    }
    case 'Elicitation':
      return { kind: 'attention.needed', reason: 'question', message: p.message };
    case 'Notification':
      // permission_prompt is deliberately ignored: PermissionRequest arrives 6 seconds earlier.
      if (p.notification_type === 'idle_prompt') return { kind: 'attention.needed', reason: 'idle', message: p.message };
      if (p.notification_type === 'elicitation_dialog') {
        return { kind: 'attention.needed', reason: 'question', message: p.message };
      }
      return null;
    case 'Stop':
      // Claude also stops between delegating work and resuming with the agents' reports.
      if (Array.isArray(p.background_tasks) &&
          p.background_tasks.some(task => task?.type === 'subagent' && task.status === 'running')) {
        return { kind: 'turn.delegated' };
      }
      return { kind: 'turn.ended', lastMessage: p.last_assistant_message };
    case 'StopFailure':
      return { kind: 'turn.failed', error: p.error ?? p.message };
    case 'PostCompact':
      return { kind: 'context.compacted', trigger: p.trigger === 'auto' ? 'auto' : 'manual', summary: p.compact_summary };
    case 'SubagentStart':
      return p.agent_id ? { kind: 'subagent.started', agentId: p.agent_id, agentType: p.agent_type || undefined } : null;
    case 'SubagentStop':
      return p.agent_id
        ? { kind: 'subagent.ended', agentId: p.agent_id, transcriptPath: p.agent_transcript_path }
        : null;
    case 'SessionEnd':
      return { kind: 'session.ended', reason: END_REASONS[p.reason ?? ''] ?? 'other' };
    default:
      return null;
  }
}

export function parseHook(payload: unknown, headers: Record<string, string | undefined>, at: string): EventEnvelope[] {
  if (!payload || typeof payload !== 'object') return [];
  const p = payload as HookPayload;
  if (typeof p.session_id !== 'string' || !p.session_id) return [];

  const event = toEvent(p);
  if (!event) return [];

  // If the env var is unset, the HTTP hook sends the header empty; curl doesn't send it at all.
  const terminal = headers['x-agentvan-terminal']?.trim();

  return [
    {
      session: { agentKind: 'claude-code', agentSessionId: p.session_id },
      terminalId: terminal ? terminal : null,
      cwd: typeof p.cwd === 'string' ? p.cwd : null,
      transcriptPath: typeof p.transcript_path === 'string' ? p.transcript_path : null,
      at,
      event,
      raw: payload,
    },
  ];
}
