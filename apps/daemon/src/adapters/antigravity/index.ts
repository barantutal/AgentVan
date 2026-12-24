import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { AgentEvent, AgentModelChoice, TranscriptItem } from '@agentvan/shared';
import Database from 'better-sqlite3';
import { recordMessage, tokenSum } from '../../daily-usage.ts';
import { googlePermissionHook } from '../../mobile/approvals.ts';
import { googleMatcher } from '../../mobile/google.ts';
import { readNewLines } from '../../tail.ts';
import { defaultBinDirs, findBin, shellQuote } from '../../util.ts';
import { emptySummary, type AgentAdapter, type InstallContext, type LaunchSpec, type TranscriptSummary } from '../types.ts';

const run = promisify(execFile);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_TRANSCRIPT_REL =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/\.system_generated\/logs\/transcript_full\.jsonl$/i;
const SESSION_ID_IN_PATH =
  /(?:^|[\\/])([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[\\/]\.system_generated[\\/]logs[\\/]transcript(?:_full)?\.jsonl$/i;
const TERMINAL_ID = /^t[0-9a-f]{8}$/;
const MODEL_ID = /^[A-Za-z0-9._\-[\]]{1,64}$/;
const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)$/;
const EFFORT_LABEL_RE = /\s*\((?:low|medium|high|xhigh|extra\s*high|max)\)\s*$/i;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const MODELS_TTL_MS = 5 * 60 * 1000;

const clip = (s: string, max = 20_000) => s.slice(0, max);

/** Extracts the raw user prompt from Antigravity's `<USER_REQUEST>` wrapper. */
export function extractUserRequest(content: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content);
  if (match?.[1] !== undefined) return match[1].trim();
  return content
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
}

/**
 * Parses `agy models` stdout (`<slug>   <display label>`) into AgentVan model choices,
 * grouping multi-effort variants (e.g. `gemini-4-neon-low/medium/high/xhigh`) by model family.
 * Fixed-budget and single-variant models keep their exact slug with an empty `efforts` list.
 */
export function parseModelsOutput(stdout: string): AgentModelChoice[] {
  type RawEntry = { value: string; label: string; effort?: string };
  type Group =
    | { kind: 'family'; family: string; familyLabel: string; entries: RawEntry[] }
    | { kind: 'standalone'; entry: RawEntry };

  const seen = new Set<string>();
  const groups: Group[] = [];
  const families = new Map<string, Extract<Group, { kind: 'family' }>>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    // Strip ANSI escape codes and any carriage-return spinner prefix.
    const cleaned = rawLine.replace(ANSI_RE, '').split('\r').pop()?.trim() ?? '';
    if (!cleaned) continue;
    const match = /^([A-Za-z0-9._\-[\]]+)(?:\t+|\s{2,})(.+)$/.exec(cleaned);
    const value = match?.[1];
    const label = match?.[2]?.trim();
    if (!value || !label || !MODEL_ID.test(value) || seen.has(value)) continue;
    seen.add(value);

    const suffix = EFFORT_SUFFIX_RE.exec(value);
    if (suffix?.[1] && suffix[2]) {
      const family = suffix[1];
      const effort = suffix[2];
      let group = families.get(family);
      if (!group) {
        const familyLabel = label.replace(EFFORT_LABEL_RE, '').trim() || label;
        group = { kind: 'family', family, familyLabel, entries: [] };
        families.set(family, group);
        groups.push(group);
      }
      group.entries.push({ value, label, effort });
    } else {
      groups.push({ kind: 'standalone', entry: { value, label } });
    }
  }

  return groups.map((group) => {
    if (group.kind === 'standalone') {
      return { value: group.entry.value, label: group.entry.label, efforts: [] };
    }
    if (group.entries.length === 1) {
      const only = group.entries[0]!;
      return { value: only.value, label: only.label, efforts: [] };
    }
    const effortSet = new Set(group.entries.map((e) => e.effort).filter((e): e is string => Boolean(e)));
    const efforts = EFFORT_ORDER.filter((level) => effortSet.has(level));
    return { value: group.family, label: group.familyLabel, efforts };
  });
}

/**
 * Resolves a grouped Antigravity model family + effort into the concrete CLI flags expected by `agy`.
 * Multi-effort families encode effort in the `--model <family>-<effort>` slug rather than `--effort`.
 */
