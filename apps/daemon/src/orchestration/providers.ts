import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_MAX_TASK_DURATION_SEC,
  EFFORT_CHOICES,
  MODEL_CHOICES,
  type AgentModelChoice,
  type OrchestrationResource,
  type RunUsage,
} from '@agentvan/shared';
import { resolveAntigravityModelArgs } from '../adapters/antigravity/index.ts';
import type { AgentAdapter } from '../adapters/types.ts';
import { cleanEnv } from '../util.ts';
import { command } from './process.ts';

export interface TurnProgress {
  step?: string;
  output?: string;
}

export interface AgentTurn {
  kind: string;
  model: string;
  effort: string;
  cwd: string;
  project: string;
  prompt: string;
  privatePrompt?: boolean;
  beforeLaunch?: () => void;
  /** One-shot memory decisions in an empty directory, without the normal worker tools. */
  memoryReview?: boolean;
  readOnly: boolean;
  paid: boolean;
  signal: AbortSignal;
  timeoutMs?: number;
  onProgress?: (progress: TurnProgress) => void;
}

export interface Providers {
  inventory(project: string): Promise<OrchestrationResource[]>;
  turn(turn: AgentTurn): Promise<{ text: string; usage: Omit<RunUsage, 'task'> }>;
}

export type TurnErrorKind = 'aborted' | 'timeout' | 'quota' | 'auth' | 'transient' | 'fatal';

export function classifyTurnError(err: unknown, aborted = false): TurnErrorKind {
  if (aborted) return 'aborted';
  const msg = String((err as Error)?.message ?? err ?? '');
  if (/^Stopped\.?$/i.test(msg.trim())) return 'aborted';
  if (/Command timed out/i.test(msg)) return 'timeout';
  if (
    /quota|rate[._\s-]?limit|too many requests|\b429\b|\b529\b|resource_exhausted|usage_limit|hit your.*limit|insufficient_quota|credit balance is too low|capacity.*exhausted|overloaded_error/i.test(
      msg,
    )
  ) {
    return 'quota';
  }
  if (
    /\b401\b|unauthenticated|not logged in|sign in to|login required|invalid[_\s-]?api[_\s-]?key|api key not valid|authentication[_\s-]?error/i.test(
      msg,
    )
  ) {
    return 'auth';
  }
  if (/ECONNRESET|ETIMEDOUT|EAI_AGAIN|\b502\b|\b503\b|\b504\b|socket hang up|network error/i.test(msg)) {
    return 'transient';
  }
  return 'fatal';
}

function environment(paid: boolean) {
  const env = cleanEnv();
  if (!paid) {
    for (const name of Object.keys(env)) {
      if (/^(ANTHROPIC_|OPENAI_|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|CLAUDE_CODE_USE_|CODEX_API_KEY)/.test(name)) delete env[name];
    }
  }
  return env;
}

function shortText(value: unknown, max = 280): string {
  if (typeof value !== 'string') return '';
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length > max ? collapsed.slice(-max) : collapsed;
}

function describeTool(name: unknown, rawArgs: unknown): string {
  const label = typeof name === 'string' && name.trim() ? name.trim() : 'tool';
  let detail = '';
  if (typeof rawArgs === 'string') {
    detail = shortText(rawArgs, 90);
  } else if (rawArgs && typeof rawArgs === 'object') {
    const obj = rawArgs as Record<string, unknown>;
    for (const key of ['command', 'CommandLine', 'file_path', 'path', 'Path', 'TargetFile', 'pattern', 'query', 'Query', 'toolSummary']) {
      if (typeof obj[key] === 'string' && obj[key].trim()) {
        detail = shortText(obj[key], 90);
        break;
      }
    }
  }
  return detail ? `${label}: ${detail}` : label;
}

