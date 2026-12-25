import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { EventEnvelope, PhoneApproval } from '@agentvan/shared';
import type { Store } from '../store.ts';
import type { SessionService } from '../sessions.ts';
import { googleDecision, googleReview } from './google.ts';
import { parseQuestions, questionAnswers } from './questions.ts';

export const WAIT_SECONDS = 120;

// Only permission hooks opt into a blocking response. Old, fire-and-forget hooks still work.
export function permissionHook(url: string, decision: '1' | 'google' = '1') {
  return {
    type: 'command',
    timeout: WAIT_SECONDS + 10,
    command:
      `curl -fs --noproxy '*' --connect-timeout 2 -m ${WAIT_SECONDS + 5} -X POST ` +
      `-H 'content-type: application/json' -H 'X-AgentVan-Decision: ${decision}' ` +
      `-H "X-AgentVan-Terminal: \${AGENTVAN_TERMINAL_ID:-}" --data-binary @- ${url} || true`,
  };
}

export function googlePermissionHook(url: string) {
  const hook = permissionHook(url, 'google');
  return {
    ...hook,
    command: `if [ -n "\${AGENTVAN_TERMINAL_ID:-}" ]; then ${hook.command}; else printf '{}'; fi`,
  };
}

type Decision = 'allow' | 'deny';
type Result = Decision | { behavior: 'allow'; updatedInput: { answers: Record<string, string> } };
interface Pending {
  original: object;
  googleSince?: string;
  request: PhoneApproval;
  terminal: string;
  response: ServerResponse;
  finish: (decision?: Result) => void;
}

export type ApprovalActivityEvent =
  | {
      type: 'enqueued';
      request: PhoneApproval;
      terminalId: string;
      agent: string;
      question: boolean;
      at: string;
    }
  | {
      type: 'approval_approved' | 'approval_denied' | 'question_answered';
      request: PhoneApproval;
      terminalId: string;
      agent: string;
      at: string;
    }
  | {
      type: 'released';
      request: PhoneApproval;
      at: string;
    };

/** Each decision completes one specific live HTTP hook. No terminal keystrokes or stored decisions. */
export class Approvals {
  private pending = new Map<string, Pending>();
  onActivity?: (event: ApprovalActivityEvent) => void;

  constructor(
    private store: Store,
    private sessions: SessionService,
    private notify: (id: string, question: boolean) => void,
    private questionsEnabled: () => boolean = () => false,
    private googleEnabled: () => boolean = () => false,
  ) {
    store.on('change', (event) => {
      if (event.type === 'session' || event.type === 'terminal') this.prune();
    });
  }

  private current(terminal: string, session: string, question: boolean, since?: string, queued = false) {
    const t = this.store.getTerminal(terminal);
    const row = this.store.getSession(session);
    return (
      t &&
      !t.closedAt &&
      t.currentSessionId === session &&
      row?.terminalId === terminal &&
      t.agentKind === row.agentKind &&
      row.status === 'needs_permission' &&
      (!since || row.attention?.since === since) &&
      (queued
        ? row.attention?.reason === 'question' || row.attention?.reason === 'permission'
        : row.attention?.reason === (question ? 'question' : 'permission'))
    );
  }

