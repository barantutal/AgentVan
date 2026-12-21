import type { ChatImage } from '../../chat/attachments.ts';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { ChatSummary } from '@agentvan/shared';
import type { ChatEvent, ChatProvider } from '../../chat/service.ts';

// ACP uses JSON-RPC over stdio. Never advertise client filesystem, terminal or authentication services.
export function antigravityProtocol(chat: ChatSummary, text: string, send: (data: object) => void,
  emit: (event: ChatEvent) => void, images: ChatImage[] = []) {
  let sessionId = chat.sessionId;
  let stage: 'init' | 'session' | 'model' | 'prompt' = 'init';
  let stopped = false;
  let ended = false;
  let pending: { id: string; tool: string; rpc: string | number } | undefined;
  const accepted = new Map<string, string>();
  const write = (data: object) => send({ jsonrpc: '2.0', ...data });
  const call = (method: string, params: object) => write({ id: stage, method, params });
  const finish = (error?: string) => {
    if (ended) return;
    ended = true;
    emit({ type: 'end', error });
  };
  const prompt = () => {
    stage = 'prompt';
    const pictures = images.map(({ mime, data }) => ({ type: 'image', mimeType: mime, data }));
    call('session/prompt', { sessionId, prompt: [{ type: 'text', text }, ...pictures] });
  };

  function permission(id: number | string, p: any) {
    const cancel = () => write({ id, result: { outcome: { outcome: 'cancelled' } } });
    if (stopped || pending || stage !== 'prompt' || p?.sessionId !== sessionId) return cancel();
    const t = p.toolCall;
    const input = t?.rawInput;
    const diff = t?.content?.[0];
    const option = (kind: string) => p.options?.find((o: any) => o.kind === kind)?.optionId;
    const yes = option('allow_once');
    const no = option('reject_once');
    // Only the verified one-file edit shape is eligible. Reject command grants and permanent rules.
    if (typeof t?.toolCallId !== 'string' || !t.toolCallId || t.name !== 'edit_file' || t.kind !== 'edit' ||
      t.status !== 'pending' || typeof yes !== 'string' || typeof no !== 'string' || yes === no ||
      t.content?.length !== 1 || diff.type !== 'diff' || typeof input?.Path !== 'string' || !input.Path ||
      typeof input.Target !== 'string' || !input.Target || typeof input.Replacement !== 'string' ||
      Object.keys(input).some(k => !['Path', 'Target', 'Replacement'].includes(k)) ||
      diff.path !== input.Path || diff.oldText !== input.Target || diff.newText !== input.Replacement ||
      (t.args && JSON.stringify(t.args) !== JSON.stringify(input)) || JSON.stringify(input).length > 150000) {
      cancel();
      emit({ type: 'tool', name: 'Denied', detail: 'Unsupported Antigravity request. Use a terminal session for this action.' });
      return;
    }
    const request = { id: randomUUID(), tool: 'Edit' as const, path: input.Path as string,
      before: input.Target as string, after: input.Replacement as string };
    pending = { id: request.id, tool: t.toolCallId, rpc: id };
    emit({ type: 'request', request, answer(allow) {
      if (stopped || ended || pending?.id !== request.id) return;
      if (allow) accepted.set(pending.tool, request.path);
      pending = undefined;
      write({ id, result: { outcome: { outcome: 'selected', optionId: allow ? yes : no } } });
    } });
  }

  function receive({ id, method, params, result, error }: any) {
    if (ended) return;
    if (method && id != null) {
      if (method === 'session/request_permission') return permission(id, params);
      return write({ id, error: { code: -32601, message: 'Unsupported client capability' } });
    }
    if (method) {
      // session/load replays history. Only append new output after session/prompt.
      if (stopped || stage !== 'prompt' || method !== 'session/update' || params?.sessionId !== sessionId) return;
      const u = params.update;
      if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') {
        emit({ type: 'text', text: u.content.text });
      } else if (u.sessionUpdate === 'tool_call') {
        emit({ type: 'tool', name: String(u.name ?? u.kind ?? 'Tool'), detail: String(u.title ?? '').slice(0, 1000) });
      } else if (u.sessionUpdate === 'tool_call_update') {
        if (pending && u.toolCallId === pending.tool && (u.content || u.args || u.rawInput)) {
          return finish('The edit changed during review. No approval was sent.');
        }
        if (pending && u.toolCallId === pending.tool && u.status !== 'pending') {
          emit({ type: 'cancel', id: pending.id });
          pending = undefined;
        }
        const file = accepted.get(u.toolCallId);
        if (file && (u.status === 'completed' || u.status === 'failed')) {
          accepted.delete(u.toolCallId);
          if (u.status === 'completed') emit({ type: 'edited', paths: [file] });
        }
      }
      return;
    }
    if (id !== stage) return;
    if (error) return finish('Antigravity request failed. Check sign-in, model availability and quota in the CLI.');
    if (stage === 'init') {
      if (result?.protocolVersion !== 1 || !result.agentCapabilities?.loadSession)
        return finish('This Antigravity version lacks ACP session support. Use the terminal.');
      if (images.length && result.agentCapabilities.promptCapabilities?.image !== true) {
        return finish('This Antigravity installation does not accept images. Send text or choose another agent.');
      }
      stage = 'session';
      call(sessionId ? 'session/load' : 'session/new', { cwd: chat.cwd, mcpServers: [], sessionId });
    } else if (stage === 'session') {
      if (typeof result?.sessionId !== 'string' || (sessionId && result.sessionId !== sessionId) ||
        result.modes?.currentModeId !== 'default') return finish('Antigravity returned an unexpected session or mode.');
      sessionId = result.sessionId;
      emit({ type: 'session', id: result.sessionId });
      if (chat.model) {
        if (!result.models?.availableModels?.some((m: any) => m.modelId === chat.model))
          return finish('This Antigravity model is unavailable. Start a chat with another model.');
        stage = 'model';
        call('session/set_model', { sessionId, modelId: chat.model });
      } else prompt();
    } else if (stage === 'model') prompt();
    else if (result?.stopReason === 'end_turn' || (stopped && result?.stopReason === 'cancelled')) finish();
    else finish('Antigravity did not complete the turn. Check the project before continuing.');
  }

  return {
    receive,
    start() {
      call('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'AgentVan', version: '1.0.0-rc.1' } });
    },
    interrupt() {
      stopped = true;
      if (stage !== 'prompt') return finish();
      if (pending) write({ id: pending.rpc, result: { outcome: { outcome: 'cancelled' } } });
      pending = undefined;
      write({ method: 'session/cancel', params: { sessionId } });
    },
  };
}

export function antigravityChat(bin: string): ChatProvider {
  return (chat, _resume, text, emit, images) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(AGENTVAN_|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENAI_USE_|GOOGLE_APPLICATION_CREDENTIALS)/.test(key)) delete env[key];
    }
    const child = spawn(bin, ['acp', '--include-default-customizations=false', '--sandbox'],
      { cwd: chat.cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
    let closed = false;
    const lost = () => {
      if (!closed) emit({ type: 'end', error: 'Antigravity disconnected. Check the CLI version and sign-in.' });
    };
    child.once('error', lost);
    child.once('close', lost);
    child.stdin.on('error', lost);
    const lines = createInterface({ input: child.stdout });
    const rpc = antigravityProtocol(chat, text, data => {
      if (!closed) child.stdin.write(JSON.stringify(data) + '\n');
    }, emit, images);
    lines.on('line', line => {
      if (closed) return;
      try { rpc.receive(JSON.parse(line)); } catch { lost(); }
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
