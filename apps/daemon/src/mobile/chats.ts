import { createHash, randomUUID } from 'node:crypto';
import { filesInProject } from '../chat/paths.ts';
import { HandoffGitError, receiveGit } from '../chat/handoffGit.ts';
import type { HandoffGit } from '@agentvan/shared';
import { PassThrough } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { TaskDeps } from './tasks.ts';
import { isHandoffMode, MODEL_CHOICES, parseReplyImageLinks, phoneChatText, sanitizeDirectivesForRemote, type ChatAttachment, type ChatRequest, type ChatSummary, type ChatTurn, type PhoneChat,
  type ChatAnswer, type PhoneChatRequest, type PhoneChatOptions, type PhoneChatPage, type ReplyImageRef } from '@agentvan/shared';
import { ChatError, type ChatService } from '../chat/service.ts';
import { ReplyImageError, type ReplyImageService } from '../chat/replyImages.ts';
import { AttachmentError, prepareAttachments } from '../chat/attachments.ts';
import { available, projectNames, type Devices } from './devices.ts';

type Device = NonNullable<ReturnType<Devices['identify']>>;

function prompt(raw: unknown, attachments?: ChatAttachment[]) {
  const text = phoneChatText(raw);
  if (text === undefined || (!text && !attachments?.length))
    throw new AttachmentError('Enter up to 4,000 characters or attach a file. CLI commands are disabled.');
  if (attachments !== undefined) prepareAttachments(attachments);
  return text;
}

// A phone can only review whole requests inside the pinned folder. Send no partial patch.
function inProject(cwd: string, request: ChatRequest): request is PhoneChatRequest {
  if (request.tool === 'Command' || request.tool === 'Permissions' || request.tool === 'ClaudeTool' || request.tool === 'CodexTool' || request.tool === 'AntigravityTool') return false;
  if (JSON.stringify(request).length > 32000) return false;
  if (request.tool === 'AskUserQuestion') return true;
  return filesInProject(cwd, request);
}

// Keep Markdown destinations and image metadata in sync without sending host
// paths. A link is only a lookup key in the message, never a download URL.
function escapeLinkLabel(raw: string): string {
  return raw.replace(/([[\]\\])/g, '\\$1');
}

function sharedReply(text: string, refs?: ReplyImageRef[], projectPath?: string) {
  const images: ReplyImageRef[] = [];
  const byHref = new Map(refs?.map(ref => [ref.href, ref]));
  const assignedHrefs = new Map<string, string>();
  let visible = '';
  let cursor = 0;
  let visibleEnd = text.length;
  const links = parseReplyImageLinks(text, Number.POSITIVE_INFINITY, start => { visibleEnd = start; });
  for (const link of links) {
    const ref = byHref.get(link.href);
    const replacedPathCaption = link.caption === link.href || link.caption === link.path;
    const plainLabel = replacedPathCaption ? link.filename : link.caption;
    visible += text.slice(cursor, link.start);
    if (ref) {
      let href = assignedHrefs.get(link.href);
      const mdLabel = replacedPathCaption ? escapeLinkLabel(link.filename) : link.caption;
      if (!href) {
        const ext = (link.filename.split('.').at(-1) ?? 'png').toLowerCase();
        href = assignedHrefs.size.toString(36) + '.' + ext;
        assignedHrefs.set(link.href, href);
        images.push({ ...ref, href, caption: plainLabel });
      }
      visible += (link.syntax === 'image' ? '!' : '') + '[' + mdLabel + '](' + href + ')';
    } else {
      visible += plainLabel || link.filename;
    }
    cursor = link.end;
  }
  return {
    text: sanitizeDirectivesForRemote(visible + text.slice(cursor, visibleEnd), projectPath),
    images,
  };
}