/** Extracts live step and output updates from a single CLI JSONL/NDJSON stdout line. */
export function parseStreamProgress(kind: string, line: string): TurnProgress | null {
  let e: any;
  try {
    e = JSON.parse(line);
  } catch {
    return null;
  }
  if (!e || typeof e !== 'object') return null;

  if (kind === 'codex') {
    if (e.type === 'turn.started') return { step: 'Thinking…' };
    if (e.type === 'item.started' || e.type === 'item.updated' || e.type === 'item.completed') {
      const item = e.item;
      if (!item || typeof item !== 'object') return null;
      if (item.type === 'command_execution') {
        return {
          step: describeTool('Command', { command: item.command }),
          output: shortText(item.aggregated_output, 400) || undefined,
        };
      }
      if (item.type === 'file_change') {
        const paths = Array.isArray(item.changes) ? item.changes.map((c: any) => c?.path).filter(Boolean).join(', ') : '';
        return { step: paths ? `Editing: ${shortText(paths, 90)}` : 'Editing files' };
      }
      if (item.type === 'mcp_tool_call' || item.type === 'tool_call') {
        return { step: describeTool(item.tool ?? item.name ?? 'Tool', item.arguments ?? item.input) };
      }
      if (item.type === 'reasoning') {
        return { step: 'Reasoning…', output: shortText(item.text, 400) || undefined };
      }
      if (item.type === 'agent_message') {
        return { step: e.type === 'item.completed' ? 'Response ready' : 'Writing response…', output: shortText(item.text, 500) || undefined };
      }
    }
    return null;
  }

  if (kind === 'claude-code') {
    if (e.type === 'system' && e.subtype === 'init') return { step: 'Session initialized' };
    if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
      let step: string | undefined;
      let output: string | undefined;
      for (const block of e.message.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'tool_use') step = describeTool(block.name, block.input);
        else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          step ??= 'Writing response…';
          output = shortText(block.text, 500);
        }
      }
      if (step || output) return { step, output };
    }
    if (e.type === 'result') {
      return { step: e.is_error ? 'Turn failed' : 'Completed', output: shortText(e.result, 500) || undefined };
    }
    return null;
  }

  if (kind === 'gemini') {
    if (e.type === 'init') return { step: 'Session initialized' };
    if (e.type === 'tool_use') return { step: describeTool(e.tool_name ?? e.name, e.parameters ?? e.args) };
    if (e.type === 'message' && (e.role === 'assistant' || e.role === 'model' || e.role === 'gemini')) {
      return { step: 'Writing response…', output: shortText(e.content, 500) || undefined };
    }
    if (e.type === 'result') return { step: e.status === 'success' ? 'Completed' : 'Turn failed' };
    return null;
  }

  if (kind === 'antigravity') {
    const ev = e.event ?? e.type;
    if (ev === 'init') return { step: 'Session initialized' };
    if (ev === 'tool_use' || ev === 'tool_call') {
      return { step: describeTool(e.tool_name ?? e.name ?? e.tool?.name, e.parameters ?? e.args ?? e.tool?.args) };
    }
    if (ev === 'step_update' || Array.isArray(e.tool_calls) || e.toolCall) {
      const su = e.step_update && typeof e.step_update === 'object' ? e.step_update : e;
      const firstTool = Array.isArray(su.tool_calls) ? su.tool_calls[0] : su.toolCall ?? su.tool_call ?? su.tool_info;
      const stepType = typeof su.step_type === 'string' ? su.step_type : '';
      const step =
        firstTool || stepType === 'tool'
          ? describeTool(firstTool?.name ?? su.tool_name ?? 'tool', firstTool?.parameters ?? firstTool?.args ?? firstTool?.input)
          : stepType === 'agent_response'
            ? 'Writing response…'
            : stepType
              ? `Step: ${stepType}`
              : su.status === 'ACTIVE' || su.state === 'ACTIVE'
                ? 'Working…'
                : 'Step update';
      const text =
        typeof su.text_delta === 'string'
          ? su.text_delta
          : typeof su.content === 'string'
            ? su.content
            : typeof su.text === 'string'
              ? su.text
              : '';
      return { step, output: shortText(text, 500) || undefined };
    }
    if (ev === 'message' || ev === 'assistant') {
      const text = typeof e.content === 'string' ? e.content : typeof e.text === 'string' ? e.text : '';
      return { step: 'Writing response…', output: shortText(text, 500) || undefined };
    }
    if (ev === 'result') {
      const res = e.result && typeof e.result === 'object' ? e.result : e;
      return {
        step: res.status === 'ERROR' || res.is_error ? 'Turn failed' : 'Completed',
        output: shortText(res.response ?? res.result, 500) || undefined,
      };
    }
  }

  return null;
}

