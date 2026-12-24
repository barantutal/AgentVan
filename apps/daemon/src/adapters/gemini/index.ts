import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { GEMINI_MODEL_CHOICES, type AgentEvent, type AgentModelChoice, type TranscriptItem } from '@agentvan/shared';
import { recordMessage, tokenSum } from '../../daily-usage.ts';
import { googlePermissionHook } from '../../mobile/approvals.ts';
import { googleMatcher } from '../../mobile/google.ts';
import { readNewLines } from '../../tail.ts';
import { defaultBinDirs, findBin } from '../../util.ts';
import { emptySummary, type AgentAdapter, type LaunchSpec, type TranscriptSummary } from '../types.ts';

const run = promisify(execFile);

const SESSION_FILE = /^[^/]+\/chats\/session-[^/]+\.jsonl?$/i;
const SESSION_NAME = /^session-.*\.jsonl?$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_IN_NAME = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const SESSION_ID_HEADER = /"sessionId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i;
const TERMINAL_ID = /^t[0-9a-f]{8}$/;
const MODEL_ID = /^[A-Za-z0-9._\-[\]]{1,64}$/;
const NON_CHAT_MODEL_RE = /(?:^|-)(?:embedding|tts|image|audio|live|transcribe|robotics|computer-use|aqa)(?:-|$)/i;
const VERSION_RE = /^gemini-(\d+)(?:\.(\d+))?(?=-|$)/i;
const PREVIEW_RE = /-(?:preview|exp)(?:-|$)/i;
const PINNED_RE = /-(?:\d{3}|\d{2}-\d{4}|\d{4})$/;
const MODELS_API_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const MODELS_TTL_MS = 5 * 60 * 1000;
const MODELS_TIMEOUT_MS = 8_000;
const MAX_MODEL_PAGES = 5;

const clip = (s: string, max = 20_000) => s.slice(0, max);

function geminiModelRank(id: string): [number, number, number, number] {
  const ver = VERSION_RE.exec(id);
  const versionScore = ver ? Number(ver[1]) * 100 + Number(ver[2] ?? 0) : 0;
  const preview = PREVIEW_RE.test(id) ? 1 : 0;
  const lower = id.toLowerCase();
  const tier = lower.includes('pro') ? 0 : lower.includes('flash-lite') ? 2 : lower.includes('flash') ? 1 : 3;
  const pinned = PINNED_RE.test(id) ? 1 : 0;
  return [versionScore, preview, tier, pinned];
}

/**
 * Parses raw `models` entries from Google's `v1beta/models` response into chat-capable Gemini CLI choices,
 * sorted newest and most capable first with duplicate display names disambiguated by model ID.
 */
export function parseGeminiApiModels(rawModels: unknown): AgentModelChoice[] {
  if (!Array.isArray(rawModels)) return [];
  const seen = new Set<string>();
  const collected: Array<{ value: string; label: string }> = [];

  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    if (typeof m.name !== 'string') continue;
    const id = m.name.replace(/^models\//, '').trim();
    if (!id.toLowerCase().startsWith('gemini-') || !MODEL_ID.test(id) || seen.has(id)) continue;
    if (NON_CHAT_MODEL_RE.test(id)) continue;
    const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
    if (!methods.includes('generateContent')) continue;

    seen.add(id);
    const label = typeof m.displayName === 'string' && m.displayName.trim() ? m.displayName.trim() : id;
    collected.push({ value: id, label });
  }

  const labelCounts = new Map<string, number>();
  for (const entry of collected) {
    labelCounts.set(entry.label, (labelCounts.get(entry.label) ?? 0) + 1);
  }

  collected.sort((a, b) => {
    const [aVer, aPrev, aTier, aPin] = geminiModelRank(a.value);
    const [bVer, bPrev, bTier, bPin] = geminiModelRank(b.value);
    if (aVer !== bVer) return bVer - aVer;
    if (aPrev !== bPrev) return aPrev - bPrev;
    if (aTier !== bTier) return aTier - bTier;
    if (aPin !== bPin) return aPin - bPin;
    return a.value.localeCompare(b.value);
  });

  return collected.map(({ value, label }) => ({
    value,
    label: (labelCounts.get(label) ?? 0) > 1 ? `${label} (${value})` : label,
    efforts: [],
  }));
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object' && typeof (content as { text?: unknown }).text === 'string') {
    return (content as { text: string }).text;
  }
  return '';
}

