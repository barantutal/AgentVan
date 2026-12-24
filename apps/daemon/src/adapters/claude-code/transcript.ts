import fs from 'node:fs';
import readline from 'node:readline';
import type { TranscriptItem } from '@agentvan/shared';
import type { TranscriptSummary } from '../types.ts';
import { addUsage, counterDelta, recordMessage, tokenSum } from '../../daily-usage.ts';

// Transcript mapping: docs/01-adapter-and-event-model.md, section 7.2.
// The format is not an official API; unknown types and fields are silently skipped (K9).

/**
 * Record types skipped without parsing. In these types `type` is the first key,
 * so checking the start of the line is enough. Most of the byte volume is here.
 */
const SKIP_PREFIXES = [
  // `api-request-blob` / `api-request-shape` carry the request bodies; the small `api-request`
  // record itself is parsed for the effort in force.
  '{"type":"api-request-',
  '{"type":"file-history',
  '{"type":"atis-latch"',
  '{"type":"session-owner"',
  '{"type":"mode"',
  '{"type":"last-prompt"',
  '{"type":"tools-used"',
  '{"type":"queue-operation"',
  '{"type":"agent-name"',
  '{"type":"frame-link"',
  '{"type":"artifact-',
  '{"type":"pr-link"',
];

function shouldSkip(line: string): boolean {
  for (const prefix of SKIP_PREFIXES) if (line.startsWith(prefix)) return true;
  // In `attachment` records `type` is not the first key. Quotes inside strings are
  // escaped in JSON, so this pattern only matches as a real key.
  return line.includes('"type":"attachment"');
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Longest text displayed and indexed from a single message */
const MAX_ITEM_TEXT = 20_000;

interface Block {
  type?: string;
  text?: string;
  name?: string;
  id?: string;
  input?: unknown;
}

interface Record_ {
  type?: string;
  subtype?: string;
  uuid?: string;
  timestamp?: string;
  cwd?: string;
  gitBranch?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  interruptedMessageId?: string;
  aiTitle?: string;
  totalCostUSD?: number;
  permissionMode?: string;
  /** `api-request`: which loop made the call (main thread, a subagent, ...) */
  querySource?: string;
  /** `api-request`: request parameters */
  params?: { model?: string; output_config?: { effort?: string } };
  /** `compact_boundary`: context size before and kept messages after compaction */
  compactMetadata?: { preTokens?: number; postTokens?: number };
  message?: {
    id?: string;
    model?: string;
    stop_reason?: string | null;
    content?: string | Block[];
    usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  };
}

const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

/** Extracts the text the user actually typed from a `user` record; null if none. */
function typedText(rec: Record_): string | null {
  if (rec.isMeta || rec.isCompactSummary || rec.interruptedMessageId) return null;
  const content = rec.message?.content;
  let text: string;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    if (content.some((b) => b.type === 'tool_result')) return null;
    text = content
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
  } else {
    return null;
  }
  text = text.replace(SYSTEM_REMINDER, '').trim();
  if (!text) return null;
  // Local command output and interrupt markers are not user prompts.
  if (text.startsWith('<') || text.startsWith('[Request interrupted')) return null;
  return text;
}

function isInterrupt(rec: Record_): boolean {
  if (rec.interruptedMessageId) return true;
  const content = rec.message?.content;
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('')
        : '';
  return text.startsWith('[Request interrupted');
}

