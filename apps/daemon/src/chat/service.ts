import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  canArchiveChat, CHAT_FILE_LIMIT, codexAgentsEnabled, defaultChatPermission, HANDOFF_BUDGETS, nativeChatCommand, parseReplyImageLinks, phoneChatRestriction, phoneChatText, type ChatArchiveRequest,
  EFFORT_CHOICES, MODEL_CHOICES, type ChatAgent, type ChatChanges, type ChatFileChange, type ChatFileInfo, type ChatPreferenceRequest, type ChatCommand, type ChatFrame, type ChatRequest,
  type ChatSlashCommand, type ChatStatus, type ChatSubagent, type ChatSubagentStatus, type ChatSubagentTranscript, type ChatSummary, type ChatTurn, type ChatTurnReviewIntent, type ChatUploadResponse, type EpisodeDTO, type HandoffDestination, type HandoffMode, type HandoffTriggerKind, type TranscriptItem,
} from '@agentvan/shared';
import { readAntigravitySubagentTranscript } from '../adapters/antigravity/subagents.ts';
import { claudeSessionTranscriptState } from '../adapters/claude-code/chat.ts';
import { readClaudeSubagentTranscript } from '../adapters/claude-code/subagents.ts';
import type { TranscriptSummary } from '../adapters/types.ts';
import { indexedTranscript } from '../search.ts';
import type { SessionSource } from './source.ts';
import type { DB } from '../db.ts';
import { addUsage } from '../daily-usage.ts';
import { ToolFailures } from '../loop-warning.ts';
import { filesInProject } from './paths.ts';
import { defaultMode, preferences, projectIdentity, projectRule, projectScope, remember, remembered } from './preferences.ts';
import { readChatGlobalDefaults } from '../settings.ts';
import { resolveGitProject } from '../git-project.ts';
import { AnswerFiles, resolveAnswers } from './questions.ts';
import { checkout, fileDiff } from './changes.ts';
import { exportGit } from './handoffGit.ts';
import { buildHandoffPackage, handoffPrompt, machinePrompt, workspaceStatus, type HandoffSummaryExtras } from '../handoff.ts';
import { prepareAttachments, AttachmentError, type ChatImage } from './attachments.ts';
import { ChatUploads, formatClaimedUploadsPrompt, UploadError, type ClaimedUploads, type UploadTarget } from './uploads.ts';
import type { ReplyImageService } from './replyImages.ts';
import { reviewOptionError } from './reviewOptions.ts';
import { ReviewEvidenceCollector, type ReviewEvidenceResult } from './reviewEvidence.ts';
import { expandHome } from '../util.ts';

export class ChatError extends Error {}
export interface ChatRuntime {
  /** Resolves on the managed child's close event, not a protocol reply. */
  closed?: Promise<void>;
  canSteer?(): boolean;
  steer?(messageId: string, text: string): Promise<void>;
  interrupt(): void;
  close(): void;
}
export type ChatEvent =
  | { type: 'steeringReady' }
  | { type: 'usage'; tokens?: number; costUsd?: number }
  | { type: 'session'; id: string }
  | { type: 'text'; text: string; separate?: boolean }
  | { type: 'edited'; paths: string[]; itemId?: string; changes?: ChatFileChange[]; invalidEvidence?: boolean }
  | { type: 'tool'; name: string; detail: string; key?: string; files?: string[]; subagentId?: string; callSignature?: string }
  | { type: 'result'; key: string; status: string; files?: string[]; subagentId?: string }
  | {
      type: 'subagent';
      id: string;
      childId?: string;
      role?: string;
      description?: string;
      activity?: string;
      status?: ChatSubagentStatus;
      model?: string;
      tokens?: number;
      item?:
        | { kind: 'user'; text: string }
        | { kind: 'assistant'; text: string; separate?: boolean }
        | { kind: 'tool'; key?: string; name: string; detail: string; files?: string[] }
        | { kind: 'result'; key: string; status: string; files?: string[] }
        | { kind: 'marker'; label: string };
    }
  | { type: 'commands'; commands: ChatSlashCommand[] }
  | { type: 'artifact'; path: string }
  | { type: 'request'; request: ChatRequest; answer: (allow: boolean, answers?: string[][], automatic?: boolean, ownsImage?: (file: string) => boolean) => void }
  | { type: 'cancel'; id: string }
  | { type: 'end'; error?: string; errorKind?: HandoffTriggerKind; sessionMissing?: boolean };
export interface ChatProviderOptions {
  /** Trusted per-turn directory containing staged uploaded files for this turn only. */
  addDir?: string;
  outputDir?: string;
}
function providerOptions(addDir?: string, outputDir?: string): ChatProviderOptions | undefined {
  if (!addDir && !outputDir) return undefined;
  return { ...(addDir && { addDir }), ...(outputDir && { outputDir }) };
}

export type ChatProvider = (
  chat: ChatSummary,
  resume: boolean,
  text: string,
  emit: (event: ChatEvent) => void,
  images: ChatImage[],
  options?: ChatProviderOptions,
) => ChatRuntime;

type Pending = Extract<ChatEvent, { type: 'request' }> & { timer: NodeJS.Timeout };
type PhoneInput = { grant: string; authorized: () => boolean };
const background = (r: ChatRequest) => r.tool === 'AskUserQuestion' && r.blocking === false;

export type ChatActivityEvent =
  | { type: 'task_started'; chat: ChatSummary; turnId: string }
  | { type: 'task_completed' | 'task_failed' | 'task_stopped'; chat: ChatSummary; turnId: string; durationMs?: number }
  | { type: 'approval_requested' | 'question_received'; chat: ChatSummary; turnId: string; requestId: string; tool: string }
  | { type: 'approval_approved' | 'approval_denied' | 'question_answered'; chat: ChatSummary; turnId: string; requestId: string; tool: string }
  | { type: 'request_resolved'; chat: ChatSummary; turnId: string; requestId?: string };

function chatRequestTool(request: ChatRequest): string {
  if (request.tool === 'ClaudeTool' || request.tool === 'CodexTool' || request.tool === 'AntigravityTool') {
    return request.name;
  }
  return request.tool;
}

interface SubagentLiveBuffer {
  items: TranscriptItem[];
  tools: Map<string, Extract<TranscriptItem, { kind: 'tool' }>>;
}

export interface ChatReviewTurnLaunch {
  chat: ChatSummary;
  turnId: string;
  action: 'create' | 'send';
  isLocalDirectSend: boolean;
  intent?: ChatTurnReviewIntent;
}

export interface ChatReviewHooks {
  /** Decide whether this turn should capture review evidence. Never throws into author flow. */
  prepareTurn(launch: ChatReviewTurnLaunch): { enabled: boolean; signal?: AbortSignal } | null;
  /** Called right after the turn row is first persisted (e.g., to save auto-review consent on new chats). */
  onTurnStarted?(chat: ChatSummary, turnId: string): void;
  /** Reserve the review record before publishing the final turn. Returns a jobId when dispatch should follow. */
  beforePublishSuccess?(chat: ChatSummary, turnId: string, result: ReviewEvidenceResult): string | undefined;
  /** Dispatch an already-reserved review after the final turn is published (never awaited). */
  afterPublishSuccess?(jobId: string): void;
  /** Notify when a turn ends without succeeding (error, stop, etc.). */
  onTurnAborted?(chat: ChatSummary, turnId: string): void;
}

interface Live {
  failures?: ToolFailures;
  chat: ChatSummary;
  startedAt: number;
  holdQueue?: boolean;
  restartingCodex?: boolean;
  hasProviderOutput?: boolean;
  claudeRetry?: { prompt: string; images: ChatImage[]; addDir?: string };
  turn: ChatTurn;
  runtime?: ChatRuntime;
  project?: string;
  uploads: AnswerFiles;
  claimedUploads?: ClaimedUploads;
  pathFragments?: Map<{ text: string }, string>;
  uploadDigest?: string;
  outputDir?: string;
  registeredOutputs: Set<string>;
  reviewCollector?: ReviewEvidenceCollector;
  queue: Pending[];
  blocked: Map<string, { item: Extract<TranscriptItem, { kind: 'marker' }>; count: number }>;
  tools: Map<string, Extract<TranscriptItem, { kind: 'tool' }>>;
  subagents: Map<string, ChatSubagent>;
  subagentItems: Map<string, SubagentLiveBuffer>;
  subagentMetricChecks: Map<string, number>;
  steering?: string;
  notified?: string;
  timeout?: NodeJS.Timeout;
  flush?: NodeJS.Timeout;
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const subagentIdPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_SUBAGENT_ITEMS = 200;
const MAX_RECENT_SUBAGENTS = 100;
const SUBAGENT_METRIC_THROTTLE_MS = 2000;
const TURN_TIMEOUT_MS = 5 * 60_000;
const now = () => new Date().toISOString();
const lost = 'Connection to the agent was lost. Check the working tree before sending a follow-up.';
const stale = 'This turn has changed. Check the latest conversation before trying again.';

export function projectDirectory(raw: string): string {
  if (typeof raw !== 'string' || !path.isAbsolute(expandHome(raw))) throw new ChatError('Choose a project folder.');
  try {
    const cwd = fs.realpathSync(expandHome(raw));
    if (fs.statSync(cwd).isDirectory()) return cwd;
  } catch { /* Report missing and inaccessible folders identically. */ }
  throw new ChatError('Project folder unavailable.');
}

function validateModelOptions(agent: ChatAgent, model: unknown, effort: unknown, fast: unknown) {
  if (model !== undefined && (typeof model !== 'string' || (model !== '' && (agent === 'claude-code'
    ? !MODEL_CHOICES.some(m => m.value === model) && !/^claude-[a-zA-Z0-9._\-\[\]]{1,92}$/.test(model)
    : !/^[a-zA-Z0-9][a-zA-Z0-9._\-\[\]]{0,99}$/.test(model))))) throw new ChatError('Invalid model.');
  if (effort !== undefined && (typeof effort !== 'string' || (effort !== '' && (agent === 'claude-code'
    ? !EFFORT_CHOICES.some(e => e.value === effort)
    : !/^[a-z]{1,16}$/.test(effort))))) throw new ChatError('Invalid effort.');
  if ((fast !== undefined && typeof fast !== 'boolean') || (fast && agent !== 'codex')) {
    throw new ChatError('Invalid speed.');
  }
}

function decode(raw: string): ChatSummary {
  const chat = JSON.parse(raw) as ChatSummary;
  // Existing preview records predate the agent selector.
  chat.agent ??= 'claude-code';
  if (chat.agent === 'claude-code') chat.sessionId ??= chat.id;
  const git = resolveGitProject(chat.cwd);
  if (git?.isWorktree && !git.bareMain) {
    chat.repoRoot ??= git.repoRoot;
    if (git.branch) chat.worktreeBranch = git.branch;
  }
  return chat;
}

const DEFAULT_ANTIGRAVITY_COMMANDS: ChatSlashCommand[] = [
  { name: 'plan', description: 'Plan carefully before executing changes' },
  { name: 'goal', description: 'Pursue an objective autonomously until verified', hint: '<objective>' },
  { name: 'boost', description: 'Deep planning, multiple perspectives and verification' },
  { name: 'compact', description: 'Compact conversation context' },
  { name: 'clear', description: 'Start a fresh session' },
];

export class ChatService {
  private live = new Map<string, Live>();
  private events = new EventEmitter();
  // Only live queue entries can auto-run. Never serialize device credentials or callbacks.
  private phoneQueue = new WeakMap<object, PhoneInput>();
  private chatCommands = new Map<string, ChatSlashCommand[]>();
  private recentSubagents = new Map<string, { items: TranscriptItem[]; model?: string; tokens?: number }>();

  private chatUploads: ChatUploads;
  private reviewHooks?: ChatReviewHooks;