// Keep tool details on desktop. A phone sees answer history only for its own current grant.
const toolNames = new Set(['Read', 'Grep', 'Glob', 'Command', 'Bash', 'Edit', 'Write', 'Patch', 'Patch failed', 'Denied']);
function messagesFor(
  turn: ChatTurn,
  grant: string,
  imagesByItem?: Record<string, ReplyImageRef[]>,
  projectPath?: string,
): PhoneChatPage['messages'] {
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
    } else {
      const raw = item.text.slice(0, 4000);
      const { text, images } = item.kind === 'assistant'
        ? sharedReply(raw, imagesByItem?.[item.id], projectPath)
        : { text: raw, images: [] };
      messages.push({
        kind: item.kind,
        text: text.slice(0, 4000),
        truncated: item.text.length > 4000 || text.length > 4000,
        ...(images.length ? { itemId: item.id, images } : {}),
      });
    }
  }
  if (messages[0]) {
    messages[0].turnStart = true;
    messages[0].turnKey = turn.id;
    if (turn.attachments?.length) {
      const note = '📎 ' + turn.attachments.length + (turn.attachments.length === 1 ? ' file' : ' files');
      const text = [note, messages[0].text].filter(Boolean).join('\n');
      messages[0].truncated ||= text.length > 4000;
      messages[0].text = text.slice(0, 4000);
    }
  }
  if (messages[0] && activity.length) messages[0].activity = activity.slice(-100);
  return messages;
}

