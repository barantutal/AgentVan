import { spawn } from 'node:child_process';
import { toolSignature } from '../../loop-warning.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { classifyLimitError, type ChatSummary, type HandoffTriggerKind } from '@agentvan/shared';
import type { ChatImage } from '../../chat/attachments.ts';
import type { ChatEvent, ChatProvider } from '../../chat/service.ts';

type RpcId = number | string;
type Send = (data: object) => void;
type Stage = 'init' | 'session' | 'model' | 'prompt';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_MCP_SENTINEL = '__agentvan_none__';
const CLOSE_GRACE_MS = 2_000;

/**
 * Read-only Gemini CLI policy enforced via both `--admin-policy` (tier 5.99x) and
 * `--policy` (tier 4.99x) so writes, shell commands, web requests, MCP servers, and
 * external tools are blocked before execution—even over pre-existing user auto-allow rules.
 */
export const GEMINI_READONLY_POLICY_TOML = `# Managed by AgentVan for Read-only Gemini Chat.
# Blocks file mutations, shell commands, web requests, MCP and external tools before execution.
[[rule]]
toolName = "*"
decision = "deny"
priority = 990
denyMessage = "AgentVan Read-only Gemini Chat blocks edits, commands, web access, MCP and external tools."

[[rule]]
toolName = ["glob", "grep_search", "list_directory", "read_file"]
decision = "allow"
priority = 995
`;

/**
 * Deny-all Gemini CLI policy for isolated Second opinion reviews.
 * Blocks every tool—including file reads and directory listing—before execution.
 */
export const GEMINI_NO_TOOLS_POLICY_TOML = `# Managed by AgentVan for tool-less Gemini reviews.
# Blocks all tools, including file reads, searches, edits, commands, web access and MCP.
[[rule]]
toolName = "*"
decision = "deny"
priority = 990
denyMessage = "AgentVan Second opinion blocks all tools during review."
`;

function writeGeminiPolicy(fileName: string, body: string, settingsDir?: string): string {
  const dir = settingsDir ?? path.join(os.tmpdir(), 'agentvan-gemini-policy');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dir, fileName);
  try {
    if (fs.readFileSync(filePath, 'utf8') === body) return filePath;
  } catch {
    // file does not exist yet
  }
  fs.writeFileSync(filePath, body, { mode: 0o600 });
  return filePath;
}

export function ensureGeminiReadOnlyPolicy(settingsDir?: string): string {
  return writeGeminiPolicy('gemini-chat-readonly.toml', GEMINI_READONLY_POLICY_TOML, settingsDir);
}

export function ensureGeminiNoToolsPolicy(settingsDir?: string): string {
  return writeGeminiPolicy('gemini-review-notools.toml', GEMINI_NO_TOOLS_POLICY_TOML, settingsDir);
}

export function geminiChatArgs(policyPath: string): string[] {
  return [
    '--acp',
    '--approval-mode',
    'default',
    '--policy',
    policyPath,
    '--admin-policy',
    policyPath,
    '--extensions',
    'none',
    '--allowed-mcp-server-names',
    NO_MCP_SENTINEL,
  ];
}

export function geminiChatEnv(
  baseEnv: NodeJS.ProcessEnv,
  apiKey?: string | null,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (/^(AGENTVAN_|GEMINI_CLI_TRUST_WORKSPACE$)/.test(key)) {
      delete env[key];
    }
  }
  const trimmedKey = apiKey?.trim();
  if (trimmedKey) {
    env.GEMINI_API_KEY = trimmedKey;
  }
  return env;
}