export function resolveAntigravityModelArgs(
  models: ReadonlyArray<AgentModelChoice>,
  model?: string,
  effort?: string,
): string[] {
  const family = model ? models.find((m) => m.value === model && m.efforts.length > 0) : undefined;
  if (family) {
    const chosenEffort =
      effort && family.efforts.includes(effort)
        ? effort
        : family.efforts.includes('high')
          ? 'high'
          : family.efforts.includes('medium')
            ? 'medium'
            : family.efforts[0];
    return ['--model', chosenEffort ? `${family.value}-${chosenEffort}` : family.value];
  }
  const args: string[] = [];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  return args;
}

function unwrapQuoted(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // keep raw string
    }
  }
  return trimmed;
}

function summarizeToolArgs(args: unknown): string {
  if (typeof args === 'string') return unwrapQuoted(args);
  if (!args || typeof args !== 'object') return '';
  const obj = args as Record<string, unknown>;
  const preferredKeys = [
    'CommandLine',
    'command',
    'Path',
    'AbsolutePath',
    'TargetFile',
    'DirectoryPath',
    'SearchPath',
    'Query',
    'query',
    'Prompt',
    'Url',
    'url',
    'toolSummary',
    'Description',
  ];
  for (const key of preferredKeys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return unwrapQuoted(val);
  }
  try {
    return JSON.stringify(args);
  } catch {
    return '';
  }
}

/** Folds a single line of an Antigravity `transcript_full.jsonl` (or `transcript.jsonl`) file. */
export function foldLine(summary: TranscriptSummary, line: string): TranscriptItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const obj = parsed as Record<string, unknown>;

  const at = typeof obj.created_at === 'string' && obj.created_at ? obj.created_at : null;
  if (at) {
    summary.startedAt ??= at;
    summary.lastActivityAt = at;
  }

  const id =
    typeof obj.step_index === 'number' && Number.isFinite(obj.step_index)
      ? `step-${obj.step_index}`
      : crypto.createHash('sha256').update(line).digest('hex').slice(0, 24);

  const type = typeof obj.type === 'string' ? obj.type : '';
  const source = typeof obj.source === 'string' ? obj.source : '';

  if (type === 'USER_INPUT') {
    if (source && source !== 'USER_EXPLICIT' && source !== 'USER') return [];
    const text = typeof obj.content === 'string' ? extractUserRequest(obj.content) : '';
    if (!text) return [];
    const clipped = clip(text);
    summary.messageCount += 1;
    summary.lastIsInterrupt = false;
    summary.firstPrompt ??= clip(clipped, 300);
    summary.lastPrompt = clip(clipped, 300);
    if (at && Number.isFinite(Date.parse(at))) summary.turn = { at, state: 'started' };
    return [{ kind: 'user', id, at, text: clipped }];
  }

  if (type === 'PLANNER_RESPONSE') {
    recordMessage(summary, at, id, tokenSum(obj.input_tokens, obj.cache_read_tokens, obj.output_tokens));
    if (typeof obj.model === 'string' && obj.model.trim()) {
      summary.model = obj.model.trim();
    }
    const inputTokens = typeof obj.input_tokens === 'number' && Number.isFinite(obj.input_tokens) ? obj.input_tokens : 0;
    const cacheReadTokens =
      typeof obj.cache_read_tokens === 'number' && Number.isFinite(obj.cache_read_tokens) ? obj.cache_read_tokens : 0;
    const totalContext = inputTokens + cacheReadTokens;
    if (totalContext > 0) {
      summary.contextTokens = totalContext;
      if (at) summary.lastModelCallAt = at;
    }

    const out: TranscriptItem[] = [];
    const content = typeof obj.content === 'string' ? obj.content.trim() : '';
    if (content) {
      const clipped = clip(content);
      summary.messageCount += 1;
      summary.lastIsInterrupt = false;
      summary.lastAssistantText = clip(clipped, 300);
      out.push({ kind: 'assistant', id, at, text: clipped, model: summary.model ?? undefined });
    }
    let hasToolCalls = false;
    let questionTool: { name: string; summary: string } | null = null;
    if (Array.isArray(obj.tool_calls)) {
      for (const [index, rawCall] of obj.tool_calls.entries()) {
        if (!rawCall || typeof rawCall !== 'object') continue;
        const call = rawCall as Record<string, unknown>;
        if (typeof call.name !== 'string' || !call.name) continue;
        hasToolCalls = true;
        const toolArgSummary = clip(summarizeToolArgs(call.args), 1000);
        if (call.name === 'ask_question' || call.name === 'AskUserQuestion') {
          questionTool ??= { name: call.name, summary: clip(toolArgSummary, 300) };
        }
        out.push({
          kind: 'tool',
          id: `${id}:tool:${index}`,
          at,
          name: call.name,
          summary: toolArgSummary,
        });
      }
    }
    if (at && Number.isFinite(Date.parse(at))) {
      if (questionTool) {
        summary.turn = {
          at,
          state: 'needs_input',
          tool: questionTool.name,
          ...(questionTool.summary ? { message: questionTool.summary } : {}),
        };
      } else if (hasToolCalls) {
        summary.turn = { at, state: 'started' };
      } else if (content) {
        summary.turn = { at, state: 'completed' };
      }
    }
    return out;
  }

  if (type === 'CHECKPOINT') {
    return [{ kind: 'marker', id, at, label: 'Context compacted' }];
  }

  return [];
}