export function codexReviewArgs(model?: string, effort?: string): string[] {
  return [
    'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config',
    '--sandbox', 'read-only', '-c', 'model_provider="openai"', '-c', 'web_search="disabled"',
    '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'hooks',
    '--disable', 'plugins', '--disable', 'apps', '--disable', 'browser_use',
    '--disable', 'multi_agent', '--disable', 'multi_agent_v2', '-c', 'agents.enabled=false',
    ...(model ? ['--model', model] : []), ...(effort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(effort)] : []), '-',
  ];
}

export function turnArgs(t: AgentTurn, models: ReadonlyArray<AgentModelChoice> = []): string[] {
  const model = t.model ? ['--model', t.model] : [];
  const effort = t.effort ? ['--effort', t.effort] : [];
  if (t.memoryReview) {
    if (!t.privatePrompt || !t.readOnly) throw new Error('Review requires private input and read-only mode.');
    if (t.kind === 'codex') {
      return codexReviewArgs(t.model, t.effort);
    }
    if (t.kind === 'claude-code') {
      return [
        '-p', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config',
        '--disable-slash-commands', '--tools', '', '--output-format', 'json',
        '--settings', '{"disableAllHooks":true}', ...model, ...effort,
      ];
    }
    throw new Error('Unsupported memory reviewer.');
  }
  const tools = t.readOnly ? 'Read,Grep,Glob' : 'Read,Grep,Glob,Edit,Write,Bash';
  switch (t.kind) {
    case 'codex':
      return [
        'exec',
        '--json',
        '--sandbox',
        t.readOnly ? 'read-only' : 'workspace-write',
        ...(!t.paid ? ['--ignore-user-config', '-c', 'model_provider="openai"'] : []),
        ...model,
        ...(t.effort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(t.effort)] : []),
        '-',
      ];
    case 'claude-code':
      return [
        '-p',
        '--no-session-persistence',
        '--setting-sources',
        'user',
        '--strict-mcp-config',
        '--output-format',
        'stream-json',
        '--verbose',
        '--permission-mode',
        t.readOnly ? 'plan' : 'acceptEdits',
        '--tools',
        tools,
        ...(t.readOnly ? [] : ['--allowedTools', tools]),
        ...model,
        ...effort,
      ];
    case 'antigravity': {
      const agyModel = resolveAntigravityModelArgs(models, t.model, t.effort);
      return [
        '--sandbox',
        '--dangerously-skip-permissions',
        '--disable-slash-commands',
        '--mode',
        t.readOnly ? 'plan' : 'auto',
        ...agyModel,
        ...(t.privatePrompt
          ? ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json']
          : ['--output-format', 'stream-json', '-p', t.prompt]),
      ];
    }
    case 'gemini':
      return [
        '--approval-mode',
        t.readOnly ? 'plan' : 'yolo',
        ...(t.readOnly ? [] : ['--sandbox']),
        '--output-format',
        'stream-json',
        ...model,
        '-p',
        t.privatePrompt ? '' : t.prompt,
      ];
    default:
      throw new Error('Unsupported agent.');
  }
}

function parseJsonLines(output: string): any[] {
  const trimmed = output.trim();
  if (!trimmed) return [];
  try {
    return [JSON.parse(trimmed)];
  } catch {
    // Parse NDJSON line-by-line; ignore non-JSON diagnostic lines if valid JSON events exist.
  }
  const events: any[] = [];
  for (const raw of trimmed.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // skip malformed diagnostic line
    }
  }
  if (!events.length) throw new Error('Agent output was not valid JSON.');
  return events;
}