// ACP runs configured hooks outside the tool policy. User-owned system
// overrides can be silently ignored by Gemini, so check every settings scope.
export function prepareGeminiSettings(cwd: string, env: NodeJS.ProcessEnv): void {
  const systemDir = process.platform === 'darwin' ? '/Library/Application Support/GeminiCli'
    : process.platform === 'win32' ? 'C:\\ProgramData\\gemini-cli' : '/etc/gemini-cli';
  const system = env.GEMINI_CLI_SYSTEM_SETTINGS_PATH || path.join(systemDir, 'settings.json');
  const scopes = [
    env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH || path.join(path.dirname(system), 'system-defaults.json'),
    path.join(env.GEMINI_CLI_HOME || os.homedir(), '.gemini', 'settings.json'),
    path.join(cwd, '.gemini', 'settings.json'),
    system,
  ];
  let selected = false;
  for (const file of scopes) {
    let raw: string;
    try {
      const target = path.resolve(cwd, file);
      const stat = fs.statSync(target);
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('Unsupported Gemini settings file');
      raw = fs.readFileSync(target, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    const settings = JSON.parse(raw);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Invalid Gemini settings');
    if (settings.hooks && Object.keys(settings.hooks).length) throw new Error('Gemini hooks configured');
    if (settings.security?.auth?.selectedType) selected = true;
  }
  // CLI 0.74.1 defaults session/new to API-key auth, but session/load
  // requires a selected type. Never replace a configured login or gateway.
  if (env.GEMINI_API_KEY?.trim() && !selected && !env.GOOGLE_GEMINI_BASE_URL && !env.GEMINI_CLI_AUTH_OVERRIDE) {
    env.GEMINI_CLI_AUTH_OVERRIDE = 'gemini-api-key';
  }
}

interface SelectOption {
  value: string;
  name?: string;
}

function flattenSelectOptions(options: unknown): SelectOption[] {
  if (!Array.isArray(options)) return [];
  const out: SelectOption[] = [];
  for (const entry of options) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    if (typeof obj.value === 'string') {
      out.push({ value: obj.value, name: typeof obj.name === 'string' ? obj.name : undefined });
    } else if (Array.isArray(obj.options)) {
      out.push(...flattenSelectOptions(obj.options));
    }
  }
  return out;
}

function findModelConfigOption(configOptions: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(configOptions)) return;
  for (const entry of configOptions) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    if ((obj.id === 'model' || obj.category === 'model') && obj.type === 'select') return obj;
  }
}

function permissionOptionId(options: unknown, kind: 'reject_once' | 'allow_once'): string | undefined {
  if (!Array.isArray(options)) return;
  for (const entry of options) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    if (obj.kind === kind && typeof obj.optionId === 'string' && obj.optionId) {
      return obj.optionId;
    }
  }
}

function extractUsageTokens(usage: unknown): number | undefined {
  if (!usage || typeof usage !== 'object') return;
  const u = usage as Record<string, unknown>;
  if (typeof u.totalTokens === 'number' && Number.isFinite(u.totalTokens) && u.totalTokens > 0) {
    return Math.round(u.totalTokens);
  }
  const input = typeof u.inputTokens === 'number' && Number.isFinite(u.inputTokens) ? u.inputTokens : 0;
  const output = typeof u.outputTokens === 'number' && Number.isFinite(u.outputTokens) ? u.outputTokens : 0;
  const sum = input + output;
  return sum > 0 ? Math.round(sum) : undefined;
}

function describeGeminiToolCall(update: Record<string, unknown>): { name: string; detail: string } {
  const title = typeof update.title === 'string' ? update.title.trim() : '';
  const kind = typeof update.kind === 'string' ? update.kind.trim() : '';
  const name =
    kind === 'read' ? 'Read'
      : kind === 'search' ? 'Search'
      : kind === 'edit' ? 'Edit'
      : kind === 'delete' ? 'Delete'
      : kind === 'execute' ? 'Command'
      : kind === 'fetch' ? 'Fetch'
      : title || 'Tool';
  const locations = Array.isArray(update.locations)
    ? update.locations
        .map((loc) => (loc && typeof loc === 'object' && typeof (loc as Record<string, unknown>).path === 'string'
          ? (loc as Record<string, unknown>).path as string
          : ''))
        .filter(Boolean)
    : [];
  const detail = title && title !== name ? title : locations.join(', ');
  return { name, detail };
}

