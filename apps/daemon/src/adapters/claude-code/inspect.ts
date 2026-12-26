import fs from 'node:fs';
import readline from 'node:readline';
import { CACHE_TTL_MINUTES, type ContextCall, type ContextReport, type ContextSection, type LoadItem } from '@agentvan/shared';
import { HEAVY_TOOLS } from './project-config.ts';

// Context inspector: works out from the transcript what fills a session's context.
// Design and data sources: docs/08-context-inspector.md.
//
// Character counts are exact, token counts are estimates: each section's total characters
// are scaled against the real input tokens of the model call that section corresponds to.

/** Copies of request bodies; the content is already in other records. */
const SKIP_PREFIX = '{"type":"api-request-blob"';

/** A token/character ratio outside these bounds is considered unreliable and no token estimate is given. */
const RATIO_MIN = 0.12;
const RATIO_MAX = 0.7;
/** For calls smaller than this, a cache miss is insignificant. */
const COLD_MIN_TOKENS = 20_000;
const MAX_CALLS = 400;

interface Tool {
  name?: string;
  description?: string;
  input_schema?: unknown;
  defer_loading?: boolean;
}

interface Shape {
  system?: Array<{ text?: string } | string>;
  tools?: Tool[];
}

interface Block {
  type?: string;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
}

interface Rec {
  type?: string;
  subtype?: string;
  timestamp?: string;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  shape?: Shape;
  attachment?: Record<string, unknown>;
  rendered?: Array<{ content?: string }> | null;
  compactMetadata?: { preTokens?: number; postTokens?: number; trigger?: string };
  totalCostUSD?: number;
  modelUsage?: Record<
    string,
    { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number; costUSD?: number }
  >;
  message?: {
    id?: string;
    model?: string;
    content?: string | Block[];
    usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number };
  };
}

const len = (value: unknown): number => {
  if (typeof value === 'string') return value.length;
  if (value === undefined || value === null) return 0;
  return JSON.stringify(value).length;
};

