import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { ChatRequest, ChatSummary, ChatToolProfile } from '@agentvan/shared';
import type { ChatProvider } from '../../chat/service.ts';
import { chatQuestions } from '../../chat/questions.ts';
import { describeRequest } from './hooks.ts';

const core = ['Bash', 'WebFetch', 'WebSearch'];
const agents = ['Agent', 'Task']; // The CLI can report Agent as Task on the wire.
type Context = Pick<ChatSummary, 'cwd' | 'claudeProfile' | 'permission'>;

function profile(chat: Context): ChatToolProfile {
  return chat.permission === 'deny-edits' ? 'files' : chat.claudeProfile ?? 'files';
}

export function chatToolArgs(chat: Context): string[] {
  const selected = profile(chat);
  const browser = selected === 'lean' || selected === 'full';
  const tools = ['Read', 'Glob', 'Grep', 'AskUserQuestion'];
  if (chat.permission !== 'deny-edits') tools.push('Edit', 'Write');
  if (selected !== 'files') tools.push(...core);
  if (browser) tools.push('Agent', 'ToolSearch');
  // --tools controls visibility. Force a prompt even for normally allowed shell commands.
  const ask = [...core, ...agents, 'mcp__claude-in-chrome', 'mcp__*'];
  return [
    '--restricted', '--disable-slash-commands',
    ...(selected === 'full' ? [] : ['--safe-mode', '--strict-mcp-config']),
    browser ? '--chrome' : '--no-chrome',
    '--tools', tools.join(','),
    ...(selected === 'files' ? [] : ['--settings', JSON.stringify({ permissions: { ask } })]),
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
  chat: Pick<ChatSummary, 'id' | 'cwd' | 'claudeProfile' | 'permission' | 'model' | 'effort' | 'source'>,
  resume: boolean,
): string[] {
  const fork = !resume && chat.source?.mode === 'fork' ? chat.source.id : undefined;
  return [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--permission-prompt-tool', 'stdio', '--permission-mode', 'default',
    ...chatToolArgs(chat),
    ...(chat.model ? ['--model', chat.model] : []),
    ...(chat.effort ? ['--effort', chat.effort] : []),
    ...(fork ? ['--resume', fork, '--fork-session'] : []),
    resume ? '--resume' : '--session-id', chat.id,
  ];
}

// Each turn owns its stdin and permission callbacks. Resume the same native transcript
// for follow-ups so idle chats need no agent process.
export function claudeChat(bin: string): ChatProvider {
  return (chat, resume, text, emit, images) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(AGENTVAN_|CLAUDECODE$|CLAUDE_CODE_SESSION_ID|ANTHROPIC_)/.test(key)) delete env[key];
    }
    const child = spawn(bin, claudeChatArgs(chat, resume), { env, cwd: chat.cwd, stdio: ['pipe', 'pipe', 'ignore'] });
    const init = randomUUID();
    const stop = randomUUID();
    let closed = false;
    let started = false;
    let stopping = false;
    let acknowledged = false;
    let result = false;
    let streamed = false;
    const edits = new Map<string, string>();
    const pending = new Set<string>();
    let ownsImage: ((file: string) => boolean) | undefined;
    const send = (data: object) => {
      if (!closed) child.stdin.write(JSON.stringify(data) + '\n');
    };
    const end = (error?: string) => {
      if (!closed) emit({ type: 'end', error });
    };
    const disconnected = () => end('Claude Code disconnected. Check the project and sign-in, then continue or start a new chat.');
    child.on('error', disconnected);
    child.stdin.on('error', disconnected);
    child.once('close', disconnected);
    const stream = createInterface({ input: child.stdout });
    // Only the version-dependent wire format is dynamic. Project it to typed, bounded UI events.
    function receive(msg: any) {
      if (msg.type === 'control_response') {
        const reply = msg.response;
        if (reply.subtype !== 'success') return end('Claude rejected the control request. Check your CLI version and login.');
        if (reply.request_id === init && !started && !stopping) {
          started = true;
          const content = images.length ? [
            ...images.map(({ mime, data }) => ({ type: 'image', source: { type: 'base64', media_type: mime, data } })),
            { type: 'text', text },
          ] : text;
          send({ type: 'user', session_id: chat.id, message: { role: 'user', content }, parent_tool_use_id: null });
        } else if (reply.request_id === stop && stopping) {
          acknowledged = true;
          if (result) end();
        }
      } else if (msg.type === 'result') {
        if (msg.session_id !== chat.id) return end('Claude returned a different session.');
        result = true;
        if (stopping) {
          if (acknowledged) end();
        } else if (msg.is_error || msg.subtype !== 'success') {
          end('Claude could not complete this turn. Check sign-in, model access and session availability.');
        } else end();
      } else if (stopping) return;
      else if (msg.type === 'stream_event' && msg.event.delta?.type === 'text_delta') {
        streamed = true;
        emit({ type: 'text', text: String(msg.event.delta.text) });
      } else if (msg.type === 'assistant') {
        for (const block of msg.message.content) {
          if (block.type === 'text' && !streamed) emit({ type: 'text', text: String(block.text) });
          if (block.type === 'tool_use' && block.name !== 'AskUserQuestion') {
            emit({ type: 'tool', key: block.id, name: String(block.name), detail: describeRequest(block.name, block.input) ?? '' });
          }
        }
        streamed = false;
      } else if (msg.type === 'user' && Array.isArray(msg.message?.content)) {
        for (const block of msg.message.content) {
          if (block.type !== 'tool_result') continue;
          emit({ type: 'result', key: block.tool_use_id, status: block.is_error ? 'Failed' : 'Completed' });
          const file = edits.get(block.tool_use_id);
          edits.delete(block.tool_use_id);
          if (file && !block.is_error) emit({ type: 'edited', paths: [file] });
        }
      } else if (msg.type === 'control_cancel_request' && pending.delete(msg.request_id)) {
        emit({ type: 'cancel', id: msg.request_id });
      } else if (msg.type === 'control_request') {
        const { subtype, tool_name: tool, input } = msg.request;
        const id = msg.request_id;
        if (subtype !== 'can_use_tool' || typeof id !== 'string' || pending.has(id)) return end('Unsupported permission request.');
        const respond = (response: object) => send({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
        const deny = (automatic?: boolean) => respond({ behavior: 'deny', message: automatic
          ? 'AgentVan blocked or expired this request. Do not retry this action.'
          : 'Request declined. Do not retry this action.' });
        if (tool === 'Read' && typeof input?.file_path === 'string' && ownsImage?.(input.file_path)) {
          return respond({ behavior: 'allow', updatedInput: { file_path: input.file_path } });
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
            edits.set(msg.request.tool_use_id, request.path);
          }
          if (request.tool === 'AskUserQuestion') ownsImage = owns;
          const updatedInput = request.tool === 'AskUserQuestion'
            ? { ...input, answers: Object.fromEntries(request.questions.map((q, i) => [q.question, choice![i]!.join(', ')])) }
            : input;
          respond({ behavior: 'allow', updatedInput });
        } });
      }
    }
    stream.on('line', line => {
      if (closed) return;
      try { receive(JSON.parse(line)); }
      catch { end('Claude sent an unreadable event. Check your CLI version.'); }
    });
    send({ type: 'control_request', request_id: init, request: { subtype: 'initialize' } });
    return {
      interrupt() {
        stopping = true;
        if (!started) return end();
        send({ type: 'control_request', request_id: stop, request: { subtype: 'interrupt' } });
      },
      close() {
        closed = true;
        stream.close();
        child.stdin.end();
        if (!result) child.kill('SIGKILL');
        else setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, 3000).unref();
      },
    };
  };
}
