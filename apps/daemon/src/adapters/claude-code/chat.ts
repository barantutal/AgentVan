import { appliedChanges } from '../../chat/appliedEdit.ts';
import { toolSignature } from '../../loop-warning.ts';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { classifyLimitError, nativeChatCommand, type ChatFileChange, type ChatPermission, type ChatRequest, type ChatSummary, type ChatToolProfile, type HandoffTriggerKind } from '@agentvan/shared';
import { claudeCommands } from '../../chat/nativeCommands.ts';
import type { ChatImage } from '../../chat/attachments.ts';
import type { ChatEvent, ChatProvider } from '../../chat/service.ts';
import { chatQuestions } from '../../chat/questions.ts';
import { firstLine, formatSubagentActivity } from '../../chat/subagents.ts';
import { describeRequest } from './hooks.ts';

const core = ['Bash', 'WebFetch', 'WebSearch'];
const agents = ['Agent', 'Task']; // The CLI can report Agent as Task on the wire.
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_STDERR_BYTES = 8192;
type Context = Pick<ChatSummary, 'cwd' | 'claudeProfile' | 'permission'>;
type Send = (data: object) => void;

export type ClaudeTranscriptState = 'present' | 'empty' | 'missing';

export function claudeSessionTranscriptState(sessionId: string, projectsDir: string): ClaudeTranscriptState {
  if (!SESSION_ID_RE.test(sessionId)) return 'missing';
  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return 'missing';
  }
  let sawEmpty = false;
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const candidate = path.join(projectsDir, dir.name, `${sessionId}.jsonl`);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        if (stat.size > 0) return 'present';
        sawEmpty = true;
      }
    } catch {
      // ignore missing candidates
    }
  }
  return sawEmpty ? 'empty' : 'missing';
}

function profile(chat: Context): ChatToolProfile {
  return chat.permission === 'deny-edits' ? 'files' : chat.claudeProfile ?? 'files';
}

function claudePermissionMode(permission?: ChatPermission): string {
  if (permission === 'auto') return 'auto';
  if (permission === 'plan') return 'plan';
  return 'default';
}

export function chatToolArgs(chat: Context, enableCommand = false): string[] {
  const selected = profile(chat);
  const browser = selected === 'lean' || selected === 'full';
  const tools = ['Read', 'Glob', 'Grep', 'AskUserQuestion'];
  if (chat.permission !== 'deny-edits' && chat.permission !== 'plan') tools.push('Edit', 'Write');
  if (selected !== 'files') tools.push(...core);
  if (browser) tools.push('Agent', 'ToolSearch');
  // --tools controls visibility. Force a prompt even for normally allowed shell commands,
  // except in Auto mode where explicit ask rules would override Claude's background classifier.
  const ask = [...core, ...agents, 'mcp__claude-in-chrome', 'mcp__*'];
  return [
    '--restricted', ...(enableCommand ? [] : ['--disable-slash-commands']),
    ...(selected === 'full' ? [] : ['--safe-mode', '--strict-mcp-config']),
    browser ? '--chrome' : '--no-chrome',
    '--tools', tools.join(','),
    ...(selected === 'files' || chat.permission === 'auto' ? [] : ['--settings', JSON.stringify({ permissions: { ask } })]),
  ];
}

function canReview(selected: ChatToolProfile, tool: string) {
  if (selected === 'files') return false;
  if (core.includes(tool)) return true;
  if (selected === 'core') return false;
  if (agents.includes(tool)) return true;
  return /^mcp__.+__.+$/.test(tool) && (selected === 'full' || tool.startsWith('mcp__claude-in-chrome__'));
}