function stableId(seed: string, fallback: unknown): string {
  if (typeof fallback === 'string' && fallback.trim()) return fallback.trim();
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24);
}

/** Folds a single Gemini CLI message object into the summary and returns displayable items. */
export function foldMessage(summary: TranscriptSummary, msg: Record<string, unknown>, seed = ''): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  const at = typeof msg.timestamp === 'string' ? msg.timestamp : typeof msg.at === 'string' ? msg.at : null;
  if (at) {
    summary.startedAt ??= at;
    summary.lastActivityAt = at;
  }
  if (typeof msg.model === 'string' && msg.model.trim()) {
    summary.model = msg.model.trim();
  }
  const tokens = msg.tokens && typeof msg.tokens === 'object' ? (msg.tokens as Record<string, unknown>) : null;
  if (tokens) {
    const input =
      typeof tokens.input === 'number'
        ? tokens.input
        : typeof tokens.prompt === 'number'
          ? tokens.prompt
          : null;
    if (input !== null && input > 0) {
      summary.contextTokens = input;
      if (at) summary.lastModelCallAt = at;
    }
  }

  const rawType = typeof msg.type === 'string' ? msg.type : typeof msg.role === 'string' ? msg.role : '';
  const id = stableId(seed || JSON.stringify(msg), msg.id);
  const text = extractText(msg.content).trim();

  if (rawType === 'user') {
    if (text) {
      const clipped = clip(text);
      summary.messageCount += 1;
      summary.lastIsInterrupt = false;
      summary.firstPrompt ??= clip(clipped, 300);
      summary.lastPrompt = clip(clipped, 300);
      if (at && Number.isFinite(Date.parse(at))) summary.turn = { at, state: 'started' };
      out.push({ kind: 'user', id, at, text: clipped });
    }
    return out;
  }

  if (rawType === 'gemini' || rawType === 'assistant' || rawType === 'model') {
    if (tokens) recordMessage(summary, at, id, tokenSum(tokens.total) ??
      tokenSum(tokens.input ?? tokens.prompt, tokens.output ?? tokens.candidates, tokens.thoughts, tokens.tool));
    if (text) {
      const clipped = clip(text);
      summary.messageCount += 1;
      summary.lastIsInterrupt = false;
      summary.lastAssistantText = clip(clipped, 300);
      out.push({ kind: 'assistant', id, at, text: clipped, model: summary.model ?? undefined });
    }
    let awaitingTool: string | undefined;
    let runningTool = false;
    let hasTools = false;
    if (Array.isArray(msg.toolCalls)) {
      for (const [index, rawCall] of msg.toolCalls.entries()) {
        if (!rawCall || typeof rawCall !== 'object') continue;
        const call = rawCall as Record<string, unknown>;
        if (typeof call.name !== 'string' || !call.name) continue;
        hasTools = true;
        if (call.status === 'awaiting_approval') awaitingTool ??= call.name;
        else if (call.status === 'executing' || call.status === 'scheduled' || call.status === 'validating') {
          runningTool = true;
        }
        const callId = stableId(`${id}:tool:${index}:${call.name}`, call.id);
        let argSummary = '';
        if (typeof call.args === 'string') argSummary = call.args;
        else if (call.args && typeof call.args === 'object') {
          try {
            argSummary = JSON.stringify(call.args);
          } catch {
            argSummary = '';
          }
        }
        out.push({ kind: 'tool', id: callId, at, name: call.name, summary: clip(argSummary, 1000) });
      }
    }
    const turnAt = at && Number.isFinite(Date.parse(at)) ? at : summary.lastActivityAt;
    if (turnAt && Number.isFinite(Date.parse(turnAt))) {
      if (awaitingTool) summary.turn = { at: turnAt, state: 'needs_input', tool: awaitingTool };
      else if (runningTool) summary.turn = { at: turnAt, state: 'started' };
      else if (text) summary.turn = { at: turnAt, state: 'completed' };
      else if (hasTools) summary.turn = { at: turnAt, state: 'started' };
    }
    return out;
  }

  return out;
}

