import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  EFFORT_CHOICES, MODEL_CHOICES, type ChatAgent, type ChatChanges, type ChatCommand, type ChatFrame, type ChatRequest,
  type ChatStatus, type ChatSummary, type ChatTurn, type TranscriptItem,
} from '@agentvan/shared';
import type { SessionSource } from './source.ts';
import type { DB } from '../db.ts';
import { checkout, fileDiff } from './changes.ts';
import { handoffPrompt, workspaceStatus } from '../handoff.ts';
import { prepareAttachments, AttachmentError, type ChatImage } from './attachments.ts';
import { expandHome } from '../util.ts';

export class ChatError extends Error {}
export interface ChatRuntime {
  interrupt(): void;
  close(): void;
}
export type ChatEvent =
  | { type: 'session'; id: string }
  | { type: 'text'; text: string; separate?: boolean }
  | { type: 'edited'; paths: string[] }
  | { type: 'tool'; name: string; detail: string }
  | { type: 'request'; request: ChatRequest; answer: (allow: boolean, choice?: string) => void }
  | { type: 'cancel'; id: string }
  | { type: 'end'; error?: string };
export type ChatProvider = (chat: ChatSummary, resume: boolean, text: string, emit: (event: ChatEvent) => void, images: ChatImage[]) => ChatRuntime;

interface Live {
  chat: ChatSummary;
  turn: ChatTurn;
  runtime?: ChatRuntime;
  pending?: Extract<ChatEvent, { type: 'request' }>;
  timeout?: NodeJS.Timeout;
  flush?: NodeJS.Timeout;
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const now = () => new Date().toISOString();
const lost = 'Connection to the agent was lost. Check the working tree before sending a follow-up.';
const stale = 'This turn has changed. Check the latest conversation before trying again.';

function projectDirectory(raw: string): string {
  if (typeof raw !== 'string' || !path.isAbsolute(expandHome(raw))) throw new ChatError('Choose a project folder.');
  try {
    const cwd = fs.realpathSync(expandHome(raw));
    if (fs.statSync(cwd).isDirectory()) return cwd;
  } catch { /* Report missing and inaccessible folders identically. */ }
  throw new ChatError('Project folder unavailable.');
}

function decode(raw: string): ChatSummary {
  const chat = JSON.parse(raw) as ChatSummary;
  // Existing preview records predate the agent selector.
  chat.agent ??= 'claude-code';
  if (chat.agent === 'claude-code') chat.sessionId = chat.id;
  return chat;
}

export class ChatService {
  private live = new Map<string, Live>();
  private events = new EventEmitter();

  constructor(
    private db: DB,
    private providers: Partial<Record<ChatAgent, ChatProvider>>,
    private changed: (chat: ChatSummary, request?: ChatRequest) => void,
    private resolveSource?: (id: string) => SessionSource | undefined,
  ) {}

  // Call once the daemon owns the listening port. A second launch that fails to bind
  // must never mark the running daemon's active chats as interrupted.
  recover() {
    for (const chat of this.list()) {
      if (['working', 'approval', 'stopping'].includes(chat.status)) {
        const turn = this.readTurn(chat.turnId);
        this.save({ ...chat, status: 'error' }, { ...turn, error: lost });
      }
    }
  }

  available(): ChatAgent[] {
    return (['claude-code', 'codex'] as const).filter(agent => this.providers[agent]);
  }

  list(): ChatSummary[] {
    return this.db.prepare<[], string>('SELECT summary FROM chats').pluck().all().map(decode);
  }

  private readTurn(id: string): ChatTurn {
    const raw = this.db.prepare<[string], string>('SELECT data FROM chat_turns WHERE id = ?').pluck().get(id);
    if (!raw) throw new ChatError(stale);
    return JSON.parse(raw);
  }

  get(id: string): ChatSummary {
    const raw = this.db.prepare<[string], string>('SELECT summary FROM chats WHERE id = ?').pluck().get(id);
    if (!raw) throw new ChatError('Unknown chat.');
    return decode(raw);
  }