export function chatRequest(id: string, tool: string, raw: unknown, chat?: Context): ChatRequest | undefined {
  if (typeof tool !== 'string' || !raw || typeof raw !== 'object' || Array.isArray(raw) || JSON.stringify(raw).length > 150000) return;
  const input = raw as Record<string, unknown>;
  if (chat && canReview(profile(chat), tool)) {
    if (tool === 'Bash' && (typeof input.command !== 'string' || !input.command.trim())) return;
    return { id, tool: 'ClaudeTool', name: tool, cwd: chat.cwd, input };
  }
  if (tool === 'AskUserQuestion') {
    const questions = chatQuestions(input.questions, 'claude');
    return questions ? { id, tool, questions } : undefined;
  }
  if (typeof input.file_path !== 'string' || !input.file_path) return;
  if (tool === 'Write' && typeof input.content === 'string') return { id, tool, path: input.file_path, after: input.content };
  if (tool === 'Edit' && typeof input.old_string === 'string' && typeof input.new_string === 'string') {
    if (input.replace_all !== undefined && typeof input.replace_all !== 'boolean') return;
    return { id, tool, path: input.file_path, before: input.old_string, after: input.new_string, replaceAll: input.replace_all };
  }
}

export function claudeChatArgs(
  chat: Pick<ChatSummary, 'id' | 'sessionId' | 'cwd' | 'claudeProfile' | 'permission' | 'model' | 'effort' | 'source'>,
  resume: boolean,
  text = '',
  addDir?: string,
): string[] {
  const sessionId = chat.sessionId ?? chat.id;
  const fork = !resume && chat.source?.mode === 'fork' ? chat.source.id : undefined;
  return [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--permission-prompt-tool', 'stdio', '--permission-mode', claudePermissionMode(chat.permission),
    ...chatToolArgs(chat, !!nativeChatCommand('claude-code', text)),
    ...(addDir ? ['--add-dir', addDir] : []),
    ...(chat.model ? ['--model', chat.model] : []),
    ...(chat.effort ? ['--effort', chat.effort] : []),
    ...(fork ? ['--resume', fork, '--fork-session'] : []),
    resume ? '--resume' : '--session-id', sessionId,
  ];
}

interface TrackedSubagent {
  tokens: number;
  seenUsageIds: Set<string>;
}

function usageTokenSum(usage: any): number {
  if (!usage || typeof usage !== 'object') return 0;
  return (
    (typeof usage.input_tokens === 'number' ? usage.input_tokens : 0) +
    (typeof usage.output_tokens === 'number' ? usage.output_tokens : 0) +
    (typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : 0) +
    (typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : 0)
  );
}

export interface ClassifiedClaudeError {
  error: string;
  errorKind?: HandoffTriggerKind;
  sessionMissing?: boolean;
}