export function chatRoutes(api: FastifyInstance, chats: ChatService | undefined, devices: Devices,
  identify: (req: FastifyRequest) => Device | undefined, adapters: TaskDeps['adapters'], replyImages?: ReplyImageService) {
  const streams = new Set<PassThrough>();
  function sharedImages(chatId: string, root: string, turns: ChatTurn[]) {
    try {
      return replyImages?.listForChat(chatId, { requireRoot: root, turns });
    } catch {
      // A preview failure must not break message history or the live stream.
      return undefined;
    }
  }
  const offIdle = chats?.onIdle(chat => {
    if (chat.agent === 'gemini') return;
    devices.notifyChatResult(chat.id, chat.cwd, chat.status === 'error' ? 'failed' : chat.status === 'stopped' ? 'stopped' : 'done');
  });
  const desktopOnly = (chat: ChatSummary) => chats?.phoneControls(chat).restriction;
  const unsubscribe = chats?.onRequest((chat, request) => {
    if (chat.agent === 'gemini' || desktopOnly(chat)) return;
    if (inProject(chat.cwd, request)) devices.notifyChat(chat.id, chat.cwd, request.tool === 'AskUserQuestion');
  });
  api.addHook('preClose', async () => {
    offIdle?.();
    unsubscribe?.();
    for (const stream of streams) stream.end();
  });

  const forms = new Map<string, PhoneChatOptions & {
    expires: number; applied?: boolean; versions: Map<string, string | undefined>;
  }>();
  // One receipt per device covers an ambiguous POST without retaining prompt text.
  const receipts = new Map<string, { ticket: string; hash: string; id: string; expires: number }>();
  const creatable = (device?: Device) =>
    device?.canContinue ? device.chatProjects?.filter(p => p.create && available(p)) ?? [] : [];

  api.get('/chats/options', async req => {
    const device = identify(req)!;
    // Mobile and remote control are deferred for Gemini Chat v1.
    const enabled = creatable(device).length ? (chats?.available() ?? []).filter(agent => agent !== 'gemini') : [];
    const [claude, codex, antigravity] = await Promise.all([
      enabled.includes('claude-code') ? adapters?.get('claude-code')?.listModels?.().catch(() => []) : [],
      enabled.includes('codex') ? adapters?.get('codex')?.listModels?.().catch(() => []) : [],
      enabled.includes('antigravity') ? adapters?.get('antigravity')?.listModels?.().catch(() => []) : [],
    ]);
    const claudePrimary = (claude ?? []).filter(m => !m.legacy);
    const agents = enabled.map(agent => ({
      agent, models: (agent === 'claude-code' ? (claudePrimary.length ? claudePrimary : MODEL_CHOICES) : agent === 'antigravity' ? antigravity ?? [] : codex ?? []).map(({ value, label }) => ({ value, label })),
    }));
    const grants = creatable(identify(req));
    const projects = projectNames(grants).map((p, i) => ({ ...p, gitHandoff: grants[i]?.gitHandoff }));
    const ticket = randomUUID();
    for (const [id, form] of forms) if (form.expires <= Date.now()) forms.delete(id);
    for (const [id, receipt] of receipts) if (receipt.expires <= Date.now()) receipts.delete(id);
    if (projects.length && agents.length)
      forms.set(device.id, { ticket, agents, projects, expires: Date.now() + 30 * 60_000,
        versions: new Map(grants.map(p => [p.id, p.accessVersion])) });
    return { projects, agents: projects.length ? agents : [], ticket, machineHandoff: true } satisfies PhoneChatOptions;
  });

  const upload = {
    bodyLimit: 6 * 1024 * 1024,
    onRequest: async (req: FastifyRequest, reply: FastifyReply) => {
      if (!identify(req)) return reply.code(401).send({ error: 'Pair this device.' });
    },
  };
  api.post<{ Body: HandoffGit & { ticket: string; project: string } }>('/handoff-git',
    { ...upload, bodyLimit: 256 * 1024 }, async (req, reply) => {
      const { ticket, project, patch } = req.body ?? {};
      const device = identify(req)!;
      const grant = creatable(device).find(p => p.id === project && p.gitHandoff);
      if (!grant) return reply.code(403).send({ error: 'Check Git handoff access.' });
      const form = forms.get(device.id);
      const authorized = () => !reply.raw.destroyed && forms.get(device.id) === form && !!form &&
        form.expires > Date.now() && creatable(identify(req)).some(p =>
          p.id === project && p.gitHandoff && p.accessVersion === form.versions.get(project));
      if (!form || form.ticket !== ticket || form.applied || !form.projects.some(p => p.id === project && p.gitHandoff) || !authorized())
        return reply.code(409).send({ error: 'Prepare a new handoff.' });
      if (patch !== undefined) form.applied = true;
      try { return await receiveGit(grant.path, req.body, authorized); }
      catch (err) {
        if (err instanceof HandoffGitError) return reply.code(422).send({ error: err.message });
        throw err;
      }
    });

  type Start = { ticket: string; project: string; agent: string; model: string; prompt: string; attachments?: ChatAttachment[];
    handoff?: 'ask' | 'deny-edits' };
  api.post<{ Body: Start }>('/chats', upload, async (req, reply) => {
    const { ticket, project, agent, model, attachments, handoff } = req.body ?? {};
    const device = identify(req)!;
    const grant = creatable(device).find(p => p.id === project);
    if (!grant || !chats) return reply.code(403).send({ error: 'Check new chat access on desktop.' });
    if (handoff !== undefined && ((handoff !== 'ask' && handoff !== 'deny-edits') || attachments !== undefined))
      return reply.code(400).send({ error: 'Invalid handoff.' });
    const receipt = receipts.get(device.id);
    const hash = handoff && createHash('sha256').update(JSON.stringify(req.body)).digest('hex');
    if (hash && receipt && receipt.ticket === ticket && receipt.hash === hash && receipt.expires > Date.now())
      return { id: receipt.id };
    const form = forms.get(device.id);
    if (!form || form.ticket !== ticket || form.expires <= Date.now() || !form.projects.some(p => p.id === project))
      return reply.code(409).send({ error: 'Form expired or already used. Check Chats before retrying.' });
    if (form.versions.get(project) !== grant.accessVersion)
      return reply.code(403).send({ error: 'Folder permissions changed. Reload the form.' });
    const choice = form.agents.find(a => a.agent === agent);
    if (agent === 'gemini' || !choice || (model !== '' && !choice.models.some(m => m.value === model)) ||
        Object.keys(req.body).some(key => !['ticket', 'project', 'agent', 'model', 'prompt', 'attachments', 'handoff'].includes(key)))
      return reply.code(400).send({ error: 'Choose an available agent and model.' });
    try {
      const text = prompt(req.body.prompt, attachments);
      // Consume before awaiting the Git baseline, then recheck permission just before launch.
      forms.delete(device.id);
      const chat = await chats.submit({ action: 'create', cwd: grant.path, turnId: randomUUID(),
        agent: choice.agent, model, text, attachments, permission: handoff ?? 'ask', portable: handoff ? true : undefined },
        // A submitted handoff can outlive the connection. Its receipt answers an identical retry.
        { grant: grant.id, authorized: () => (!!hash || !reply.raw.destroyed) &&
          creatable(identify(req)).some(p => p.id === grant.id && p.accessVersion === grant.accessVersion) });
      if (hash) receipts.set(device.id, { ticket, hash, id: chat.id, expires: form.expires });
      return { id: chat.id };
    } catch (err) {
      if (err instanceof AttachmentError) return reply.code(400).send({ error: err.message });
      return reply.code(409).send({ error: 'Could not confirm the launch. Check Chats and your desktop settings.' });
    }
  });

  function action(device: Device, chat: ChatSummary): PhoneChat['action'] {
    if (!device.canContinue || !chats || chat.agent === 'gemini') return;
    if (chat.status === 'approval') {
      if (desktopOnly(chat)) return;
      const pending = chats.pending(chat.id);
      if (devices.routing && pending && inProject(chat.cwd, pending)) return 'decide';
    } else if (chat.status === 'working') return 'stop';
    else if (chat.status !== 'stopping' && chat.sessionId &&
        chats.available().includes(chat.agent)) {
      // A restricted turn can only be continued by an explicit, online downgrade.
      if (!desktopOnly(chat)) return 'send';
      if (chat.permission !== 'deny-edits') return 'send-safe';
    }
  }

  // Authenticate every poll and mutation. No caller-supplied project path or provider command.
  function resolve(req: FastifyRequest, id: string) {
    const device = identify(req);
    if (!device || !chats || !device.chatProjects?.length) return;
    let chat: ChatSummary;
    try { chat = chats.get(id); } catch { return; }
    if (chat.agent === 'gemini') return;
    const grant = device.chatProjects.find(g => g.path === chat.cwd && available(g));
    if (grant) return { device, chat, grant, control: action(device, chat) };
  }

  api.post<{ Params: { id: string }; Body: { grant: string; enabled: boolean } }>('/chat/:id/watch', async (req, reply) => {
    const current = resolve(req, req.params.id);
    if (!current || current.grant.id !== req.body?.grant)
      return reply.code(403).send({ error: 'Check chat sharing on desktop.' });
    if (typeof req.body.enabled !== 'boolean' ||
        !devices.watchChat(current.device.id, current.chat.id, current.grant.id, req.body.enabled))
      return reply.code(409).send({ error: 'Enable notifications under More first.' });
    return { ok: true };
  });

  api.get<{ Params: { id: string } }>('/chat/:id/machine-patch', async (req, reply) => {
    const current = resolve(req, req.params.id);
    if (!chats || !current?.device.canContinue || !current.grant.gitHandoff)
      return reply.code(403).send({ error: 'Check Git handoff access.' });
    try {
      const data = await chats.machinePatch(current.chat.id);
      const latest = resolve(req, req.params.id);
      if (!latest?.device.canContinue || latest.grant.id !== current.grant.id || !latest.grant.gitHandoff ||
          latest.grant.accessVersion !== current.grant.accessVersion)
        return reply.code(403).send({ error: 'Check Git handoff access.' });
      return { ...data, grant: latest.grant.id };
    } catch (err) {
      if (err instanceof HandoffGitError || err instanceof ChatError) return reply.code(422).send({ error: err.message });
      throw err;
    }
  });

  api.get<{ Params: { id: string }; Querystring: { mode?: string } }>('/chat/:id/handoff', async (req, reply) => {
    const current = resolve(req, req.params.id);
    if (!current?.device.canContinue || !chats) return reply.code(403).send({ error: 'Check chat sharing on desktop.' });
    const rawMode = req.query?.mode;
    if (rawMode !== undefined && rawMode !== '' && !isHandoffMode(rawMode)) {
      return reply.code(400).send({ error: 'Invalid handoff mode.' });
    }
    const mode = rawMode && isHandoffMode(rawMode) ? rawMode : 'smart';
    try {
      const grant = current.grant.id;
      // Apply the same visibility and truncation as history, excluding question answers and tools.
      const draft = chats.machineHandoff(
        current.chat.id,
        turn => messagesFor({ ...turn, items: turn.items.filter(item => item.kind !== 'marker') }, grant, undefined, current.grant.path),
        { mode },
      );
      return { ...draft, grant };
    } catch (err) {
      if (err instanceof ChatError) return reply.code(409).send({ error: err.message });
      throw err;
    }
  });

  api.get<{ Params: { id: string }; Querystring: { before?: string } }>('/chat/:id', async (req, reply) => {
    const current = resolve(req, req.params.id);
    if (!current || !chats) return reply.code(404).send({ error: 'Chat unavailable.' });
    const { chat, control } = current;
    const before = req.query.before;
    if (before !== undefined && (typeof before !== 'string' || !/^[1-9]\d*$/.test(before) || !Number.isSafeInteger(+before)))
      return reply.code(400).send({ error: 'Invalid cursor.' });
    const page = chats.page(chat.id, before ? +before : undefined);
    const imagesByItem = sharedImages(chat.id, current.grant.path, page.turns);
    const messages = page.turns.flatMap(turn => messagesFor(turn, current.grant.id, imagesByItem, current.grant.path));
    const pending = !before && control === 'decide' ? chats.pending(chat.id) : undefined;
    const visible = pending && inProject(chat.cwd, pending) ? { ...pending } : undefined;
    if (visible) delete visible.projectRule;
    return { messages, before: page.before, turnId: chat.turnId,
      pending: visible } satisfies PhoneChatPage;
  });

  // Recheck device authentication, pinned folder grant, and conversation ownership on every image read.
  api.get<{ Params: { id: string; imageId: string }; Querystring: { variant?: string; download?: string } }>(
    '/chat/:id/images/:imageId',
    async (req, reply) => {
      const current = resolve(req, req.params.id);
      if (!current || !replyImages) return reply.code(404).send({ error: 'Image unavailable.' });
      try {
        const served = replyImages.readImage({
          scope: 'chat',
          conversationId: current.chat.id,
          imageId: req.params.imageId,
          requireRoot: current.grant.path,
        });
        reply
          .header('content-type', served.mime)
          .header('x-content-type-options', 'nosniff')
          .header('content-security-policy', "default-src 'none'; sandbox")
          .header('cache-control', 'private, no-store');
        if (req.query.download === '1' || req.query.download === 'true') {
          reply.header('content-disposition', `attachment; filename="${served.downloadName}"`);
        }
        return reply.send(served.bytes);
      } catch (err) {
        if (err instanceof ReplyImageError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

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
        const imagesByItem = sharedImages(chat.id, grant.path, [turn]);
        stream.write('data: ' + JSON.stringify({ messages: messagesFor(turn, grant.id, imagesByItem, grant.path), done }) + '\n\n');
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

  type Body = { grant: string; action: string; turnId: string; requestId?: string; allow?: boolean; choice?: number;
    answers?: ChatAnswer[]; text?: string; attachments?: ChatAttachment[]; messageId?: string };
  api.post<{ Params: { id: string }; Body: Body }>('/chat/:id', upload, async (req, reply) => {
    const current = resolve(req, req.params.id);
    const body = req.body;
    if (!chats || !current || !body || current.grant.id !== body.grant || !identify(req)?.canContinue || reply.raw.destroyed)
      return reply.code(403).send({ error: 'Check this phone’s chat access on desktop.' });
    const { chat, control } = current;
    const { id, turnId } = chat;
    const stale = () => reply.code(409).send({ error: 'The chat or permissions changed. Refresh before continuing.' });
    if (!control || body.turnId !== turnId) return stale();
    try {
      if (body.action === 'queue' || body.action === 'steer') {
        if (control !== 'stop' || body.attachments !== undefined || typeof body.messageId !== 'string') return stale();
        const deviceId = identify(req)!.id;
        const grant = current.grant.id;
        const cwd = chat.cwd;
        await chats.submit({ action: body.action, id, turnId, messageId: body.messageId, text: prompt(body.text) }, {
          grant, authorized: () => devices.active.some(d => d.id === deviceId && d.canContinue &&
            d.chatProjects?.some(p => p.id === grant && p.path === cwd && available(p))),
        });
        return { ok: true };
      }
      if (control !== body.action) return stale();
      if (control === 'send' || control === 'send-safe') {
        const text = prompt(body.text, body.attachments);
        chats.phoneCommand({ action: 'send', id, previous: turnId, turnId: randomUUID(), text,
          permission: control === 'send-safe' ? 'ask' : undefined, attachments: body.attachments }, current.grant.id);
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
      if (err instanceof AttachmentError) return reply.code(400).send({ error: err.message });
      if (err instanceof ChatError) return stale();
      throw err;
    }
  });

  return (device: Device): PhoneChat[] => {
    const grants = device.chatProjects?.filter(available);
    if (!chats || !grants?.length) return [];
    const names = projectNames(grants);
    return chats.list().flatMap(chat => {
      if (chat.agent === 'gemini') return [];
      const index = grants.findIndex(g => g.path === chat.cwd);
      if (index === -1) return [];
      const { id, title, updatedAt, status, agent, model, turnId } = chat;
      const control = action(device, chat);
      return [{ id, title, updatedAt, status, agent, model, turnId, grant: names[index]!.id, project: names[index]!.name,
        archived: chat.archived || undefined,
        following: (device.push && device.chatWatches?.some(w => w.chat === id && w.grant === names[index]!.id)) || undefined,
        ...(device.canContinue ? chats.phoneControls(chat) : {}),
        action: control, question: control === 'decide' && chats.pending(id)?.tool === 'AskUserQuestion' }];
    });
  };
}
