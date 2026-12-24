import { permissionHook } from '../../mobile/approvals.ts';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import type { AgentEvent, TranscriptItem } from '@agentvan/shared';
import { usageWindow } from '../usage.ts';
import { addUsage, counterDelta } from '../../daily-usage.ts';
import { formatSubagentActivity } from '../../chat/subagents.ts';
import { emptySummary, type AgentAdapter, type TranscriptSummary } from '../types.ts';
import { defaultBinDirs, findBin } from '../../util.ts';

const run = promisify(execFile);
const SESSION = /rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const clip = (s: string, max = 20_000) => s.slice(0, max);

export function foldLine(summary: TranscriptSummary, line: string): TranscriptItem[] {
  let r: any;
  try { r = JSON.parse(line); } catch { return []; }
  if (!r || typeof r !== 'object') return [];
  const p = r.payload;
  if (!p || typeof p !== 'object') return [];
  const at = typeof r.timestamp === 'string' ? r.timestamp : null;
  if (at) {
    summary.startedAt ??= at;
    summary.lastActivityAt = at;
  }
  const id = crypto.createHash('sha256').update(line).digest('hex');
  if (r.type === 'session_meta') {
    const spawn = p.source?.subagent?.thread_spawn;
    const parentId = p.parent_thread_id ?? spawn?.parent_thread_id;
    if (typeof parentId === 'string' && typeof p.id === 'string') {
      const role = spawn?.agent_path ?? spawn?.agent_nickname ?? spawn?.agent_role;
      summary.codexSubagent = { ...summary.codexSubagent, id: p.id, parentId,
        ...(typeof role === 'string' && role ? { role: clip(path.basename(role), 80) } : {}) };
    }
    if (typeof p.cwd === 'string') summary.cwd ??= p.cwd;
    if (typeof p.git?.branch === 'string') summary.gitBranch = p.git.branch;
  } else if (r.type === 'turn_context') {
    if (typeof p.model === 'string') summary.model = p.model;
    if ('effort' in p) summary.effort = typeof p.effort === 'string' && p.effort ? p.effort : null;
    if (typeof p.cwd === 'string') summary.cwd ??= p.cwd;
  } else if (r.type === 'event_msg') {
    const total = p.type === 'token_count' && p.info?.total_token_usage?.total_tokens;
    if (Number.isSafeInteger(total) && total >= 0) {
      const delta = counterDelta(total, summary.previousTokens);
      if (delta) addUsage(summary, at, delta);
      summary.previousTokens = total;
    }
    if (summary.codexSubagent && Number.isSafeInteger(total) && total > 0) {
      summary.codexSubagent.tokens = total;
    }
    const limits = p.type === 'token_count' && p.rate_limits;
    // Model-specific pools are separate from the account's main Codex limits.
    if (limits && (limits.limit_id == null || limits.limit_id === 'codex') && at) {
      const reportedAt = Date.parse(at);
      const windows = [limits.primary, limits.secondary].flatMap(w =>
        usageWindow(w?.window_minutes, w?.used_percent, w?.resets_at));
      if (windows.length && reportedAt >= (summary.usage?.reportedAt ?? 0)) {
        summary.usage = { agent: 'codex', reportedAt, windows };
      }
    }
    const last = p.type === 'token_count' ? p.info?.last_token_usage : null;
    if (last && typeof last.input_tokens === 'number' && last.input_tokens > 0) {
      summary.contextTokens = last.input_tokens;
      summary.contextEstimated = false;
      summary.lastModelCallAt = at;
    } else if (last && typeof last.total_tokens === 'number' && last.total_tokens > 0) {
      // After a compaction Codex reports the new context size without a model call (input 0).
      summary.contextTokens = last.total_tokens;
      summary.contextEstimated = true;
    }
    if (p.type === 'task_started' || p.type === 'task_complete' || p.type === 'turn_aborted') {
      const turnId = typeof p.turn_id === 'string' ? p.turn_id : undefined;
      const state = p.type === 'task_started' ? 'started' : p.type === 'turn_aborted' ? 'aborted'
        : p.error ? 'failed' : 'completed';
      // An older turn can finish after the next prompt. Never close that newer turn.
      const active = summary.turn?.state === 'started' ? summary.turn.id : undefined;
      if (state !== 'started' && active && turnId && active !== turnId) return [];
      if (at && Number.isFinite(Date.parse(at))) summary.turn = { id: turnId, state, at };
      summary.lastIsInterrupt = state === 'aborted';
      if (state === 'aborted') {
        summary.lastInterruptAt = at;
        return [{ kind: 'marker', id, at, label: 'Turn interrupted' }];
      }
    }
    // Older rollouts use user_message/agent_message, newer ones use completed typed items.
    // response_item includes synthetic prompts and duplicates these events, so don't index it.
    const completed = p.type === 'item_completed' ? p.item : null;
    const role = p.type === 'user_message' || completed?.type === 'UserMessage' ? 'user'
      : p.type === 'agent_message' || completed?.type === 'AgentMessage' ? 'assistant' : null;
    const message = completed && Array.isArray(completed.content)
      ? completed.content.filter((c: any) => typeof c?.text === 'string').map((c: any) => c.text).join('\n')
      : p.message;
    if (role && typeof message === 'string' && message.trim()) {
      const text = clip(message);
      summary.messageCount++;
      summary.lastIsInterrupt = false;
      if (role === 'user') {
        summary.firstPrompt ??= clip(text, 300);
        summary.lastPrompt = clip(text, 300);
        return [{ kind: 'user', id, at, text }];
      }
      summary.lastAssistantText = clip(text, 300);
      return [{ kind: 'assistant', id, at, text, model: summary.model ?? undefined }];
    }
  } else if (r.type === 'response_item' && ['function_call', 'custom_tool_call'].includes(p.type) && typeof p.name === 'string') {
    if (summary.codexSubagent) {
      if (p.name === 'exec_command') {
        let command: unknown;
        try { command = JSON.parse(p.arguments).cmd; } catch { /* Incomplete arguments. */ }
        summary.codexSubagent.activity = formatSubagentActivity('Command', typeof command === 'string' ? command : '');
      } else {
        summary.codexSubagent.activity = formatSubagentActivity(p.name === 'apply_patch' ? 'Patch' : p.name);
      }
    }
    return [{ kind: 'tool', id, at, name: p.name, summary: clip(typeof p.arguments === 'string' ? p.arguments : typeof p.input === 'string' ? p.input : '', 1000) }];
  } else if (r.type === 'compacted') {
    // The pre-compaction size no longer applies; the next token count reports the new one.
    summary.contextTokens = null;
    summary.contextEstimated = false;
    return [{ kind: 'marker', id, at, label: 'Context compacted' }];
  }
  return [];
}