  private prune() {
    for (const { request, response, terminal, finish, googleSince } of this.pending.values()) {
      if (
        response.destroyed ||
        request.expires <= Date.now() ||
        !this.current(terminal, request.sessionId, !!request.questions, googleSince, true) ||
        (googleSince && !request.questions && !this.googleEnabled()) ||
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
    p.finish(decision);
    return true;
  }

  answer(id: string, values: unknown) {
    this.prune();
    const p = this.pending.get(id);
    if (!p?.request.questions) return false;
    const answers = questionAnswers(p.request.questions, values);
    if (!answers) return false;
    p.finish({ behavior: 'allow', updatedInput: { ...p.original, answers } });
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
    return this.enqueue(env, input, response, event.tool, question);
  }

  async reviewGoogle(agent: string, terminal: string | undefined, body: unknown, response: ServerResponse) {
    const review = googleReview(agent, terminal, body);
    if (!review || response.destroyed || this.pending.size >= 30) return {};
    const { session, env, input, question, tool } = review;
    if (!(question ? this.questionsEnabled() : this.googleEnabled())) return {};
    // Pre-tool events must never attach an old session to a reused tab. Only a
    // lifecycle hook may establish the session and start the turn.
    const t = this.store.getTerminal(review.terminal);
    const row = this.store.getSession(session);
    if (
      !t || t.closedAt || t.agentKind !== agent || t.currentSessionId !== session ||
      row?.terminalId !== t.id || row.agentKind !== agent || row.origin !== 'panel' || !row.hookSeen
    ) return {};
    // A parallel batch of calls shares one attention state, but each has its own
    // short-lived request and a separate HTTP response.
    const batch = [...this.pending.values()].find(
      (p) => p.googleSince && p.terminal === t.id && p.request.sessionId === session,
    );
    if (row.status !== 'working' && !batch) return {};
    const result = await this.enqueue(env, input, response, tool, question, batch?.googleSince ?? env.at);
    return googleDecision(agent, result);
  }

  private enqueue(
    env: EventEnvelope, input: object, response: ServerResponse, tool: string, question: boolean, googleSince?: string,
  ) {
    const terminalId = env.terminalId!;
    const sessionId = env.session.agentSessionId;
    // Never authorize a truncated preview. Make direction-changing control characters visible.
    const preview = JSON.stringify(input, null, 2).replace(
      /[\u202a-\u202e\u2066-\u2069]/g,
      (char) => '\\u' + char.charCodeAt(0).toString(16),
    );
    if (preview.length > 32000) return;
    const questions = question ? parseQuestions(input, env.session.agentKind) : undefined;
    if (question && !questions) return;
    if (googleSince) {
      const starting = this.store.getSession(sessionId)?.status === 'working';
      if (starting) this.sessions.handleEvent(env);
      if (!this.current(terminalId, sessionId, question, googleSince, !starting)) return;
    }
    const attention = this.store.getSession(sessionId)?.attention;
    if (!attention) return;
    const releaseReview = this.sessions.holdReview(sessionId, googleSince
      ? { ...attention, reason: question ? 'question' : 'permission', tool } : attention);
    const id = randomUUID();
    const request: PhoneApproval = {
      id,
      sessionId,
      tool,
      ...(googleSince ? { preTool: true } : {}),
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
        if (!this.pending.delete(id)) return;
        const remaining = releaseReview();
        const at = new Date().toISOString();
        if (decision === 'allow' || decision === 'deny') {
          this.onActivity?.({
            type: decision === 'allow' ? 'approval_approved' : 'approval_denied',
            request,
            terminalId,
            agent: env.session.agentKind,
            at,
          });
        } else if (decision && typeof decision === 'object') {
          this.onActivity?.({
            type: 'question_answered',
            request,
            terminalId,
            agent: env.session.agentKind,
            at,
          });
        } else {
          this.onActivity?.({ type: 'released', request, at });
        }
        // A released pre-tool hook continues to the CLI's normal checks. Do not
        // clear a newer turn, a real permission prompt, or a parallel review.
        if ((decision || googleSince) && remaining && this.current(terminalId, sessionId, question, googleSince)) {
          const row = this.store.getSession(sessionId)!;
          if (row.attention?.since === attention.since && row.attention.tool === attention.tool) {
            this.store.saveSession({ ...row, attention: remaining });
          }
        } else if (
          (decision || googleSince) &&
          ![...this.pending.values()].some((p) => p.terminal === terminalId) &&
          this.current(terminalId, sessionId, question, googleSince, !!googleSince)
        ) {
          this.sessions.userAnswered(terminalId);
        }
        resolve(decision);
      };
      response.once('close', cancel);
      this.pending.set(id, { original: input, googleSince, terminal: terminalId, request, response, finish });
      this.onActivity?.({
        type: 'enqueued',
        request,
        terminalId,
        agent: env.session.agentKind,
        question,
        at: env.at,
      });
      this.notify(id, question);
    });
  }
}