/** Folds a single line of a Gemini CLI JSONL (or single-line JSON) transcript. */
export function foldLine(summary: TranscriptSummary, line: string): TranscriptItem[] {
  let r: unknown;
  try {
    r = JSON.parse(line);
  } catch {
    return [];
  }
  if (!r || typeof r !== 'object') return [];
  const obj = r as Record<string, unknown>;

  if (typeof obj.startTime === 'string') summary.startedAt ??= obj.startTime;
  if (typeof obj.lastUpdated === 'string') summary.lastActivityAt = obj.lastUpdated;
  if (typeof obj.cwd === 'string' && obj.cwd) summary.cwd ??= obj.cwd;
  if (typeof obj.summary === 'string' && obj.summary.trim()) summary.title = clip(obj.summary.trim(), 200);

  // Delta update record written by Gemini CLI JSONL recorder.
  if (obj.$set && typeof obj.$set === 'object') {
    const patch = obj.$set as Record<string, unknown>;
    if (typeof patch.lastUpdated === 'string') summary.lastActivityAt = patch.lastUpdated;
    if (typeof patch.summary === 'string' && patch.summary.trim()) summary.title = clip(patch.summary.trim(), 200);
    return [];
  }

  // Monolithic session record on a single line.
  if (Array.isArray(obj.messages)) {
    const items: TranscriptItem[] = [];
    for (const [idx, msg] of obj.messages.entries()) {
      if (msg && typeof msg === 'object') {
        items.push(...foldMessage(summary, msg as Record<string, unknown>, `${line.length}:${idx}`));
      }
    }
    return items;
  }

  return foldMessage(summary, obj, line);
}

/** Parses a monolithic Gemini CLI `session-*.json` document into summary and items. */
export function foldConversationJson(summary: TranscriptSummary, raw: string): TranscriptItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const doc = parsed as Record<string, unknown>;
  if (typeof doc.startTime === 'string') summary.startedAt ??= doc.startTime;
  if (typeof doc.lastUpdated === 'string') summary.lastActivityAt = doc.lastUpdated;
  if (typeof doc.cwd === 'string' && doc.cwd) summary.cwd ??= doc.cwd;
  if (typeof doc.summary === 'string' && doc.summary.trim()) summary.title = clip(doc.summary.trim(), 200);

  const items: TranscriptItem[] = [];
  if (Array.isArray(doc.messages)) {
    for (const [idx, msg] of doc.messages.entries()) {
      if (msg && typeof msg === 'object') {
        items.push(...foldMessage(summary, msg as Record<string, unknown>, `doc:${idx}`));
      }
    }
  }
  return items;
}

function resolveProjectCwd(filePath: string, knownProjects?: () => string[]): string | null {
  // Expected path: ~/.gemini/tmp/<project_hash>/chats/session-*.{json,jsonl}
  const chatsDir = path.dirname(filePath);
  const projectTempDir = path.dirname(chatsDir);
  const projectHash = path.basename(projectTempDir);

  // 1. Check `.project_root` marker inside the project's temp directory if present.
  try {
    const root = fs.readFileSync(path.join(projectTempDir, '.project_root'), 'utf8').trim();
    if (root) return root;
  } catch {
    // not present
  }

  // 2. Match SHA-256 hash against known project paths in AgentVan.
  if (knownProjects && /^[0-9a-f]{64}$/i.test(projectHash)) {
    const target = projectHash.toLowerCase();
    for (const candidate of knownProjects()) {
      const hash = crypto.createHash('sha256').update(candidate).digest('hex');
      if (hash === target) return candidate;
    }
  }
  return null;
}