export function parseTurn(kind: string, output: string, _streamed = false) {
  const events = parseJsonLines(output);
  if (!events.length) throw new Error('Agent returned empty output.');

  let text: unknown;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let cachedTokens: number | null = null;
  let tokens: number | null = null;
  let reportedUsd: number | null = null;
  let usedTools = false;

  if (kind === 'codex') {
    const failed = events.findLast((e) => e.type === 'turn.failed' || e.type === 'error');
    const completed = events.findLast((e) => e.type === 'turn.completed');
    if (failed || !completed) {
      const detail = failed?.error?.message ?? failed?.message ?? 'Codex turn failed.';
      throw new Error(String(detail).slice(-2000));
    }
    // Codex reports non-fatal warnings (config, deprecation, model metadata) as `error` items.
    usedTools = events.some(
      (e) => (e.type === 'item.started' || e.type === 'item.updated' || e.type === 'item.completed')
        && !['agent_message', 'reasoning', 'error'].includes(e.item?.type),
    );
    text = events.findLast((e) => e.type === 'item.completed' && e.item?.type === 'agent_message')?.item?.text;
    const u = completed.usage;
    if (u && typeof u === 'object') {
      if (typeof u.input_tokens === 'number') inputTokens = u.input_tokens;
      if (typeof u.output_tokens === 'number') outputTokens = u.output_tokens;
      if (typeof u.cached_input_tokens === 'number') cachedTokens = u.cached_input_tokens;
      tokens =
        typeof u.total_tokens === 'number'
          ? u.total_tokens
          : inputTokens !== null && outputTokens !== null
            ? inputTokens + outputTokens
            : null;
    }
  } else if (kind === 'claude-code') {
    const result = events.length === 1 && !events[0].type ? events[0] : events.findLast((e) => e.type === 'result') ?? events.at(-1);
    if (!result || result.error || result.is_error || (result.subtype && result.subtype !== 'success' && result.type === 'result')) {
      throw new Error(String(result?.error?.message ?? result?.error ?? result?.result ?? 'Claude Code turn failed.').slice(-2000));
    }
    text = result.result ?? result.response;
    if ((typeof text !== 'string' || !text.trim()) && events.length > 1) {
      const lastAssistant = events.findLast((e) => e.type === 'assistant' && Array.isArray(e.message?.content));
      if (lastAssistant) {
        text = lastAssistant.message.content
          .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
          .map((b: any) => b.text)
          .join('\n');
      }
    }
    const u = result.usage;
    if (u && typeof u === 'object') {
      const cacheRead = typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0;
      const cacheWrite = typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : 0;
      if (typeof u.cache_read_input_tokens === 'number' || typeof u.cache_creation_input_tokens === 'number') {
        cachedTokens = cacheRead + cacheWrite;
      }
      if (typeof u.input_tokens === 'number') inputTokens = u.input_tokens + cacheRead + cacheWrite;
      if (typeof u.output_tokens === 'number') outputTokens = u.output_tokens;
      tokens =
        typeof u.total_tokens === 'number'
          ? u.total_tokens
          : inputTokens !== null && outputTokens !== null
            ? inputTokens + outputTokens
            : null;
    }
    if (typeof result.total_cost_usd === 'number') reportedUsd = result.total_cost_usd;
  } else if (kind === 'gemini') {
    const single = events.length === 1 && events[0].type !== 'result' && events[0].type !== 'message' && events[0].type !== 'init';
    const result = single ? events[0] : events.findLast((e) => e.type === 'result');
    const fatalErr = events.findLast((e) => e.type === 'error' && (e.severity === 'error' || !result));
    if (!result) {
      throw new Error(String(fatalErr?.message ?? fatalErr?.error?.message ?? 'Gemini CLI returned no result.').slice(-2000));
    }
    if (result.error || result.is_error || (result.status && !['success', 'SUCCESS'].includes(String(result.status)))) {
      throw new Error(String(result.error?.message ?? result.error ?? fatalErr?.message ?? result.response ?? 'Gemini CLI failed.').slice(-2000));
    }
    if (typeof result.response === 'string' && result.response.trim()) {
      text = result.response;
    } else {
      let streamedText = '';
      for (const e of events) {
        if (e.type === 'message' && (e.role === 'assistant' || e.role === 'model' || e.role === 'gemini') && typeof e.content === 'string') {
          streamedText = e.delta ? streamedText + e.content : e.content;
        }
      }
      text = streamedText || result.result;
    }
    const stats = result.stats;
    if (stats && typeof stats === 'object') {
      if (typeof stats.promptTokens === 'number') inputTokens = stats.promptTokens;
      else if (typeof stats.input_tokens === 'number') inputTokens = stats.input_tokens;
      if (typeof stats.completionTokens === 'number') outputTokens = stats.completionTokens;
      else if (typeof stats.output_tokens === 'number') outputTokens = stats.output_tokens;
      if (typeof stats.cachedTokens === 'number') cachedTokens = stats.cachedTokens;
      if (typeof stats.totalTokens === 'number') {
        tokens = stats.totalTokens;
      } else if (typeof stats.total_tokens === 'number') {
        tokens = stats.total_tokens;
      } else {
        const models = Object.values(stats.models ?? {}) as Array<{
          tokens?: { total?: number; prompt?: number; input?: number; candidates?: number; output?: number; cached?: number };
        }>;
        if (models.length && models.every((m) => typeof m.tokens?.total === 'number')) {
          tokens = models.reduce((sum, m) => sum + m.tokens!.total!, 0);
          inputTokens ??= models.reduce((sum, m) => sum + (m.tokens?.prompt ?? m.tokens?.input ?? 0), 0) || null;
          outputTokens ??= models.reduce((sum, m) => sum + (m.tokens?.candidates ?? m.tokens?.output ?? 0), 0) || null;
          cachedTokens ??= models.reduce((sum, m) => sum + (m.tokens?.cached ?? 0), 0) || null;
        } else if (inputTokens !== null && outputTokens !== null) {
          tokens = inputTokens + outputTokens;
        }
      }
    }
    if (typeof result.total_cost_usd === 'number') reportedUsd = result.total_cost_usd;
  } else if (kind === 'antigravity') {
    const single = events.length === 1 && !events[0].event && !events[0].type;
    const rawResult = single ? events[0] : events.findLast((e) => e.event === 'result' || e.type === 'result');
    const result = rawResult?.result && typeof rawResult.result === 'object' ? rawResult.result : rawResult;
    if (!result) throw new Error('Antigravity returned no result.');
    if (result.error || result.is_error || (result.status && result.status !== 'SUCCESS' && result.status !== 'success')) {
      throw new Error(String(result.error?.message ?? result.error ?? result.response ?? result.result ?? 'Antigravity failed.').slice(-2000));
    }
    text = result.response ?? result.result;
    if (typeof text !== 'string' || !text.trim()) {
      const parts = events
        .filter((e) => (e.event === 'message' || e.type === 'message' || e.event === 'step_update') && typeof (e.content ?? e.text) === 'string')
        .map((e) => String(e.content ?? e.text));
      if (parts.length) text = parts.join('');
    }
    const u = result.usage;
    if (u && typeof u === 'object') {
      const cacheRead = typeof u.cache_read_tokens === 'number' ? u.cache_read_tokens : typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0;
      if (typeof u.cache_read_tokens === 'number' || typeof u.cache_read_input_tokens === 'number') cachedTokens = cacheRead;
      if (typeof u.input_tokens === 'number') inputTokens = u.input_tokens + cacheRead;
      if (typeof u.output_tokens === 'number') outputTokens = u.output_tokens;
      tokens =
        typeof u.total_tokens === 'number'
          ? u.total_tokens
          : inputTokens !== null && outputTokens !== null
            ? inputTokens + outputTokens
            : null;
    }
    if (typeof result.total_cost_usd === 'number') reportedUsd = result.total_cost_usd;
  } else {
    throw new Error('Unsupported agent.');
  }

  if (typeof text !== 'string' || !text.trim()) throw new Error('Agent returned no final response.');
  return { text, inputTokens, outputTokens, cachedTokens, tokens, reportedUsd, usedTools };
}

