import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { EventEnvelope, PhoneApproval } from '@agentvan/shared';
import type { Store } from '../store.ts';
import type { SessionService } from '../sessions.ts';
import { parseQuestions, questionAnswers } from './questions.ts';

export const WAIT_SECONDS = 120;

// Only permission hooks opt into a blocking response. Old, fire-and-forget hooks still work.
export function permissionHook(url: string) {
  return {
    type: 'command',
    timeout: WAIT_SECONDS + 10,
    command:
      `curl -fs --noproxy '*' --connect-timeout 2 -m ${WAIT_SECONDS + 5} -X POST ` +
      `-H 'content-type: application/json' -H 'X-AgentVan-Decision: 1' ` +
      `-H "X-AgentVan-Terminal: \${AGENTVAN_TERMINAL_ID:-}" --data-binary @- ${url} || true`,
  };
}

type Decision = 'allow' | 'deny';
type Result = Decision | { behavior: 'allow'; updatedInput: object };
interface Pending {
  original: object;
  request: PhoneApproval;
  terminal: string;
  response: ServerResponse;
  finish: (decision?: Result) => void;
}

/** Each decision completes one specific live HTTP hook. No terminal keystrokes or stored decisions. */
export class Approvals {
  private pending = new Map<string, Pending>();

  constructor(
    private store: Store,
    private sessions: SessionService,
    private notify: (id: string, question: boolean) => void,
    private questionsEnabled: () => boolean = () => false,
  ) {
    store.on('change', (event) => {
      if (event.type === 'session' || event.type === 'terminal') this.prune();
    });
  }

  private current(terminal: string, session: string, question: boolean) {
    const t = this.store.getTerminal(terminal);
    const row = this.store.getSession(session);
    return (
      t &&
      !t.closedAt &&
      t.currentSessionId === session &&
      row?.terminalId === terminal &&
      t.agentKind === row.agentKind &&
      row.status === 'needs_permission' &&
      row.attention?.reason === (question ? 'question' : 'permission')
    );
  }

  private prune() {
    for (const { request, response, terminal, finish } of this.pending.values()) {
      if (
        response.destroyed ||
        request.expires <= Date.now() ||
        !this.current(terminal, request.sessionId, !!request.questions) ||
        (request.questions && !this.questionsEnabled())
      )
        finish();
    }
  }

  list() {
    this.prune();
    return [...this.pending.values()].map((p) => p.request);
  }

  release() {
    for (const p of this.pending.values()) p.finish();
  }

  decide(id: string, decision: Decision) {
    this.prune();
    const p = this.pending.get(id);
    if (!p || p.request.questions) return false;
    return this.resolve(p, decision);
  }

  answer(id: string, values: unknown) {
    this.prune();
    const p = this.pending.get(id);
    if (!p?.request.questions) return false;
    const answers = questionAnswers(p.request.questions, values);
    if (!answers) return false;
    return this.resolve(p, { behavior: 'allow', updatedInput: { ...p.original, answers } });
  }

  private resolve(p: Pending, decision: Result) {
    p.finish(decision);
    if (![...this.pending.values()].some((other) => other.terminal === p.terminal))
      this.sessions.userAnswered(p.terminal);
    return true;
  }

  wait(env: EventEnvelope, body: unknown, response: ServerResponse) {
    const {
      event,
      terminalId,
      session: { agentSessionId: sessionId, agentKind },
    } = env;
    if (event.kind !== 'attention.needed') return;
    const question =
      event.reason === 'question' &&
      event.tool === 'AskUserQuestion' &&
      agentKind === 'claude-code' &&
      this.questionsEnabled();
    if (
      !terminalId ||
      !['claude-code', 'codex'].includes(agentKind) ||
      !this.current(terminalId, sessionId, question) ||
      (!question && event.reason !== 'permission') ||
      typeof event.tool !== 'string' ||
      !event.tool ||
      response.destroyed ||
      this.pending.size >= 30
    )
      return;
    const input = (body as { tool_input?: unknown })?.tool_input;
    if (!input || typeof input !== 'object' || !Object.keys(input).length) return;
    if (
      (event.tool === 'Bash' || event.tool === 'apply_patch') &&
      (!('command' in input) || typeof input.command !== 'string' || !input.command.trim())
    )
      return;
    // Never authorize a truncated preview. Make direction-changing control characters visible.
    const preview = JSON.stringify(input, null, 2).replace(
      /[\u202a-\u202e\u2066-\u2069]/g,
      (char) => '\\u' + char.charCodeAt(0).toString(16),
    );
    if (preview.length > 32000) return;
    const questions = question ? parseQuestions(input) : undefined;
    if (question && !questions) return;
    const id = randomUUID();
    const request: PhoneApproval = {
      id,
      sessionId,
      tool: event.tool,
      cwd: env.cwd ?? this.store.getTerminal(terminalId)!.cwd,
      input: questions ? '' : preview,
      questions,
      expires: Date.now() + WAIT_SECONDS * 1000,
    };
    return new Promise<Result | undefined>((resolve) => {
      const cancel = () => finish();
      const timer = setTimeout(cancel, WAIT_SECONDS * 1000);
      const finish = (decision?: Result) => {
        clearTimeout(timer);
        response.off('close', cancel);
        this.pending.delete(id);
        resolve(decision);
      };
      response.once('close', cancel);
      this.pending.set(id, { original: input, terminal: terminalId, request, response, finish });
      this.notify(id, question);
    });
  }
}