  private save(chat: ChatSummary, turn: ChatTurn) {
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO chats VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET summary = excluded.summary')
        .run(chat.id, JSON.stringify(chat));
      this.db.prepare('INSERT INTO chat_turns VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data')
        .run(turn.id, chat.id, JSON.stringify(turn));
    })();
  }

  subscribe(id: string, send: (frame: ChatFrame) => void) {
    const chat = this.get(id);
    const live = this.live.get(id);
    const turns = this.db.prepare<[string], string>('SELECT data FROM chat_turns WHERE chat_id = ? ORDER BY rowid')
      .pluck().all(id).map(raw => JSON.parse(raw) as ChatTurn);
    if (live) turns[turns.length - 1] = live.turn;
    send({ type: 'snapshot', chat, turns, pending: live?.pending?.request });
    this.events.on(id, send);
    return () => { this.events.off(id, send); };
  }

  onRequest(listener: (chat: ChatSummary, request: ChatRequest) => void) {
    this.events.on('request', listener);
    return () => { this.events.off('request', listener); };
  }

  // Unlike the desktop subscription, only expose the in-progress turn to the caller.
  followTurn(id: string, listener: (frame: Extract<ChatFrame, { type: 'turn' }>) => void) {
    const live = this.live.get(id);
    if (!live) return;
    listener({ type: 'turn', chat: live.chat, turn: live.turn });
    this.events.on(id, listener);
    return () => { this.events.off(id, listener); };
  }

  pending(id: string) {
    return this.live.get(id)?.pending?.request;
  }

  page(id: string, before = Number.MAX_SAFE_INTEGER) {
    const rows = this.db.prepare<[string, number], { cursor: number; data: string }>(
      'SELECT rowid AS cursor, data FROM chat_turns WHERE chat_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 7',
    ).all(id, before);
    const cursor = rows.length > 6 ? rows[5]!.cursor : undefined;
    const live = this.live.get(id);
    const turns = rows.slice(0, 6).reverse().map(row => {
      const turn = JSON.parse(row.data) as ChatTurn;
      return live?.turn.id === turn.id ? live.turn : turn;
    });
    return { turns, before: cursor };
  }

  private publish(live: Live, status?: ChatStatus) {
    clearTimeout(live.flush);
    live.flush = undefined;
    const { chat, turn, pending } = live;
    if (status) {
      chat.status = status;
      chat.updatedAt = now();
      this.save(chat, turn);
      this.changed(chat, pending?.request);
    }
    this.events.emit(chat.id, { type: 'turn', chat, turn, pending: pending?.request } satisfies ChatFrame);
  }

  private finish(live: Live, error?: string) {
    if (this.live.get(live.chat.id) !== live) return;
    this.live.delete(live.chat.id);
    clearTimeout(live.timeout);
    live.pending = undefined;
    live.runtime?.close();
    if (error) live.turn.error = error;
    const stopped = live.chat.status === 'stopping';
    if (stopped) live.turn.items.push({ kind: 'marker', id: randomUUID(), label: 'Stopped', at: now() });
    this.publish(live, error ? 'error' : stopped ? 'stopped' : 'ready');
  }

  private deadline(live: Live, ms: number) {
    clearTimeout(live.timeout);
    live.timeout = setTimeout(() => this.finish(live, 'The request expired. Review the chat before continuing.'), ms);
  }

  private receive(live: Live, event: ChatEvent) {
    if (this.live.get(live.chat.id) !== live) return;
    if (event.type === 'end') return this.finish(live, event.error);
    if (live.chat.status === 'stopping') return;
    if (event.type === 'session') {
      if (event.id === live.chat.source?.id || !uuid.test(event.id) || (live.chat.sessionId && live.chat.sessionId !== event.id)) {
        this.finish(live, 'The agent returned a different session.');
        return;
      }
      live.chat.sessionId = event.id;
      return this.publish(live, 'working');
    }
    if (event.type === 'edited') {
      this.recordFiles(live.chat, event.paths, false);
      return;
    }
    const items = live.turn.items;
    const last = items.at(-1);
    const base = { id: randomUUID(), at: now() };
    if (event.type === 'request') {
      if (live.chat.permission === 'deny-edits' && event.request.tool !== 'AskUserQuestion') {
        items.push({ ...base, kind: 'marker', label: event.request.tool + ' · Blocked by permissions' });
        this.publish(live, 'working');
        event.answer(false);
        return;
      }
      if (live.pending) return this.finish(live, 'Multiple simultaneous requests are unsupported. No approval was sent.');
      live.pending = event;
      this.deadline(live, 10 * 60_000);
      this.publish(live, 'approval');
      this.events.emit('request', live.chat, event.request);
      return;
    }
    if (event.type === 'cancel') {
      if (event.id !== live.pending?.request.id) return;
      live.pending = undefined;
      this.deadline(live, 5 * 60_000);
      return this.publish(live, 'working');
    }
    if (event.type === 'tool') {
      items.push({ ...base, kind: 'tool', name: event.name, summary: event.detail });
    } else if (!event.separate && last?.kind === 'assistant') {
      last.text += event.text;
    } else {
      items.push({ ...base, kind: 'assistant', text: event.text });
    }
    if (!live.pending) this.deadline(live, 5 * 60_000);
    live.flush ??= setTimeout(() => this.publish(live), 50);
  }

  private recordFiles(chat: ChatSummary, files: string[], preexisting: boolean) {
    if (!files.length) return;
    const insert = this.db.prepare(`INSERT INTO chat_files VALUES (?, ?, ?, ?)
      ON CONFLICT(chat_id, path) DO UPDATE SET edited = max(edited, excluded.edited),
        preexisting = max(preexisting, excluded.preexisting)`);
    this.db.transaction(() => {
      for (const file of files) insert.run(chat.id, path.resolve(chat.cwd, file), +preexisting, +!preexisting);
    })();
  }

  async changes(id: string, file?: string) {
    const chat = this.get(id);
    const tree = await checkout(chat.cwd);
    if (chat.checkoutRoot && chat.checkoutRoot !== tree.root) throw new ChatError('This checkout has moved.');
    const rows = this.db.prepare<[string], { path: string; preexisting: number; edited: number }>(
      'SELECT path, preexisting, edited FROM chat_files WHERE chat_id = ?').all(id);
    const known = new Map(rows.map(r => [r.path, r]));
    for (const entry of tree.files) {
      const r = known.get(path.join(tree.root, entry.path));
      entry.preexisting = !!r?.preexisting;
      entry.edited = !!r?.edited;
    }
    if (file !== undefined) tree.diff = await fileDiff(tree, file);
    return tree;
  }

  async handoff(id: string) {
    const chat = this.get(id);
    if (this.live.has(id)) throw new ChatError('Wait for this turn to finish before handing off.');
    if (projectDirectory(chat.cwd) !== chat.cwd) throw new ChatError('The project folder has moved.');
    const status = await workspaceStatus(chat.cwd);
    if (this.get(id).turnId !== chat.turnId) throw new ChatError(stale);
    const rows = this.db.prepare<[string, string], string>(`
      SELECT data FROM chat_turns WHERE rowid = (SELECT min(rowid) FROM chat_turns WHERE chat_id = ?)
      OR rowid IN (SELECT rowid FROM chat_turns WHERE chat_id = ? ORDER BY rowid DESC LIMIT 5)
      ORDER BY rowid`).pluck().all(id, id);
    const messages = rows.flatMap(raw => (JSON.parse(raw) as ChatTurn).items)
      .filter(item => item.kind === 'user' || item.kind === 'assistant');
    return { turnId: chat.turnId, prompt: handoffPrompt(messages, null, status) };
  }

  async submit(cmd: ChatCommand, authorized?: () => boolean) {
    if (cmd?.action !== 'create') return this.command(cmd);
    // Take the baseline before launching the agent. Git is optional.
    const cwd = projectDirectory(cmd.cwd);
    const tree = await checkout(cwd).catch(() => undefined);
    if (authorized && !authorized()) throw new ChatError(stale);
    return this.command({ ...cmd, cwd }, tree);
  }

  command(cmd: ChatCommand, baseline?: ChatChanges): ChatSummary {
    if (!cmd || typeof cmd.turnId !== 'string' || !uuid.test(cmd.turnId)) throw new ChatError('Invalid turn.');
    if (cmd.action !== 'create' && typeof cmd.id !== 'string') throw new ChatError('Invalid chat.');
    if (cmd.action === 'stop' || cmd.action === 'decide') {
      const live = this.live.get(cmd.id);
      if (!live || live.turn.id !== cmd.turnId || live.chat.status === 'stopping') throw new ChatError(stale);
      if (cmd.action === 'stop') {
        live.pending = undefined;
        this.publish(live, 'stopping');
        this.deadline(live, 8000);
        live.runtime?.interrupt();
      } else {
        const pending = live.pending;
        if (!pending || pending.request.id !== cmd.requestId || typeof cmd.allow !== 'boolean') throw new ChatError(stale);
        const question = pending.request.tool === 'AskUserQuestion' ? pending.request.question : undefined;
        if (cmd.allow && question && !question.options.includes(cmd.answer ?? '')) throw new ChatError('Choose an option.');
        live.pending = undefined;
        const label = !cmd.allow ? 'Denied' : question ? cmd.answer! : 'Allowed once';
        live.turn.items.push({ kind: 'marker', id: randomUUID(), at: now(), label: pending.request.tool + ' · ' + label });
        this.deadline(live, 5 * 60_000);
        this.publish(live, 'working');
        pending.answer(cmd.allow, cmd.answer);
      }
      return live.chat;
    }
    if (cmd.action !== 'create' && cmd.action !== 'send') throw new ChatError('Invalid action.');
    if (cmd.permission !== undefined && cmd.permission !== 'ask' && cmd.permission !== 'deny-edits') {
      throw new ChatError('Invalid chat permission.');
    }
    let files;
    try { files = prepareAttachments(cmd.attachments); }
    catch (e) {
      if (e instanceof AttachmentError) throw new ChatError(e.message);
      throw e;
    }
    if (typeof cmd.text !== 'string' || (!cmd.text.trim() && !files.info.length) || cmd.text.length > 64000) {
      throw new ChatError('Enter a message up to 64,000 characters or attach a file.');
    }
    const previous = cmd.action === 'send' ? this.get(cmd.id) : undefined;
    if (previous?.agent === 'antigravity') {
      throw new ChatError('Antigravity chats are no longer available in Chat. Continue in a terminal session.');
    }
    const agent = cmd.action === 'create' ? cmd.agent ?? 'claude-code' : previous!.agent;
    if (agent !== 'claude-code' && agent !== 'codex') throw new ChatError('Unsupported chat agent.');
    // A retry may follow a lost HTTP response. Never launch the turn twice.
    const owner = this.db.prepare<[string], string>('SELECT chat_id FROM chat_turns WHERE id = ?').pluck().get(cmd.turnId);
    if (owner) {
      if (cmd.action === 'send' && owner !== cmd.id) throw new ChatError(stale);
      const turn = this.readTurn(cmd.turnId);
      if (JSON.stringify(turn.attachments ?? []) !== JSON.stringify(files.info) ||
          (cmd.permission && cmd.permission !== (turn.permission ?? 'ask'))) throw new ChatError(stale);
      const first = turn.items[0];
      if (first?.kind !== 'user' || first.text !== cmd.text) throw new ChatError(stale);
      const existing = this.get(owner);
      if (existing.agent !== agent || (cmd.action === 'create' &&
          (existing.source?.id !== cmd.source?.id || existing.source?.mode !== cmd.source?.mode ||
           existing.source?.revision !== cmd.source?.revision || existing.from?.id !== cmd.from?.id || existing.from?.turnId !== cmd.from?.turnId ||
           existing.model !== cmd.model || (existing.effort ?? '') !== (cmd.effort ?? '') || !!existing.fast !== !!cmd.fast ||
           typeof cmd.cwd !== 'string' || existing.cwd !== projectDirectory(cmd.cwd)))) {
        throw new ChatError(stale);
      }
      return existing;
    }
    const provider = this.providers[agent];
    const label = agent === 'codex' ? 'Codex' : 'Claude Code';
    if (!provider) throw new ChatError('Install ' + label + ' and restart AgentVan to use this chat.');
    let chat: ChatSummary;
    let history: ChatTurn['history'];
    if (cmd.action === 'create') {
      const cwd = projectDirectory(cmd.cwd);
      if (typeof cmd.model !== 'string' || (cmd.model !== '' && (agent === 'claude-code'
        ? !MODEL_CHOICES.some(m => m.value === cmd.model)
        : !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(cmd.model)))) throw new ChatError('Invalid model.');
      // Only Codex exposes a faster tier to its app server.
      const effort = cmd.effort ?? '';
      if (typeof effort !== 'string' || (effort !== '' && (agent === 'claude-code'
        ? !EFFORT_CHOICES.some(e => e.value === effort)
        : !/^[a-z]{1,16}$/.test(effort)))) throw new ChatError('Invalid effort.');
      if ((cmd.fast !== undefined && typeof cmd.fast !== 'boolean') || (cmd.fast && agent !== 'codex')) {
        throw new ChatError('Invalid speed.');
      }
      let source: ChatSummary['source'];
      if (cmd.source !== undefined) {
        const { id, mode, revision } = cmd.source ?? {};
        if (cmd.from !== undefined || typeof id !== 'string' || typeof revision !== 'string' || revision.length > 160 ||
            (mode !== 'fork' && mode !== 'summary')) throw new ChatError('Invalid source session.');
        const original = this.resolveSource?.(id);
        if (!original || projectDirectory(original.cwd) !== cwd) throw new ChatError('Source session or project unavailable.');
        if (mode === 'fork') {
          if (original.agent !== agent || !original.canFork || original.revision !== revision) {
            throw new ChatError('The session changed. Reopen it in Chat or use the summary instead.');
          }
          history = original.messages;
        }
        source = { id, mode, revision };
      }
      let from: ChatSummary['from'];
      let permission = cmd.permission ?? 'ask';
      if (cmd.from !== undefined) {
        if (typeof cmd.from?.id !== 'string') throw new ChatError(stale);
        const source = this.get(cmd.from.id);
        if (this.live.has(source.id) || source.turnId !== cmd.from.turnId || source.cwd !== cwd || source.agent === agent) {
          throw new ChatError('The source chat changed. Review the handoff again.');
        }
        permission = source.permission ?? 'ask';
        from = { id: source.id, turnId: source.turnId };
      }
      const id = randomUUID();
      chat = {
        source, from, permission, checkoutRoot: baseline?.root,
        id, agent, sessionId: agent === 'claude-code' ? id : undefined, cwd, model: cmd.model,
        effort: effort || undefined, fast: cmd.fast || undefined,
        title: (cmd.text.trim() || files.info.map(f => f.name).join(', ')).replace(/\s+/g, ' ').slice(0, 90), turnId: cmd.turnId, status: 'working', updatedAt: now(),
      };
    } else {
      chat = previous!;
      if (chat.turnId !== cmd.previous || this.live.has(cmd.id)) throw new ChatError(stale);
      if (!chat.sessionId) throw new ChatError('The agent did not create a session. Start a new chat.');
      if (projectDirectory(chat.cwd) !== chat.cwd) throw new ChatError('The project folder has moved.');
      chat.permission = cmd.permission ?? chat.permission ?? 'ask';
      chat.turnId = cmd.turnId;
    }
    const user: TranscriptItem = { kind: 'user', id: cmd.turnId, text: cmd.text, at: now() };
    const live: Live = { chat, turn: { id: cmd.turnId, items: [user], history, permission: chat.permission,
      attachments: files.info.length ? files.info : undefined } };
    this.publish(live, 'working');
    if (baseline) this.recordFiles(chat, baseline.files.map(f => path.join(baseline.root, f.path)), true);
    this.live.set(chat.id, live);
    this.deadline(live, 60_000);
    try {
      const prompt = (cmd.text.trim() ? cmd.text : 'Review the attached files.') + files.context;
      live.runtime = provider(chat, cmd.action === 'send', prompt, event => this.receive(live, event), files.images);
      if (this.live.get(chat.id) !== live) live.runtime.close();
    } catch { this.finish(live, 'Could not start ' + label + '. Check the project and installation.'); }
    return chat;
  }

  close() {
    for (const live of this.live.values()) this.finish(live, lost);
  }
}