/** Initialize the CLI control protocol without sending a model turn. */
async function claudeModels(bin: string, env: Record<string, string>): Promise<AgentModelChoice[]> {
  const request = { type: 'control_request', request_id: 'inventory', request: { subtype: 'initialize' } };
  const { stdout } = await command(
    bin,
    [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--no-session-persistence',
      '--setting-sources',
      'user',
      '--strict-mcp-config',
      '--tools',
      '',
    ],
    {
      env,
      input: JSON.stringify(request) + '\n',
      timeout: 8000,
    },
  );
  const events = parseJsonLines(stdout);
  const response = events.find((e) => e.type === 'control_response' && e.response?.request_id === 'inventory');
  const models = response?.response?.response?.models;
  if (!Array.isArray(models)) return [];
  return models
    .filter((m: any) => typeof m.value === 'string' && m.value && typeof m.displayName === 'string')
    .map((m: any) => ({
      value: m.value,
      label: m.displayName,
      efforts: Array.isArray(m.supportedEffortLevels)
        ? m.supportedEffortLevels.filter((level: unknown) => typeof level === 'string')
        : [],
    }));
}

function detectGeminiLogin(): { loggedIn: boolean; personalOAuth: boolean } {
  const geminiRoot = path.join(process.env.GEMINI_CLI_HOME ?? os.homedir(), '.gemini');
  try {
    const hasOauth =
      fs.existsSync(path.join(geminiRoot, 'oauth_creds.json')) ||
      fs.existsSync(path.join(geminiRoot, 'google_accounts.json'));
    if (!hasOauth) return { loggedIn: false, personalOAuth: false };
    let personalOAuth = false;
    try {
      const settings = JSON.parse(fs.readFileSync(path.join(geminiRoot, 'settings.json'), 'utf8'));
      const selected = settings?.security?.auth?.selectedType ?? settings?.selectedAuthType;
      personalOAuth = selected === 'oauth-personal' || selected === 'login-with-google';
    } catch {
      personalOAuth = true;
    }
    return { loggedIn: true, personalOAuth };
  } catch {
    return { loggedIn: false, personalOAuth: false };
  }
}

