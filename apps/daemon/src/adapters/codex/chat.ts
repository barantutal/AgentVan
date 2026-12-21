import type { ChatImage } from '../../chat/attachments.ts';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { ChatFileChange, ChatRequest, ChatSummary } from '@agentvan/shared';
import type { ChatEvent, ChatProvider } from '../../chat/service.ts';

type RpcId = number | string;
type Send = (frame: object) => void;

function patch(raw: unknown): ChatFileChange[] | undefined {
  if (!Array.isArray(raw) || !raw.length || JSON.stringify(raw).length > 150000) return;
  const changes: ChatFileChange[] = [];
  for (const c of raw) {
    const kind = c?.kind?.type;
    const moveTo = c?.kind?.move_path ?? undefined;
    if (!['add', 'update', 'delete'].includes(kind) || typeof c.path !== 'string' || !c.path ||
      typeof c.diff !== 'string' || (moveTo !== undefined && typeof moveTo !== 'string')) return;
    changes.push({ path: c.path, kind, diff: c.diff, moveTo });
  }
  return changes;
}

function choices(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || !raw.length || !raw.every(o => typeof o === 'string' && o.trim())) return;
  return raw;
}

// One App Server connection handles one local turn. Protocol IDs never come from browser actions.
export function codexProtocol(chat: ChatSummary, text: string, send: Send, emit: (event: ChatEvent) => void, images: ChatImage[] = []) {
  const fork = !chat.sessionId && chat.source?.mode === 'fork' ? chat.source.id : undefined;
  let threadId: string | undefined;
  let turnId: string | undefined;
  let pending: { id: string; rpc?: RpcId; item?: string } | undefined;
  let stopped = false;
  let ended = false;
  let started = false;
  let previousMessage: string | undefined;
  const streamed = new Set<string>();
  const accepted = new Map<string, ChatFileChange[]>();
  const changes = new Map<string, ChatFileChange[]>();
  const call = (id: string, method: string, params: object) => send({ id, method, params });
  const reply = (id: RpcId, result: object) => send({ id, result });
  const input = (value: string) => [{ type: 'text', text: value, text_elements: [] }];
  function finish(error?: string) {
    if (ended) return;
    ended = true;
    pending = undefined;
    emit({ type: 'end', error });
  }
  function ask(request: ChatRequest, callback: (allow: boolean, answer?: string) => void, rpc?: RpcId, item?: string) {
    if (pending) return finish('Codex requested multiple decisions at once. This turn was interrupted.');
    pending = { id: request.id, rpc, item };
    emit({ type: 'request', request, answer(allow, answer) {
      if (ended || stopped || pending?.id !== request.id) return;
      pending = undefined;
      callback(allow, answer);
    } });
  }
  function delta(id: string, value: unknown) {
    if (typeof value !== 'string' || !value) return;
    emit({ type: 'text', text: value, separate: !!previousMessage && previousMessage !== id });
    previousMessage = id;
    streamed.add(id);
  }

  // Keep the CLI's versioned JSON types at the adapter boundary.
  function response(id: RpcId, result: any) {
    if (id === 'init') {
      send({ method: 'initialized' });
      call('account', 'account/read', { refreshToken: false });
    } else if (id === 'account') {
      if (result.account?.type !== 'chatgpt') return finish('Sign in to Codex with ChatGPT, then start a new chat.');
      call('config', 'config/read', { cwd: chat.cwd, includeLayers: false });
    } else if (id === 'config') {
      // Disable the configured MCP servers for this thread only.
      const servers = Object.keys(result.config.mcp_servers ?? {});
      call('thread', fork ? 'thread/fork' : chat.sessionId ? 'thread/resume' : 'thread/start', {
        cwd: chat.cwd, model: chat.model || undefined, modelProvider: 'openai',
        serviceTier: chat.fast ? 'priority' : undefined,
        ...(fork || chat.sessionId ? { threadId: fork ?? chat.sessionId, excludeTurns: true } : {}),
        approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'read-only',
        config: { mcp_servers: Object.fromEntries(servers.map(name => [name, { enabled: false }])) },
      });
    } else if (id === 'thread') {
      const actual = result.thread?.id;
      if (threadId || typeof actual !== 'string' || actual === fork || (chat.sessionId && actual !== chat.sessionId) ||
        (fork && result.thread.forkedFromId != null && result.thread.forkedFromId !== fork) ||
        result.cwd !== chat.cwd || result.modelProvider !== 'openai' || result.sandbox?.type !== 'readOnly' ||
        result.sandbox.networkAccess !== false || result.approvalPolicy !== 'on-request' || result.approvalsReviewer !== 'user') {
        return finish('Codex could not confirm the project, thread or read-only policy. No prompt was sent.');
      }
      threadId = actual;
      emit({ type: 'session', id: actual });
      const pictures = images.map(({ mime, data }) => ({ type: 'image', url: 'data:' + mime + ';base64,' + data }));
      call('turn', 'turn/start', { threadId, input: [...input(text), ...pictures], clientUserMessageId: chat.turnId,
        effort: chat.effort || undefined });
    } else if (id === 'turn') {
      if (!result.turn?.id || (turnId && result.turn.id !== turnId)) return finish('Unexpected Codex turn.');
      turnId = result.turn.id;
    } else if (id === 'answer' && result.turnId !== turnId) {
      finish('Codex could not confirm the answer.');
    }
  }

  function serverRequest(id: RpcId, method: string, p: any) {
    if (!threadId || !turnId || p.threadId !== threadId || p.turnId !== turnId) {
      return finish('Received a request for another Codex turn.');
    }
    if (stopped) return;
    if (method === 'item/fileChange/requestApproval') {
      const files = changes.get(p.itemId);
      if (files && p.grantRoot == null) {
        ask({ id: randomUUID(), tool: 'Patch', changes: files },
          allow => {
            if (allow) accepted.set(p.itemId, files);
            reply(id, { decision: allow ? 'accept' : 'decline' });
          }, id, p.itemId);
        return;
      }
      reply(id, { decision: 'decline' });
      emit({ type: 'tool', name: 'Denied', detail: 'Cannot approve a directory grant or an incomplete patch.' });
    } else if (method === 'item/tool/requestUserInput') {
      const q = p.questions?.[0];
      const options = choices(q?.options?.map((o: any) => o.label));
      if (p.questions?.length !== 1 || !options || q.isSecret || typeof q.question !== 'string') {
        return finish('Only a single non-secret question with choices is supported in Chat Preview.');
      }
      ask({ id: randomUUID(), tool: 'AskUserQuestion', question: { text: q.question, options } },
        (allow, answer) => reply(id, { answers: allow ? { [q.id]: { answers: [answer] } } : {} }), id);
    } else if (method === 'item/commandExecution/requestApproval' || method === 'item/permissions/requestApproval') {
      reply(id, method === 'item/permissions/requestApproval' ? { permissions: {}, scope: 'turn' } : { decision: 'decline' });
      emit({ type: 'tool', name: 'Denied', detail: 'Use a terminal session for commands that require extra permissions.' });
    } else finish('This Codex request is unsupported in Chat Preview. Start a terminal session to use it.');
  }

  function receive({ id, method, params: p, result, error }: any) {
    if (ended) return;
    if (error) return finish(id === 'thread' && chat.sessionId
      ? 'Codex could not resume the original thread. Check the project or start a new chat.'
      : 'Codex rejected the request. Check the CLI version, sign-in and model access.');
    if (result !== undefined) return response(id, result);
    if (id !== undefined) return serverRequest(id, method, p);
    if (!threadId || p?.threadId !== threadId) return;
    if (method === 'turn/started') {
      if (turnId && turnId !== p.turn.id) return finish('Unexpected Codex turn.');
      turnId = p.turn.id;
    } else if (method === 'turn/completed' && turnId && p.turn.id === turnId) {
      if (p.turn.status === 'completed' || (stopped && p.turn.status === 'interrupted')) finish();
      else finish('Codex did not complete the turn. Check the project before continuing.');
    } else if (method === 'serverRequest/resolved' && pending && pending.rpc === p.requestId) {
      emit({ type: 'cancel', id: pending.id });
      pending = undefined;
    } else if (turnId && p.turnId === turnId && !stopped) {
      const item = p.item;
      if (method === 'item/agentMessage/delta') delta(p.itemId, p.delta);
      else if (method === 'item/completed' && item.type === 'agentMessage') {
        if (!streamed.has(item.id)) delta(item.id, item.text);
        const q = item.questions?.[0];
        if (q) {
          const options = choices(q.options);
          if (item.questions.length !== 1 || !options || typeof q.title !== 'string') {
            return finish('Codex asked an unsupported question. Continue with your answer as a new message.');
          }
          ask({ id: randomUUID(), tool: 'AskUserQuestion', question: { text: q.title, options } },
            (allow, answer) => call('answer', 'turn/steer', {
              threadId, expectedTurnId: turnId, input: input(allow ? answer! : 'Skip this question.'),
            }));
        }
      } else if (method === 'item/fileChange/patchUpdated' || (method === 'item/started' && item.type === 'fileChange')) {
        const key = p.itemId ?? item?.id;
        if (typeof key !== 'string' || !key) return finish('Codex sent a patch without an item ID.');
        const files = patch(p.changes ?? item.changes);
        if (pending?.item === key && JSON.stringify(files) !== JSON.stringify(changes.get(key))) {
          return finish('The patch changed during review. No approval was sent.');
        }
        if (files) changes.set(key, files);
        else changes.delete(key);
        if (method === 'item/started') emit({ type: 'tool', name: 'Patch', detail: files?.map(f => f.path).join(', ') ?? '' });
      } else if (method === 'item/started' && item.type === 'commandExecution') {
        const action = item.commandActions?.[0];
        const name = action?.type === 'read' ? 'Read' : action?.type === 'search' ? 'Grep' : action?.type === 'listFiles' ? 'Glob' : 'Command';
        emit({ type: 'tool', name, detail: String(action?.path ?? item.command).slice(0, 2000) });
      } else if (method === 'item/completed' && item.type === 'fileChange') {
        if (pending && pending.item === item.id) {
          emit({ type: 'cancel', id: pending.id });
          pending = undefined;
        }
        const files = accepted.get(item.id);
        if (files && item.status === 'completed') {
          emit({ type: 'edited', paths: files.flatMap(f => f.moveTo ? [f.path, f.moveTo] : [f.path]) });
        }
        accepted.delete(item.id);
        changes.delete(item.id);
        if (item.status === 'failed') emit({ type: 'tool', name: 'Patch failed', detail: 'Check the working tree.' });
      }
    }
  }
  return {
    start() {
      if (started) return;
      started = true;
      call('init', 'initialize', { clientInfo: { name: 'agentvan', version: '1.0.0-rc.1' } });
    },
    receive,
    interrupt() {
      stopped = true;
      pending = undefined;
      if (turnId) call('interrupt', 'turn/interrupt', { threadId, turnId });
      else finish();
    },
  };
}