async function readItems(file: string, opts: { limit: number; around?: string }) {
  const all: TranscriptItem[] = [];
  const summary = emptySummary();
  for await (const line of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
    all.push(...foldLine(summary, line));
  }
  const limit = Math.max(1, opts.limit);
  const index = opts.around ? all.findIndex(i => i.id === opts.around) : -1;
  const start = index < 0 ? Math.max(0, all.length - limit) : Math.min(Math.max(0, index - Math.floor(limit / 2)), Math.max(0, all.length - limit));
  return { items: all.slice(start, start + limit), hasBefore: start > 0, hasAfter: start + limit < all.length };
}

export function createCodexAdapter(opts: { sessionsDir?: string; port: number }): AgentAdapter {
  const root = opts.sessionsDir ?? path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'sessions');
  let bin = 'codex';
  const hookCommand = `curl -s -o /dev/null -m 2 -X POST -H 'content-type: application/json' -H "X-AgentVan-Terminal: \${AGENTVAN_TERMINAL_ID:-}" --data-binary @- http://127.0.0.1:${opts.port}/hooks/codex || true`;
  return {
    kind: 'codex',
    capabilities: { liveEvents: true, presetSessionId: false, resume: true, contextInjection: false, mcp: true, costReporting: false },
    async detect() {
      const found = findBin('codex', defaultBinDirs());
      if (!found) return { installed: false };
      bin = found;
      return { installed: true, bin, version: await run(bin, ['--version']).then(r => r.stdout.trim(), () => undefined) };
    },
    async install() {},
    async listModels() {
      try {
        const cache = JSON.parse(await fs.promises.readFile(path.join(path.dirname(root), 'models_cache.json'), 'utf8'));
        if (!Array.isArray(cache.models)) return [];
        return cache.models.filter((m: any) => m?.visibility === 'list' && typeof m.slug === 'string' && typeof m.display_name === 'string')
          .map((m: any) => ({ value: m.slug, label: m.display_name, efforts: Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels.map((v: any) => v?.effort).filter((v: unknown) => typeof v === 'string') : [],
            fast: Array.isArray(m.service_tiers) && m.service_tiers.some((t: any) => t?.id === 'priority') || undefined }));
      } catch { return []; }
    },
    buildLaunch(o) {
      const args = o.resume ? ['resume'] : [];
      args.push('--cd', o.cwd);
      // Scope display preferences to this launch rather than changing the user's config.toml.
      if (o.codexDisplayMode === 'inline') args.push('--no-alt-screen');
      else args.push('-c', 'tui.alternate_screen="always"');
      if (o.model) args.push('--model', o.model);
      if (o.effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(o.effort)}`);
      if (o.permissionMode === 'manual') args.push('--sandbox', 'workspace-write', '--ask-for-approval', 'untrusted');
      if (o.permissionMode === 'acceptEdits') args.push('--sandbox', 'workspace-write', '--ask-for-approval', 'on-request');
      if (o.permissionMode === 'auto') args.push('--sandbox', 'workspace-write', '--ask-for-approval', 'never');
      if (o.permissionMode === 'plan') args.push('--sandbox', 'read-only', '--ask-for-approval', 'on-request');
      // Use the user's normal Codex configuration. Hook review is intentionally not bypassed.
      for (const event of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PermissionRequest', 'Stop', 'SessionEnd']) {
        const hook = event === 'PermissionRequest'
          ? permissionHook(`http://127.0.0.1:${opts.port}/hooks/codex`)
          : { command: hookCommand, timeout: 3 };
        args.push('-c', `hooks.${event}=[{hooks=[{type="command",command=${JSON.stringify(hook.command)},timeout=${hook.timeout}}]}]`);
      }
      args.push('-c', `mcp_servers.agentvan-memory.url="http://127.0.0.1:${opts.port}/mcp"`, '-c', 'mcp_servers.agentvan-memory.env_http_headers={"X-AgentVan-Terminal"="AGENTVAN_TERMINAL_ID"}');
      if (o.resume || o.initialPrompt?.trim()) args.push('--');
      if (o.resume) args.push(o.resume);
      if (o.initialPrompt?.trim()) args.push(o.initialPrompt);
      return { command: bin, args };
    },
    parseEvent(payload, headers) {
      if (!payload || typeof payload !== 'object') return [];
      const p = payload as Record<string, unknown>;
      if (typeof p.session_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(p.session_id)) return [];
      const rawTerminal = headers['x-agentvan-terminal']?.trim();
      const external = headers['x-agentvan-external'] === '1';
      let terminalId: string | null = null;
      if (rawTerminal) {
        if (!/^t[0-9a-f]{8}$/.test(rawTerminal)) return [];
        terminalId = rawTerminal;
      } else if (!external) {
        return [];
      }
      let event: AgentEvent;
      switch (p.hook_event_name) {
        case 'SessionStart': {
          const source = p.source === 'compact' || p.source === 'resume' || p.source === 'clear' || p.source === 'fork' ? p.source : 'new';
          event = { kind: 'session.started', source };
          break;
        }
        case 'UserPromptSubmit': event = { kind: 'turn.started' }; break;
        case 'PostToolUse': event = { kind: 'tool.finished', tool: String(p.tool_name ?? 'tool'), ok: true }; break;
        case 'PermissionRequest': event = { kind: 'attention.needed', reason: 'permission', tool: String(p.tool_name ?? 'tool') }; break;
        case 'Stop': event = { kind: 'turn.ended' }; break;
        case 'SessionEnd': event = { kind: 'session.ended', reason: 'exit' }; break;
        default: return [];
      }
      return [{
        session: { agentKind: 'codex', agentSessionId: p.session_id }, terminalId,
        turnId: typeof p.turn_id === 'string' && p.turn_id ? p.turn_id : undefined,
        cwd: typeof p.cwd === 'string' ? p.cwd : null, transcriptPath: null, at: new Date().toISOString(), event, raw: null,
      }];
    },
    transcriptRoot: root,
    isSessionTranscript: relative => SESSION.test(path.basename(relative)),
    sessionIdFromTranscript: file => SESSION.exec(path.basename(file))?.[1] ?? '',
    async listTranscripts() {
      const out: string[] = [];
      async function visit(dir: string) {
        const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const e of entries) {
          const file = path.join(dir, e.name);
          if (e.isDirectory()) await visit(file);
          else if (e.isFile() && SESSION.test(e.name)) out.push(file);
        }
      }
      await visit(root);
      return out;
    },
    foldLine,
    readItems,
  };
}
