import type { ChatSubagentStatus } from '@agentvan/shared';
import type { ChatEvent } from '../../chat/service.ts';
import { firstLine, formatSubagentActivity } from '../../chat/subagents.ts';

interface Child {
  status: ChatSubagentStatus;
  active?: boolean;
  turnId?: string;
  messageId?: string;
  lastAnswer?: string;
}

function statusOf(status: unknown): ChatSubagentStatus | undefined {
  switch (status) {
    case 'pendingInit': case 'running': case 'started': return 'running';
    case 'completed': return 'completed';
    case 'interrupted': case 'shutdown': return 'stopped';
    case 'failed': case 'errored': case 'notFound': return 'failed';
  }
}

export function commandTool(item: any) {
  const action = item.commandActions?.[0];
  const name = action?.type === 'read' ? 'Read' : action?.type === 'search' ? 'Grep' : action?.type === 'listFiles' ? 'Glob' : 'Command';
  return { name, detail: String(action?.path ?? action?.query ?? item.command ?? '').slice(0, 2000) };
}

// One tracker per App Server connection. Only the confirmed parent can introduce a child.
export function codexSubagents(parentId: string, emit: (event: ChatEvent) => void) {
  const children = new Map<string, Child>();
  const calls = new Set<string>();

  function track(id: unknown, status?: ChatSubagentStatus, model?: unknown, role?: unknown) {
    if (typeof id !== 'string' || id === parentId || !/^[\w-]{1,128}$/.test(id)) return;
    let child = children.get(id);
    if (!child) {
      child = { status: status ?? 'running' };
      children.set(id, child);
    }
    if (status) {
      if (status === 'running' && child.status !== 'running') {
        child.messageId = undefined;
        child.lastAnswer = undefined;
      }
      child.status = status;
    }
    emit({ type: 'subagent', id, status: child.status, role: firstLine(role, 80), model: firstLine(model, 100) });
    return child;
  }

  function parentItem(item: any, done: boolean) {
    if (typeof item.id !== 'string' || !item.id) return;
    const targets: string[] = [];
    if (item.type === 'subAgentActivity') {
      // v2 activities can arrive as completed-only items, even for a start.
      const role = typeof item.agentPath === 'string' ? item.agentPath.split('/').at(-1) : undefined;
      const id = item.agentThreadId;
      const known = children.get(id);
      // A generic completion can follow a more specific child failure or interruption.
      const status = item.kind === 'completed' && known && known.status !== 'running' ? known.status : statusOf(item.kind);
      if ((status || item.kind === 'interacted') && track(id, status, item.model, role)) targets.push(id);
    } else {
      if (item.senderThreadId != null && item.senderThreadId !== parentId) return;
      const spawn = item.tool === 'spawnAgent';
      for (const id of Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []) {
        // Wait and send targets may be arbitrary IDs supplied by the model.
        if (typeof id !== 'string' || (!children.has(id) && (!spawn || item.status === 'failed' || item.status === 'interrupted'))) continue;
        const state = item.agentsStates?.[id];
        let status = statusOf(state?.status);
        if (done && item.status === 'completed') {
          if (item.tool === 'closeAgent' || item.tool === 'interruptAgent') status ??= 'stopped';
          if (item.tool === 'resumeAgent' || item.tool === 'followupTask') status ??= 'running';
        }
        const child = track(id, status, spawn ? item.model : undefined);
        if (!child) continue;
        targets.push(id);
        if (status === 'completed' && typeof state?.message === 'string' && state.message && child.lastAnswer !== state.message) {
          child.lastAnswer = state.message;
          emit({ type: 'subagent', id, item: { kind: 'assistant', text: state.message, separate: true } });
        }
      }
    }
    const subagentId = targets.length === 1 ? targets[0] : undefined;
    if (!calls.has(item.id)) {
      calls.add(item.id);
      emit({ type: 'tool', key: item.id, name: 'Agent', detail: firstLine(item.tool ?? item.kind, 2000) ?? '',
        ...(subagentId && { subagentId }) });
    }
    if (done) {
      const status = item.status === 'failed' ? 'Failed' : (item.status ?? item.kind) === 'interrupted' ? 'Stopped' : 'Completed';
      emit({ type: 'result', key: item.id, status, ...(subagentId && { subagentId }) });
    }
  }

  function notification(method: string, p: any) {
    if (method === 'thread/started') {
      const t = p?.thread;
      const spawn = t?.source?.subAgent?.thread_spawn;
      if ((t?.parentThreadId ?? spawn?.parent_thread_id) === parentId) {
        track(t.id, undefined, t.model, t.agentNickname ?? t.agentRole ?? spawn?.agent_role);
      }
      return;
    }
    const id = p?.threadId;
    const child = children.get(id);
    if (!child) return;
    if (method === 'thread/status/changed') {
      if (p.status?.type === 'systemError') track(id, 'failed');
      if (p.status?.type === 'active') track(id, 'running');
      if (p.status?.type === 'idle' && child.active && child.status === 'running') track(id, 'completed');
      child.active = p.status?.type === 'active';
      return;
    }
    if (method === 'turn/started') {
      child.turnId = p.turn?.id;
      child.messageId = undefined;
      track(id, 'running');
      return;
    }
    if (method === 'turn/completed') {
      if (!child.turnId || child.turnId === p.turn?.id) track(id, statusOf(p.turn?.status));
      return;
    }
    if (child.turnId && p.turnId !== child.turnId) return;
    if (method === 'thread/tokenUsage/updated') {
      const tokens = p.tokenUsage?.total?.totalTokens;
      if (Number.isSafeInteger(tokens) && tokens > 0) emit({ type: 'subagent', id, tokens });
      return;
    }
    const item = p.item;
    if (method === 'item/agentMessage/delta' || (method === 'item/completed' && item?.type === 'agentMessage')) {
      const complete = method === 'item/completed';
      const key = complete ? item.id : p.itemId;
      const text = complete ? item.text : p.delta;
      if (!key || typeof text !== 'string' || !text) return;
      const separate = child.messageId !== key;
      if (complete) child.lastAnswer = text;
      if (!complete || separate) emit({ type: 'subagent', id, activity: 'Writing response',
        item: { kind: 'assistant', text, separate } });
      child.messageId = key;
      return;
    }
    if (!item?.id || !['commandExecution', 'webSearch', 'mcpToolCall', 'fileChange'].includes(item.type)) return;
    if (method === 'item/started') {
      const tool = item.type === 'commandExecution' ? commandTool(item)
        : item.type === 'webSearch' ? { name: 'WebSearch', detail: firstLine(item.query) ?? '' }
        : item.type === 'fileChange' ? { name: 'Patch', detail: firstLine(item.changes?.[0]?.path) ?? '' }
        : { name: 'MCP', detail: firstLine(item.tool) ?? '' };
      emit({ type: 'subagent', id, activity: formatSubagentActivity(tool.name, tool.detail),
        item: { kind: 'tool', key: item.id, ...tool } });
    } else if (method === 'item/completed') {
      const status = item.status === 'failed' || item.exitCode > 0 ? 'Failed' : item.status === 'declined' ? 'Blocked'
        : item.status === 'interrupted' ? 'Stopped' : 'Completed';
      emit({ type: 'subagent', id, item: { kind: 'result', key: item.id, status } });
    }
  }

  return { parentItem, notification };
}