  constructor(
    private db: DB,
    private providers: Partial<Record<ChatAgent, ChatProvider>>,
    private changed: (chat: ChatSummary, request?: ChatRequest) => void,
    private resolveSource?: (id: string) => SessionSource | undefined,
    private uploadRoot?: string,
    private antigravityBrainDir?: string,
    private claudeProjectsDir?: string,
    chatUploads?: ChatUploads,
    reviewHooks?: ChatReviewHooks,
    private replyImages?: ReplyImageService,
    private agentEvents?: import('../agent-events.ts').AgentEvents,
    private gate?: import('../launch-gate.ts').LaunchGate,
  ) {
    if (agentEvents) this.onActivity(event => agentEvents.chat(event));
    gate?.register(() => [...this.live.values()].map(live => {
      const { id, agent, turnId } = live.chat;
      const closed = live.runtime?.closed;
      return {
        id: 'chat:' + id + ':' + turnId, kind: 'chat', label: agent + ' · ' + id.slice(0, 8),
        stop: async () => {
          if (this.live.get(id) === live && live.chat.status !== 'stopping') {
            this.command({ action: 'stop', id, turnId });
          }
          if (!closed) return 'unverified';
          await closed;
          const saved = this.get(id);
          if (this.live.get(id) === live || saved.turnId !== turnId) return 'unverified';
          if (saved.status === 'ready') return 'completed';
          return saved.status === 'stopped' || saved.status === 'error' ? 'stopped' : 'unverified';
        },
      };
    }));
    gate?.onLock(() => {
      for (const live of this.live.values()) {
        live.holdQueue = true;
        live.claudeRetry = undefined;
        live.project = undefined;
        for (const pending of [...live.queue]) {
          if (!live.queue.includes(pending)) continue;
          this.resolve(live, pending, 'Blocked by launch lock');
          this.events.emit('activity', { type: 'request_resolved', chat: live.chat, turnId: live.turn.id, requestId: pending.request.id } satisfies ChatActivityEvent);
          try { pending.answer(false, undefined, true); } catch { /* Provider already disconnected. */ }
        }
      }
    });
    this.chatUploads = chatUploads ?? new ChatUploads(
      uploadRoot ? path.join(path.dirname(uploadRoot), 'chat-uploads') : path.join(os.tmpdir(), 'agentvan-chat-uploads'),
    );
    this.reviewHooks = reviewHooks;
  }

  setReviewHooks(hooks?: ChatReviewHooks) {
    this.reviewHooks = hooks;
  }

  beginUpload(): () => void {
    return this.chatUploads.beginUpload();
  }

  stageUpload(opts: {
    name: unknown;
    bytes: Buffer;
    turnId: unknown;
    action: unknown;
    chatId?: unknown;
    cwd?: unknown;
  }): ChatUploadResponse {
    if (typeof opts.turnId !== 'string' || !uuid.test(opts.turnId)) {
      throw new UploadError('Invalid turn.', 400);
    }
    if (this.db.prepare<[string], string>('SELECT id FROM chat_turns WHERE id = ?').get(opts.turnId)) {
      throw new UploadError('This turn already exists. Start a new send.', 409);
    }
    let target: UploadTarget;
    if (opts.action === 'send') {
      if (typeof opts.chatId !== 'string' || !opts.chatId.trim() || opts.cwd !== undefined) {
        throw new UploadError('Invalid chat target.', 400);
      }
      const chat = this.get(opts.chatId);
      if (chat.agent !== 'claude-code') {
        throw new UploadError('External file uploads are supported only in local Claude Chat.', 400);
      }
      this.chatUploads.assertOutsideProject(chat.cwd);
      target = { action: 'send', chatId: chat.id };
    } else if (opts.action === 'create') {
      if (typeof opts.cwd !== 'string' || !opts.cwd.trim() || opts.chatId !== undefined) {
        throw new UploadError('Choose a project folder.', 400);
      }
      target = { action: 'create', cwd: projectDirectory(opts.cwd) };
      this.chatUploads.assertOutsideProject(target.cwd);
    } else {
      throw new UploadError('Invalid upload action.', 400);
    }
    // A previously started chat may already have access to the parent directory.
    for (const { chat } of this.live.values()) this.chatUploads.assertOutsideProject(chat.cwd);
    return this.chatUploads.stage({ name: opts.name, bytes: opts.bytes, turnId: opts.turnId, target });
  }

  cancelUpload(id: string): boolean {
    return this.chatUploads.cancel(id);
  }

  sweepUploads(): number {
    return this.chatUploads.sweep();
  }

  private uploadIdsDigest(ids: readonly string[]): string {
    return createHash('sha256').update(ids.join('\0')).digest('hex');
  }

  private displayText(live: Live, text: string): string {
    const afterAnswer = live.uploads.display(text);
    return live.claimedUploads ? live.claimedUploads.display(afterAnswer) : afterAnswer;
  }

  // Keep incomplete paths out of streamed frames until the next chunk disambiguates them.
  private appendAssistant(live: Live, item: { text: string }, chunk: string) {
    const uploads = live.claimedUploads;
    if (!uploads) {
      item.text += chunk;
      return;
    }
    const text = (live.pathFragments?.get(item) ?? '') + chunk;
    live.pathFragments?.delete(item);
    const paths = uploads.files.map(file => file.path);
    const max = Math.max(...paths.map(file => file.length));
    let end = text.length;
    for (let i = Math.max(0, end - max); i < end; i++) {
      if (text[i] !== uploads.dir[0]) continue;
      const tail = text.slice(i);
      if (paths.some(file => tail.length < file.length && file.startsWith(tail))) {
        (live.pathFragments ??= new Map()).set(item, tail);
        end = i;
        break;
      }
    }
    item.text += this.displayText(live, text.slice(0, end));
  }

  private displayFiles(live: Live, files?: string[]): string[] | undefined {
    if (!files) return undefined;
    return files.map(file => this.displayText(live, file));
  }

  private cacheSubagent(chatId: string, subId: string, entry: { items: TranscriptItem[]; model?: string; tokens?: number }) {
    const key = `${chatId}:${subId}`;
    this.recentSubagents.delete(key);
    this.recentSubagents.set(key, entry);
    if (this.recentSubagents.size > MAX_RECENT_SUBAGENTS) {
      const oldest = this.recentSubagents.keys().next().value;
      if (oldest) this.recentSubagents.delete(oldest);
    }
  }

  commandsFor(chatId?: string, agent?: ChatAgent): ChatSlashCommand[] {
    if (chatId) {
      const own = this.chatCommands.get(chatId);
      if (own?.length) return own;
    }
    // ACP updates can contain project-specific commands. Never share them with another chat.
    if (agent === 'antigravity') return DEFAULT_ANTIGRAVITY_COMMANDS;
    return [];
  }

  private codexMetrics(sub: ChatSubagent) {
    if (!sub.parentThreadId) return;
    const raw = this.db.prepare<[string], string>(
      "SELECT summary FROM sessions WHERE id = ? AND agent_kind = 'codex'",
    ).pluck().get(sub.id);
    if (!raw) return;
    const summary: TranscriptSummary = JSON.parse(raw);
    const child = summary.codexSubagent;
    if (child?.id !== sub.id || child.parentId !== sub.parentThreadId) return;
    return { model: summary.model ?? undefined, tokens: child.tokens, role: child.role, activity: child.activity };
  }

  // App Server can report only the parent lifecycle. The indexer sees the child's own rollout.
  codexSessionUpdated(id: string) {
    for (const live of this.live.values()) {
      const sub = live.subagents.get(id);
      if (!sub?.parentThreadId || sub.status !== 'running') continue;
      const metrics = this.codexMetrics(sub);
      if (metrics) this.receive(live, { type: 'subagent', id, ...metrics });
    }
  }

  async subagentTranscript(chatId: string, childId: string): Promise<ChatSubagentTranscript> {
    const chat = this.get(chatId);
    if (!subagentIdPattern.test(childId)) {
      throw new ChatError('Subagent transcript unavailable.');
    }
    const live = this.live.get(chatId);
    const findSubagent = (turn: ChatTurn) =>
      turn.subagents?.find(s => s.id === childId || s.childId === childId);
    const hasToolRef = (turn: ChatTurn) =>
      turn.items.some(item => item.kind === 'tool' && item.subagentId === childId);

    let meta: ChatSubagent | undefined = live ? findSubagent(live.turn) : undefined;
    let owns = !!meta || (!!live && hasToolRef(live.turn));
    if (!owns) {
      const rows = this.db.prepare<[string], string>('SELECT data FROM chat_turns WHERE chat_id = ? ORDER BY rowid DESC').pluck().all(chatId);
      for (const raw of rows) {
        const turn = JSON.parse(raw) as ChatTurn;
        const matched = findSubagent(turn);
        if (matched) {
          meta = matched;
          owns = true;
          break;
        }
        if (hasToolRef(turn)) {
          owns = true;
          break;
        }
      }
    }
    if (!owns) throw new ChatError('Subagent transcript unavailable.');

    const primaryId = meta?.id ?? childId;
    const diskId = meta?.childId ?? childId;
    const liveBuffer = live?.subagentItems.get(primaryId);
    const recent = this.recentSubagents.get(`${chatId}:${primaryId}`) ?? this.recentSubagents.get(`${chatId}:${diskId}`);
    const memoryItems = liveBuffer?.items ?? recent?.items;

    let disk: ChatSubagentTranscript | undefined;
    if (chat.agent === 'antigravity') {
      disk = await readAntigravitySubagentTranscript(diskId, this.antigravityBrainDir);
    } else if (chat.agent === 'claude-code') {
      disk = await readClaudeSubagentTranscript(chat.sessionId ?? chat.id, diskId, this.claudeProjectsDir);
      if (disk) {
        const redact = this.chatUploads.transcriptRedactor();
        for (const item of disk.items) {
          if (item.kind === 'tool') {
            item.summary = redact(item.summary);
            if (item.files) item.files = item.files.map(redact);
          } else if (item.kind === 'marker') item.label = redact(item.label);
          else item.text = redact(item.text);
        }
      }
    } else if (chat.agent === 'codex' && meta) {
      const metrics = this.codexMetrics(meta);
      if (metrics) disk = { childId: meta.id, ...metrics, items: indexedTranscript(this.db, meta.id, MAX_SUBAGENT_ITEMS) };
    }

    if (live && meta && disk) {
      let updated = false;
      if (disk.model && disk.model !== meta.model) { meta.model = disk.model; updated = true; }
      if (disk.tokens !== undefined && (meta.tokens === undefined || disk.tokens > meta.tokens)) {
        meta.tokens = disk.tokens;
        updated = true;
      }
      if (updated) live.flush ??= setTimeout(() => this.publish(live), 50);
    }

    const items = chat.agent === 'antigravity'
      ? (disk?.items.length ? disk.items : memoryItems)
      : (liveBuffer?.items.length && liveBuffer.items.length >= (disk?.items.length ?? 0)
        ? liveBuffer.items
        : disk?.items.length ? disk.items : memoryItems);

    if (!items && !meta) throw new ChatError('Subagent transcript is not ready yet.');

    const model = meta?.model ?? disk?.model ?? recent?.model;
    const tokens = meta?.tokens !== undefined || disk?.tokens !== undefined
      ? Math.max(meta?.tokens ?? 0, disk?.tokens ?? 0)
      : recent?.tokens;

    return {
      childId: primaryId,
      ...(meta?.role ? { role: meta.role } : {}),
      ...(meta?.description ? { description: meta.description } : {}),
      ...(meta?.activity ? { activity: meta.activity } : {}),
      ...(meta?.status ? { status: meta.status } : {}),
      ...(meta?.startedAt ? { startedAt: meta.startedAt } : {}),
      ...(meta?.endedAt ? { endedAt: meta.endedAt } : {}),
      ...(model ? { model } : {}),
      ...(tokens !== undefined && tokens > 0 ? { tokens } : {}),
      items: (items ?? []).slice(-MAX_SUBAGENT_ITEMS),
    };
  }