function buildSystemDefaults(port: number, withApiKeyAuth: boolean) {
  const hookCommand =
    `if [ -n "\${AGENTVAN_TERMINAL_ID:-}" ]; then ` +
    `curl -s -o /dev/null -m 2 -X POST -H 'content-type: application/json' ` +
    `-H "X-AgentVan-Terminal: \${AGENTVAN_TERMINAL_ID:-}" --data-binary @- ` +
    `http://127.0.0.1:${port}/hooks/gemini || true; fi; printf '{}'`;

  const review = googlePermissionHook(`http://127.0.0.1:${port}/hooks/gemini`);
  const entry = (name: string) => [
    {
      matcher: '*',
      hooks: [{ name, type: 'command', command: hookCommand, timeout: 3000 }],
    },
  ];

  return {
    ...(withApiKeyAuth
      ? {
          selectedAuthType: 'gemini-api-key',
          security: { auth: { selectedType: 'gemini-api-key' } },
        }
      : {}),
    hooksConfig: { enabled: true },
    hooks: {
      SessionStart: entry('agentvan-session-start'),
      BeforeAgent: entry('agentvan-before-agent'),
      BeforeTool: [{
        matcher: googleMatcher('gemini'),
        hooks: [{ ...review, name: 'agentvan-review', timeout: review.timeout * 1000 }],
      }],
      AfterTool: entry('agentvan-after-tool'),
      Notification: entry('agentvan-notification'),
      AfterAgent: entry('agentvan-after-agent'),
      SessionEnd: entry('agentvan-session-end'),
    },
    mcpServers: {
      'agentvan-memory': {
        httpUrl: `http://127.0.0.1:${port}/mcp`,
        headers: {
          'X-AgentVan-Terminal': '${AGENTVAN_TERMINAL_ID}',
        },
      },
    },
  };
}

export interface GeminiAdapterOptions {
  port: number;
  /** Directory under ~/.agentvan where AgentVan writes Gemini system defaults files */
  settingsDir: string;
  /** Override root directory for Gemini transcripts (default: ~/.gemini/tmp) */
  tmpDir?: string;
  /** Resolves the active Gemini API key for a project directory */
  getApiKey?: (cwd?: string) => string | null;
  /** Known project paths for resolving SHA-256 projectHash folders to cwd */
  knownProjects?: () => string[];
  /** Override `fetch` implementation for listing models (used in tests) */
  fetchFn?: typeof fetch;
}