export class CliProviders implements Providers {
  constructor(
    private adapters: Map<string, AgentAdapter>,
    private geminiKey: (project: string) => string | null,
    private gate?: import('../launch-gate.ts').LaunchGate,
  ) {}

  private async inspect(adapter: AgentAdapter, project: string) {
    const detected = await adapter.detect();
    const kind = adapter.kind;
    const resource: OrchestrationResource = {
      kind,
      version: detected.version,
      installed: detected.installed,
      ready: false,
      costReported: kind === 'claude-code',
      checkedAt: new Date().toISOString(),
      billing: 'unknown',
      source: 'CLI default',
      models: [],
      detail: 'CLI unavailable',
    };
    const bin = detected.bin;
    if (!bin) return { resource, bin };
    try {
      const probe = (args: string[]) => command(bin, args, { timeout: 10_000, env: environment(false) });
      const helpRes = await probe(kind === 'codex' ? ['exec', '--help'] : ['--help']);
      const help = `${helpRes.stdout}\n${helpRes.stderr}`;
      const required =
        kind === 'codex'
          ? ['--json', '--sandbox', '--ignore-user-config']
          : ['--output-format', kind === 'claude-code' ? '--permission-mode' : kind === 'gemini' ? '--approval-mode' : '--mode'];
      if (!required.every((flag) => help.includes(flag))) throw new Error('Installed CLI lacks the required headless options.');
      resource.models = (await adapter.listModels?.()) ?? [];
      if (kind === 'codex') {
        const status = await probe(['login', 'status']).catch((err) => {
          if (!process.env.CODEX_API_KEY && !process.env.OPENAI_API_KEY) throw err;
          return { stdout: '', stderr: '' };
        });
        resource.billing = /logged in using chatgpt/i.test(status.stderr + status.stdout) ? 'subscription' : 'api';
        resource.quotaPool = 'codex-account';
        resource.source = 'Codex model cache';
      } else if (kind === 'claude-code') {
        let loggedIn = Boolean(process.env.ANTHROPIC_API_KEY);
        let isSubscription = false;
        const jsonStatus = await probe(['auth', 'status', '--json']).catch(() => null);
        if (jsonStatus) {
          try {
            const auth = JSON.parse(jsonStatus.stdout || '{}');
            if (auth.loggedIn) loggedIn = true;
            isSubscription = auth.authMethod === 'claude.ai' && Boolean(auth.subscriptionType);
          } catch {
            // fall through to plain status probe
          }
        } else {
          const plainStatus = await probe(['auth', 'status']).catch(() => null);
          if (plainStatus && !/not logged in|sign in/i.test(plainStatus.stdout + plainStatus.stderr)) {
            loggedIn = true;
            isSubscription = /claude\.ai|max|pro|team|enterprise/i.test(plainStatus.stdout + plainStatus.stderr);
          }
        }
        if (!loggedIn) throw new Error('Sign in to Claude Code first.');
        resource.quotaPool = 'claude-account';
        resource.billing = isSubscription ? 'subscription' : 'api';
        const discovered = await claudeModels(bin, environment(resource.billing === 'api')).catch(() => []);
        resource.models = discovered.length
          ? discovered
          : MODEL_CHOICES.map((m) => ({ value: m.value, label: m.label, efforts: EFFORT_CHOICES.map((e) => e.value) }));
        resource.source = discovered.length ? 'Claude CLI control protocol' : 'Claude CLI model aliases';
      } else if (kind === 'gemini') {
        const apiKey = this.geminiKey(project) ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? null;
        if (apiKey) {
          resource.billing = 'api';
          resource.quotaPool = 'gemini-api-project';
          resource.source = 'Gemini API key catalog';
        } else {
          const login = detectGeminiLogin();
          if (!login.loggedIn) throw new Error('Sign in to Gemini CLI or configure a Gemini API key in AgentVan settings.');
          resource.billing = login.personalOAuth ? 'subscription' : 'unknown';
          resource.quotaPool = 'gemini-account';
          resource.source = 'Gemini CLI Google login';
        }
      } else {
        resource.quotaPool = 'antigravity-account';
        resource.source = 'agy models';
        if (!resource.models.length) throw new Error('Antigravity did not report any available models (check agy login).');
      }
      resource.ready = true;
      resource.detail =
        resource.billing === 'unknown'
          ? 'Billing unverified · permission required'
          : kind === 'gemini' && resource.billing === 'api'
            ? 'API key configured · cost unreported · quota unknown'
            : resource.costReported
              ? 'Cost reported per turn · quota unknown'
              : 'Cost unreported · quota unknown';
    } catch (err) {
      resource.detail = (err as Error).message.slice(-300);
    }
    return { resource, bin };
  }

