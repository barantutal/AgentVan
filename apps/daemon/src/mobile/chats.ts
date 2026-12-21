import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ChatRequest, ChatSummary, PhoneChat, PhoneChatPage } from '@agentvan/shared';
import { ChatError, type ChatService } from '../chat/service.ts';
import { promptText } from './continue.ts';
import { available, projectNames, type Devices } from './devices.ts';

type Device = NonNullable<ReturnType<Devices['identify']>>;

// A phone can only review whole requests inside the pinned folder. Send no partial patch.
function inProject(cwd: string, request: ChatRequest) {
  if (JSON.stringify(request).length > 32000) return false;
  if (request.tool === 'AskUserQuestion') return true;
  const files = request.tool === 'Patch'
    ? request.changes.flatMap(c => c.moveTo ? [c.path, c.moveTo] : [c.path]) : [request.path];
  return files.every(file => {
    if (file.split(path.sep).includes('..')) return false;
    const absolute = path.resolve(cwd, file);
    if (!absolute.startsWith(cwd + path.sep)) return false;
    try {
      if (fs.realpathSync(path.dirname(absolute)) !== path.dirname(absolute)) return false;
      const info = fs.lstatSync(absolute, { throwIfNoEntry: false });
      return !info || info.isFile();
    } catch { return false; }
  });
}

export function chatRoutes(api: FastifyInstance, chats: ChatService | undefined, devices: Devices,
  identify: (req: FastifyRequest) => Device | undefined) {
  function action(device: Device, chat: ChatSummary): PhoneChat['action'] {
    if (!device.canContinue || !chats) return;
    if (chat.status === 'approval') {
      const pending = chats.pending(chat.id);
      if (devices.routing && pending && (chat.agent !== 'antigravity' || devices.googleReviews) &&
          inProject(chat.cwd, pending)) return 'decide';
    } else if (chat.status === 'working') return 'stop';
    else if (chat.status !== 'stopping' && chat.sessionId && chats.available().includes(chat.agent)) return 'send';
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
    const messages = page.turns.flatMap(t => t.items).filter(i => i.kind === 'user' || i.kind === 'assistant')
      .map(({ kind, text }) => ({ kind, text: text.slice(0, 4000), truncated: text.length > 4000 }));
    return { messages, before: page.before, turnId: chat.turnId,
      pending: !before && control === 'decide' ? chats.pending(chat.id) : undefined } satisfies PhoneChatPage;
  });

  type Body = { grant: string; action: string; turnId: string; requestId?: string; allow?: boolean; choice?: number; text?: string };
  api.post<{ Params: { id: string }; Body: Body }>('/chat/:id', async (req, reply) => {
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
        chats.command({ action: 'send', id, previous: turnId, turnId: randomUUID(), text });
      } else if (control === 'stop') {
        chats.command({ action: 'stop', id, turnId });
      } else {
        const pending = chats.pending(id);
        if (!pending || pending.id !== body.requestId || typeof body.allow !== 'boolean') return stale();
        let answer: string | undefined;
        if (pending.tool === 'AskUserQuestion' && body.allow) {
          if (!Number.isInteger(body.choice) || !(answer = pending.question.options[body.choice!])) return stale();
        } else if (body.choice !== undefined) return stale();
        chats.command({ action: 'decide', id, turnId, requestId: pending.id, allow: body.allow, answer });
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
      const { id, title, updatedAt, status, agent, turnId } = chat;
      return [{ id, title, updatedAt, status, agent, turnId, grant: names[index]!.id, project: names[index]!.name,
        action: action(device, chat) }];
    });
  };
}