const short = (text: string, max = 80) => {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

const baseName = (p: string) => p.split('/').filter(Boolean).pop() ?? p;

function toolInputSummary(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const i = input as Record<string, unknown>;
  for (const key of ['file_path', 'command', 'pattern', 'query', 'url', 'description', 'prompt']) {
    if (typeof i[key] === 'string') return short(key === 'file_path' ? baseName(i[key] as string) : (i[key] as string), 60);
  }
  return '';
}

/** Text size of a tool result as it enters the context; images are counted separately. */
function resultSize(content: unknown): { chars: number; images: number } {
  if (typeof content === 'string') return { chars: content.length, images: 0 };
  if (!Array.isArray(content)) return { chars: 0, images: 0 };
  let chars = 0;
  let images = 0;
  for (const part of content as Block[]) {
    if (part?.type === 'text') chars += len(part.text);
    else if (part?.type === 'image' || part?.type === 'document') images += 1;
    else chars += len(part);
  }
  return { chars, images };
}

// Categories of attachment types. Types not listed fall into "Other system notes".
const ATTACHMENT_GROUPS: Record<string, { key: string; label: string }> = {
  skill_listing: { key: 'skills', label: 'Skill list' },
  invoked_skills: { key: 'skills_loaded', label: 'Loaded skill contents' },
  deferred_tools_delta: { key: 'deferred_tools', label: 'Deferred tool names (MCP)' },
  deferred_tools_record: { key: 'deferred_tools', label: 'Deferred tool names (MCP)' },
  mcp_instructions_delta: { key: 'mcp_instructions', label: 'MCP server instructions' },
  agent_listing_delta: { key: 'agents', label: 'Subagent list' },
  instructions: { key: 'instructions', label: 'Instruction and memory files' },
  nested_memory: { key: 'instructions', label: 'Instruction and memory files' },
  hook_success: { key: 'hooks', label: 'Hook output' },
  hook_additional_context: { key: 'hooks', label: 'Hook output' },
  file: { key: 'files', label: 'Attached files' },
  plan_file_reference: { key: 'files', label: 'Attached files' },
  edited_text_file: { key: 'files', label: 'Attached files' },
  queued_command: { key: 'user', label: 'Your messages' },
};

function attachmentDetail(type: string, a: Record<string, unknown>): string | null {
  const str = (key: string) => (typeof a[key] === 'string' ? (a[key] as string) : null);
  switch (type) {
    case 'nested_memory':
      return str('displayPath') ?? str('path');
    case 'instructions': {
      const files = Array.isArray(a.files) ? (a.files as Array<{ path?: string; displayPath?: string }>) : [];
      return files.map((f) => f.displayPath ?? f.path ?? '').filter(Boolean).map(baseName).join(', ') || null;
    }
    case 'hook_success':
    case 'hook_additional_context':
      return [str('hookEvent'), str('hookName')].filter(Boolean).join(' · ') || null;
    case 'file':
      return str('displayPath') ?? str('filename');
    case 'plan_file_reference':
      return str('planFilePath');
    case 'edited_text_file':
      return str('filename');
    case 'invoked_skills': {
      const skills = Array.isArray(a.skills) ? (a.skills as Array<{ name?: string }>) : [];
      return skills.map((s) => s.name ?? '').filter(Boolean).join(', ') || null;
    }
    default:
      return null;
  }
}

/** Accumulates characters and sub-items per category. */
class Bucket {
  private readonly items = new Map<string, { label: string; chars: number; detail: Map<string, number> }>();

  add(key: string, label: string, chars: number, detail?: string | null): void {
    if (chars <= 0) return;
    let item = this.items.get(key);
    if (!item) {
      item = { label, chars: 0, detail: new Map() };
      this.items.set(key, item);
    }
    item.chars += chars;
    if (detail) item.detail.set(detail, (item.detail.get(detail) ?? 0) + chars);
  }

  clone(): Bucket {
    const copy = new Bucket();
    for (const [key, item] of this.items) {
      copy.items.set(key, { label: item.label, chars: item.chars, detail: new Map(item.detail) });
    }
    return copy;
  }

  total(): number {
    let sum = 0;
    for (const item of this.items.values()) sum += item.chars;
    return sum;
  }

  /** Produces a section, scaled against the real tokens of the model call. */
  section(tokens: number | null): ContextSection {
    const chars = this.total();
    const ratio = tokens !== null && chars > 0 ? tokens / chars : null;
    const usable = ratio !== null && ratio >= RATIO_MIN && ratio <= RATIO_MAX ? ratio : null;
    const est = (c: number) => (usable === null ? null : Math.round(c * usable));
    const items: LoadItem[] = [...this.items.entries()]
      .map(([key, item]) => ({
        key,
        label: item.label,
        chars: item.chars,
        tokens: est(item.chars),
        detail: item.detail.size
          ? [...item.detail.entries()]
              .sort((a, b) => b[1] - a[1])
              .slice(0, 8)
              .map(([label, c]) => ({ label, chars: c, tokens: est(c) }))
          : undefined,
      }))
      .sort((a, b) => b.chars - a.chars);
    return { tokens, chars, items };
  }
}

function addShape(bucket: Bucket, shape: Shape | null): void {
  if (!shape) return;
  for (const block of shape.system ?? []) {
    bucket.add('system', 'System prompt', typeof block === 'string' ? block.length : len(block.text));
  }
  for (const tool of shape.tools ?? []) {
    // Deferred definitions don't enter the context until the agent loads them via tool search.
    if (tool.defer_loading) continue;
    const name = tool.name ?? '?';
    const chars = len(tool.description) + len(tool.input_schema) + name.length;
    if (name.startsWith('mcp__')) bucket.add('mcp_tools', 'MCP tool definitions', chars, name.replace(/^mcp__/, ''));
    else bucket.add('tools', 'Built-in tool definitions', chars, name);
  }
}

const fmt = (n: number) => n.toLocaleString('en-US');
const times = (n: number) => (n === 1 ? 'once' : `${fmt(n)} times`);

export async function inspectTranscript(sessionId: string, filePath: string): Promise<ContextReport> {
  let firstShape: Shape | null = null;
  let lastShape: Shape | null = null;
  let model: string | null = null;

  // Messages and attachments: `window` accumulates since the last compaction; `startup` is a
  // copy of everything up to the first model call.
  let window = new Bucket();
  let startup: Bucket | null = null;
  let startupTokens: number | null = null;
  let compacted = false;
  let largest: ContextReport['largest'] = [];

  const toolUses = new Map<string, { name: string; summary: string }>();
  const seenMessages = new Set<string>();
  const calls: ContextCall[] = [];
  const compactions: ContextReport['compactions'] = [];
  let compactionSinceLastCall = false;
  let lastCallAt: number | null = null;
  let usage: ContextReport['usage'] = [];
  let totalCostUsd: number | null = null;

  const note = (label: string, kind: string, chars: number, at: string | null) => {
    if (chars < 2000) return;
    largest.push({ label, kind, chars, tokens: null, at });
    if (largest.length > 200) largest = largest.sort((a, b) => b.chars - a.chars).slice(0, 20);
  };

  const rl = readline.createInterface({ input: fs.createReadStream(filePath, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line || line.startsWith(SKIP_PREFIX)) continue;
    let rec: Rec;
    try {
      rec = JSON.parse(line) as Rec;
    } catch {
      continue;
    }
    const at = rec.timestamp ?? null;

    switch (rec.type) {
      case 'api-request-shape':
        if (rec.shape) {
          firstShape ??= rec.shape;
          lastShape = rec.shape;
        }
        break;

      case 'attachment': {
        const a = rec.attachment ?? {};
        const type = typeof a.type === 'string' ? a.type : 'unknown';
        // `rendered` is the exact text with which the attachment enters the prompt.
        const chars = (rec.rendered ?? []).reduce((sum, r) => sum + len(r?.content), 0);
        if (chars === 0) break;
        const group = ATTACHMENT_GROUPS[type] ?? { key: 'reminders', label: 'Other system notes' };
        const detail = attachmentDetail(type, a) ?? (group.key === 'reminders' ? type : null);
        window.add(group.key, group.label, chars, detail);
        if (group.key === 'files' || group.key === 'skills_loaded' || group.key === 'instructions') {
          note(`${group.label}: ${detail ?? type}`, group.key, chars, at);
        }
        break;
      }

      case 'user': {
        const content = rec.message?.content;
        // Some text arrives in the user role but wasn't written by the user: loaded
        // skill contents, subagent reports, local command output.
        const addText = (text: string) => {
          if (rec.isCompactSummary) {
            window.add('compact_summary', 'Compaction summary', text.length);
          } else if (rec.isMeta) {
            const head = text.trimStart();
            if (head.startsWith('Base directory for this skill')) {
              // The first line is "Base directory for this skill: <path>"; the skill name is the last path segment.
              const name = baseName((head.split('\n', 1)[0] ?? '').split(': ').pop()?.trim() ?? '') || 'skill';
              window.add('skills_loaded', 'Loaded skill contents', text.length, name);
              note(`Loaded skill: ${name}`, 'skills_loaded', text.length, at);
            } else if (head.startsWith('Another Claude session sent') || head.includes('[Subagent hand-back]')) {
              window.add('agent_reports', 'Subagent and session messages', text.length);
              note('Subagent report', 'agent_reports', text.length, at);
            } else {
              window.add('reminders', 'Other system notes', text.length, 'meta message');
            }
          } else {
            window.add('user', 'Your messages', text.length);
            note(`Your message: ${short(text, 60)}`, 'user', text.length, at);
          }
        };
        if (typeof content === 'string') {
          addText(content);
          break;
        }
        for (const block of content ?? []) {
          if (block.type === 'tool_result') {
            const use = toolUses.get(block.tool_use_id ?? '');
            const name = use?.name ?? 'unknown tool';
            const { chars, images } = resultSize(block.content);
            window.add('tool_results', 'Tool results', chars, name.replace(/^mcp__/, ''));
            if (images) window.add('images', 'Images (not measurable in characters)', images, `${images} image${images === 1 ? '' : 's'}`);
            note(`${name.replace(/^mcp__/, '')} result${use?.summary ? `: ${use.summary}` : ''}`, 'tool_result', chars, at);
          } else if (block.type === 'text') {
            if (block.text) addText(block.text);
          } else if (block.type === 'image' || block.type === 'document') {
            window.add('images', 'Images (not measurable in characters)', 1, '1 image');
          }
        }
        break;
      }

      case 'assistant': {
        const message = rec.message;
        if (!message) break;
        if (message.model && message.model !== '<synthetic>') model = message.model;

        const u = message.usage;
        const firstOfMessage = !message.id || !seenMessages.has(message.id);
        if (message.id) seenMessages.add(message.id);
        if (u && firstOfMessage && message.model !== '<synthetic>') {
          const cacheRead = u.cache_read_input_tokens ?? 0;
          const cacheWrite = u.cache_creation_input_tokens ?? 0;
          const input = (u.input_tokens ?? 0) + cacheRead + cacheWrite;
          if (input > 0) {
            if (startup === null) {
              // First model call: everything accumulated so far is the startup load.
              startup = window.clone();
              startupTokens = input;
            }
            const time = at ? Date.parse(at) : Number.NaN;
            const cold = calls.length > 0 && input >= COLD_MIN_TOKENS && cacheRead < input * 0.1;
            const idleMinutes = lastCallAt !== null && Number.isFinite(time) ? (time - lastCallAt) / 60_000 : 0;
            calls.push({
              at,
              input,
              cacheRead,
              cacheWrite,
              output: u.output_tokens ?? 0,
              cold,
              ...(cold
                ? { coldReason: compactionSinceLastCall ? 'compaction' : idleMinutes >= CACHE_TTL_MINUTES ? 'idle' : 'other' }
                : {}),
            });
            compactionSinceLastCall = false;
            if (Number.isFinite(time)) lastCallAt = time;
          }
        }

        for (const block of Array.isArray(message.content) ? message.content : []) {
          if (block.type === 'text') window.add('assistant', "Agent's replies", len(block.text));
          else if (block.type === 'thinking') {
            // Thinking text is encrypted in the transcript; its size is approximated from the signature.
            window.add('thinking', 'Thinking blocks (approximate)', len(block.thinking) || len(block.signature));
          } else if (block.type === 'tool_use' && block.name) {
            const summary = toolInputSummary(block.input);
            if (block.id) toolUses.set(block.id, { name: block.name, summary });
            const chars = len(block.input) + block.name.length;
            window.add('tool_calls', 'Tool calls', chars, block.name.replace(/^mcp__/, ''));
            note(`${block.name.replace(/^mcp__/, '')} call${summary ? `: ${summary}` : ''}`, 'tool_call', chars, at);
          }
        }
        break;
      }

      case 'system':
        if (rec.subtype === 'compact_boundary') {
          compactions.push({
            at,
            preTokens: rec.compactMetadata?.preTokens ?? null,
            postTokens: rec.compactMetadata?.postTokens ?? null,
            trigger: rec.compactMetadata?.trigger ?? null,
          });
          // The pre-compaction conversation dropped out of context; the window starts over.
          window = new Bucket();
          largest = [];
          compacted = true;
          compactionSinceLastCall = true;
        }
        break;

      case 'cost-state':
        if (typeof rec.totalCostUSD === 'number') totalCostUsd = rec.totalCostUSD;
        if (rec.modelUsage) {
          usage = Object.entries(rec.modelUsage).map(([name, m]) => ({
            model: name,
            input: m.inputTokens ?? 0,
            output: m.outputTokens ?? 0,
            cacheRead: m.cacheReadInputTokens ?? 0,
            cacheWrite: m.cacheCreationInputTokens ?? 0,
            costUsd: typeof m.costUSD === 'number' ? m.costUSD : null,
          }));
        }
        break;

      default:
        break;
    }
  }

  // The system prompt and tool definitions sit at the start of the context on every call.
  const startupBucket = startup ?? window.clone();
  addShape(startupBucket, firstShape);
  addShape(window, lastShape);

  const lastCall = calls.at(-1) ?? null;
  const startupSection = startupBucket.section(startupTokens);
  const currentSection = window.section(lastCall?.input ?? null);
  const ratio = currentSection.tokens !== null && currentSection.chars > 0 ? currentSection.tokens / currentSection.chars : null;
  const usable = ratio !== null && ratio >= RATIO_MIN && ratio <= RATIO_MAX ? ratio : null;
  const top = largest
    .sort((a, b) => b.chars - a.chars)
    .slice(0, 10)
    .map((item) => ({ ...item, tokens: usable === null ? null : Math.round(item.chars * usable) }));

  const cold = calls.filter((c) => c.cold);
  const cache = {
    coldCalls: cold.length,
    coldTokens: cold.reduce((sum, c) => sum + c.cacheWrite, 0),
    coldAfterIdle: cold.filter((c) => c.coldReason === 'idle').length,
    readTokens: calls.reduce((sum, c) => sum + c.cacheRead, 0),
    writeTokens: calls.reduce((sum, c) => sum + c.cacheWrite, 0),
  };

  // In long sessions calls are thinned out for the chart; cold calls and the endpoints are kept.
  const step = Math.ceil(calls.length / MAX_CALLS);
  const sampled = step <= 1 ? calls : calls.filter((c, i) => i % step === 0 || c.cold || i === calls.length - 1);

  return {
    sessionId,
    model,
    startup: startupSection,
    current: currentSection,
    compacted,
    largest: top,
    calls: sampled,
    totalCalls: calls.length,
    compactions,
    cache,
    usage,
    totalCostUsd,
    notes: buildNotes({ startup: startupSection, current: currentSection, largest: top, cache, compactions, firstShape }),
  };
}

function buildNotes(o: {
  startup: ContextSection;
  current: ContextSection;
  largest: ContextReport['largest'];
  cache: ContextReport['cache'];
  compactions: ContextReport['compactions'];
  firstShape: Shape | null;
}): string[] {
  const notes: string[] = [];
  const item = (section: ContextSection, key: string) => section.items.find((i) => i.key === key);
  const tok = (i: { tokens: number | null; chars: number }) =>
    i.tokens !== null ? `about ${fmt(Math.round(i.tokens / 100) * 100)} tokens` : `${fmt(i.chars)} characters`;

  // Share of large helper tools and MCP startup load
  const heavy = (o.firstShape?.tools ?? []).filter((t) => !t.defer_loading && HEAVY_TOOLS.includes(t.name ?? ''));
  const heavyChars = heavy.reduce((sum, t) => sum + len(t.description) + len(t.input_schema) + (t.name ?? '').length, 0);
  const mcpChars =
    (item(o.startup, 'deferred_tools')?.chars ?? 0) + (item(o.startup, 'mcp_instructions')?.chars ?? 0) + (item(o.startup, 'mcp_tools')?.chars ?? 0);
  const startupExtraChars = heavyChars + mcpChars;
  if (startupExtraChars >= 10_000 && o.startup.chars > 0) {
    const share = Math.round((startupExtraChars / o.startup.chars) * 100);
    const tokens = o.startup.tokens !== null ? Math.round((o.startup.tokens * startupExtraChars) / o.startup.chars / 100) * 100 : null;
    notes.push(
      `MCP servers and large helper tools make up ${share}% of the startup load (${tokens !== null ? `about ${fmt(tokens)} tokens` : `${fmt(startupExtraChars)} characters`})${heavy.length ? `: ${heavy.map((t) => t.name).slice(0, 3).join(', ')}${heavy.length > 3 ? ' and others' : ''}` : ''}.`,
    );
  }

  if (o.cache.coldCalls > 0) {
    notes.push(
      `The cache was written from scratch ${times(o.cache.coldCalls)}; ${fmt(o.cache.coldTokens)} tokens rewritten in total.${
        o.cache.coldAfterIdle ? ` ${fmt(o.cache.coldAfterIdle)} of them after a break of more than an hour.` : ''
      }`,
    );
  }

  const results = item(o.current, 'tool_results');
  if (results && o.current.chars > 0 && results.chars / o.current.chars >= 0.3) {
    const biggest = results.detail?.[0];
    notes.push(
      `Tool results make up ${Math.round((results.chars / o.current.chars) * 100)}% of the current context (${tok(results)})${
        biggest ? `; the largest tool is ${biggest.label}` : ''
      }.`,
    );
  }

  const loaded = item(o.current, 'skills_loaded');
  if (loaded && loaded.chars >= 20_000) {
    notes.push(
      `Skill contents loaded into the session take up ${tok(loaded)}${
        loaded.detail?.[0] ? `; the largest is ${loaded.detail[0].label}` : ''
      }. A loaded skill stays in context for the rest of the session.`,
    );
  }

  const images = item(o.current, 'images');
  if (images && images.chars > 0) {
    notes.push(`The context holds ${fmt(images.chars)} ${images.chars === 1 ? 'image' : 'images'}. Images cost tokens, but their size can't be measured here; they're not included in the estimates.`);
  }

  const big = o.largest[0];
  if (big && big.chars >= 20_000) notes.push(`Largest single item: ${big.label} (${tok(big)}).`);

  const instructions = item(o.startup, 'instructions');
  if (instructions && instructions.chars >= 10_000) {
    notes.push(
      `Instruction and memory files add ${tok(instructions)} to every session${
        instructions.detail?.[0] ? `; the largest is ${instructions.detail[0].label}` : ''
      }.`,
    );
  }

  const skills = item(o.startup, 'skills');
  if (skills && skills.chars >= 15_000) notes.push(`The skill list takes up ${tok(skills)} at startup.`);

  if (o.compactions.length > 0) {
    const last = o.compactions.at(-1);
    notes.push(
      `The session was compacted ${times(o.compactions.length)}${
        last?.preTokens && last.postTokens ? `; the last one went from ${fmt(last.preTokens)} to ${fmt(last.postTokens)} tokens` : ''
      }.`,
    );
  }
  return notes;
}