/**
 * Resolves workspace `cwd` and `title` for a conversation from Antigravity CLI's
 * read-only `conversation_summaries.db` when not yet populated from live hooks.
 */
export function readSummaryMeta(dbPath: string, conversationId: string): { cwd: string | null; title: string | null } {
  if (!conversationId || !fs.existsSync(dbPath)) return { cwd: null, title: null };
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const row = db
      .prepare('SELECT title, workspace_uris FROM conversation_summaries WHERE conversation_id = ?')
      .get(conversationId) as { title?: unknown; workspace_uris?: unknown } | undefined;
    if (!row) return { cwd: null, title: null };

    let cwd: string | null = null;
    if (typeof row.workspace_uris === 'string' && row.workspace_uris) {
      try {
        const uris = JSON.parse(row.workspace_uris);
        if (Array.isArray(uris)) {
          for (const uri of uris) {
            if (typeof uri !== 'string') continue;
            if (uri.startsWith('file://')) {
              try {
                cwd = fileURLToPath(uri);
                break;
              } catch {
                // try next URI
              }
            } else if (path.isAbsolute(uri)) {
              cwd = uri;
              break;
            }
          }
        }
      } catch {
        // ignore malformed workspace_uris JSON
      }
    }
    const title = typeof row.title === 'string' && row.title.trim() ? clip(row.title.trim(), 200) : null;
    return { cwd, title };
  } catch {
    return { cwd: null, title: null };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

/**
 * Writes the Antigravity plugin (`~/.gemini/config/plugins/agentvan`) carrying lifecycle hooks
 * and a zero-dependency stdio-to-HTTP MCP bridge that forwards `X-AgentVan-Terminal`.
 *
 * Hooks are guarded by `AGENTVAN_TERMINAL_ID` so Antigravity sessions outside AgentVan pay
 * virtually no overhead and never emit events to the daemon.
 */
export function writeAntigravityPlugin(
  pluginDir: string,
  port: number,
  opts: { externalWrapperPath?: string } = {},
): void {
  const scriptsDir = path.join(pluginDir, 'scripts');
  const bridgePath = path.join(scriptsDir, 'mcp-bridge.sh');

  fs.mkdirSync(scriptsDir, { recursive: true });

  const pluginManifest = {
    name: 'agentvan',
    displayName: 'AgentVan',
    version: '1.0.0',
    description: 'Session status hooks and memory MCP bridge for the AgentVan panel. Generated by the daemon.',
  };

  const bridgeScript = [
    '#!/bin/sh',
    `PORT="\${AGENTVAN_PORT:-\${1:-${port}}}"`,
    'while IFS= read -r line; do',
    '  [ -z "$line" ] && continue',
    '  if [ -n "${AGENTVAN_TERMINAL_ID:-}" ]; then',
    '    resp=$(printf \'%s\' "$line" | curl -sS -m 15 -X POST \\',
    '      -H \'content-type: application/json\' \\',
    '      -H "X-AgentVan-Terminal: ${AGENTVAN_TERMINAL_ID}" \\',
    '      --data-binary @- "http://127.0.0.1:${PORT}/mcp" 2>/dev/null) || exit 1',
    '  else',
    '    resp=$(printf \'%s\' "$line" | curl -sS -m 15 -X POST \\',
    '      -H \'content-type: application/json\' \\',
    '      --data-binary @- "http://127.0.0.1:${PORT}/mcp" 2>/dev/null) || exit 1',
    '  fi',
    '  [ -n "$resp" ] && printf \'%s\\n\' "$resp"',
    'done',
    '',
  ].join('\n');

  const externalFallback = opts.externalWrapperPath
    ? `else ${shellQuote(opts.externalWrapperPath)} antigravity; fi`
    : `else printf '{}'; fi`;
  const hookCommand =
    `if [ -n "\${AGENTVAN_TERMINAL_ID:-}" ]; then ` +
    `curl -s -o /dev/null -m 2 -X POST -H 'content-type: application/json' ` +
    `-H "X-AgentVan-Terminal: \${AGENTVAN_TERMINAL_ID}" --data-binary @- ` +
    `"http://127.0.0.1:\${AGENTVAN_PORT:-${port}}/hooks/antigravity" || true; printf '{}'; ` +
    externalFallback;

  const handler = { type: 'command', command: hookCommand, timeout: 5 };
  const hooksConfig = {
    agentvan: {
      SessionStart: [handler],
      PreInvocation: [handler],
      PreToolUse: [{
        matcher: googleMatcher('antigravity'),
        hooks: [googlePermissionHook(`"http://127.0.0.1:\${AGENTVAN_PORT:-${port}}/hooks/antigravity"`)],
      }],
      PostToolUse: [{ matcher: '*', hooks: [handler] }],
      Stop: [handler],
    },
  };

  const mcpConfig = {
    mcpServers: {
      'agentvan-memory': {
        command: bridgePath,
        args: [String(port)],
      },
    },
  };

  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), `${JSON.stringify(pluginManifest, null, 2)}\n`);
  fs.writeFileSync(bridgePath, bridgeScript, { mode: 0o755 });
  fs.chmodSync(bridgePath, 0o755);
  fs.writeFileSync(path.join(pluginDir, 'hooks.json'), `${JSON.stringify(hooksConfig, null, 2)}\n`);
  fs.writeFileSync(path.join(pluginDir, 'mcp_config.json'), `${JSON.stringify(mcpConfig, null, 2)}\n`);
}