export function codexChat(bin: string): ChatProvider {
  return (chat, _resume, text, emit, images) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(AGENTVAN_|CODEX_(THREAD|SESSION|TOOL_CALL)_ID|OPENAI_API_KEY)/.test(key)) delete env[key];
    }
    const child = spawn(bin, [
      'app-server', '--stdio', '--disable', 'hooks', '--disable', 'plugins', '--disable', 'apps',
      '--disable', 'multi_agent', '-c', 'web_search="disabled"', '-c', 'model_provider="openai"',
    ], { cwd: chat.cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
    let closed = false;
    const lost = () => {
      if (!closed) emit({ type: 'end', error: 'Codex disconnected. Check your sign-in and review the project before continuing.' });
    };
    child.once('error', lost);
    child.once('close', lost);
    child.stdin.on('error', lost);
    const lines = createInterface({ input: child.stdout });
    const rpc = codexProtocol(chat, text, data => {
      if (!closed) child.stdin.write(JSON.stringify(data) + '\n');
    }, emit, images);
    lines.on('line', line => {
      if (closed) return;
      try { rpc.receive(JSON.parse(line)); }
      catch { emit({ type: 'end', error: 'Unreadable Codex event. Check your CLI version.' }); }
    });
    rpc.start();
    return {
      interrupt: rpc.interrupt,
      close() {
        closed = true;
        lines.close();
        child.stdin.end();
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, 2000).unref();
      },
    };
  };
}