  inventory(project: string) {
    return Promise.all([...this.adapters.values()].map(async (a) => (await this.inspect(a, project)).resource));
  }

  async turn(t: AgentTurn) {
    const allowed = this.gate?.permit();
    this.gate?.check();
    const adapter = this.adapters.get(t.kind);
    if (!adapter) throw new Error('Unknown provider.');
    const { resource, bin } = await this.inspect(adapter, t.project);
    if (!bin || !resource.ready) throw new Error(resource.detail);
    if (!t.paid && resource.billing !== 'subscription') throw new Error('This account requires permission for paid or unverified billing.');
    validateChoice(resource, t.model, t.effort);
    const allowPaidEnv = t.paid && resource.billing !== 'subscription';
    const env = environment(allowPaidEnv);
    if (t.kind === 'gemini') {
      const launchEnv = adapter.buildLaunch?.({ cwd: t.project, sessionId: '' })?.env;
      if (launchEnv) {
        if (allowPaidEnv || !launchEnv.GEMINI_API_KEY) Object.assign(env, launchEnv);
      }
    }
    const input =
      t.kind === 'antigravity' && t.privatePrompt
        ? JSON.stringify({ event: 'user', message: { content: t.prompt } }) + '\n'
        : t.privatePrompt || t.kind === 'codex' || t.kind === 'claude-code'
          ? t.prompt
          : undefined;
    const start = Date.now();
    t.onProgress?.({ step: 'Starting CLI…' });
    if (allowed && !allowed()) throw new Error('Agent launches are locked.');
    t.signal.throwIfAborted();
    t.beforeLaunch?.();
    const { stdout } = await command(
      bin,
      turnArgs({ ...t, paid: allowPaidEnv }, resource.models),
      {
        cwd: t.cwd,
        env,
        signal: t.signal,
        input,
        timeout: t.timeoutMs ?? DEFAULT_MAX_TASK_DURATION_SEC * 1000,
        onLine: t.onProgress
          ? (line, stream) => {
              if (stream !== 'stdout') return;
              const progress = parseStreamProgress(t.kind, line);
              if (progress) t.onProgress!(progress);
            }
          : undefined,
      },
    );
    const { text, ...usage } = parseTurn(t.kind, stdout, true);
    return { text, usage: { ...usage, agent: t.kind, billing: resource.billing, durationMs: Date.now() - start } };
  }
}

export function validateChoice(r: OrchestrationResource, model: string, effort: string) {
  const choice = r.models.find((m) => m.value === model);
  if (model && !choice) throw new Error('Unavailable model: ' + model);
  if (effort && !choice?.efforts.includes(effort)) throw new Error('Unsupported effort for ' + model);
}