export interface AntigravityAdapterOptions {
  port: number;
  /** Override root directory for Antigravity CLI transcripts (default: ~/.gemini/antigravity-cli/brain) */
  brainDir?: string;
  /** Override path to Antigravity CLI conversation_summaries.db */
  summariesDbPath?: string;
  /** Override Antigravity plugin install directory (default: ~/.gemini/config/plugins/agentvan) */
  pluginDir?: string;
  /** Optional hook wrapper path when external Antigravity session hooks are opted in */
  externalWrapperPath?: () => string | undefined;
  /** Optional disk cache path for `agy models` so New Chat / New Session open instantly after restart */
  modelsCachePath?: string;
}

function readModelsCache(filePath: string | undefined): AgentModelChoice[] | null {
  if (!filePath) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(raw) || !raw.length) return null;
    const valid = raw.filter(
      (item): item is AgentModelChoice =>
        !!item &&
        typeof item === 'object' &&
        typeof item.value === 'string' &&
        typeof item.label === 'string' &&
        Array.isArray(item.efforts) &&
        item.efforts.every((e: unknown) => typeof e === 'string'),
    );
    return valid.length ? valid : null;
  } catch {
    return null;
  }
}

function writeModelsCache(filePath: string | undefined, list: AgentModelChoice[]): void {
  if (!filePath || !list.length) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list));
    fs.renameSync(tmp, filePath);
  } catch {
    // Best-effort cache write; live memory cache still works.
  }
}