function assistantText(rec: Record_): string {
  const content = rec.message?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

function parse(line: string): Record_ | null {
  if (!line || shouldSkip(line)) return null;
  try {
    const value = JSON.parse(line) as unknown;
    return value && typeof value === 'object' ? (value as Record_) : null;
  } catch {
    return null; // partial or malformed line
  }
}

function toolSummary(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const i = input as Record<string, unknown>;
  const pick = (key: string) => (typeof i[key] === 'string' ? (i[key] as string) : null);
  const value =
    pick('command') ??
    pick('file_path') ??
    pick('pattern') ??
    pick('description') ??
    pick('query') ??
    pick('url') ??
    pick('prompt') ??
    Object.values(i).find((v): v is string => typeof v === 'string') ??
    '';
  return clip(value.replace(/\s+/g, ' '), name === 'Bash' ? 160 : 120);
}

/**
 * Displayable items of a record: user prompt, agent text, tool calls, markers.
 * Used by both the transcript view and the search index.
 */
function itemsOf(rec: Record_, fallbackId: string): TranscriptItem[] {
  const id = rec.uuid ?? fallbackId;
  const at = rec.timestamp ?? null;

  if (rec.type === 'user') {
    if (isInterrupt(rec)) return [{ kind: 'marker', id, at, label: 'User interrupted the turn' }];
    const text = typedText(rec);
    return text ? [{ kind: 'user', id, at, text: clip(text, MAX_ITEM_TEXT) }] : [];
  }

  if (rec.type === 'assistant') {
    const content = rec.message?.content;
    if (!Array.isArray(content)) return [];
    const items: TranscriptItem[] = [];
    const text = assistantText(rec);
    if (text) items.push({ kind: 'assistant', id, at, text: clip(text, MAX_ITEM_TEXT), model: rec.message?.model });
    for (const block of content) {
      if (block.type === 'tool_use' && block.name) {
        items.push({
          kind: 'tool',
          id: block.id ?? `${id}-tool`,
          at,
          name: block.name,
          summary: toolSummary(block.name, block.input),
        });
      }
    }
    return items;
  }

  if (rec.type === 'system' && rec.subtype === 'compact_boundary') {
    return [{ kind: 'marker', id, at, label: 'Context compacted' }];
  }
  return [];
}

/** Request sources of the session's own conversation; subagents and side calls run other loops. */
function isMainThread(source: string | undefined): boolean {
  return source === undefined || source.startsWith('repl_main_thread') || source === 'sdk';
}

/**
 * After a compaction the last measured context size no longer applies. `postTokens` counts only
 * the kept messages (summary and preserved tail), not the system prompt and tools, so the
 * session's startup context is added; the next model call replaces the estimate. Without a
 * baseline the size is unknown rather than stale.
 */
function applyCompaction(summary: TranscriptSummary, meta: Record_['compactMetadata']): void {
  const post = meta?.postTokens;
  const startup = summary.startupTokens;
  if (typeof post === 'number' && post >= 0 && typeof startup === 'number' && startup > 0) {
    const pre = meta?.preTokens;
    const estimate = startup + post;
    summary.contextTokens = typeof pre === 'number' && pre > 0 ? Math.min(estimate, pre) : estimate;
    summary.contextEstimated = true;
  } else {
    summary.contextTokens = null;
    summary.contextEstimated = false;
  }
}

const QUESTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

function hasToolResult(rec: Record_): boolean {
  const content = rec.message?.content;
  return Array.isArray(content) && content.some((b) => b.type === 'tool_result');
}

function setTurn(
  summary: TranscriptSummary,
  at: string | null | undefined,
  state: NonNullable<TranscriptSummary['turn']>['state'],
  extra?: { tool?: string; message?: string },
): void {
  const ts = typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : summary.lastActivityAt;
  if (!ts) return;
  summary.turn = { at: ts, state, ...(extra?.tool ? { tool: extra.tool } : {}), ...(extra?.message ? { message: extra.message } : {}) };
}

/**
 * Folds a single line into the summary and returns the line's displayable items.
 * Mutates the summary in place.
 */
export function foldLine(summary: TranscriptSummary, line: string): TranscriptItem[] {
  const rec = parse(line);
  if (!rec) return [];

  if (typeof rec.timestamp === 'string') {
    summary.startedAt ??= rec.timestamp;
    if (!summary.lastActivityAt || rec.timestamp > summary.lastActivityAt) summary.lastActivityAt = rec.timestamp;
  }
  // The first directory seen is where the session started; a later `cd` must not change the project identity.
  if (typeof rec.cwd === 'string') summary.cwd ??= rec.cwd;
  if (typeof rec.gitBranch === 'string' && rec.gitBranch) summary.gitBranch = rec.gitBranch;

  switch (rec.type) {
    case 'user': {
      if (isInterrupt(rec)) {
        summary.lastIsInterrupt = true;
        summary.lastInterruptAt = rec.timestamp ?? summary.lastActivityAt;
        if (!rec.isSidechain) setTurn(summary, rec.timestamp, 'aborted');
        break;
      }
      summary.lastIsInterrupt = false;
      const text = typedText(rec);
      if (text) {
        summary.firstPrompt ??= clip(text, 300);
        summary.lastPrompt = clip(text, 300);
        summary.messageCount += 1;
        if (!rec.isSidechain) setTurn(summary, rec.timestamp, 'started');
      } else if (!rec.isSidechain && hasToolResult(rec)) {
        setTurn(summary, rec.timestamp, 'started');
      }
      break;
    }
    case 'assistant': {
      summary.lastIsInterrupt = false;
      const model = rec.message?.model;
      // Older versions wrote subagent turns into the main transcript; their model and context aren't the session's.
      if (model && model !== '<synthetic>' && !rec.isSidechain) summary.model = model;
      const usage = rec.isSidechain ? undefined : rec.message?.usage;
      if (usage) {
        if (model !== '<synthetic>') recordMessage(summary, rec.timestamp, rec.message?.id ?? rec.uuid,
          tokenSum(usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens));
        const total =
          (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
        if (total > 0) {
          summary.contextTokens = total;
          summary.contextEstimated = false;
          summary.startupTokens ??= total;
          if (typeof rec.timestamp === 'string') summary.lastModelCallAt = rec.timestamp;
        }
      }
      const text = assistantText(rec);
      if (text) {
        summary.lastAssistantText = clip(text, 300);
        summary.messageCount += 1;
      }
      if (!rec.isSidechain) {
        const blocks = Array.isArray(rec.message?.content) ? rec.message.content : [];
        const toolBlocks = blocks.filter((b) => b.type === 'tool_use' && typeof b.name === 'string' && b.name);
        const questionTool = toolBlocks.find((b) => b.name && QUESTION_TOOLS.has(b.name));
        const stopReason = rec.message?.stop_reason;
        if (questionTool?.name) {
          const detail = questionTool.name === 'ExitPlanMode' ? 'Plan ready for review' : toolSummary(questionTool.name, questionTool.input);
          setTurn(summary, rec.timestamp, 'needs_input', { tool: questionTool.name, message: detail || undefined });
        } else if (toolBlocks.length > 0 || stopReason === 'tool_use') {
          setTurn(summary, rec.timestamp, 'started');
        } else if (
          stopReason === 'end_turn' ||
          stopReason === 'max_tokens' ||
          stopReason === 'stop_sequence' ||
          (stopReason === undefined && Boolean(text))
        ) {
          setTurn(summary, rec.timestamp, 'completed');
        }
      }
      break;
    }
    case 'ai-title':
      if (typeof rec.aiTitle === 'string' && rec.aiTitle) summary.title = rec.aiTitle;
      return [];
    case 'cost-state':
      if (typeof rec.totalCostUSD === 'number' && Number.isFinite(rec.totalCostUSD) && rec.totalCostUSD >= 0) {
        const delta = counterDelta(rec.totalCostUSD, summary.costUsd);
        if (delta || summary.costUsd == null) addUsage(summary, rec.timestamp ?? summary.lastModelCallAt ?? summary.lastActivityAt, null, delta);
        summary.costUsd = rec.totalCostUSD;
      }
      return [];
    case 'permission-mode':
      if (typeof rec.permissionMode === 'string') summary.permissionMode = rec.permissionMode;
      return [];
    case 'api-request': {
      // Written before each call, so a `/model` or `/effort` change shows up with the next request.
      if (!isMainThread(rec.querySource)) return [];
      const effort = rec.params?.output_config?.effort;
      summary.effort = typeof effort === 'string' && effort ? effort : null;
      setTurn(summary, rec.timestamp, 'started');
      return [];
    }
    case 'system':
      if (rec.subtype === 'compact_boundary') applyCompaction(summary, rec.compactMetadata);
      else if (rec.subtype === 'turn_duration' && !rec.isSidechain && summary.turn?.state !== 'aborted') {
        setTurn(summary, rec.timestamp, 'completed');
      }
      break;
    default:
      break;
  }

  return itemsOf(rec, `${rec.timestamp ?? 'x'}-${rec.type ?? 'x'}`);
}

/**
 * Transcript items for display. Returns a window of `limit` items centred on `around`
 * if given, otherwise the trailing window.
 */
export async function readItems(
  filePath: string,
  opts: { limit: number; around?: string },
): Promise<{ items: TranscriptItem[]; hasBefore: boolean; hasAfter: boolean }> {
  const all: TranscriptItem[] = [];
  const rl = readline.createInterface({ input: fs.createReadStream(filePath, 'utf8'), crlfDelay: Infinity });
  let n = 0;
  for await (const line of rl) {
    const rec = parse(line);
    if (!rec) continue;
    n += 1;
    for (const item of itemsOf(rec, `line-${n}`)) all.push(item);
  }

  const limit = Math.max(1, opts.limit);
  let start = Math.max(0, all.length - limit);
  if (opts.around) {
    const at = all.findIndex((item) => item.id === opts.around);
    if (at !== -1) start = Math.min(Math.max(0, at - Math.floor(limit / 2)), Math.max(0, all.length - limit));
  }
  const end = Math.min(all.length, start + limit);
  return { items: all.slice(start, end), hasBefore: start > 0, hasAfter: end < all.length };
}
