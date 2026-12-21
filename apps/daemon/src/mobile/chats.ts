import { randomUUID } from 'node:crypto';
import { filesInProject } from '../chat/paths.ts';
import { PassThrough } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { taskPrompt, type TaskDeps } from './tasks.ts';
import { MODEL_CHOICES, type ChatRequest, type ChatSummary, type ChatTurn, type PhoneChat,
  type ChatAnswer, type PhoneChatRequest, type PhoneChatOptions, type PhoneChatPage } from '@agentvan/shared';
import { ChatError, type ChatService } from '../chat/service.ts';
import { promptText } from './continue.ts';
import { available, projectNames, type Devices } from './devices.ts';

type Device = NonNullable<ReturnType<Devices['identify']>>;

// A phone can only review whole requests inside the pinned folder. Send no partial patch.
function inProject(cwd: string, request: ChatRequest): request is PhoneChatRequest {
  if (request.tool === 'Command' || request.tool === 'Permissions' || request.tool === 'ClaudeTool' || request.tool === 'CodexTool') return false;
  if (JSON.stringify(request).length > 32000) return false;
  if (request.tool === 'AskUserQuestion') return true;
  return filesInProject(cwd, request);
}

// Keep tool details on desktop. A phone sees answer history only for its own current grant.
const toolNames = new Set(['Read', 'Grep', 'Glob', 'Command', 'Bash', 'Edit', 'Write', 'Patch', 'Patch failed', 'Denied']);
function messagesFor(turn: ChatTurn, grant: string): PhoneChatPage['messages'] {
  const messages: PhoneChatPage['messages'] = [];
  const activity: string[] = [];
  for (const item of turn.items) {
    if (item.kind === 'tool') activity.push(toolNames.has(item.name) ? item.name : 'Tool');
    else if (item.kind === 'marker') {
      if (item.responses) {
        activity.push('Question resolved');
        if (item.phoneGrant === grant) {
          for (const response of item.responses) {
            const answer = [response.answer ?? item.label, ...(response.attachments ?? []).map(f => '📎 ' + f.name)]
              .filter(Boolean).join('\n');
            messages.push({ kind: 'assistant', text: response.question.slice(0, 4000), truncated: response.question.length > 4000 },
              { kind: 'user', text: answer.slice(0, 4000), truncated: answer.length > 4000 });
          }
        }
      } else if (/^(Edit|Write|Patch) · (Allowed once|Denied|Denied by user|Blocked by permissions)$/.test(item.label))
        activity.push(item.label);
      else if (item.label.startsWith('AskUserQuestion · ')) activity.push('Question resolved');
    } else messages.push({ kind: item.kind, text: item.text.slice(0, 4000), truncated: item.text.length > 4000 });
  }
  if (messages[0]) messages[0].turnStart = true;
  if (messages[0] && activity.length) messages[0].activity = activity.slice(-100);
  return messages;
}