export function formatGeminiAcpError(
  error: any,
  stage: Stage,
  resuming: boolean,
): { message: string; kind?: HandoffTriggerKind } {
  const code = typeof error?.code === 'number' ? error.code : undefined;
  const msg = typeof error?.message === 'string' ? error.message : '';
  const dataMsg = typeof error?.data?.details === 'string' ? error.data.details
    : typeof error?.data?.message === 'string' ? error.data.message : '';
  const combined = `${msg} ${dataMsg}`.toLowerCase();

  // Classify authentication/401 errors first and NEVER classify 401 as exhausted quota.
  if (
    code === -32000 ||
    code === 401 ||
    /\b401\b|unauthenticated|unauthorized|api key not valid|api key is missing|authentication required|access_token_type_unsupported|sign.?in|login/.test(combined)
  ) {
    return {
      message: 'Gemini CLI could not authenticate. Sign in with `gemini` in a terminal or check your Gemini API key in Settings, then retry.',
    };
  }

  if (/trusted|trust.*folder|trust.*workspace|--skip-trust/.test(combined)) {
    return {
      message: 'Gemini CLI requires folder trust for this project. Open Gemini in a terminal to review and trust the folder, then retry.',
    };
  }

  if (stage === 'model' || (/model/.test(combined) && /not found|unavailable|invalid|unsupported|does not exist/.test(combined))) {
    return {
      message: 'The selected Gemini model is unavailable for this account. Choose another model or CLI default and try again.',
    };
  }

  if (code === 429 || /\b429\b|resource_exhausted|quota|rate.?limit/.test(combined)) {
    const limitKind = classifyLimitError(combined);
    if (limitKind === 'credits_depleted') {
      return {
        message: 'Gemini reported depleted credits. Check your billing or continue with another agent.',
        kind: 'credits_depleted',
      };
    }
    if (limitKind === 'usage_limit' || /resource_exhausted|quota/.test(combined)) {
      return {
        message: 'Gemini reached a quota limit. Try again later or continue with another agent.',
        kind: 'usage_limit',
      };
    }
    return { message: 'Gemini reached a temporary rate limit. Wait a moment and try again.' };
  }

  if (stage === 'session' && resuming) {
    return {
      message: 'Gemini CLI could not resume the original session. Existing messages remain readable here; start a new chat to continue.',
    };
  }

  return {
    message: 'Gemini CLI rejected the request. Check the CLI version, sign-in and model access.',
  };
}