  preferences(cmd: ChatPreferenceRequest) {
    if (!cmd || (cmd.agent !== 'codex' && cmd.agent !== 'claude-code' && cmd.agent !== 'antigravity' && cmd.agent !== 'gemini')) throw new ChatError('Choose a chat agent.');
    const dir = projectDirectory(cmd.cwd);
    const result = preferences(this.db, projectScope(dir, cmd.agent), cmd);
    if (!result) throw new ChatError('Check the project folder and permission mode.');
    return result;
  }

  // Call once the daemon owns the listening port. A second launch that fails to bind
  // must never mark the running daemon's active chats as interrupted.
  recover() {
    if (this.uploadRoot) AnswerFiles.recover(this.uploadRoot);
    this.chatUploads.recover();
    for (const chat of this.list()) {
      if (['working', 'approval', 'stopping'].includes(chat.status)) {
        const turn = this.readTurn(chat.turnId);
        try {
          this.replyImages?.reconcileInterruptedTurn(chat, turn);
        } catch {
          console.warn('Could not reconcile interrupted turn images.');
        }
        if (turn.subagents?.length) {
          const endedAt = now();
          for (const sub of turn.subagents) {
            if (sub.status === 'running') {
              sub.status = 'stopped';
              sub.endedAt ??= endedAt;
              this.agentEvents?.child(chat, sub);
            }
          }
        }
        const recovered: ChatSummary = { ...chat, permission: chat.permission === 'full' ? 'supervised' : chat.permission, status: 'error' };
        this.save(recovered, { ...turn, error: lost });
        this.events.emit('activity', { type: 'request_resolved', chat: recovered, turnId: chat.turnId } satisfies ChatActivityEvent);
        this.events.emit('activity', { type: 'task_failed', chat: recovered, turnId: chat.turnId } satisfies ChatActivityEvent);
      }
    }
    try {
      this.replyImages?.recover();
    } catch {
      // A storage failure during the optional sweep must not abort daemon startup.
      console.warn('Could not clean up reply image storage.');
    }
  }

  available(): ChatAgent[] {
    return (['claude-code', 'codex', 'antigravity', 'gemini'] as const).filter(agent => this.providers[agent]);
  }

  activeChats() {
    return Array.from(this.live.values(), live => live.chat);
  }

  list(): ChatSummary[] {
    return this.db.prepare<[], string>('SELECT summary FROM chats').pluck().all().map(decode);
  }

  setArchived(cmd: ChatArchiveRequest) {
    if (!Array.isArray(cmd?.chats) || !cmd.chats.length || typeof cmd.archived !== 'boolean') {
      throw new ChatError('Select chats to archive or restore.');
    }
    // Apply exactly the selection the user saw, even if a new chat has since joined the project.
    const changed = this.db.transaction(() => {
      const update = this.db.prepare('UPDATE chats SET summary = ? WHERE id = ?');
      const result: ChatSummary[] = [];
      for (const item of cmd.chats) {
        if (typeof item?.id !== 'string') throw new ChatError('Invalid chat.');
        const chat = this.get(item.id);
        if (chat.turnId !== item.turnId || !canArchiveChat(chat.status)) {
          throw new ChatError('A selected chat has new activity. Review the list and try again.');
        }
        if (!!chat.archived === cmd.archived) continue;
        chat.archived = cmd.archived;
        update.run(JSON.stringify(chat), chat.id);
        result.push(chat);
      }
      return result;
    })();
    for (const chat of changed) {
      this.changed(chat);
      if (this.events.listenerCount(chat.id)) {
        this.events.emit(chat.id, { type: 'turn', chat, turn: this.readTurn(chat.turnId) } satisfies ChatFrame);
      }
    }
  }

  /**
   * Permanently deletes an idle chat, its stored turns, and any unreferenced managed image blobs.
   * Never modifies or deletes source files in the project directory.
   */
  deleteChat(id: string): { removedRefs: number; removedBlobs: number } {
    const chat = this.get(id);
    if (this.live.has(id) || !canArchiveChat(chat.status)) {
      throw new ChatError('Wait for the active turn to finish before deleting this chat.');
    }
    this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM chat_messages_fts WHERE rowid IN (SELECT id FROM chat_messages WHERE chat_id = ?)')
        .run(id);
      this.db.prepare('DELETE FROM chat_messages WHERE chat_id = ?').run(id);
      this.db.prepare('DELETE FROM chat_turns WHERE chat_id = ?').run(id);
      this.db.prepare('DELETE FROM chats WHERE id = ?').run(id);
    })();
    this.agentEvents?.changed();
    return this.replyImages?.deleteConversation('chat', id) ?? { removedRefs: 0, removedBlobs: 0 };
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