export function classifyClaudeError(
  raw: string,
  opts?: { sawUsageLimit?: boolean; subtype?: string; fallback?: string },
): ClassifiedClaudeError {
  const text = raw.trim();
  const kind = classifyLimitError(text) ?? (opts?.sawUsageLimit ? 'usage_limit' : undefined);
  if (kind === 'credits_depleted') {
    return {
      error: 'Your Claude account is out of extra usage or credits. Check your billing or continue with another agent.',
      errorKind: 'credits_depleted',
    };
  }
  if (kind === 'usage_limit') {
    return {
      error: 'You’ve reached your Claude Code usage limit. Wait for the limit to reset or continue with another agent.',
      errorKind: 'usage_limit',
    };
  }
  // sessionMissing can replay the prompt. A failed resume alone is ambiguous.
  if (/\b(?:no conversation found|session(?:\s+id)?\s+not found|could not find (?:conversation|session))\b/i.test(text)) {
    return {
      error: 'Claude could not find the local session to resume. Send again to continue in a fresh session or start a new chat.',
      sessionMissing: true,
    };
  }
  if (/prompt is too long|context (?:window|length|limit)|too many tokens|maximum context|exceeds? .*context/i.test(text)) {
    return { error: 'This conversation exceeded Claude’s context window. Run /compact or start a new chat.' };
  }
  if (/(?:auto mode|permission.?mode).*(?:not available|unavailable|disabled|requires|unsupported|not enabled|invalid|unknown)|invalid.*permission.?mode|not eligible for auto mode/i.test(text)) {
    return { error: 'The selected Claude permission mode is unavailable for this account or CLI version. Choose another mode or update Claude Code.' };
  }
  if (/not logged in|invalid api key|authentication_error|authentication failed|unauthorized|please run.*login|oauth.*expired|token.*expired|credential|sign.?in required|login required|\b401\b/i.test(text)) {
    return { error: 'Claude Code is not signed in or your session expired. Run `claude login` in a terminal, then try again.' };
  }
  if (/(?:model|deployment).*(?:not found|unavailable|invalid|does not exist|not supported|not available|access)|unknown model/i.test(text)) {
    return { error: 'The selected Claude model is unavailable for this account. Choose another model and try again.' };
  }
  if (/(?:--add-dir|--restricted).*(?:unknown|unrecognized|invalid|unsupported|cannot|conflict|incompatible)|(?:unknown|unrecognized|invalid|unsupported) option.*(?:--add-dir|--restricted)/i.test(text)) {
    return { error: 'This Claude Code CLI version does not support external file attachments in restricted mode. Update Claude Code and try again.' };
  }
  if (/unknown option|unrecognized option|invalid option/i.test(text)) {
    return { error: 'This Claude Code CLI version rejected a launch option. Update Claude Code and try again.' };
  }
  if (/overloaded|\b529\b|\b503\b|service unavailable|temporarily unavailable/i.test(text)) {
    return { error: 'Claude is temporarily overloaded. Wait a moment and try again.' };
  }
  if (/rate.?limit|\b429\b|too many requests/i.test(text)) {
    return { error: 'Claude reached a temporary rate limit. Wait a moment and try again.' };
  }
  if (/econnrefused|enotfound|etimedout|econnreset|network error|connection error|fetch failed|socket hang up|could not connect/i.test(text)) {
    return { error: 'Could not reach Claude’s servers. Check your network connection and try again.' };
  }
  if (opts?.subtype === 'error_max_turns') {
    return { error: 'Claude reached the turn limit for this request. Send a follow-up to continue.' };
  }
  if (opts?.subtype === 'error_max_budget_usd') {
    return { error: 'Claude reached the configured spend limit for this request.' };
  }
  return { error: opts?.fallback ?? 'Claude could not complete this turn. Review the conversation and try again.' };
}

function claudeResultFailure(msg: any, sawUsageLimit: boolean): ClassifiedClaudeError {
  const parts: string[] = [];
  if (typeof msg.result === 'string') parts.push(msg.result);
  if (typeof msg.error === 'string') parts.push(msg.error);
  if (typeof msg.error?.message === 'string') parts.push(msg.error.message);
  if (Array.isArray(msg.errors)) {
    for (const entry of msg.errors) {
      if (typeof entry === 'string') parts.push(entry);
      else if (typeof entry?.message === 'string') parts.push(entry.message);
    }
  }
  return classifyClaudeError(parts.join(' '), {
    sawUsageLimit,
    subtype: typeof msg.subtype === 'string' ? msg.subtype : undefined,
  });
}