export function createGeminiAdapter(opts: GeminiAdapterOptions): AgentAdapter {
  const geminiHome = process.env.GEMINI_CLI_HOME ?? os.homedir();
  const root = opts.tmpDir ?? path.join(geminiHome, '.gemini', 'tmp');
  const defaultSettingsPath = path.join(opts.settingsDir, 'gemini-settings.json');
  const apiKeySettingsPath = path.join(opts.settingsDir, 'gemini-settings-apikey.json');
  const fetchFn = opts.fetchFn ?? fetch;
  let bin = 'gemini';
  let cachedModels: { keyHash: string; at: number; list: AgentModelChoice[] } | null = null;

  async function readAllItems(filePath: string, summary: TranscriptSummary): Promise<TranscriptItem[]> {
    if (filePath.toLowerCase().endsWith('.json')) {
      const raw = await fs.promises.readFile(filePath, 'utf8');
      return foldConversationJson(summary, raw);
    }
    const items: TranscriptItem[] = [];
    await readNewLines(filePath, 0, (line) => {
      items.push(...foldLine(summary, line));
    });
    return items;
  }

  return {
    kind: 'gemini',
    capabilities: {
      liveEvents: true,
      presetSessionId: false,
      resume: true,
      contextInjection: false,
      mcp: true,
      costReporting: false,
    },

    async detect() {
      const found = findBin('gemini', defaultBinDirs());
      if (!found) return { installed: false };
      bin = found;
      const version = await run(bin, ['--version']).then(
        (r) => r.stdout.trim(),
        () => undefined,
      );
      return { installed: true, bin, version };
    },

    async listModels() {
      const apiKey = opts.getApiKey?.()?.trim() ?? null;
      if (!apiKey) return [...GEMINI_MODEL_CHOICES];

      const keyHash = crypto.createHash('sha256').update(apiKey).digest('hex');
      if (cachedModels && cachedModels.keyHash === keyHash && Date.now() - cachedModels.at < MODELS_TTL_MS) {
        return cachedModels.list;
      }

      try {
        const rawModels: unknown[] = [];
        let pageToken: string | undefined;
        for (let page = 0; page < MAX_MODEL_PAGES; page++) {
          const url = new URL(MODELS_API_URL);
          url.searchParams.set('pageSize', '1000');
          if (pageToken) url.searchParams.set('pageToken', pageToken);

          const res = await fetchFn(url, {
            headers: { 'x-goog-api-key': apiKey },
            signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
          });
          if (!res.ok) throw new Error(`Gemini models API returned ${res.status}`);
          const body = (await res.json()) as { models?: unknown[]; nextPageToken?: unknown };
          if (Array.isArray(body.models)) rawModels.push(...body.models);
          pageToken = typeof body.nextPageToken === 'string' && body.nextPageToken ? body.nextPageToken : undefined;
          if (!pageToken) break;
        }
        const list = parseGeminiApiModels(rawModels);
        if (list.length > 0) {
          cachedModels = { keyHash, at: Date.now(), list };
          return list;
        }
      } catch {
        // fall back to cache (for the same key) or built-in choices
      }
      if (cachedModels && cachedModels.keyHash === keyHash) return cachedModels.list;
      return [...GEMINI_MODEL_CHOICES];
    },

    async install(ctx) {
      fs.mkdirSync(opts.settingsDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(defaultSettingsPath, `${JSON.stringify(buildSystemDefaults(ctx.port, false), null, 2)}\n`, { mode: 0o600 });
      fs.writeFileSync(apiKeySettingsPath, `${JSON.stringify(buildSystemDefaults(ctx.port, true), null, 2)}\n`, { mode: 0o600 });

      // Recent Gemini CLIs require root-owned system defaults. Offer the same
      // lifecycle hooks as a local extension the user can review and link once.
      const extension = path.join(opts.settingsDir, 'gemini-hooks');
      fs.mkdirSync(path.join(extension, 'hooks'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(extension, 'gemini-extension.json'),
        JSON.stringify({ name: 'agentvan-hooks', version: '1.0.0' }) + '\n',
        { mode: 0o600 },
      );
      fs.writeFileSync(
        path.join(extension, 'hooks', 'hooks.json'),
        JSON.stringify({ hooks: buildSystemDefaults(ctx.port, false).hooks }, null, 2) + '\n',
        { mode: 0o600 },
      );
    },

    buildLaunch(o): LaunchSpec {
      const args: string[] = [];
      if (o.resume) args.push('--resume', o.resume);
      if (o.model) args.push('--model', o.model);
      if (o.permissionMode === 'manual') args.push('--approval-mode', 'default');
      else if (o.permissionMode === 'acceptEdits') args.push('--approval-mode', 'auto_edit');
      else if (o.permissionMode === 'auto') args.push('--approval-mode', 'yolo');
      else if (o.permissionMode === 'plan') args.push('--approval-mode', 'plan');
      if (!o.resume && o.initialPrompt?.trim()) args.push('--prompt-interactive', o.initialPrompt);

      const apiKey = opts.getApiKey?.(o.cwd) ?? null;
      const env: Record<string, string> = {
        GEMINI_CLI_SYSTEM_DEFAULTS_PATH: apiKey ? apiKeySettingsPath : defaultSettingsPath,
      };
      if (apiKey) env.GEMINI_API_KEY = apiKey;

      return { command: bin, args, env };
    },

    parseEvent(payload, headers) {
      if (!payload || typeof payload !== 'object') return [];
      const p = payload as Record<string, unknown>;
      if (typeof p.session_id !== 'string' || !UUID_RE.test(p.session_id)) return [];
      const rawTerminal = headers['x-agentvan-terminal']?.trim();
      const external = headers['x-agentvan-external'] === '1';
      let terminalId: string | null = null;
      if (rawTerminal) {
        if (!TERMINAL_ID.test(rawTerminal)) return [];
        terminalId = rawTerminal;
      } else if (!external) {
        return [];
      }

      let event: AgentEvent;
      switch (p.hook_event_name) {
        case 'SessionStart': {
          const source = p.source === 'resume' ? 'resume' : p.source === 'clear' ? 'clear' : 'new';
          event = {
            kind: 'session.started',
            source,
            transcriptPath: typeof p.transcript_path === 'string' ? p.transcript_path : undefined,
          };
          break;
        }
        case 'BeforeAgent':
          event = { kind: 'turn.started', prompt: typeof p.prompt === 'string' ? p.prompt : undefined };
          break;
        case 'AfterTool':
          event = { kind: 'tool.finished', tool: String(p.tool_name ?? 'tool'), ok: true };
          break;
        case 'Notification': {
          const details = p.details && typeof p.details === 'object' ? (p.details as Record<string, unknown>) : null;
          const tool = typeof details?.tool_name === 'string' ? details.tool_name : typeof details?.tool === 'string' ? details.tool : undefined;
          event = {
            kind: 'attention.needed',
            reason: 'permission',
            tool,
            message: typeof p.message === 'string' ? p.message : undefined,
          };
          break;
        }
        case 'AfterAgent':
          event = {
            kind: 'turn.ended',
            lastMessage: typeof p.prompt_response === 'string' ? p.prompt_response : undefined,
          };
          break;
        case 'SessionEnd':
          event = { kind: 'session.ended', reason: p.reason === 'clear' ? 'clear' : 'exit' };
          break;
        default:
          return [];
      }

      return [
        {
          session: { agentKind: 'gemini', agentSessionId: p.session_id },
          terminalId,
          cwd: typeof p.cwd === 'string' ? p.cwd : null,
          transcriptPath: typeof p.transcript_path === 'string' ? p.transcript_path : null,
          at: new Date().toISOString(),
          event,
          raw: null,
        },
      ];
    },

    transcriptRoot: root,

    isSessionTranscript(relativePath) {
      return SESSION_FILE.test(relativePath.split(path.sep).join('/'));
    },

    sessionIdFromTranscript(filePath) {
      const base = path.basename(filePath);
      const fromName = UUID_IN_NAME.exec(base);
      if (fromName?.[1]) return fromName[1];

      // Gemini CLI often names files `session-<timestamp>-<short8>.json(l)` while storing the full UUID in the header.
      try {
        const fd = fs.openSync(filePath, 'r');
        try {
          const buf = Buffer.alloc(1024);
          const n = fs.readSync(fd, buf, 0, buf.length, 0);
          const match = SESSION_ID_HEADER.exec(buf.subarray(0, n).toString('utf8'));
          if (match?.[1]) return match[1];
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // file may not exist on disk (e.g. unit test path)
      }
      return base.replace(/\.jsonl?$/i, '');
    },

    async listTranscripts() {
      const out: string[] = [];
      let dirs: fs.Dirent[];
      try {
        dirs = await fs.promises.readdir(root, { withFileTypes: true });
      } catch {
        return out;
      }
      for (const dir of dirs) {
        if (!dir.isDirectory()) continue;
        const chatsDir = path.join(root, dir.name, 'chats');
        let files: string[];
        try {
          files = await fs.promises.readdir(chatsDir);
        } catch {
          continue;
        }
        for (const f of files) {
          if (SESSION_NAME.test(f)) out.push(path.join(chatsDir, f));
        }
      }
      return out;
    },

    foldLine,

    async readTranscript(filePath, summary, fromOffset) {
      const stat = await fs.promises.stat(filePath);
      if (filePath.toLowerCase().endsWith('.json')) {
        // Monolithic JSON files are rewritten in place on every turn; re-read from scratch when size changes.
        Object.assign(summary, emptySummary());
        delete summary.dailyUsage;
        delete summary.recentUsageIds;
        const raw = await fs.promises.readFile(filePath, 'utf8');
        const items = foldConversationJson(summary, raw);
        summary.cwd ??= resolveProjectCwd(filePath, opts.knownProjects);
        return { items, nextOffset: stat.size, reset: true };
      }

      const items: TranscriptItem[] = [];
      const nextOffset = await readNewLines(filePath, fromOffset, (line) => {
        items.push(...foldLine(summary, line));
      });
      summary.cwd ??= resolveProjectCwd(filePath, opts.knownProjects);
      return { items, nextOffset };
    },

    async readItems(filePath, { limit, around }) {
      const summary = emptySummary();
      const all = await readAllItems(filePath, summary);
      const safeLimit = Math.max(1, limit);
      const index = around ? all.findIndex((i) => i.id === around) : -1;
      const start =
        index < 0
          ? Math.max(0, all.length - safeLimit)
          : Math.min(Math.max(0, index - Math.floor(safeLimit / 2)), Math.max(0, all.length - safeLimit));
      return {
        items: all.slice(start, start + safeLimit),
        hasBefore: start > 0,
        hasAfter: start + safeLimit < all.length,
      };
    },
  };
}