  private save(chat: ChatSummary, turn: ChatTurn, uploadDigest?: string) {
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO chats VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET summary = excluded.summary')
        .run(chat.id, JSON.stringify(chat));
      this.db.prepare('INSERT INTO chat_turns VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data')
        .run(turn.id, chat.id, JSON.stringify(turn));
      if (uploadDigest) {
        this.db.prepare('INSERT INTO chat_upload_receipts (turn_id, digest) VALUES (?, ?) ON CONFLICT(turn_id) DO NOTHING')
          .run(turn.id, uploadDigest);
      }
    })();
    this.events.emit('saved', chat, turn);
  }

  onSaved(listener: (chat: ChatSummary, turn: ChatTurn) => void) {
    this.events.on('saved', listener);
    return () => { this.events.off('saved', listener); };
  }

  turns(id: string): ChatTurn[] {
    this.get(id);
    const live = this.live.get(id);
    const rows = this.db.prepare<[string], string>('SELECT data FROM chat_turns WHERE chat_id = ? ORDER BY rowid')
      .pluck().all(id).map(raw => JSON.parse(raw) as ChatTurn);
    if (live && rows.length) rows[rows.length - 1] = live.turn;
    return rows;
  }

  subscribe(id: string, send: (frame: ChatFrame) => void) {
    const chat = this.get(id);
    const live = this.live.get(id);
    const turns = this.db.prepare<[string], string>('SELECT data FROM chat_turns WHERE chat_id = ? ORDER BY rowid')
      .pluck().all(id).map(raw => JSON.parse(raw) as ChatTurn);
    if (live) turns[turns.length - 1] = live.turn;
    const commands = this.commandsFor(id, chat.agent);
    send({
      type: 'snapshot',
      chat,
      turns,
      canSteer: this.canSteer(live),
      pending: live?.queue[0]?.request,
      pendingCount: live?.queue.length ?? 0,
      ...(commands.length ? { commands } : {}),
    });
    this.events.on(id, send);
    return () => { this.events.off(id, send); };
  }

  onRequest(listener: (chat: ChatSummary, request: ChatRequest) => void) {
    this.events.on('request', listener);
    return () => { this.events.off('request', listener); };
  }

  onIdle(listener: (chat: ChatSummary) => void) {
    this.events.on('idle', listener);
    return () => { this.events.off('idle', listener); };
  }

  onActivity(listener: (event: ChatActivityEvent) => void) {
    this.events.on('activity', listener);
    return () => { this.events.off('activity', listener); };
  }

  // Unlike the desktop subscription, only expose the in-progress turn to the caller.
  followTurn(id: string, listener: (frame: Extract<ChatFrame, { type: 'turn' }>) => void) {
    const live = this.live.get(id);
    if (!live) return;
    listener({ type: 'turn', chat: live.chat, turn: live.turn });
    const current = (frame: Extract<ChatFrame, { type: 'turn' }>) => {
      if (frame.turn.id === live.turn.id) listener(frame);
    };
    this.events.on(id, current);
    return () => { this.events.off(id, current); };
  }

  pending(id: string) {
    return this.live.get(id)?.queue[0]?.request;
  }

  private canSteer(live?: Live) {
    return !!live?.runtime?.steer && !live.steering && this.live.get(live.chat.id) === live && live.chat.status !== 'stopping' &&
      (live.runtime.canSteer?.() ?? live.chat.agent === 'codex');
  }

  phoneControls(chat: ChatSummary) {
    if (chat.agent === 'gemini') {
      return { restriction: undefined, canQueue: false, canSteer: false, queuedCount: undefined };
    }
    const live = this.live.get(chat.id);
    const profile = live?.turn.antigravityProfile ?? chat.antigravityProfile ??
      live?.turn.codexProfile ?? chat.codexProfile ?? chat.claudeProfile;
    const restriction = phoneChatRestriction(profile, chat.permission);
    const canQueue = !restriction && chat.status === 'working' &&
      !!live && live.turn.id === chat.turnId && !live.queue.length;
    return { restriction, canQueue, canSteer: canQueue && this.canSteer(live),
      queuedCount: live?.turn.queued?.length };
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

  private resetFailures(live: Live) {
    live.failures?.reset();
    if (live.chat.loopWarning) {
      delete live.chat.loopWarning;
      this.publish(live, live.chat.status);
    }
  }

  private publish(live: Live, status?: ChatStatus) {
    clearTimeout(live.flush);
    live.flush = undefined;
    const { chat, turn, queue } = live;
    const pending = queue[0]?.request;
    if (status) {
      chat.status = status;
      chat.updatedAt = now();
      this.save(chat, turn, live.uploadDigest);
      const next = pending?.id === live.notified ? undefined : pending;
      this.changed(chat, next);
      if (next) this.events.emit('request', chat, next);
      live.notified = pending?.id;
    }
    const commands = this.commandsFor(chat.id, chat.agent);
    this.events.emit(chat.id, {
      type: 'turn',
      chat,
      turn,
      pending,
      canSteer: this.canSteer(live),
      pendingCount: queue.length,
      ...(commands.length ? { commands } : {}),
    } satisfies ChatFrame);
  }

  private clearQueue(live: Live) {
    for (const entry of live.queue) clearTimeout(entry.timer);
    live.queue.length = 0;
  }

  private resolve(live: Live, entry: Pending, label: string, answers?: string[][], metadata?: ChatFileInfo[][], phoneGrant?: string) {
    clearTimeout(entry.timer);
    live.queue.splice(live.queue.indexOf(entry), 1);
    const responses = entry.request.tool === 'AskUserQuestion'
      ? entry.request.questions.map((q, i) => ({ question: q.question, answer: answers?.[i]?.join(', '),
        ...(metadata?.[i]?.length && { attachments: metadata[i] }) })) : undefined;
    live.turn.items.push({ kind: 'marker', id: randomUUID(), at: now(), responses, phoneGrant: responses ? phoneGrant : undefined,
      label: responses ? label : (entry.request.tool === 'ClaudeTool' || entry.request.tool === 'CodexTool' || entry.request.tool === 'AntigravityTool' ? entry.request.name : entry.request.tool) + ' · ' + label });
    if (!live.queue.length) this.deadline(live, TURN_TIMEOUT_MS);
    this.publish(live, live.queue.length ? 'approval' : 'working');
  }

  private captureImages(live: Live, final = false) {
    if (!this.replyImages) return;
    try {
      if (final) this.replyImages.captureTurn(live.chat, live.turn, live.outputDir, live.registeredOutputs);
      else this.replyImages.captureTurnIncremental(live.chat, live.turn, live.outputDir, live.registeredOutputs);
    } catch {
      // Image I/O is best effort. Always publish the text and final turn state.
      console.warn('Could not capture reply images.');
    } finally {
      if (final && live.outputDir) this.replyImages.releaseTurnOutput(live.turn.id);
    }
  }

  private finish(live: Live, error?: string, errorKind?: HandoffTriggerKind) {
    if (this.live.get(live.chat.id) !== live) return;
    this.live.delete(live.chat.id);
    clearTimeout(live.timeout);
    this.clearQueue(live);
    live.claudeRetry = undefined;
    for (const [item, tail] of live.pathFragments ?? []) item.text += this.displayText(live, tail);
    live.pathFragments = undefined;
    if (error) live.turn.error = this.displayText(live, error);
    live.uploads.close();
    live.claimedUploads?.release();
    live.claimedUploads = undefined;
    live.runtime?.close();
    this.captureImages(live, true);
    if (errorKind) live.turn.errorKind = errorKind;
    const stopped = live.chat.status === 'stopping';
    if (stopped) live.turn.items.push({ kind: 'marker', id: randomUUID(), label: 'Stopped', at: now() });
    if (live.turn.subagents?.length) {
      const finalStatus: ChatSubagentStatus = stopped ? 'stopped' : error ? 'failed' : 'completed';
      const finishedAt = now();
      for (const sub of live.turn.subagents) {
        if (sub.status === 'running') {
          sub.status = finalStatus;
          sub.endedAt ??= finishedAt;
          this.agentEvents?.child(live.chat, sub);
        }
        const captured = live.subagentItems.get(sub.id);
        if (captured?.items.length) {
          const snapshot = { items: captured.items.slice(-MAX_SUBAGENT_ITEMS), model: sub.model, tokens: sub.tokens };
          this.cacheSubagent(live.chat.id, sub.id, snapshot);
          if (sub.childId && sub.childId !== sub.id) this.cacheSubagent(live.chat.id, sub.childId, snapshot);
        }
      }
    }
    if (live.chat.permission === 'full') live.chat.permission = 'supervised';
    const queued = live.turn.queued;
    const next = !live.holdQueue && !this.gate?.blocked && !error && !stopped && live.chat.sessionId && queued?.[0];
    if (next) delete live.turn.queued;
    let reviewJobId: string | undefined;
    if (live.reviewCollector) {
      if (!error && !stopped) {
        const result = live.reviewCollector.freeze();
        live.reviewCollector = undefined;
        try {
          reviewJobId = this.reviewHooks?.beforePublishSuccess?.(live.chat, live.turn.id, result);
        } catch {
          // A review storage error must never fail the author turn.
        }
      } else {
        this.abortReview(live);
      }
    }
    this.publish(live, error ? 'error' : stopped ? 'stopped' : 'ready');
    if (reviewJobId) {
      try {
        this.reviewHooks?.afterPublishSuccess?.(reviewJobId);
      } catch {
        // Never fail the author turn after publish.
      }
    }
    const durationMs = Math.max(0, Date.now() - live.startedAt);
    this.events.emit('activity', { type: 'request_resolved', chat: live.chat, turnId: live.turn.id } satisfies ChatActivityEvent);
    this.events.emit('activity', {
      type: error ? 'task_failed' : stopped ? 'task_stopped' : 'task_completed',
      chat: live.chat,
      turnId: live.turn.id,
      durationMs,
    } satisfies ChatActivityEvent);
    if (next) {
      try {
        const phone = this.phoneQueue.get(next);
        if (phone && !phone.authorized()) throw new ChatError(stale);
        this.command({ action: 'send', id: live.chat.id, previous: live.turn.id, turnId: next.id, text: next.text,
          claudeProfile: live.chat.claudeProfile, codexProfile: live.chat.codexProfile, antigravityProfile: live.chat.antigravityProfile },
          undefined, queued!.slice(1), phone?.grant, true);
      } catch {
        live.turn.queued = queued;
        live.turn.error = 'Could not start the queued message. Review and send it again.';
        this.publish(live, 'error');
        this.events.emit('idle', live.chat);
      }
    } else if (error !== lost) this.events.emit('idle', live.chat);
  }

  private applySubagentEvent(live: Live, event: Extract<ChatEvent, { type: 'subagent' }>) {
    let entry = live.subagents.get(event.id);
    if (!entry) {
      for (const existing of live.subagents.values()) {
        if (existing.childId === event.id || (event.childId && (existing.id === event.childId || existing.childId === event.childId))) {
          entry = existing;
          break;
        }
      }
    }
    const timestamp = now();
    const safeDescription = event.description ? this.displayText(live, event.description) : undefined;
    const oldStatus = entry?.status;
    const safeActivity = event.activity ? this.displayText(live, event.activity) : undefined;
    if (!entry) {
      entry = {
        id: event.id,
        ...(live.chat.agent === 'codex' && { parentThreadId: live.chat.sessionId }),
        ...(event.childId ? { childId: event.childId } : {}),
        role: event.role?.trim() || 'subagent',
        ...(safeDescription ? { description: safeDescription } : {}),
        ...(safeActivity ? { activity: safeActivity } : {}),
        status: event.status ?? 'running',
        startedAt: timestamp,
        ...(event.status && event.status !== 'running' ? { endedAt: timestamp } : {}),
        ...(event.model ? { model: event.model } : {}),
        ...(event.tokens !== undefined && event.tokens > 0 ? { tokens: event.tokens } : {}),
        itemCount: 0,
      };
      live.subagents.set(entry.id, entry);
      live.turn.subagents ??= [];
      live.turn.subagents.push(entry);
      // A short child can be indexed before its spawn result reaches the parent.
      if (entry.parentThreadId) {
        const metrics = this.codexMetrics(entry);
        if (metrics) {
          entry.model = metrics.model ?? entry.model;
          entry.tokens = Math.max(metrics.tokens ?? 0, entry.tokens ?? 0) || undefined;
          entry.activity ??= metrics.activity;
          if (entry.role === 'subagent' && metrics.role) entry.role = metrics.role;
        }
      }
    } else {
      if (event.childId) entry.childId = event.childId;
      const incomingRole = event.role?.trim();
      const genericRoles = new Set(['subagent', 'local_agent']);
      if (incomingRole && (genericRoles.has(entry.role) || !genericRoles.has(incomingRole))) {
        entry.role = incomingRole;
      }
      if (safeDescription && !entry.description) entry.description = safeDescription;
      if (safeActivity) entry.activity = safeActivity;
      if (event.model) entry.model = event.model;
      if (event.tokens !== undefined && (entry.tokens === undefined || event.tokens > entry.tokens)) {
        entry.tokens = event.tokens;
      }
      if (event.status) {
        entry.status = event.status;
        if (event.status === 'running') delete entry.endedAt;
        else entry.endedAt ??= timestamp;
      }
    }

    if (entry.status !== oldStatus) this.agentEvents?.child(live.chat, entry);
    if (event.item) {
      let buffer = live.subagentItems.get(entry.id);
      if (!buffer) {
        buffer = { items: [], tools: new Map() };
        live.subagentItems.set(entry.id, buffer);
      }
      const itemBase = { id: randomUUID(), at: timestamp };
      if (event.item.kind === 'user') {
        buffer.items.push({ ...itemBase, kind: 'user', text: this.displayText(live, event.item.text) });
      } else if (event.item.kind === 'assistant') {
        const last = buffer.items.at(-1);
        if (!event.item.separate && last?.kind === 'assistant') {
          this.appendAssistant(live, last, event.item.text);
        } else {
          const item = { ...itemBase, kind: 'assistant' as const, text: '' };
          this.appendAssistant(live, item, event.item.text);
          buffer.items.push(item);
        }
      } else if (event.item.kind === 'tool') {
        const toolItem: Extract<TranscriptItem, { kind: 'tool' }> = {
          ...itemBase,
          kind: 'tool',
          name: event.item.name,
          summary: this.displayText(live, event.item.detail),
          ...(event.item.files ? { files: this.displayFiles(live, event.item.files) } : {}),
        };
        if (event.item.key) buffer.tools.set(event.item.key, toolItem);
        buffer.items.push(toolItem);
      } else if (event.item.kind === 'result') {
        const toolItem = buffer.tools.get(event.item.key);
        if (toolItem) {
          toolItem.status = event.item.status;
          if (event.item.files) toolItem.files = this.displayFiles(live, event.item.files);
          buffer.tools.delete(event.item.key);
        }
      } else if (event.item.kind === 'marker') {
        buffer.items.push({ ...itemBase, kind: 'marker', label: this.displayText(live, event.item.label) });
      }
      if (buffer.items.length > MAX_SUBAGENT_ITEMS) {
        buffer.items.splice(0, buffer.items.length - MAX_SUBAGENT_ITEMS);
      }
      entry.itemCount = (entry.itemCount ?? 0) + 1;
    }

    // For Antigravity, lazily refresh token count and model from the child transcript on disk.
    if (live.chat.agent === 'antigravity' && entry.childId) {
      const lastCheck = live.subagentMetricChecks.get(entry.id) ?? 0;
      const nowMs = Date.now();
      if (nowMs - lastCheck >= SUBAGENT_METRIC_THROTTLE_MS) {
        live.subagentMetricChecks.set(entry.id, nowMs);
        const childId = entry.childId;
        const target = entry;
        void readAntigravitySubagentTranscript(childId, this.antigravityBrainDir).then(disk => {
          if (!disk || this.live.get(live.chat.id) !== live) return;
          let changed = false;
          if (disk.model && disk.model !== target.model) { target.model = disk.model; changed = true; }
          if (disk.tokens !== undefined && (target.tokens === undefined || disk.tokens > target.tokens)) {
            target.tokens = disk.tokens;
            changed = true;
          }
          if (changed) live.flush ??= setTimeout(() => this.publish(live), 50);
        }, () => {});
      }
    }
  }

  private deadline(live: Live, ms: number) {
    clearTimeout(live.timeout);
    live.timeout = setTimeout(() => this.finish(live, 'The request expired. Review the chat before continuing.'), ms);
  }

  private recoverClaudeSession(live: Live, retry: { prompt: string; images: ChatImage[]; addDir?: string }) {
    const provider = this.providers['claude-code'];
    if (!provider) return false;
    live.runtime?.close();
    live.runtime = undefined;
    live.chat.sessionId = randomUUID();
    this.agentEvents?.chat({ type: 'task_failed', chat: live.chat, turnId: live.turn.id });
    live.chat.retryAttemptId = randomUUID();
    const context = this.excerpts(live.chat.id, '', live.turn.id);
    live.turn.items.push({
      kind: 'marker',
      id: randomUUID(),
      at: now(),
      label: context
        ? 'Previous Claude session unavailable · Continued in a new session with conversation excerpts'
        : 'Previous Claude session unavailable · Continued in a new session',
    });
    this.publish(live, 'working');
    this.deadline(live, TURN_TIMEOUT_MS);
    this.agentEvents?.chat({ type: 'task_started', chat: live.chat, turnId: live.turn.id });
    try {
      const launch = { ...live.chat, source: undefined };
      const nextPrompt = context ? context + '\n\nCurrent request\n' + retry.prompt : retry.prompt;
      const options = providerOptions(retry.addDir, live.outputDir);
      live.runtime = provider(launch, false, nextPrompt, event => this.receive(live, event), retry.images, options);
      if (this.live.get(live.chat.id) !== live) live.runtime.close();
      return true;
    } catch {
      this.finish(live, 'Could not start Claude Code. Check the project and installation.');
      return true;
    }
  }

  private receive(live: Live, event: ChatEvent) {
    if (this.live.get(live.chat.id) !== live) return;
    if (event.type === 'steeringReady') return this.publish(live);
    if (event.type === 'usage') {
      addUsage(live.chat, now(), event.tokens, event.costUsd);
      if (typeof event.costUsd === 'number' && Number.isFinite(event.costUsd) && event.costUsd >= 0) {
        live.chat.costUsd = (live.chat.costUsd ?? 0) + event.costUsd;
        live.flush ??= setTimeout(() => this.publish(live), 50);
      }
      return;
    }
    if (event.type === 'end') {
      if (event.sessionMissing && live.claudeRetry && live.chat.agent === 'claude-code' &&
          live.chat.status !== 'stopping' && !live.hasProviderOutput) {
        const retry = live.claudeRetry;
        live.claudeRetry = undefined;
        if (this.recoverClaudeSession(live, retry)) return;
      }
      return this.finish(live, event.error, event.errorKind);
    }
    if (live.chat.status === 'stopping') return;
    if (event.type === 'session') {
      const mismatch = live.restartingCodex ? live.chat.sessionId === event.id :
        live.chat.sessionId && live.chat.sessionId !== event.id;
      if (event.id === live.chat.source?.id || !uuid.test(event.id) || mismatch) {
        this.finish(live, 'The agent returned a different session.');
        return;
      }
      if (live.restartingCodex) {
        live.restartingCodex = false;
        live.chat.codexProfile = live.turn.codexProfile;
        live.turn.items.push({ kind: 'marker', id: randomUUID(), at: now(),
          label: 'Subagents enabled · New Codex thread with conversation excerpts' });
      }
      live.chat.sessionId = event.id;
      return this.publish(live, 'working');
    }
    if (event.type === 'edited') {
      live.hasProviderOutput = true;
      const stagedDir = live.claimedUploads?.dir;
      const projectPaths = stagedDir
        ? event.paths.filter(p => {
          const resolved = path.resolve(live.chat.cwd, p);
          return resolved !== stagedDir && !resolved.startsWith(stagedDir + path.sep);
        })
        : event.paths;
      this.recordFiles(live.chat, projectPaths, false);
      if (projectPaths.length) this.resetFailures(live);
      if (live.reviewCollector) {
        if (event.invalidEvidence) live.reviewCollector.recordInvalidEvidence();
        else live.reviewCollector.record(event.itemId, event.changes);
      }
      return;
    }
    const items = live.turn.items;
    const last = items.at(-1);
    const base = { id: randomUUID(), at: now() };
    if (event.type === 'request') {
      this.resetFailures(live);
      live.hasProviderOutput = true;
      const { tool, id } = event.request;
      if (this.gate?.blocked || live.holdQueue) {
        event.answer(false, undefined, true);
        return;
      }
      if (live.queue.some(p => p.request.id === id)) return this.finish(live, 'Duplicate request ID.');
      const elevated = tool === 'Command' || tool === 'Permissions';
      if (live.chat.permission === 'accept-edits' &&
          (event.request.tool === 'Edit' || event.request.tool === 'Write' || event.request.tool === 'Patch') &&
          filesInProject(live.chat.cwd, event.request)) {
        items.push({ ...base, kind: 'marker', label: tool + ' · Auto-approved project edit' });
        this.publish(live, live.queue.length ? 'approval' : 'working');
        event.answer(true);
        return;
      }
      const invalidTool = (tool === 'CodexTool' && (live.chat.agent !== 'codex' || live.chat.codexProfile !== 'full')) ||
        (tool === 'ClaudeTool' && (live.chat.agent !== 'claude-code' || !live.chat.claudeProfile)) ||
        (tool === 'AntigravityTool' && (live.chat.agent !== 'antigravity' || !live.chat.antigravityProfile));
      const planEdit = live.chat.permission === 'plan' && (tool === 'Edit' || tool === 'Write' || tool === 'Patch');
      if (invalidTool || planEdit || (live.chat.permission === 'deny-edits' && tool !== 'AskUserQuestion') ||
          (elevated && (!['codex', 'antigravity'].includes(live.chat.agent) || !['supervised', 'accept-edits', 'auto', 'full'].includes(live.chat.permission ?? '')))) {
        const hint = invalidTool ? 'Tool unavailable in this profile' : planEdit ? 'Plan mode' : live.chat.permission === 'deny-edits' ? 'Read only' : 'choose Supervised for the next message';
        const label = tool + ' · Blocked by AgentVan · ' + hint;
        const key = JSON.stringify({ ...event.request, id: undefined, reason: undefined });
        const previous = live.blocked.get(key);
        if (previous) {
          previous.item.label = label + ' · ' + (++previous.count) + ' attempts';
        } else {
          const item = { ...base, kind: 'marker' as const, label };
          live.blocked.set(key, { item, count: 1 });
          items.push(item);
        }
        this.publish(live, live.queue.length ? 'approval' : 'working');
        event.answer(false, undefined, true);
        return;
      }
      const rule = projectRule(live.chat, live.project, event.request);
      if (rule && remembered(this.db, rule)) {
        items.push({ ...base, kind: 'marker', label: 'Project rule · ' + rule.label });
        this.publish(live, live.queue.length ? 'approval' : 'working');
        event.answer(true);
        return;
      }
      clearTimeout(live.timeout);
      const entry: Pending = { ...event, request: rule ? { ...event.request, projectRule: rule.label } : event.request, timer: setTimeout(() => {
        if (!live.queue.includes(entry)) return;
        if (live.queue.length === 1 && !background(entry.request)) {
          return this.finish(live, 'The request expired. Review the chat before continuing.');
        }
        this.resolve(live, entry, 'Expired');
        this.events.emit('activity', { type: 'request_resolved', chat: live.chat, turnId: live.turn.id, requestId: entry.request.id } satisfies ChatActivityEvent);
        entry.answer(false, undefined, true);
      }, 10 * 60_000) };
      // Keep FIFO order within each class. Only non-blocking questions can be displaced.
      const firstAsync = live.queue.findIndex(p => background(p.request));
      if (firstAsync < 0 || background(event.request)) live.queue.push(entry);
      else live.queue.splice(firstAsync, 0, entry);
      this.events.emit('activity', {
        type: event.request.tool === 'AskUserQuestion' ? 'question_received' : 'approval_requested',
        chat: live.chat,
        turnId: live.turn.id,
        requestId: event.request.id,
        tool: chatRequestTool(event.request),
      } satisfies ChatActivityEvent);
      return this.publish(live, 'approval');
    }
    if (event.type === 'cancel') {
      const entry = live.queue.find(p => p.request.id === event.id);
      if (entry) {
        this.resolve(live, entry, 'Cancelled');
        this.events.emit('activity', { type: 'request_resolved', chat: live.chat, turnId: live.turn.id, requestId: entry.request.id } satisfies ChatActivityEvent);
      }
      return;
    }
    if (event.type === 'commands') {
      this.chatCommands.set(live.chat.id, event.commands);
      this.publish(live);
      return;
    }
    if (event.type === 'artifact') {
      if (typeof event.path === 'string' && path.isAbsolute(event.path)) {
        const resolved = path.resolve(event.path);
        live.registeredOutputs.add(resolved);
        this.replyImages?.registerTurnOutput(live.turn.id, resolved);
        this.captureImages(live);
      }
      return;
    }
    if (event.type === 'subagent') {
      live.hasProviderOutput = true;
      this.applySubagentEvent(live, event);
      if (!live.queue.length) this.deadline(live, TURN_TIMEOUT_MS);
      live.flush ??= setTimeout(() => this.publish(live), 50);
      return;
    }
    live.hasProviderOutput = true;
    if (event.type === 'tool') {
      const item = {
        ...base,
        kind: 'tool' as const,
        name: event.name,
        summary: this.displayText(live, event.detail),
        files: this.displayFiles(live, event.files),
        ...(event.subagentId ? { subagentId: event.subagentId } : {}),
      };
      if (event.key) live.tools.set(event.key, item);
      if (event.key && event.callSignature && !live.queue.length && !event.subagentId) {
        (live.failures ??= new ToolFailures()).start(event.key, event.callSignature);
      }
      items.push(item);
    } else if (event.type === 'result') {
      const item = live.tools.get(event.key);
      if (item) {
        item.status = event.status;
        if (event.files) item.files = this.displayFiles(live, event.files);
        if (event.subagentId) item.subagentId = event.subagentId;
        live.tools.delete(event.key);
        if (live.failures && !live.queue.length) {
          const warning = live.failures.finish(event.key, event.status);
          if (warning || live.chat.loopWarning) {
            live.chat.loopWarning = warning;
            this.publish(live, live.chat.status);
          }
        }
      }
    } else {
      const previous = !event.separate && last?.kind === 'assistant' ? last : undefined;
      const item = previous ?? { ...base, kind: 'assistant' as const, text: '' };
      this.appendAssistant(live, item, event.text);
      if (!previous) items.push(item);
      if (this.replyImages && event.text.includes(')') && parseReplyImageLinks(item.text).length) {
        this.captureImages(live);
      }
    }
    if (!live.queue.length) this.deadline(live, TURN_TIMEOUT_MS);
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

  private editedFiles(chat: ChatSummary): string[] {
    const rows = this.db.prepare<[string], string>(
      'SELECT path FROM chat_files WHERE chat_id = ? AND edited = 1 ORDER BY path',
    ).pluck().all(chat.id);
    return rows.map(file => {
      const rel = path.relative(chat.cwd, file);
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
    });
  }

  lastErrorKind(id: string): HandoffTriggerKind | undefined {
    const chat = this.get(id);
    return this.readTurn(chat.turnId).errorKind;
  }

  handoffItems(id: string) {
    const chat = this.get(id);
    if (this.live.has(id)) throw new ChatError('Wait for this turn to finish before handing off.');
    if (projectDirectory(chat.cwd) !== chat.cwd) throw new ChatError('The project folder has moved.');
    const rows = this.db.prepare<[string], string>(
      'SELECT data FROM chat_turns WHERE chat_id = ? ORDER BY rowid',
    ).pluck().all(id);
    const turns = rows.map(raw => JSON.parse(raw) as ChatTurn);
    const items = turns.flatMap(turn => turn.items);
    const errorKind = turns.at(-1)?.errorKind;
    return { chat, turnId: chat.turnId, items, errorKind };
  }

  async handoff(
    id: string,
    episode: Pick<EpisodeDTO, 'content' | 'stale' | 'model'> | null = null,
    opts: {
      aiSummarized?: boolean;
      summaryProvider?: string;
      summaryExtras?: HandoffSummaryExtras;
      summaryPartial?: boolean;
      summaryPartialReason?: string;
      expectedTurnId?: string;
      destination?: HandoffDestination;
      mode?: HandoffMode;
    } = {},
  ) {
    const chat = this.get(id);
    if (this.live.has(id)) throw new ChatError('Wait for this turn to finish before handing off.');
    if (opts.expectedTurnId && chat.turnId !== opts.expectedTurnId) throw new ChatError(stale);
    if (projectDirectory(chat.cwd) !== chat.cwd) throw new ChatError('The project folder has moved.');
    const status = await workspaceStatus(chat.cwd);
    const latest = this.get(id);
    if (this.live.has(id) || latest.turnId !== chat.turnId) throw new ChatError(stale);
    const destination: HandoffDestination = opts.destination ?? 'chat';
    const mode: HandoffMode = opts.mode ?? 'smart';
    const maxTurns = mode === 'detailed' ? 80 : 40;
    const win = this.handoffWindow(id, { maxTurns });
    const messages = this.messages(win.turns);
    const isPartial = win.omittedTurns > 0 || Boolean(opts.summaryPartial);
    const partialReason =
      opts.summaryPartialReason ??
      (win.omittedTurns > 0
        ? `Loaded the opening turn and ${win.turns.length} bounded turns out of ${win.totalTurns} total turns.`
        : undefined);
    const pkg = buildHandoffPackage({
      sourceKind: 'chat',
      sourceId: chat.id,
      sourceAgent: chat.agent,
      turnId: chat.turnId,
      cwd: chat.cwd,
      messages,
      episode: destination === 'machine' ? null : episode,
      gitStatus: destination === 'machine' ? '' : status,
      editedFiles: destination === 'machine' ? [] : this.editedFiles(chat),
      aiSummarized: opts.aiSummarized,
      summaryProvider: opts.summaryProvider,
      summaryExtras: opts.summaryExtras,
      summaryPartial: opts.summaryPartial,
      destination,
      mode,
      chained: Boolean(chat.from || chat.source?.mode === 'summary'),
      sourceMeta: {
        totalMessages: win.omittedTurns === 0 ? messages.length : null,
        sourceCoverage: isPartial ? 'partial' : 'complete',
        ...(win.omittedTurns > 0 ? { omittedTurns: win.omittedTurns } : {}),
        ...(partialReason ? { partialReason } : {}),
      },
    });
    return { turnId: chat.turnId, prompt: pkg.prompt, package: pkg };
  }

  async machinePatch(id: string) {
    const source = this.idleSource(id);
    if (source.permission === 'deny-edits') throw new ChatError('Read-only chats support text handoff only.');
    const turnId = source.turnId;
    const diff = await exportGit(source.cwd);
    if (this.idleSource(id).turnId !== turnId) throw new ChatError(stale);
    return { turnId, ...diff };
  }

  private idleSource(id: string) {
    const chat = this.get(id);
    if (this.live.has(id) || !['ready', 'stopped', 'error'].includes(chat.status) ||
        this.readTurn(chat.turnId).queued?.length)
      throw new ChatError('Finish the turn and resolve queued messages before handing off.');
    return chat;
  }

  machineHandoff(
    id: string,
    visible?: (turn: ChatTurn) => Parameters<typeof machinePrompt>[0],
    opts: { mode?: HandoffMode } = {},
  ) {
    const chat = this.idleSource(id);
    const mode: HandoffMode = opts.mode ?? 'smart';
    const maxTurns = mode === 'detailed' ? 40 : 24;
    const win = this.handoffWindow(id, { maxTurns });
    const messages = visible ? win.turns.flatMap(visible) : this.messages(win.turns);
    const prompt = machinePrompt(messages, {
      mode,
      sourceMeta: {
        totalMessages: win.omittedTurns === 0 ? messages.length : null,
        sourceCoverage: win.omittedTurns === 0 ? 'complete' : 'partial',
        ...(win.omittedTurns > 0 ? { omittedTurns: win.omittedTurns } : {}),
      },
    });
    return { turnId: chat.turnId, readOnly: chat.permission === 'deny-edits', prompt };
  }

  private handoffWindow(id: string, options: { maxTurns?: number; excludeTurnId?: string } = {}) {
    const maxTurns = Math.max(2, Math.min(200, Math.floor(options.maxTurns ?? 40)));
    const recentLimit = maxTurns - 1;
    if (options.excludeTurnId) {
      const totalTurns = (
        this.db.prepare<[string, string], { n: number }>(
          'SELECT COUNT(*) AS n FROM chat_turns WHERE chat_id = ? AND id != ?',
        ).get(id, options.excludeTurnId)?.n ?? 0
      );
      const rows = this.db.prepare<[string, string, string, string, string, string, number], string>(`
        SELECT data FROM chat_turns WHERE chat_id = ? AND id != ? AND (
          rowid = (SELECT min(rowid) FROM chat_turns WHERE chat_id = ? AND id != ?)
          OR rowid IN (SELECT rowid FROM chat_turns WHERE chat_id = ? AND id != ? ORDER BY rowid DESC LIMIT ?)
        ) ORDER BY rowid`).pluck().all(
        id, options.excludeTurnId, id, options.excludeTurnId, id, options.excludeTurnId, recentLimit,
      );
      const turns = rows.map(raw => JSON.parse(raw) as ChatTurn);
      return { turns, totalTurns, omittedTurns: Math.max(0, totalTurns - turns.length) };
    }
    const totalTurns = (
      this.db.prepare<[string], { n: number }>('SELECT COUNT(*) AS n FROM chat_turns WHERE chat_id = ?').get(id)?.n ?? 0
    );
    const rows = this.db.prepare<[string, string, number], string>(`
      SELECT data FROM chat_turns WHERE rowid = (SELECT min(rowid) FROM chat_turns WHERE chat_id = ?)
      OR rowid IN (SELECT rowid FROM chat_turns WHERE chat_id = ? ORDER BY rowid DESC LIMIT ?)
      ORDER BY rowid`).pluck().all(id, id, recentLimit);
    const turns = rows.map(raw => JSON.parse(raw) as ChatTurn);
    return { turns, totalTurns, omittedTurns: Math.max(0, totalTurns - turns.length) };
  }

  private messages(turns: ChatTurn[]) {
    return turns.flatMap(turn => turn.items)
      .filter(item => item.kind === 'user' || item.kind === 'assistant');
  }

  private excerpts(id: string, status: string, excludeTurnId?: string) {
    const win = this.handoffWindow(id, { maxTurns: 20, excludeTurnId });
    const msgs = this.messages(win.turns);
    return handoffPrompt(msgs, null, status, {
      destination: 'recovery',
      mode: 'smart',
      maxCharsOverride: HANDOFF_BUDGETS.recovery.targetChars,
      sourceMeta: {
        totalMessages: win.omittedTurns === 0 ? msgs.length : null,
        sourceCoverage: win.omittedTurns === 0 ? 'complete' : 'partial',
        ...(win.omittedTurns > 0 ? { omittedTurns: win.omittedTurns } : {}),
      },
    });
  }

  private abortReview(live: Live) {
    if (!live.reviewCollector) return;
    live.reviewCollector.discard();
    live.reviewCollector = undefined;
    try { this.reviewHooks?.onTurnAborted?.(live.chat, live.turn.id); }
    catch { /* Review storage errors must not affect the author turn. */ }
  }

  async submit(cmd: ChatCommand, phone?: PhoneInput) {
    const allowed = this.gate?.permit();
    if (this.gate?.blocked && (cmd?.action === 'steer' || cmd?.action === 'create')) throw new ChatError('Agent launches are locked.');
    if (phone && (cmd?.action === 'queue' || cmd?.action === 'steer')) {
      const controls = this.phoneControls(this.get(cmd.id));
      if (!phone.authorized() || !controls.canQueue || (cmd.action === 'steer' && !controls.canSteer))
        throw new ChatError(stale);
      if (cmd.action === 'queue') {
        const chat = this.command(cmd);
        const message = this.live.get(cmd.id)?.turn.queued?.find(m => m.id === cmd.messageId);
        if (message && !this.phoneQueue.has(message)) this.phoneQueue.set(message, phone);
        return chat;
      }
    }
    if (cmd?.action === 'steer') {
      const live = this.live.get(cmd.id);
      if (!live || live.turn.id !== cmd.turnId || live.chat.status === 'stopping' || live.queue.some(p => !background(p.request)) ||
          !live.runtime?.steer || live.steering || !uuid.test(cmd.messageId) || typeof cmd.text !== 'string' ||
          !cmd.text.trim() || cmd.text.length > 64000) throw new ChatError(stale);
      if (nativeChatCommand(live.chat.agent, cmd.text)) throw new ChatError('Queue provider commands instead of steering.');
      const existing = live.turn.items.find(i => i.id === cmd.messageId);
      if (existing?.kind === 'user' && existing.text === cmd.text) return live.chat;
      if (existing || live.turn.queued?.some(m => m.id === cmd.messageId)) throw new ChatError(stale);
      if (!this.canSteer(live)) throw new ChatError('Steering is unavailable for this turn. Queue the message instead.');
      live.steering = cmd.messageId;
      if (phone) {
        live.project = undefined;
        this.abortReview(live);
      }
      try {
        await live.runtime.steer(cmd.messageId, cmd.text);
      } catch {
        live.steering = undefined;
        if (this.live.get(cmd.id) === live) this.publish(live);
        const name = live.chat.agent === 'antigravity' ? 'Antigravity' : 'Codex';
        throw new ChatError(name + ' did not confirm delivery. Check the conversation before resending.');
      }
      live.steering = undefined;
      if (this.live.get(cmd.id) !== live) throw new ChatError(stale);
      live.turn.items.push({ kind: 'user', id: cmd.messageId, at: now(), text: cmd.text });
      live.failures?.reset();
      delete live.chat.loopWarning;
      this.publish(live, live.chat.status);
      return live.chat;
    }
    if (cmd?.action !== 'create') return this.command(cmd);
    // Take the baseline before launching the agent. Git is optional.
    const cwd = projectDirectory(cmd.cwd);
    const tree = await checkout(cwd).catch(() => undefined);
    if ((allowed && !allowed()) || (phone && !phone.authorized())) throw new ChatError(stale);
    return this.command({ ...cmd, cwd }, tree, undefined, phone?.grant);
  }

  phoneCommand(cmd: Extract<ChatCommand, { action: 'send' | 'decide' }>, grant: string) {
    return this.command(cmd, undefined, undefined, grant);
  }

  command(cmd: ChatCommand, baseline?: ChatChanges, queued?: ChatTurn['queued'], phoneGrant?: string, autoQueued?: boolean): ChatSummary {
    if (this.gate?.blocked && !['stop', 'dequeue', 'dismiss-unsent'].includes(cmd?.action)) throw new ChatError('Agent launches are locked.');
    if (!cmd || typeof cmd.turnId !== 'string' || !uuid.test(cmd.turnId)) throw new ChatError('Invalid turn.');
    if (cmd.action !== 'create' && typeof cmd.id !== 'string') throw new ChatError('Invalid chat.');
    if (cmd.action === 'dismiss-unsent') {
      const chat = this.get(cmd.id);
      if (this.live.get(chat.id)?.turn.id === cmd.turnId) throw new ChatError(stale);
      const turn = this.readTurn(cmd.turnId);
      const index = turn.queued?.findIndex(m => m.id === cmd.messageId) ?? -1;
      if (!turn.queued || index < 0) throw new ChatError(stale);
      turn.queued.splice(index, 1);
      const updated = this.db.prepare('UPDATE chat_turns SET data = ? WHERE id = ? AND chat_id = ?')
        .run(JSON.stringify(turn), turn.id, chat.id);
      if (!updated.changes) throw new ChatError(stale);
      const live = this.live.get(chat.id);
      this.events.emit(chat.id, { type: 'turn', chat, turn, pending: live?.queue[0]?.request,
        pendingCount: live?.queue.length ?? 0 } satisfies ChatFrame);
      return chat;
    }
    if (cmd.action === 'queue' || cmd.action === 'dequeue') {
      const live = this.live.get(cmd.id);
      if (!live || live.turn.id !== cmd.turnId || live.chat.status === 'stopping' || !uuid.test(cmd.messageId)) throw new ChatError(stale);
      if (cmd.action === 'queue' && live.holdQueue) throw new ChatError('This turn was locked. Send a new message after it finishes.');
      const messages = live.turn.queued ?? [];
      const i = messages.findIndex(m => m.id === cmd.messageId);
      if (cmd.action === 'dequeue') {
        if (i < 0) throw new ChatError(stale);
        messages.splice(i, 1);
      } else {
        if (i >= 0 && messages[i]?.text === cmd.text) return live.chat;
        if (typeof cmd.text !== 'string' || !cmd.text.trim() || cmd.text.length > 64000 || messages.length >= 10 ||
            live.steering === cmd.messageId || i >= 0 || live.turn.items.some(m => m.id === cmd.messageId) ||
            this.db.prepare('SELECT id FROM chat_turns WHERE id = ?').get(cmd.messageId)) {
          throw new ChatError('Queue up to 10 unique text messages of at most 64,000 characters each.');
        }
        if (nativeChatCommand(live.chat.agent, cmd.text)?.kind === 'usage-limits') throw new ChatError('Open usage limits from the chat menu.');
        messages.push({ id: cmd.messageId, text: cmd.text });
      }
      live.turn.queued = messages;
      this.publish(live, live.chat.status);
      return live.chat;
    }
    if (cmd.action === 'stop' || cmd.action === 'decide') {
      const live = this.live.get(cmd.id);
      if (!live || live.turn.id !== cmd.turnId || live.chat.status === 'stopping') throw new ChatError(stale);
      if (cmd.action === 'stop') {
        this.clearQueue(live);
        this.publish(live, 'stopping');
        this.agentEvents?.chatStop(live.chat);
        this.deadline(live, 8000);
        live.runtime?.interrupt();
      } else {
        const pending = live.queue[0];
        if (!pending || pending.request.id !== cmd.requestId || typeof cmd.allow !== 'boolean') throw new ChatError(stale);
        const questions = pending.request.tool === 'AskUserQuestion' ? pending.request.questions : undefined;
        let answers: string[][] | undefined;
        if (cmd.allow && questions) {
          const first = questions[0]!;
          const legacy = cmd.answer === undefined ? undefined :
            [{ id: first.id, value: [first.options.findIndex(o => o.label === cmd.answer)] }];
          answers = resolveAnswers(questions, cmd.answers ?? legacy);
          if (!answers || (legacy && cmd.answers)) throw new ChatError('Check each answer and try again.');
        } else if (cmd.answers !== undefined || cmd.answer !== undefined) throw new ChatError(stale);
        // Older clients must never be able to approve new rights with a generic "allow".
        const tool = pending.request.tool;
        const toolApproval = tool === 'ClaudeTool' || tool === 'CodexTool' || tool === 'AntigravityTool';
        if (phoneGrant && toolApproval) throw new ChatError(stale);
        const scope = tool === 'Permissions' ? 'turn' : tool === 'Command' || toolApproval ? 'once' : undefined;
        const saveRule = cmd.grant === 'project';
        if (saveRule) {
          const rule = projectRule(live.chat, live.project, pending.request);
          if (phoneGrant || !cmd.allow || !rule || rule.label !== pending.request.projectRule) throw new ChatError(stale);
          remember(this.db, rule);
        } else if (cmd.grant !== (cmd.allow ? scope : undefined)) throw new ChatError(stale);
        let prepared;
        try {
          if (answers && cmd.answers) prepared = live.uploads.prepare(cmd.answers, answers);
        } catch (e) {
          if (e instanceof AttachmentError) throw new ChatError(e.message);
          throw e;
        }
        // Remote input must never trigger a subsequent automatic project approval.
        if (phoneGrant) {
          live.project = undefined;
          this.abortReview(live);
        }
        const label = questions ? (cmd.allow ? 'Answered' : 'Skipped') :
          saveRule ? 'Saved project rule · ' + pending.request.projectRule : !cmd.allow ? 'Denied by user' : scope === 'turn' ? 'Allowed for this turn' : 'Allowed once';
        this.resolve(live, pending, label, answers, prepared?.metadata, phoneGrant);
        if (questions) {
          this.events.emit('activity', cmd.allow
            ? { type: 'question_answered', chat: live.chat, turnId: live.turn.id, requestId: pending.request.id, tool: 'AskUserQuestion' } satisfies ChatActivityEvent
            : { type: 'request_resolved', chat: live.chat, turnId: live.turn.id, requestId: pending.request.id } satisfies ChatActivityEvent);
        } else {
          this.events.emit('activity', {
            type: cmd.allow ? 'approval_approved' : 'approval_denied',
            chat: live.chat,
            turnId: live.turn.id,
            requestId: pending.request.id,
            tool: chatRequestTool(pending.request),
          } satisfies ChatActivityEvent);
        }
        pending.answer(cmd.allow, prepared?.provider ?? answers, undefined, live.uploads.owns);
      }
      return live.chat;
    }
    if (cmd.action !== 'create' && cmd.action !== 'send') throw new ChatError('Invalid action.');
    if (cmd.permission !== undefined && !['ask', 'deny-edits', 'plan', 'supervised', 'accept-edits', 'auto', 'full'].includes(cmd.permission)) {
      throw new ChatError('Invalid chat permission.');
    }
    let files;
    try { files = prepareAttachments(cmd.attachments); }
    catch (e) {
      if (e instanceof AttachmentError) throw new ChatError(e.message);
      throw e;
    }
    const uploads = cmd.uploads;
    if (uploads !== undefined && (!Array.isArray(uploads) || uploads.length > CHAT_FILE_LIMIT ||
        uploads.some(id => typeof id !== 'string' || !id) || new Set(uploads).size !== uploads.length)) {
      throw new ChatError('Invalid upload reference.');
    }
    const hasUploads = !!uploads?.length;
    if (files.info.length + (uploads?.length ?? 0) > CHAT_FILE_LIMIT) {
      throw new ChatError('Attach up to four files.');
    }
    if (typeof cmd.text !== 'string' || (!cmd.text.trim() && !files.info.length && !hasUploads) || cmd.text.length > 64000) {
      throw new ChatError('Enter a message up to 64,000 characters or attach a file.');
    }
    const previous = cmd.action === 'send' ? this.get(cmd.id) : undefined;
    const agent = cmd.action === 'create' ? cmd.agent ?? 'claude-code' : previous!.agent;
    if (agent !== 'claude-code' && agent !== 'codex' && agent !== 'antigravity' && agent !== 'gemini') throw new ChatError('Unsupported chat agent.');
    if (hasUploads) {
      if (phoneGrant || (cmd.action === 'create' && cmd.portable === true)) throw new ChatError(stale);
      if (agent !== 'claude-code') throw new ChatError('External file uploads are supported only in local Claude Chat.');
      if (cmd.action === 'create' && (cmd.source || cmd.from)) {
        throw new ChatError('External file uploads are not supported when continuing or handing off a chat.');
      }
      if (nativeChatCommand(agent, cmd.text)) throw new ChatError('Remove uploaded files before using this command.');
    }
    if (cmd.claudeProfile !== undefined && (agent !== 'claude-code' ||
        !['files', 'core', 'lean', 'full'].includes(cmd.claudeProfile))) throw new ChatError('Invalid Claude tool profile.');
    const { codexProfile } = cmd;
    if (codexProfile !== undefined && (agent !== 'codex' || !['core', 'lean', 'full'].includes(codexProfile))) {
      throw new ChatError('Invalid Codex tool profile.');
    }
    if (cmd.antigravityProfile !== undefined && (agent !== 'antigravity' ||
        !['files', 'core', 'lean', 'full'].includes(cmd.antigravityProfile))) throw new ChatError('Invalid Antigravity tool profile.');
    // Missing fields from older clients always launch the original tool set.
    const claudeProfile = cmd.claudeProfile === 'files' ? undefined : cmd.claudeProfile;
    const antigravityProfile = cmd.antigravityProfile === 'files' ? undefined : cmd.antigravityProfile;
    const portable = cmd.action === 'create' && cmd.portable === true;
    if (portable && (cmd.source || cmd.from || cmd.attachments || !phoneChatText(cmd.text) ||
        !['ask', 'deny-edits'].includes(cmd.permission ?? '')))
      throw new ChatError('Invalid machine handoff.');
    if (agent === 'gemini') {
      if (phoneGrant || portable) throw new ChatError('Gemini Chat is only available on desktop and web.');
      // ACP dispatches these before tool policy checks, including /init and $restore.
      if (/^\s*[/$]/.test(cmd.text)) throw new ChatError('Gemini Chat cannot start a message with / or $. Add text before it or use the terminal.');
      if (files.info.length > 0) throw new ChatError('Attachments are not supported in Gemini Chat yet.');
      if (cmd.effort) throw new ChatError('Reasoning effort is not supported in Gemini Chat.');
      if (cmd.permission !== undefined && cmd.permission !== 'deny-edits') {
        throw new ChatError('Gemini Chat currently supports Read only mode.');
      }
      if (cmd.action === 'create' && (cmd.from !== undefined || cmd.source !== undefined)) {
        throw new ChatError('Handoff into Gemini Chat is not supported yet.');
      }
    }
    if (phoneGrant || portable) {
      // Never inherit desktop tools, automatic approvals or a saved project rule.
      if (claudeProfile || codexProfile || antigravityProfile || cmd.review !== undefined || (!portable && cmd.permission && cmd.permission !== 'ask')) throw new ChatError(stale);
      if (cmd.action === 'send' && (cmd.model !== undefined || cmd.effort !== undefined || cmd.fast !== undefined)) throw new ChatError(stale);
      if (previous && this.phoneControls(previous).restriction && cmd.permission !== 'ask') throw new ChatError(stale);
      if (previous?.permission === 'deny-edits' && cmd.permission) throw new ChatError(stale);
    }
    if (cmd.review !== undefined) {
      if (typeof cmd.review !== 'object' || cmd.review === null || (cmd.review.mode !== 'next-turn' && cmd.review.mode !== 'auto')) {
        throw new ChatError('Invalid review option.');
      }
      const error = reviewOptionError(agent, cmd.review);
      if (error) throw new ChatError(error);
    }
    if (cmd.permission && ['supervised', 'full'].includes(cmd.permission) && agent !== 'codex' && agent !== 'antigravity') {
      throw new ChatError('This mode requires Codex or Antigravity.');
    }
    if (cmd.permission === 'plan' && agent !== 'claude-code') {
      throw new ChatError('Plan mode requires Claude Code.');
    }
    if (cmd.permission === 'full' && cmd.confirmFull !== true) throw new ChatError('Confirm full access for this turn.');
    // A retry may follow a lost HTTP response. Never launch the turn twice.
    const owner = this.db.prepare<[string], string>('SELECT chat_id FROM chat_turns WHERE id = ?').pluck().get(cmd.turnId);
    if (owner) {
      if (cmd.action === 'send' && owner !== cmd.id) throw new ChatError(stale);
      const turn = this.readTurn(cmd.turnId);
      const savedAttachments = turn.attachments ?? [];
      const receipt = this.db.prepare<[string], string>('SELECT digest FROM chat_upload_receipts WHERE turn_id = ?')
        .pluck().get(cmd.turnId);
      let attachmentsMatch: boolean;
      if (hasUploads) {
        attachmentsMatch = receipt === this.uploadIdsDigest(uploads!) &&
          savedAttachments.length === files.info.length + uploads!.length &&
          JSON.stringify(savedAttachments.slice(0, files.info.length)) === JSON.stringify(files.info);
      } else {
        attachmentsMatch = !receipt &&
          JSON.stringify(savedAttachments) === JSON.stringify(files.info);
      }
      if (turn.claudeProfile !== claudeProfile || turn.codexProfile !== codexProfile || turn.antigravityProfile !== antigravityProfile ||
          !attachmentsMatch ||
          (cmd.permission && cmd.permission !== (turn.permission ?? 'ask'))) throw new ChatError(stale);
      if (cmd.action === 'send' && (
          (cmd.model !== undefined && cmd.model !== (turn.model ?? '')) ||
          (cmd.effort !== undefined && (cmd.effort || undefined) !== turn.effort) ||
          (cmd.fast !== undefined && !!cmd.fast !== !!turn.fast))) throw new ChatError(stale);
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
    const label = agent === 'codex' ? 'Codex' : agent === 'antigravity' ? 'Antigravity' : agent === 'gemini' ? 'Gemini' : 'Claude Code';
    if (!provider) {
      throw new ChatError(agent === 'gemini'
        ? 'Gemini Chat is disabled. Enable AGENTVAN_GEMINI_CHAT=1 or use the terminal.'
        : 'Install ' + label + ' and restart AgentVan to use this chat.');
    }
    let chat: ChatSummary;
    let history: ChatTurn['history'];
    if (cmd.action === 'create') {
      const cwd = projectDirectory(cmd.cwd);
      if (typeof cmd.model !== 'string') throw new ChatError('Invalid model.');
      // Only Codex exposes a faster tier to its app server.
      validateModelOptions(agent, cmd.model, cmd.effort, cmd.fast);
      const effort = cmd.effort ?? '';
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
      const { projectId, defaultId } = projectScope(cwd, agent);
      if (cmd.projectId !== undefined && cmd.projectId !== projectId) throw new ChatError('The project folder changed. Select it again.');
      let permission = cmd.permission ?? (
        phoneGrant || portable
          ? 'ask'
          : defaultMode(this.db, defaultId, agent) ?? defaultChatPermission(agent, readChatGlobalDefaults(this.db))
      );
      if (cmd.from !== undefined) {
        if (typeof cmd.from?.id !== 'string') throw new ChatError(stale);
        const source = this.get(cmd.from.id);
        if (this.live.has(source.id) || source.turnId !== cmd.from.turnId || source.cwd !== cwd || source.agent === agent) {
          throw new ChatError('The source chat changed. Review the handoff again.');
        }
        permission = cmd.permission ?? (source.permission === 'deny-edits' ? 'deny-edits' : 'ask');
        from = { id: source.id, turnId: source.turnId };
      }
      const id = randomUUID();
      const gitProject = resolveGitProject(cwd);
      chat = {
        source, from, permission, checkoutRoot: baseline?.root,
        ...(gitProject?.isWorktree && !gitProject.bareMain
          ? { repoRoot: gitProject.repoRoot, ...(gitProject.branch ? { worktreeBranch: gitProject.branch } : {}) }
          : {}),
        id, agent, sessionId: agent === 'claude-code' ? id : undefined, cwd, model: cmd.model,
        effort: effort || undefined, fast: cmd.fast || undefined,
        title: (cmd.text.trim() || (phoneGrant ? 'Review attached files' : files.info.map(f => f.name).join(', ')))
          .replace(/\s+/g, ' ').slice(0, 90), turnId: cmd.turnId, status: 'working', updatedAt: now(),
      };
    } else {
      chat = previous!;
      if (chat.turnId !== cmd.previous || this.live.has(cmd.id)) throw new ChatError(stale);
      if (!chat.sessionId) throw new ChatError('The agent did not create a session. Start a new chat.');
      if (projectDirectory(chat.cwd) !== chat.cwd) throw new ChatError('The project folder has moved.');
      validateModelOptions(agent, cmd.model, cmd.effort, cmd.fast);
      if (cmd.model !== undefined) chat.model = cmd.model;
      if (cmd.effort !== undefined) chat.effort = cmd.effort || undefined;
      if (cmd.fast !== undefined) chat.fast = cmd.fast || undefined;
      chat.permission = cmd.permission ?? (agent === 'gemini' ? 'deny-edits' : chat.permission === 'full' ? 'supervised' : chat.permission ?? 'ask');
      delete chat.archived;
      delete chat.retryAttemptId;
      chat.turnId = cmd.turnId;
      delete chat.loopWarning;
    }
    if (claudeProfile && chat.permission === 'deny-edits') throw new ChatError('Read only requires the Files profile.');
    if (codexProfile && chat.permission === 'deny-edits') throw new ChatError('Read only requires the Local profile.');
    if (antigravityProfile && chat.permission === 'deny-edits') throw new ChatError('Read only requires the Files profile.');
    chat.claudeProfile = claudeProfile;
    chat.antigravityProfile = antigravityProfile;
    // Codex persists a disabled multi_agent_version across resume and fork.
    // Retain the original session and profile until the new thread is confirmed.
    const restartingCodex = cmd.action === 'send' && codexAgentsEnabled(codexProfile) && !codexAgentsEnabled(chat.codexProfile);
    const claudeSessionState = cmd.action === 'send' && agent === 'claude-code' && this.claudeProjectsDir
      ? claudeSessionTranscriptState(chat.sessionId ?? chat.id, this.claudeProjectsDir)
      : undefined;
    const recoveringClaude = claudeSessionState === 'missing' || claudeSessionState === 'empty';
    const native = nativeChatCommand(agent, cmd.text);
    if (native) {
      if (phoneGrant || portable || (cmd.action === 'create' && (cmd.source || cmd.from)))
        throw new ChatError('Send provider commands directly in a desktop or web chat.');
      if (native.kind === 'usage-limits') throw new ChatError('Open usage limits from the chat menu.');
      if (restartingCodex) throw new ChatError('Send a message to start the new Codex thread before using commands.');
      if (files.info.length && native.kind !== 'skill') throw new ChatError('Remove attachments before using this command.');
      if (native.kind === 'compact' && (!previous || recoveringClaude || (agent === 'codex' && native.args)))
        throw new ChatError(recoveringClaude
          ? 'The previous Claude session is missing. Send a message to start a fresh session before compacting.'
          : 'Use /compact in an existing chat. Codex does not accept extra instructions.');
      if (native.kind === 'skill' && !/^[\w][\w.:-]{0,127}$/.test(native.name)) throw new ChatError('Choose a skill from the menu.');
      if (native.kind === 'goal') {
        if (agent === 'claude-code' && ['pause', 'resume'].includes(native.args))
          throw new ChatError('Goal pause and resume are available only in Codex.');
        if (!previous && (!native.args || ['clear', 'pause', 'resume'].includes(native.args)))
          throw new ChatError('Enter an objective after /goal to start a new chat.');
        if (chat.permission === 'full') throw new ChatError('Choose a permission mode other than one-turn Full access for goals.');
      }
    }
    // Recheck at launch, including ordinary turns while another chat has copies.
    if (this.chatUploads.hasCopies) {
      try {
        this.chatUploads.assertOutsideProject(chat.cwd);
      } catch (err) {
        if (err instanceof UploadError) throw new ChatError(err.message);
        throw err;
      }
    }
    if (claudeSessionState === 'empty') chat.sessionId = randomUUID();
    const inlineBytes = files.info.reduce((sum, f) => sum + f.bytes, 0);
    let claimedUploads: ClaimedUploads | undefined;
    if (hasUploads) {
      try {
        claimedUploads = this.chatUploads.claim({
          ids: uploads!,
          target: cmd.action === 'create'
            ? { action: 'create', cwd: chat.cwd }
            : { action: 'send', chatId: chat.id },
          turnId: cmd.turnId,
          inlineCount: files.info.length,
          inlineBytes,
        });
      } catch (e) {
        if (e instanceof UploadError) throw new ChatError(e.message);
        throw e;
      }
    }
    const allAttachments = [...files.info, ...(claimedUploads?.info ?? [])];
    if (cmd.action === 'create' && !cmd.text.trim() && allAttachments.length) {
      chat.title = (phoneGrant ? 'Review attached files' : allAttachments.map(f => f.name).join(', '))
        .replace(/\s+/g, ' ').slice(0, 90);
    }
    const context = restartingCodex || recoveringClaude ? this.excerpts(chat.id, '') : '';
    if (!restartingCodex) chat.codexProfile = codexProfile;
    chat.turnStartedAt = now();
    const user: TranscriptItem = { kind: 'user', id: cmd.turnId, text: cmd.text, at: chat.turnStartedAt };
    const initialItems: TranscriptItem[] = [user];
    if (recoveringClaude) {
      initialItems.push({
        kind: 'marker',
        id: randomUUID(),
        at: now(),
        label: context
          ? 'Previous Claude session unavailable · Continued with conversation excerpts'
          : 'Previous Claude session unavailable · Started a fresh Claude session',
      });
    }
    if (agent === 'antigravity' && chat.permission === 'auto' && antigravityProfile !== 'full') {
      initialItems.push({ kind: 'marker', id: randomUUID(), at: now(),
        label: 'Auto requires Full tools. AgentVan will review requests under the selected tool profile.' });
    }
    const isLocalDirectSend = !phoneGrant && !portable && !autoQueued && !native;
    let reviewCollector: ReviewEvidenceCollector | undefined;
    if (this.reviewHooks) {
      try {
        const prepared = this.reviewHooks.prepareTurn({
          chat,
          turnId: cmd.turnId,
          action: cmd.action,
          isLocalDirectSend,
          intent: isLocalDirectSend ? cmd.review : undefined,
        });
        if (prepared?.enabled) {
          const collector = new ReviewEvidenceCollector(chat.id, cmd.turnId, chat.cwd);
          prepared.signal?.addEventListener('abort', () => collector.discard(), { once: true });
          reviewCollector = collector;
        }
      } catch {
        // Review setup errors must never fail the author turn.
      }
    }
    const uploadContext = claimedUploads ? formatClaimedUploadsPrompt(claimedUploads) : '';
    const prompt = (cmd.text.trim() ? cmd.text : 'Review the attached files.') + files.context + uploadContext;
    let outputDir: string | undefined;
    try {
      outputDir = this.replyImages?.prepareTurnOutput(cmd.turnId);
    } catch {
      console.warn('Turn image output directory unavailable.');
    }
    const live: Live = { chat, startedAt: Date.now(), restartingCodex,
      ...(cmd.action === 'send' && agent === 'claude-code' && !recoveringClaude && native?.kind !== 'compact'
        ? { claudeRetry: { prompt, images: files.images, ...(claimedUploads ? { addDir: claimedUploads.dir } : {}) } } : {}),
      project: phoneGrant || portable ? undefined : projectIdentity(chat.cwd, agent), uploads: new AnswerFiles(this.uploadRoot),
      outputDir, registeredOutputs: new Set<string>(),
      reviewCollector,
      claimedUploads,
      uploadDigest: hasUploads ? this.uploadIdsDigest(uploads!) : undefined,
      queue: [], tools: new Map(), blocked: new Map(), subagents: new Map(), subagentItems: new Map(), subagentMetricChecks: new Map(),
      turn: { queued, id: cmd.turnId, items: initialItems, history, permission: chat.permission, claudeProfile, codexProfile, antigravityProfile,
      model: chat.model, effort: chat.effort, fast: chat.fast,
      attachments: allAttachments.length ? allAttachments : undefined } };
    try {
      this.publish(live, 'working');
      if (reviewCollector && this.reviewHooks?.onTurnStarted) {
        try { this.reviewHooks.onTurnStarted(live.chat, live.turn.id); }
        catch { /* Review setup errors must never fail the author turn. */ }
      }
      if (cmd.action === 'create') this.agentEvents?.chatHandoff(live.chat);
      this.events.emit('activity', { type: 'task_started', chat: live.chat, turnId: live.turn.id } satisfies ChatActivityEvent);
      if (baseline) this.recordFiles(chat, baseline.files.map(f => path.join(baseline.root, f.path)), true);
      this.live.set(chat.id, live);
      this.deadline(live, TURN_TIMEOUT_MS);
    } catch (err) {
      live.claimedUploads?.release();
      live.claimedUploads = undefined;
      if (outputDir) this.replyImages?.releaseTurnOutput(cmd.turnId);
      throw err;
    }
    try {
      const launch = restartingCodex ? { ...chat, codexProfile, sessionId: undefined, source: undefined }
        : recoveringClaude ? { ...chat, source: undefined } : chat;
      const options = providerOptions(claimedUploads?.dir, outputDir);
      live.runtime = provider(launch, cmd.action === 'send' && !restartingCodex && !recoveringClaude,
        context ? context + '\n\nCurrent request\n' + prompt : prompt, event => this.receive(live, event), files.images, options);
      if (this.live.get(chat.id) !== live) live.runtime.close();
    } catch { this.finish(live, 'Could not start ' + label + '. Check the project and installation.'); }
    return chat;
  }

  close() {
    for (const live of this.live.values()) this.finish(live, lost);
    this.chatUploads.close();
  }
}