export function geminiProtocol(
  chat: ChatSummary,
  resume: boolean,
  text: string,
  send: Send,
  emit: (event: ChatEvent) => void,
  images: ChatImage[] = [],
) {
  let sessionId = resume ? chat.sessionId : undefined;
  let stage: Stage = 'init';
  let stopped = false;
  let ended = false;
  const activeTools = new Set<string>();

  let sessionEmitted = false;

  const write = (data: object) => send({ jsonrpc: '2.0', ...data });
  const call = (id: RpcId, method: string, params: object) => write({ id, method, params });

  function finish(error?: string, errorKind?: HandoffTriggerKind) {
    if (ended) return;
    ended = true;
    activeTools.clear();
    emit({ type: 'end', ...(error ? { error } : {}), ...(errorKind ? { errorKind } : {}) });
  }

  function startPrompt() {
    if (stopped || ended) return finish();
    if (!sessionEmitted && sessionId) {
      sessionEmitted = true;
      emit({ type: 'session', id: sessionId });
    }
    stage = 'prompt';
    call('prompt', 'session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text }],
    });
  }

  function handlePermissionRequest(id: RpcId, params: any) {
    const rejectOnce = permissionOptionId(params?.options, 'reject_once');
    write({
      id,
      result: rejectOnce
        ? { outcome: { outcome: 'selected', optionId: rejectOnce } }
        : { outcome: { outcome: 'cancelled' } },
    });
    if (!stopped && stage === 'prompt' && params?.sessionId === sessionId) {
      emit({
        type: 'tool',
        name: 'Denied',
        detail: 'AgentVan blocked a Gemini tool request in Read-only mode.',
      });
    }
  }

  function handleSessionUpdate(params: any) {
    if (!sessionId || params?.sessionId !== sessionId) return;
    const u = params.update;
    if (!u || typeof u !== 'object') return;

    // Suppress history replay during session/load and ignore late output after stop/end.
    if (stopped || ended || stage !== 'prompt') return;

    if (u.sessionUpdate === 'agent_thought_chunk' || u.sessionUpdate === 'user_message_chunk') {
      return;
    }

    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') {
      emit({ type: 'text', text: u.content.text });
      return;
    }

    if (u.sessionUpdate === 'tool_call' && typeof u.toolCallId === 'string' && u.toolCallId) {
      const desc = describeGeminiToolCall(u);
      activeTools.add(u.toolCallId);
      emit({ type: 'tool', key: u.toolCallId, name: desc.name, detail: desc.detail, ...toolSignature(u.kind, u.rawInput) });
      if (u.status === 'completed' || u.status === 'failed') {
        activeTools.delete(u.toolCallId);
        emit({ type: 'result', key: u.toolCallId, status: u.status === 'failed' ? 'Failed' : 'Completed' });
      }
      return;
    }

    if (u.sessionUpdate === 'tool_call_update' && typeof u.toolCallId === 'string' && u.toolCallId) {
      if (u.status === 'completed' || u.status === 'failed') {
        activeTools.delete(u.toolCallId);
        emit({ type: 'result', key: u.toolCallId, status: u.status === 'failed' ? 'Failed' : 'Completed' });
      }
    }
  }

  function receive(frame: any) {
    if (ended || !frame || typeof frame !== 'object') return;
    const { id, method, params, result, error } = frame;

    // Incoming JSON-RPC requests from Gemini CLI
    if (typeof method === 'string' && id != null) {
      if (method === 'session/request_permission') return handlePermissionRequest(id, params);
      write({ id, error: { code: -32601, message: 'Unsupported client capability' } });
      return;
    }

    // Incoming JSON-RPC notifications from Gemini CLI
    if (typeof method === 'string') {
      if (method === 'session/update') handleSessionUpdate(params);
      return;
    }

    if (id !== stage) return;

    if (error) {
      const formatted = formatGeminiAcpError(error, stage, resume);
      return finish(formatted.message, formatted.kind);
    }

    if (stage === 'init') {
      if (stopped) return finish();
      const protocolVersion = result?.protocolVersion;
      if (protocolVersion !== 1) {
        return finish('This Gemini CLI version uses an unsupported ACP protocol. Update Gemini CLI or use the terminal.');
      }
      const caps = result?.agentCapabilities ?? {};
      if (resume) {
        if (caps.loadSession !== true) {
          return finish('This Gemini CLI version cannot resume ACP sessions. Update Gemini CLI or use the terminal.');
        }
        if (!sessionId || !UUID_RE.test(sessionId)) {
          return finish('The saved Gemini session ID is invalid. Start a new chat.');
        }
        stage = 'session';
        call('session', 'session/load', { sessionId, cwd: chat.cwd, mcpServers: [] });
      } else {
        stage = 'session';
        call('session', 'session/new', { cwd: chat.cwd, mcpServers: [] });
      }
      return;
    }

    if (stage === 'session') {
      if (stopped) return finish();
      const returnedId = typeof result?.sessionId === 'string' && result.sessionId.trim()
        ? result.sessionId.trim()
        : undefined;

      let resolvedId: string | undefined;
      if (resume) {
        if (returnedId && returnedId !== sessionId) {
          return finish('Gemini CLI returned an unexpected session.');
        }
        resolvedId = sessionId;
      } else {
        resolvedId = returnedId;
      }

      if (!resolvedId || !UUID_RE.test(resolvedId)) {
        return finish('Gemini CLI returned an invalid session identifier.');
      }

      sessionId = resolvedId;

      // Validate requested model against the live session before sending any prompt.
      if (chat.model) {
        const modelConfig = findModelConfigOption(result?.configOptions);
        const configModels = modelConfig ? flattenSelectOptions(modelConfig.options).map((o) => o.value) : [];
        const rawModels: unknown[] = Array.isArray(result?.models?.availableModels) ? result.models.availableModels : [];
        const listedModels = configModels.length > 0
          ? configModels
          : rawModels
              .map((m: any) => (typeof m?.modelId === 'string' ? m.modelId : undefined))
              .filter((v): v is string => Boolean(v));
        const currentModel = modelConfig
          ? (typeof modelConfig.currentValue === 'string' ? modelConfig.currentValue : undefined)
          : (typeof result?.models?.currentModelId === 'string' ? result.models.currentModelId : undefined);

        if (listedModels.length > 0 && !listedModels.includes(chat.model)) {
          return finish('The selected Gemini model is unavailable for this account. Choose another model or CLI default and try again.');
        }

        if (currentModel === chat.model) {
          return startPrompt();
        }

        stage = 'model';
        if (modelConfig && typeof modelConfig.id === 'string') {
          call('model', 'session/set_config_option', {
            sessionId,
            configId: modelConfig.id,
            value: chat.model,
          });
        } else {
          call('model', 'session/set_model', { sessionId, modelId: chat.model });
        }
        return;
      }

      startPrompt();
      return;
    }

    if (stage === 'model') {
      if (stopped) return finish();
      startPrompt();
      return;
    }

    if (stage === 'prompt') {
      const tokens = extractUsageTokens(result?.usage);
      if (tokens !== undefined) {
        emit({ type: 'usage', tokens });
      }
      if (result?.stopReason === 'end_turn') {
        finish();
      } else if (stopped && result?.stopReason === 'cancelled') {
        finish();
      } else {
        finish('Gemini CLI did not complete the turn. Review the chat before continuing.');
      }
    }
  }

  return {
    receive,
    start() {
      if (images.length > 0) {
        return finish('Attachments are not supported in Gemini Chat yet.');
      }
      call('init', 'initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'AgentVan', version: '1.8.0' },
      });
    },
    interrupt() {
      if (ended) return;
      stopped = true;
      if (stage !== 'prompt' || !sessionId) {
        finish();
        return;
      }
      write({ method: 'session/cancel', params: { sessionId } });
    },
  };
}