export function chatRoutes(api: FastifyInstance, chats: ChatService | undefined, devices: Devices,
  identify: (req: FastifyRequest) => Device | undefined, adapters: TaskDeps['adapters']) {
  const streams = new Set<PassThrough>();
  const desktopOnly = (chat: ChatSummary) => !!chat.claudeProfile || !!chat.codexProfile || ['auto', 'full', 'accept-edits'].includes(chat.permission ?? '');
  const unsubscribe = chats?.onRequest((chat, request) => {
    if (desktopOnly(chat)) return;
    if (inProject(chat.cwd, request)) devices.notifyChat(chat.id, chat.cwd, request.tool === 'AskUserQuestion');
  });
  api.addHook('preClose', async () => {
    unsubscribe?.();
    for (const stream of streams) stream.end();
  });

  const forms = new Map<string, PhoneChatOptions & { expires: number }>();
  const creatable = (device?: Device) =>
    device?.canContinue ? device.chatProjects?.filter(p => p.create && available(p)) ?? [] : [];

  api.get('/chats/options', async req => {
    const device = identify(req)!;
    const enabled = creatable(device).length ? chats?.available() ?? [] : [];
    const codex = enabled.includes('codex') ? await adapters?.get('codex')?.listModels?.().catch(() => []) : [];
    const agents = enabled.map(agent => ({
      agent, models: (agent === 'claude-code' ? MODEL_CHOICES : codex ?? []).map(({ value, label }) => ({ value, label })),
    }));
    const projects = projectNames(creatable(identify(req)));
    const ticket = randomUUID();
    for (const [id, form] of forms) if (form.expires <= Date.now()) forms.delete(id);
    if (projects.length && agents.length)
      forms.set(device.id, { ticket, agents, projects, expires: Date.now() + 30 * 60_000 });
    return { projects, agents: projects.length ? agents : [], ticket } satisfies PhoneChatOptions;
  });

  type Start = { ticket: string; project: string; agent: string; model: string; prompt: string };
  api.post<{ Body: Start }>('/chats', { bodyLimit: 24576 }, async (req, reply) => {
    const { ticket, project, agent, model, prompt } = req.body ?? {};
    const device = identify(req)!;
    const grant = creatable(device).find(p => p.id === project);
    if (!grant || !chats) return reply.code(403).send({ error: 'Check new chat access on desktop.' });
    const form = forms.get(device.id);
    if (!form || form.ticket !== ticket || form.expires <= Date.now() || !form.projects.some(p => p.id === project))
      return reply.code(409).send({ error: 'Form expired or already used. Check Chats before retrying.' });
    const choice = form.agents.find(a => a.agent === agent);
    const text = taskPrompt(prompt);
    if (!choice || (model !== '' && !choice.models.some(m => m.value === model)) ||
        Object.keys(req.body).some(key => !['ticket', 'project', 'agent', 'model', 'prompt'].includes(key)))
      return reply.code(400).send({ error: 'Choose an available agent and model.' });
    if (!text) return reply.code(400).send({ error: 'Use up to 4,000 characters of plain text. CLI commands are disabled.' });

    // Consume before awaiting the Git baseline, then recheck permission just before launch.
    forms.delete(device.id);
    try {
      const chat = await chats.submit({ action: 'create', cwd: grant.path, turnId: randomUUID(),
        agent: choice.agent, model, text, permission: 'ask' },
        { grant: grant.id, authorized: () => !reply.raw.destroyed && creatable(identify(req)).some(p => p.id === grant.id) });
      return { id: chat.id };
    } catch {
      return reply.code(409).send({ error: 'Could not confirm the launch. Check Chats and your desktop settings.' });
    }
  });

  function action(device: Device, chat: ChatSummary): PhoneChat['action'] {
    if (!device.canContinue || !chats) return;
    // Remote follow-ups must not inherit a desktop-only automatic permission mode.
    if (desktopOnly(chat)) {
      return chat.status === 'working' ? 'stop' : undefined;
    }
    if (chat.status === 'approval') {
      const pending = chats.pending(chat.id);
      if (devices.routing && pending && inProject(chat.cwd, pending)) return 'decide';
    } else if (chat.status === 'working') return 'stop';
    else if (chat.status !== 'stopping' && chat.sessionId && chat.agent !== 'antigravity' &&
        chats.available().includes(chat.agent)) return 'send';
  }

  // Authenticate every poll and mutation. No caller-supplied project path or provider command.
  function resolve(req: FastifyRequest, id: string) {
    const device = identify(req);
    if (!device || !chats || !device.chatProjects?.length) return;
    let chat: ChatSummary;
    try { chat = chats.get(id); } catch { return; }
    const grant = device.chatProjects.find(g => g.path === chat.cwd && available(g));
    if (grant) return { chat, grant, control: action(device, chat) };
  }

  api.get<{ Params: { id: string }; Querystring: { before?: string } }>('/chat/:id', async (req, reply) => {
    const current = resolve(req, req.params.id);
    if (!current || !chats) return reply.code(404).send({ error: 'Chat unavailable.' });
    const { chat, control } = current;
    const before = req.query.before;
    if (before !== undefined && (typeof before !== 'string' || !/^[1-9]\d*$/.test(before) || !Number.isSafeInteger(+before)))
      return reply.code(400).send({ error: 'Invalid cursor.' });
    const page = chats.page(chat.id, before ? +before : undefined);
    const messages = page.turns.flatMap(turn => messagesFor(turn, current.grant.id));
    const pending = !before && control === 'decide' ? chats.pending(chat.id) : undefined;
    const visible = pending && inProject(chat.cwd, pending) ? { ...pending } : undefined;
    if (visible) delete visible.projectRule;
    return { messages, before: page.before, turnId: chat.turnId,
      pending: visible } satisfies PhoneChatPage;
  });

  // Only stream the visible turn. Recheck the cookie and pinned folder before every write.
  api.get<{ Params: { id: string }; Querystring: { turn: string } }>('/chat/:id/live', async (req, reply) => {
    const current = resolve(req, req.params.id);
    if (!current || !chats) return reply.code(404).send({ error: 'Chat unavailable.' });
    const { chat, grant } = current;
    if (chat.turnId !== req.query.turn || chat.status !== 'working') return reply.code(204).send();
    const stream = new PassThrough();
    streams.add(stream);
    let timer: NodeJS.Timeout | undefined;
    const follow = chats.followTurn(chat.id, ({ turn, chat: latest }) => {
      const flush = () => {
        timer = undefined;
        if (stream.destroyed || stream.writableEnded) return;
        if (resolve(req, chat.id)?.grant.id !== grant.id || turn.id !== chat.turnId || stream.writableNeedDrain) {
          stream.end();
          return;
        }
        const done = latest.status !== 'working';
        stream.write('data: ' + JSON.stringify({ messages: messagesFor(turn, grant.id), done }) + '\n\n');
        if (done) stream.end();
      };
      if (latest.status !== 'working') {
        clearTimeout(timer);
        flush();
      } else timer ??= setTimeout(flush, 150);
    });
    const heartbeat = setInterval(() => {
      if (stream.writableEnded || stream.destroyed) return;
      if (resolve(req, chat.id)?.grant.id !== grant.id || stream.writableNeedDrain) stream.end();
      else stream.write(': keep-alive\n\n');
    }, 15_000);
    stream.once('close', () => {
      streams.delete(stream);
      follow?.();
      clearInterval(heartbeat);
      clearTimeout(timer);
    });
    if (!follow) stream.end();
    return reply.type('text/event-stream').header('X-Accel-Buffering', 'no').send(stream);
  });

  type Body = { grant: string; action: string; turnId: string; requestId?: string; allow?: boolean; choice?: number; answers?: ChatAnswer[]; text?: string };
  api.post<{ Params: { id: string }; Body: Body }>('/chat/:id', {
    bodyLimit: 6 * 1024 * 1024,
    // Authenticate before buffering potentially large image uploads.
    onRequest: async (req, reply) => {
      if (!identify(req)) return reply.code(401).send({ error: 'Pair this device.' });
    },
  }, async (req, reply) => {
    const current = resolve(req, req.params.id);
    const body = req.body;
    if (!chats || !current || !body || current.grant.id !== body.grant || !identify(req)?.canContinue || reply.raw.destroyed)
      return reply.code(403).send({ error: 'Check this phone’s chat access on desktop.' });
    const { chat, control } = current;
    const { id, turnId } = chat;
    const stale = () => reply.code(409).send({ error: 'The chat or permissions changed. Refresh before continuing.' });
    if (!control || control !== body.action || body.turnId !== turnId) return stale();
    try {
      if (control === 'send') {
        const text = promptText(body.text);
        if (!text) return reply.code(400).send({ error: 'Use up to 1,000 characters of plain text.' });
        chats.phoneCommand({ action: 'send', id, previous: turnId, turnId: randomUUID(), text }, current.grant.id);
      } else if (control === 'stop') {
        chats.command({ action: 'stop', id, turnId });
      } else {
        const pending = chats.pending(id);
        if (!pending || pending.id !== body.requestId || typeof body.allow !== 'boolean') return stale();
        let answer: string | undefined;
        if (pending.tool === 'AskUserQuestion' && body.allow && body.answers === undefined) {
          if (!Number.isInteger(body.choice) || pending.questions.length !== 1 || !(answer = pending.questions[0]!.options[body.choice!]?.label)) return stale();
        } else if (body.choice !== undefined) return stale();
        chats.phoneCommand({ action: 'decide', id, turnId, requestId: pending.id, allow: body.allow, answer, answers: body.answers }, current.grant.id);
      }
      return { ok: true };
    } catch (err) {
      if (err instanceof ChatError) return stale();
      throw err;
    }
  });

  return (device: Device): PhoneChat[] => {
    const grants = device.chatProjects?.filter(available);
    if (!chats || !grants?.length) return [];
    const names = projectNames(grants);
    return chats.list().flatMap(chat => {
      const index = grants.findIndex(g => g.path === chat.cwd);
      if (index === -1) return [];
      const { id, title, updatedAt, status, agent, model, turnId } = chat;
      const control = action(device, chat);
      return [{ id, title, updatedAt, status, agent, model, turnId, grant: names[index]!.id, project: names[index]!.name,
        action: control, question: control === 'decide' && chats.pending(id)?.tool === 'AskUserQuestion' }];
    });
  };
}
