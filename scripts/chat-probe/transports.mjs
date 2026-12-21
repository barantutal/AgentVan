import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

function delta(state, record, finish, interrupt) {
  if (state.deltas++) return;
  record('text.delta');
  if (state.step === 'interrupt') {
    interrupt();
    record('interrupt.sent');
  }
  if (state.step === 'loss') {
    record('disconnect.on.delta');
    finish();
  }
}

export function claude({ cwd, resume, send, check }) {
  const session = resume ?? randomUUID();
  const interruptId = randomUUID();
  return {
    session,
    args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--permission-prompt-tool', 'stdio', '--permission-mode', 'default',
      '--safe-mode', '--restricted', '--strict-mcp-config', '--tools', 'Read,Edit,AskUserQuestion',
      resume ? '--resume' : '--session-id', session],
    start() {
      send({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } });
    },
    turn(content) {
      send({ type: 'user', session_id: session, message: { role: 'user', content }, parent_tool_use_id: null });
    },
    receive(msg, state, record, finish) {
      if (msg.type === 'control_response') {
        check(msg.response.subtype === 'success', 'control request failed');
        if (msg.response.request_id === 'init') {
          record('initialize.ok');
          finish();
        } else if (msg.response.request_id === interruptId) {
          record('interrupt.ack');
          state.ack = true;
          if (state.interrupted) finish();
        }
      } else if (msg.type === 'stream_event' && msg.event.delta?.type === 'text_delta') {
        delta(state, record, finish, () => send({ type: 'control_request', request_id: interruptId, request: { subtype: 'interrupt' } }));
      } else if (msg.type === 'assistant') {
        for (const part of msg.message.content) {
          if (part.type === 'tool_use') record('tool.started');
        }
      } else if (msg.type === 'control_request') {
        const { subtype, tool_name, input } = msg.request;
        check(subtype === 'can_use_tool', 'unexpected control request');
        let response = { behavior: 'deny', message: 'Denied by the user. Stop.' };
        if (state.step === 'deny' && tool_name === 'Edit' && resolve(cwd, input.file_path) === resolve(cwd, 'probe.txt')) {
          record('edit.denied');
          state.denied = true;
        } else if (state.step === 'question' && tool_name === 'AskUserQuestion' && input.questions.length === 1) {
          const q = input.questions[0];
          check(q.options.some(o => o.label.startsWith('Indigo')), 'unexpected choices');
          response = { behavior: 'allow', updatedInput: { ...input, answers: { [q.question]: 'Indigo' } } };
          record('question.answered');
          state.answered = true;
        } else record('other.denied');
        send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
      } else if (msg.type === 'result') {
        check(msg.session_id === session, 'unexpected Claude session');
        state.reply = msg.result ?? '';
        if (state.step === 'interrupt') {
          record(msg.is_error ? 'result.error' : 'result.success');
          state.interrupted = Boolean(state.deltas && msg.is_error);
          if (state.ack) finish();
        } else {
          check(!msg.is_error, 'Claude turn failed');
          record('result.success');
          finish();
        }
      }
    },
  };
}

export function codex({ cwd, resume, send, check }) {
  let threadId, turnId;
  const request = (id, method, params) => send({ id, method, params });
  return {
    get session() { return threadId; },
    args: ['app-server', '--stdio', '--disable', 'hooks', '--disable', 'plugins', '--disable', 'apps',
      '--disable', 'multi_agent', '-c', 'web_search="disabled"', '-c', 'model_provider="openai"'],
    start() {
      request('init', 'initialize', { clientInfo: { name: 'agentvan_probe', version: '0.1.0' } });
    },
    turn(text) {
      turnId = undefined;
      request('turn', 'turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }], effort: 'low' });
    },
    receive({ id, method, result, error, params: p }, state, record, finish) {
      if (error) throw new Error('RPC failed: ' + error.code);
      if (result !== undefined) {
        if (id === 'init') {
          send({ method: 'initialized' });
          request('account', 'account/read', { refreshToken: false });
        } else if (id === 'account') {
          check(result.account?.type === 'chatgpt', 'ChatGPT login required');
          request('thread', resume ? 'thread/resume' : 'thread/start', {
            threadId: resume, cwd, approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'read-only',
          });
        } else if (id === 'thread') {
          check(result.sandbox.type === 'readOnly' && result.approvalsReviewer === 'user' &&
            result.approvalPolicy === 'on-request' && result.modelProvider === 'openai', 'unexpected Codex policy');
          threadId = result.thread.id;
          check(threadId && (!resume || threadId === resume), 'unexpected Codex thread');
          record(resume ? 'thread.resumed' : 'thread.started');
          finish();
        } else if (id === 'turn') {
          turnId = result.turn.id;
        } else if (id === 'answer') {
          check(result.turnId === turnId, 'wrong answer target');
          record('answer.ack');
          state.answered = true;
        } else if (id === 'interrupt') {
          state.ack = true;
          record('interrupt.ack');
          if (state.interrupted) finish();
        }
        return;
      }
      if (id !== undefined) {
        check(p.threadId === threadId && p.turnId === turnId, 'unexpected request identity');
        if (method === 'item/fileChange/requestApproval' || method === 'item/commandExecution/requestApproval') {
          const edit = method === 'item/fileChange/requestApproval';
          if (edit) state.denied = true;
          record(edit ? 'edit.denied' : 'command.denied');
          send({ id, result: { decision: 'decline' } });
        } else if (method === 'item/tool/requestUserInput' && state.step === 'question') {
          const [q] = p.questions;
          check(p.questions.length === 1 && q.options?.some(o => o.label.startsWith('Indigo')), 'unexpected choices');
          send({ id, result: { answers: { [q.id]: { answers: ['Indigo'] } } } });
          state.answered = true;
          record('question.answered');
        } else throw new Error('unexpected server request');
        return;
      }
      if (!threadId || p?.threadId !== threadId) return;
      if (method === 'turn/started') {
        turnId = p.turn.id;
        record('turn.started');
      } else if (method === 'turn/completed' && p.turn.id === turnId) {
        check(p.turn.status !== 'failed', 'Codex turn failed');
        state.interrupted = p.turn.status === 'interrupted';
        record(state.interrupted ? 'turn.interrupted' : 'turn.completed');
        if (!state.interrupted || state.ack) finish();
      } else if (p.turnId === turnId) {
        if (method === 'item/agentMessage/delta') {
          delta(state, record, finish, () => request('interrupt', 'turn/interrupt', { threadId, turnId }));
        } else if (method === 'item/completed' && p.item.type === 'agentMessage') {
          const questions = p.item.questions;
          if (state.step === 'question' && questions?.length && !state.sent) {
            check(questions.length === 1 && questions[0].options?.includes('Indigo'), 'unexpected async choices');
            state.sent = true;
            record('question.steered');
            request('answer', 'turn/steer', {
              threadId, expectedTurnId: turnId, input: [{ type: 'text', text: 'Indigo', text_elements: [] }],
            });
          } else state.reply = p.item.text;
        } else if (method === 'item/started' && p.item.type === 'fileChange') record('tool.started');
      }
    },
  };
}
