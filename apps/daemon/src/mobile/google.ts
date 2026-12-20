import type { EventEnvelope } from '@agentvan/shared';

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Only intercept built-in calls with a complete preview. A permission notification
// arrives too late to control execution and must never create a second review.
const tools = {
  gemini: {
    ask_user: (a) => Array.isArray(a.questions),
    run_shell_command: (a) => text(a.command),
    write_file: (a) => text(a.file_path) && typeof a.content === 'string',
    replace: (a) => text(a.file_path) && typeof a.old_string === 'string' && typeof a.new_string === 'string',
  },
  antigravity: {
    ask_question: (a) => Array.isArray(a.questions),
    run_command: (a) => text(a.CommandLine),
    write_file: (a) => text(a.Path) && typeof a.Content === 'string',
    edit_file: (a) => text(a.Path) && typeof a.Target === 'string' && typeof a.Replacement === 'string',
  },
} satisfies Record<string, Record<string, (args: Record<string, unknown>) => boolean>>;

export function googleMatcher(agent: keyof typeof tools) {
  return '^(' + Object.keys(tools[agent]).join('|') + ')$';
}

export function googleReview(agent: string, terminal: string | undefined, body: unknown) {
  if (!terminal || !/^t[0-9a-f]{8}$/.test(terminal) || !record(body)) return;
  let session: unknown, tool: unknown, input: unknown;
  if (agent === 'gemini' && body.hook_event_name === 'BeforeTool' && !body.mcp_context) {
    session = body.session_id;
    tool = body.tool_name;
    input = body.tool_input;
  } else if (agent === 'antigravity' && body.hookEventName === 'PreToolUse' && record(body.toolCall)) {
    session = body.conversationId;
    if (!text(body.toolCall.id) || (body.rootConversationId && body.rootConversationId !== session)) return;
    tool = body.toolCall.name;
    input = body.toolCall.args;
  } else return;
  if (!text(session) || !uuid.test(session) || !text(tool) || !record(input)) return;
  const validators: Record<string, (a: Record<string, unknown>) => boolean> = tools[agent];
  if (!Object.hasOwn(validators, tool) || !validators[tool]!(input)) return;
  const question = tool === 'ask_user' || tool === 'ask_question';
  const env: EventEnvelope = {
    session: { agentKind: agent, agentSessionId: session },
    terminalId: terminal,
    at: new Date().toISOString(),
    cwd: text(body.cwd) ? body.cwd : null,
    transcriptPath: null,
    raw: null,
    event: { kind: 'attention.needed', reason: question ? 'question' : 'permission', tool },
  };
  return { env, input, tool, session, terminal, question };
}

// Neither CLI accepts an answer payload in the pre-tool hook. Suppress just the
// question dialog and pass the user's answers to the model as hook feedback.
export function googleDecision(agent: string, result?: 'allow' | 'deny' | { updatedInput: { answers: Record<string, string> } }) {
  if (!result) return {};
  if (typeof result === 'object') {
    const { answers } = result.updatedInput;
    return {
      decision: 'deny',
      reason: 'The user already answered on AgentVan mobile. Use these answers and skip the duplicate dialog. ' +
        JSON.stringify(answers),
    };
  }
  if (result === 'deny') return { decision: 'deny', reason: 'The user rejected this tool call on AgentVan mobile.' };
  // Gemini still runs its own policy checks. Antigravity supports one-call
  // approval while retaining explicit user rules.
  return { decision: agent === 'antigravity' ? 'auto_approve' : 'allow' };
}