export function claudeProtocol(
  chat: Pick<ChatSummary, 'id' | 'sessionId' | 'cwd' | 'claudeProfile' | 'permission'>,
  text: string,
  send: Send,
  emit: (event: ChatEvent) => void,
  images: ChatImage[] = [],
) {
  const sessionId = chat.sessionId ?? chat.id;
  const init = randomUUID();
  const stop = randomUUID();
  let started = false;
  let stopping = false;
  let acknowledged = false;
  let result = false;
  let ended = false;
  let streamed = false;
  let sawUsageLimit = false;
  const command = nativeChatCommand('claude-code', text);
  let hasOutput = false;
  const edits = new Map<string, { path: string; request?: Extract<ChatRequest, { path: string }>; changes?: ChatFileChange[]; invalid?: boolean }>();
  const pending = new Set<string>();
  const subagents = new Map<string, TrackedSubagent>();
  const taskToSubagent = new Map<string, string>();
  const childStreamed = new Set<string>();
  let ownsImage: ((file: string) => boolean) | undefined;

  const end = (error?: string, errorKind?: HandoffTriggerKind, sessionMissing?: boolean) => {
    if (ended) return;
    ended = true;
    emit({
      type: 'end',
      error,
      ...(errorKind ? { errorKind } : {}),
      ...(sessionMissing ? { sessionMissing: true } : {}),
    });
  };

  const ensureSubagent = (id: string): TrackedSubagent => {
    let entry = subagents.get(id);
    if (!entry) {
      entry = { tokens: 0, seenUsageIds: new Set() };
      subagents.set(id, entry);
    }
    return entry;
  };

  const resolveSubagentId = (toolUseId: unknown, taskId: unknown): string | undefined => {
    const toolId = typeof toolUseId === 'string' && toolUseId.trim() ? toolUseId.trim() : undefined;
    const tId = typeof taskId === 'string' && taskId.trim() ? taskId.trim() : undefined;
    if (toolId) {
      if (tId) taskToSubagent.set(tId, toolId);
      return toolId;
    }
    if (tId) return taskToSubagent.get(tId) ?? tId;
  };

  // Only the version-dependent wire format is dynamic. Project it to typed, bounded UI events.
  function receive(msg: any) {
    if (ended) return;
    if (msg.type === 'control_response') {
      const reply = msg.response;
      if (reply.subtype !== 'success') {
        const rawError = typeof reply.error === 'string' ? reply.error
          : typeof reply.error?.message === 'string' ? reply.error.message : '';
        const failure = classifyClaudeError(rawError, {
          sawUsageLimit,
          fallback: 'Claude rejected the control request. Check your CLI version and try again.',
        });
        return end(failure.error, failure.errorKind, failure.sessionMissing);
      }
      if (reply.request_id === init && !started && !stopping) {
        started = true;
        let prompt = text;
        if (command) {
          const name = command.kind === 'skill' ? 'skill:' + command.name : command.kind;
          const commands = claudeCommands(reply.response?.commands, profile(chat) === 'full');
          if (!commands.some(c => c.name === name)) return end('This command is unavailable in the selected Claude profile.');
          if (command.kind === 'skill') prompt = '/' + command.name + (command.args ? ' ' + command.args : '');
        }
        const content = images.length ? [
          ...images.map(({ mime, data }) => ({ type: 'image', source: { type: 'base64', media_type: mime, data } })),
          { type: 'text', text: prompt },
        ] : prompt;
        send({ type: 'user', session_id: sessionId, message: { role: 'user', content }, parent_tool_use_id: null });
      } else if (reply.request_id === stop && stopping) {
        acknowledged = true;
        if (result) end();
      }
    } else if (msg.type === 'result') {
      if (msg.session_id !== sessionId) return end('Claude returned a different session.');
      const tokens = usageTokenSum(msg.usage);
      if (!result && (tokens || typeof msg.total_cost_usd === 'number')) {
        emit({ type: 'usage', tokens: tokens || undefined, costUsd: msg.total_cost_usd });
      }
      result = true;
      if (stopping) {
        if (acknowledged) end();
      } else if (msg.is_error || msg.subtype !== 'success') {
        const failure = claudeResultFailure(msg, sawUsageLimit);
        end(failure.error, failure.errorKind, failure.sessionMissing);
      } else {
        if (command && !hasOutput && typeof msg.result === 'string' && msg.result) {
          emit({ type: 'text', text: msg.result.slice(0, 64000) });
          hasOutput = true;
        }
        if (command?.kind === 'goal' && msg.queued_turn_count > 0) { result = false; return; }
        if (command?.kind === 'compact' && !hasOutput) emit({ type: 'text', text: 'Context compacted.' });
        end();
      }
    } else if (stopping) return;
    else if (msg.type === 'rate_limit_event') {
      if (msg.rate_limit_info?.status === 'rejected') sawUsageLimit = true;
    } else if (msg.type === 'system') {
      const childId = typeof msg.task_id === 'string' && msg.task_id.trim() ? msg.task_id.trim() : undefined;
      if (msg.subtype === 'task_started') {
        const id = resolveSubagentId(msg.tool_use_id, msg.task_id);
        if (!id) return;
        const isNew = !subagents.has(id);
        ensureSubagent(id);
        const role = typeof msg.task_type === 'string' && msg.task_type.trim() ? msg.task_type.trim() : undefined;
        const description = firstLine(msg.description) ?? firstLine(msg.prompt);
        const prompt = typeof msg.prompt === 'string' && msg.prompt.trim() ? msg.prompt.trim() : undefined;
        emit({
          type: 'subagent',
          id,
          ...(childId ? { childId } : {}),
          ...(role ? { role } : {}),
          ...(description ? { description } : {}),
          activity: description ?? 'Starting…',
          status: 'running',
          ...(isNew && prompt ? { item: { kind: 'user', text: prompt } } : {}),
        });
      } else if (msg.subtype === 'task_progress') {
        const id = resolveSubagentId(msg.tool_use_id, msg.task_id);
        if (!id) return;
        const entry = ensureSubagent(id);
        const tokens = typeof msg.usage?.total_tokens === 'number' && Number.isFinite(msg.usage.total_tokens)
          ? msg.usage.total_tokens : undefined;
        if (tokens !== undefined && tokens > entry.tokens) entry.tokens = tokens;
        const activity = firstLine(msg.description) ??
          (typeof msg.last_tool_name === 'string' && msg.last_tool_name ? formatSubagentActivity(msg.last_tool_name, '') : undefined);
        emit({
          type: 'subagent',
          id,
          ...(childId ? { childId } : {}),
          status: 'running',
          ...(activity ? { activity } : {}),
          ...(tokens !== undefined ? { tokens } : {}),
        });
      } else if (msg.subtype === 'task_notification') {
        const id = resolveSubagentId(msg.tool_use_id, msg.task_id);
        if (!id) return;
        const entry = ensureSubagent(id);
        const tokens = typeof msg.usage?.total_tokens === 'number' && Number.isFinite(msg.usage.total_tokens)
          ? msg.usage.total_tokens : undefined;
        if (tokens !== undefined && tokens > entry.tokens) entry.tokens = tokens;
        const status = msg.status === 'failed' ? 'failed' : msg.status === 'stopped' ? 'stopped' : 'completed';
        const activity = firstLine(msg.summary);
        emit({
          type: 'subagent',
          id,
          ...(childId ? { childId } : {}),
          status,
          ...(activity ? { activity } : {}),
          ...(tokens !== undefined ? { tokens } : {}),
        });
      }
    } else if (msg.type === 'stream_event' && msg.event?.delta?.type === 'text_delta') {
      const parentId = typeof msg.parent_tool_use_id === 'string' && msg.parent_tool_use_id ? msg.parent_tool_use_id : undefined;
      if (parentId) {
        ensureSubagent(parentId);
        childStreamed.add(parentId);
        emit({
          type: 'subagent',
          id: parentId,
          status: 'running',
          item: { kind: 'assistant', text: String(msg.event.delta.text) },
        });
      } else {
        streamed = true;
        hasOutput = true;
        emit({ type: 'text', text: String(msg.event.delta.text) });
      }
    } else if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
      const parentId = typeof msg.parent_tool_use_id === 'string' && msg.parent_tool_use_id ? msg.parent_tool_use_id : undefined;
      if (parentId) {
        const entry = ensureSubagent(parentId);
        const model = typeof msg.message?.model === 'string' && msg.message.model && msg.message.model !== '<synthetic>'
          ? msg.message.model : undefined;
        const usageId = typeof msg.message?.id === 'string' && msg.message.id ? msg.message.id : undefined;
        const deltaTokens = usageTokenSum(msg.message?.usage);
        if (deltaTokens > 0 && (!usageId || !entry.seenUsageIds.has(usageId))) {
          if (usageId) entry.seenUsageIds.add(usageId);
          entry.tokens += deltaTokens;
        }
        const tokens = entry.tokens > 0 ? entry.tokens : undefined;
        let emitted = false;
        for (const block of msg.message.content) {
          if (block.type === 'text' && !childStreamed.has(parentId) && typeof block.text === 'string' && block.text) {
            emitted = true;
            emit({
              type: 'subagent',
              id: parentId,
              status: 'running',
              ...(model ? { model } : {}),
              ...(tokens !== undefined ? { tokens } : {}),
              item: { kind: 'assistant', text: block.text, separate: true },
            });
          } else if (block.type === 'tool_use' && block.name) {
            emitted = true;
            const detail = describeRequest(block.name, block.input) ?? '';
            emit({
              type: 'subagent',
              id: parentId,
              status: 'running',
              ...(model ? { model } : {}),
              ...(tokens !== undefined ? { tokens } : {}),
              activity: formatSubagentActivity(String(block.name), detail),
              item: { kind: 'tool', key: block.id, name: String(block.name), detail },
            });
          }
        }
        if (!emitted && (model || tokens !== undefined)) {
          emit({
            type: 'subagent',
            id: parentId,
            status: 'running',
            ...(model ? { model } : {}),
            ...(tokens !== undefined ? { tokens } : {}),
          });
        }
        childStreamed.delete(parentId);
        return;
      }

      for (const block of msg.message.content) {
        if (block.type === 'text' && !streamed) {
          hasOutput = true;
          emit({ type: 'text', text: String(block.text) });
        }
        if (block.type === 'tool_use' && block.name !== 'AskUserQuestion') {
          if ((block.name === 'Edit' || block.name === 'Write') && typeof block.id === 'string') {
            const request = chatRequest(block.id, block.name, block.input);
            if (request && 'path' in request) {
              edits.set(block.id, { path: request.path, request });
            } else {
              // Auto mode can execute edits/writes that exceed chatRequest's approval preview cap.
              // Track them so successful completion never silently omits them from review evidence.
              const raw = block.input && typeof block.input === 'object' && !Array.isArray(block.input)
                ? (block.input as Record<string, unknown>) : undefined;
              const filePath = typeof raw?.file_path === 'string' && raw.file_path ? raw.file_path : '';
              if (block.name === 'Write' && filePath && typeof raw?.content === 'string') {
                edits.set(block.id, { path: filePath, changes: [{ path: filePath, kind: 'add', diff: raw.content }] });
              } else if (block.name === 'Edit' && filePath && typeof raw?.old_string === 'string' && typeof raw?.new_string === 'string') {
                edits.set(block.id, {
                  path: filePath,
                  request: { id: block.id, tool: 'Edit', path: filePath, before: raw.old_string, after: raw.new_string },
                });
              } else {
                edits.set(block.id, { path: filePath, invalid: true });
              }
            }
          }
          if (agents.includes(block.name) && typeof block.id === 'string' && block.id) {
            const input = block.input && typeof block.input === 'object' ? (block.input as Record<string, unknown>) : undefined;
            const rawRole = input?.subagent_type ?? input?.type;
            const role = typeof rawRole === 'string' && rawRole.trim() ? rawRole.trim() : 'general-purpose';
            const description = firstLine(input?.description) ?? firstLine(input?.prompt);
            const prompt = typeof input?.prompt === 'string' && input.prompt.trim() ? input.prompt.trim() : undefined;
            const model = typeof input?.model === 'string' && input.model.trim() ? input.model.trim() : undefined;
            ensureSubagent(block.id);
            emit({
              type: 'tool',
              key: block.id,
              name: String(block.name),
              detail: description ?? describeRequest(block.name, block.input) ?? '',
              subagentId: block.id,
            });
            emit({
              type: 'subagent',
              id: block.id,
              role,
              ...(description ? { description } : {}),
              activity: description ?? 'Starting…',
              status: 'running',
              ...(model ? { model } : {}),
              ...(prompt ? { item: { kind: 'user', text: prompt } } : {}),
            });
          } else {
            emit({ type: 'tool', key: block.id, name: String(block.name), detail: describeRequest(block.name, block.input) ?? '',
              ...toolSignature(block.name, block.input) });
          }
        }
      }
      streamed = false;
    } else if (msg.type === 'user' && Array.isArray(msg.message?.content)) {
      const parentId = typeof msg.parent_tool_use_id === 'string' && msg.parent_tool_use_id ? msg.parent_tool_use_id : undefined;
      if (parentId) {
        ensureSubagent(parentId);
        for (const block of msg.message.content) {
          if (block.type !== 'tool_result') continue;
          emit({
            type: 'subagent',
            id: parentId,
            item: { kind: 'result', key: block.tool_use_id, status: block.is_error ? 'Failed' : 'Completed' },
          });
        }
        return;
      }

      const toolResultMeta = msg.tool_use_result && typeof msg.tool_use_result === 'object'
        ? (msg.tool_use_result as Record<string, unknown>)
        : undefined;
      for (const block of msg.message.content) {
        if (block.type !== 'tool_result') continue;
        emit({ type: 'result', key: block.tool_use_id, status: block.is_error ? 'Failed' : 'Completed' });
        if (typeof block.tool_use_id === 'string' && subagents.has(block.tool_use_id)) {
          const agentId = typeof toolResultMeta?.agentId === 'string' && toolResultMeta.agentId.trim()
            ? toolResultMeta.agentId.trim() : undefined;
          if (agentId) taskToSubagent.set(agentId, block.tool_use_id);
          const totalTokens = typeof toolResultMeta?.totalTokens === 'number' && Number.isFinite(toolResultMeta.totalTokens)
            ? toolResultMeta.totalTokens : undefined;
          const isAsync = toolResultMeta?.isAsync === true || toolResultMeta?.status === 'async_launched';
          emit({
            type: 'subagent',
            id: block.tool_use_id,
            ...(agentId ? { childId: agentId } : {}),
            status: isAsync ? 'running' : (block.is_error ? 'failed' : 'completed'),
            ...(totalTokens !== undefined ? { tokens: totalTokens } : {}),
          });
        }
        const edit = edits.get(block.tool_use_id);
        edits.delete(block.tool_use_id);
        if (edit && !block.is_error) {
          if (edit.invalid) {
            emit({ type: 'edited', paths: edit.path ? [edit.path] : [], itemId: block.tool_use_id, invalidEvidence: true });
          } else {
            emit({
              type: 'edited',
              paths: [edit.path],
              itemId: block.tool_use_id,
              changes: edit.changes ?? (edit.request ? appliedChanges(edit.request) : undefined),
            });
          }
        }
      }
    } else if (msg.type === 'control_cancel_request' && pending.delete(msg.request_id)) {
      emit({ type: 'cancel', id: msg.request_id });
    } else if (msg.type === 'control_request') {
      const { subtype, tool_name: tool, input } = msg.request;
      const id = msg.request_id;
      if (subtype !== 'can_use_tool' || typeof id !== 'string' || pending.has(id)) return end('Unsupported permission request.');
      const respond = (response: object) => send({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
      const deny = (automatic?: boolean) => {
        edits.delete(msg.request.tool_use_id);
        respond({ behavior: 'deny', message: automatic
          ? 'AgentVan blocked or expired this request. Do not retry this action.'
          : 'Request declined. Do not retry this action.' });
      };
      if (tool === 'Read' && typeof input?.file_path === 'string' && ownsImage?.(input.file_path)) {
        return respond({ behavior: 'allow', updatedInput: { file_path: input.file_path } });
      }
      if (tool === 'ExitPlanMode' && chat.permission === 'plan') {
        emit({ type: 'tool', name: 'ExitPlanMode', detail: 'Plan ready for review' });
        return respond({
          behavior: 'deny',
          message: 'Plan mode stays active for this turn in AgentVan. Present the complete plan in your response so the user can review it and switch modes before implementing.',
        });
      }
      const request = chatRequest(id, tool, input, chat);
      if (!request) {
        emit({ type: 'tool', name: 'Unsupported', detail: 'AgentVan blocked an unsupported or oversized request.' });
        return deny(true);
      }
      pending.add(id);
      emit({ type: 'request', request, answer(allow, choice, automatic, owns) {
        if (stopping || !pending.delete(id)) return;
        if (!allow) return deny(automatic);
        if ('path' in request && typeof msg.request.tool_use_id === 'string') {
          edits.set(msg.request.tool_use_id, { path: request.path, request });
        }
        if (request.tool === 'AskUserQuestion') ownsImage = owns;
        const updatedInput = request.tool === 'AskUserQuestion'
          ? { ...input, answers: Object.fromEntries(request.questions.map((q, i) => [q.question, choice![i]!.join(', ')])) }
          : input;
        respond({ behavior: 'allow', updatedInput });
      } });
    }
  }

  return {
    start() {
      send({ type: 'control_request', request_id: init, request: { subtype: 'initialize' } });
    },
    receive,
    interrupt() {
      stopping = true;
      if (!started) return end();
      send({ type: 'control_request', request_id: stop, request: { subtype: 'interrupt' } });
    },
    hasResult() {
      return result;
    },
  };
}

// Each turn owns its stdin and permission callbacks. Resume the same native transcript
// for follow-ups so idle chats need no agent process.
export function claudeChat(bin: string): ChatProvider {
  return (chat, resume, text, emit, images, options) => {
    const addDir = options?.addDir;
    if (addDir !== undefined && (!path.isAbsolute(addDir) || addDir.startsWith('-'))) {
      throw new Error('Invalid attachment directory.');
    }
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(AGENTVAN_|CLAUDECODE$|CLAUDE_CODE_SESSION_ID|ANTHROPIC_)/.test(key)) delete env[key];
    }
    env.AGENTVAN_MANAGED = '1';
    if (options?.outputDir) env.AGENTVAN_TURN_OUTPUT_DIR = options.outputDir;
    const child = spawn(bin, claudeChatArgs(chat, resume, text, addDir), { env, cwd: chat.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let closed = false;
    let settled = false;
    let stderrText = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderrText.length >= MAX_STDERR_BYTES) return;
      stderrText += chunk.slice(0, MAX_STDERR_BYTES - stderrText.length);
    });
    const send = (data: object) => {
      if (!closed) child.stdin.write(JSON.stringify(data) + '\n');
    };
    const end = (error?: string, errorKind?: HandoffTriggerKind, sessionMissing?: boolean) => {
      if (closed || settled) return;
      settled = true;
      emit({
        type: 'end',
        error,
        ...(errorKind ? { errorKind } : {}),
        ...(sessionMissing ? { sessionMissing: true } : {}),
      });
    };
    child.on('error', err => {
      const code = (err as NodeJS.ErrnoException)?.code;
      end(code === 'ENOENT'
        ? 'Could not start Claude Code. Check that `claude` is installed and available.'
        : 'Could not communicate with Claude Code. Check your installation and try again.');
    });
    child.stdin.on('error', err => {
      const code = (err as NodeJS.ErrnoException)?.code;
      // Wait for stderr/close when the child exits before reading initialize.
      if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') return;
      end('Claude Code disconnected before finishing the turn. Review the project before continuing.');
    });
    child.once('close', () => {
      if (closed || settled) return;
      if (stderrText.trim()) {
        const failure = classifyClaudeError(stderrText, {
          fallback: 'Claude Code exited unexpectedly before finishing the turn. Review the project and try again.',
        });
        end(failure.error, failure.errorKind, failure.sessionMissing);
        return;
      }
      end('Claude Code disconnected before finishing the turn. Review the project before continuing.');
    });
    const stream = createInterface({ input: child.stdout });
    const rpc = claudeProtocol(chat, text, send, event => {
      if (closed || settled) return;
      if (event.type === 'end') settled = true;
      emit(event);
    }, images);
    stream.on('line', line => {
      if (closed || settled) return;
      try { rpc.receive(JSON.parse(line)); }
      catch { end('Claude sent an unreadable event. Check your CLI version.'); }
    });
    rpc.start();
    return {
      closed: new Promise<void>(resolve => child.once('close', () => resolve())),
      interrupt: rpc.interrupt,
      close() {
        closed = true;
        stream.close();
        child.stdin.end();
        if (!rpc.hasResult()) child.kill('SIGKILL');
        else setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, 3000).unref();
      },
    };
  };
}