export function createAntigravityAdapter(opts: AntigravityAdapterOptions): AgentAdapter {
  const cliRoot = path.join(os.homedir(), '.gemini', 'antigravity-cli');
  const root = opts.brainDir ?? path.join(cliRoot, 'brain');
  const summariesDbPath = opts.summariesDbPath ?? path.join(cliRoot, 'conversation_summaries.db');
  const pluginDir = opts.pluginDir ?? path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agentvan');

  let bin = 'agy';
  let detected = false;
  let pluginWritten = false;
  let lastInstallCtx: InstallContext | null = null;
  const initialDiskModels = readModelsCache(opts.modelsCachePath);
  // Seed from disk with `at: 0` so the first request returns instantly while triggering one background refresh.
  let cachedModels: { at: number; list: AgentModelChoice[] } | null = initialDiskModels
    ? { at: 0, list: initialDiskModels }
    : null;
  let inFlightModels: Promise<AgentModelChoice[]> | null = null;

  function ensurePlugin(ctx: InstallContext): void {
    writeAntigravityPlugin(pluginDir, ctx.port, { externalWrapperPath: opts.externalWrapperPath?.() });
    pluginWritten = true;
  }

  async function refreshModels(adapter: AgentAdapter): Promise<AgentModelChoice[]> {
    if (inFlightModels) return inFlightModels;
    inFlightModels = (async () => {
      if (!detected && !(await adapter.detect()).installed) return cachedModels?.list ?? [];
      try {
        const { stdout, stderr } = await run(bin, ['models'], { timeout: 15_000 });
        const list = parseModelsOutput(`${stdout}\n${stderr}`);
        if (list.length > 0) {
          cachedModels = { at: Date.now(), list };
          writeModelsCache(opts.modelsCachePath, list);
        }
        return cachedModels?.list ?? [];
      } catch {
        return cachedModels?.list ?? [];
      } finally {
        inFlightModels = null;
      }
    })();
    return inFlightModels;
  }

  return {
    kind: 'antigravity',
    capabilities: {
      liveEvents: true,
      presetSessionId: false,
      resume: true,
      contextInjection: false,
      mcp: true,
      costReporting: false,
    },

    async detect() {
      const found = findBin('agy', defaultBinDirs());
      if (!found) {
        detected = false;
        return { installed: false };
      }
      bin = found;
      detected = true;
      if (lastInstallCtx && !pluginWritten) {
        try {
          ensurePlugin(lastInstallCtx);
        } catch {
          // ignore plugin write failure during detect
        }
      }
      const version = await run(bin, ['--version'], { timeout: 5000 }).then(
        (r) => r.stdout.trim().split('\n')[0],
        () => undefined,
      );
      return { installed: true, bin, version };
    },

    async listModels() {
      if (cachedModels && Date.now() - cachedModels.at < MODELS_TTL_MS) return cachedModels.list;
      if (cachedModels && cachedModels.list.length > 0) {
        // Stale-while-revalidate: return cached models immediately and refresh in background.
        void refreshModels(this);
        return cachedModels.list;
      }
      return refreshModels(this);
    },

    async install(ctx) {
      lastInstallCtx = ctx;
      // Avoid creating ~/.gemini/config/plugins/agentvan on machines where Antigravity isn't installed,
      // unless an explicit pluginDir override was supplied (e.g. tests).
      if (!opts.pluginDir && !detected) return;
      ensurePlugin(ctx);
    },

    buildLaunch(o): LaunchSpec {
      const args: string[] = [];
      if (o.resume) args.push('--conversation', o.resume);
      args.push(...resolveAntigravityModelArgs(cachedModels?.list ?? [], o.model, o.effort));
      if (o.permissionMode === 'manual') {
        args.push('--settings', JSON.stringify({ agentMode: '', toolPermission: 'request-review' }));
      } else if (o.permissionMode === 'acceptEdits') {
        args.push('--mode', 'accept-edits');
      } else if (o.permissionMode === 'auto') {
        args.push('--mode', 'auto');
      } else if (o.permissionMode === 'plan') {
        args.push('--mode', 'plan');
      }
      if (!o.resume && o.initialPrompt?.trim()) args.push('--prompt-interactive', o.initialPrompt);

      return {
        command: bin,
        args,
        env: { AGENTVAN_PORT: String(opts.port) },
      };
    },

    parseEvent(payload, headers) {
      if (!payload || typeof payload !== 'object') return [];
      const p = payload as Record<string, unknown>;
      if (typeof p.conversationId !== 'string' || !UUID_RE.test(p.conversationId)) return [];
      const rawTerminal = headers['x-agentvan-terminal']?.trim();
      const external = headers['x-agentvan-external'] === '1';
      let terminalId: string | null = null;
      if (rawTerminal) {
        if (!TERMINAL_ID.test(rawTerminal)) return [];
        terminalId = rawTerminal;
      } else if (!external) {
        return [];
      }

      const transcriptPath = typeof p.transcriptPath === 'string' && p.transcriptPath ? p.transcriptPath : null;
      const cwd =
        typeof p.cwd === 'string' && p.cwd
          ? p.cwd
          : Array.isArray(p.workspacePaths) && typeof p.workspacePaths[0] === 'string'
            ? p.workspacePaths[0]
            : null;

      let event: AgentEvent;
      switch (p.hookEventName) {
        case 'SessionStart':
          event = {
            kind: 'session.started',
            source: 'new',
            transcriptPath: transcriptPath ?? undefined,
          };
          break;
        case 'PreInvocation':
          event = {
            kind: 'turn.started',
            prompt: typeof p.lastUserInput === 'string' ? p.lastUserInput : undefined,
          };
          break;
        case 'PostToolUse': {
          const toolCall = p.toolCall && typeof p.toolCall === 'object' ? (p.toolCall as Record<string, unknown>) : null;
          const tool = typeof toolCall?.name === 'string' && toolCall.name ? toolCall.name : 'tool';
          const hasError = typeof p.error === 'string' && p.error.trim().length > 0;
          event = { kind: 'tool.finished', tool, ok: !hasError };
          break;
        }
        case 'Stop': {
          const reason = typeof p.terminationReason === 'string' ? p.terminationReason : '';
          const error = typeof p.error === 'string' && p.error.trim() ? p.error.trim() : undefined;
          if (reason === 'ERROR' || error) {
            event = { kind: 'turn.failed', error: error ?? 'Execution terminated with an error.' };
          } else {
            event = { kind: 'turn.ended' };
          }
          break;
        }
        default:
          return [];
      }

      return [
        {
          session: { agentKind: 'antigravity', agentSessionId: p.conversationId },
          terminalId,
          cwd,
          transcriptPath,
          at: new Date().toISOString(),
          event,
          raw: null,
        },
      ];
    },

    transcriptRoot: root,

    isSessionTranscript(relativePath) {
      return SESSION_TRANSCRIPT_REL.test(relativePath.split(path.sep).join('/'));
    },

    sessionIdFromTranscript(filePath) {
      const match = SESSION_ID_IN_PATH.exec(filePath);
      if (match?.[1]) return match[1];
      // Fallback: walk up from `.../<id>/.system_generated/logs/transcript_full.jsonl`
      const candidate = path.basename(path.dirname(path.dirname(path.dirname(filePath))));
      return UUID_RE.test(candidate) ? candidate : path.basename(filePath, '.jsonl');
    },

    async listTranscripts() {
      const out: string[] = [];
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(root, { withFileTypes: true });
      } catch {
        return out;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
        const logsDir = path.join(root, entry.name, '.system_generated', 'logs');
        const fullPath = path.join(logsDir, 'transcript_full.jsonl');
        if (fs.existsSync(fullPath)) {
          out.push(fullPath);
          continue;
        }
        const compactPath = path.join(logsDir, 'transcript.jsonl');
        if (fs.existsSync(compactPath)) out.push(compactPath);
      }
      return out;
    },

    foldLine,

    async readTranscript(filePath, summary, fromOffset) {
      const items: TranscriptItem[] = [];
      const nextOffset = await readNewLines(filePath, fromOffset, (line) => {
        items.push(...foldLine(summary, line));
      });
      if (!summary.cwd || !summary.title) {
        const sessionId = this.sessionIdFromTranscript(filePath);
        const meta = readSummaryMeta(summariesDbPath, sessionId);
        summary.cwd ??= meta.cwd;
        summary.title ??= meta.title;
      }
      return { items, nextOffset };
    },

    async readItems(filePath, { limit, around }) {
      const summary = emptySummary();
      const all: TranscriptItem[] = [];
      await readNewLines(filePath, 0, (line) => {
        all.push(...foldLine(summary, line));
      });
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