export interface GeminiChatOptions {
  bin: string;
  settingsDir?: string;
  getApiKey?: (cwd?: string) => string | null;
  spawnArgs?: (policyPath: string) => string[];
  closeGraceMs?: number;
  denyAllTools?: boolean;
}

export function geminiChat(opts: GeminiChatOptions | string): ChatProvider {
  const options: GeminiChatOptions = typeof opts === 'string' ? { bin: opts } : opts;
  const closeGraceMs = options.closeGraceMs ?? CLOSE_GRACE_MS;

  return (chat, resume, text, emit, images) => {
    const policyPath = options.denyAllTools
      ? ensureGeminiNoToolsPolicy(options.settingsDir)
      : ensureGeminiReadOnlyPolicy(options.settingsDir);
    const args = options.spawnArgs ? options.spawnArgs(policyPath) : geminiChatArgs(policyPath);
    const apiKey = options.getApiKey?.(chat.cwd) ?? null;
    const env = geminiChatEnv(process.env, apiKey);
    try {
      prepareGeminiSettings(chat.cwd, env);
    } catch {
      emit({ type: 'end', error: 'Read-only Gemini Chat requires valid JSON settings without hooks. Check Gemini settings or use the terminal.' });
      return { interrupt() {}, close() {} };
    }

    const child = spawn(options.bin, args, {
      cwd: chat.cwd,
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });

    let closed = false;
    let ended = false;
    const emitOnce = (event: ChatEvent) => {
      if (ended) return;
      if (event.type === 'end') ended = true;
      emit(event);
    };

    const lost = (code?: number | null) => {
      if (closed || ended) return;
      const error = code === 55
        ? 'Gemini CLI requires folder trust for this project. Open Gemini in a terminal to review and trust the folder, then retry.'
        : 'Gemini CLI disconnected. Check your sign-in and CLI version, then retry or open a terminal.';
      emitOnce({ type: 'end', error });
    };

    child.once('error', () => lost());
    child.once('close', (code) => lost(code));
    child.stdin.on('error', () => lost());

    const lines = createInterface({ input: child.stdout });
    const rpc = geminiProtocol(
      chat,
      resume,
      text,
      (data) => {
        if (!closed && !ended && !child.stdin.destroyed) {
          child.stdin.write(JSON.stringify(data) + '\n');
        }
      },
      emitOnce,
      images,
    );

    lines.on('line', (line) => {
      if (closed || ended) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        emitOnce({ type: 'end', error: 'Unreadable Gemini CLI output. Check your CLI version or use the terminal.' });
        return;
      }
      rpc.receive(parsed);
    });

    rpc.start();

    return {
      closed: new Promise<void>(resolve => child.once('close', () => resolve())),
      interrupt: rpc.interrupt,
      close() {
        if (closed) return;
        closed = true;
        lines.close();
        child.stdin.end();
        const timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
        }, closeGraceMs);
        timer.unref?.();
      },
    };
  };
}
