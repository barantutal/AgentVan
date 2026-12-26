import { appliedChanges } from '../../chat/appliedEdit.ts';
import { toolSignature } from '../../loop-warning.ts';
import type { ChatImage } from '../../chat/attachments.ts';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { classifyLimitError, type ChatSlashCommand, type ChatSummary, type ChatToolProfile, type HandoffTriggerKind } from '@agentvan/shared';
import type { ChatEvent, ChatProvider } from '../../chat/service.ts';
import { firstLine, formatSubagentActivity } from '../../chat/subagents.ts';
import {
  buildPermissionRequest,
  childToolSessionId,
  describeAntigravityToolCall,
  extractCommandInfo,
  extractFileApproval,
  type PermissionBuildResult,
  extractReadPath,
  extractSubagentSessionId,
  isOutlivingToolCall,
  permissionOptionId,
  type TrackedToolCall,
} from './approvals.ts';
import { extractElicitationQuestions, extractInteractionQuestion, isInteractionQuestion } from './questions.ts';

type RpcId = number | string;
type Send = (data: object, flush?: boolean) => unknown;

const VERSION_RE = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/;

export function parseAgyVersion(version: unknown): readonly [number, number, number] | undefined {
  if (typeof version !== 'string') return;
  const match = VERSION_RE.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function supportsPromptSteering(version: unknown): boolean {
  const parsed = parseAgyVersion(version);
  if (!parsed) return false;
  return parsed[0] > 1 || (parsed[0] === 1 && parsed[1] >= 5);
}

function activeProfile(chat: Pick<ChatSummary, 'permission' | 'antigravityProfile'>): ChatToolProfile {
  return chat.permission === 'deny-edits' ? 'files' : chat.antigravityProfile ?? 'files';
}

export function antigravityChatArgs(chat: Pick<ChatSummary, 'permission' | 'antigravityProfile'>): string[] {
  const profile = activeProfile(chat);
  const args = ['acp'];
  if (profile !== 'full') args.push('--include-default-customizations=false');
  if (chat.permission !== 'full') args.push('--sandbox');
  return args;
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

function findConfigOption(configOptions: unknown, predicate: (opt: Record<string, unknown>) => boolean) {
  if (!Array.isArray(configOptions)) return;
  for (const entry of configOptions) {
    if (entry && typeof entry === 'object' && predicate(entry as Record<string, unknown>)) {
      return entry as Record<string, unknown>;
    }
  }
}

function legacyFamily(listed: readonly string[], model: string): string | undefined {
  return listed
    .filter(family => model.startsWith(`${family}-`))
    .sort((a, b) => b.length - a.length)[0];
}

function legacyVariant(listed: readonly string[], family: string): string | undefined {
  const prefix = `${family}-`;
  const variants = listed.filter(item => item.startsWith(prefix));
  if (!variants.length) return;
  for (const preferred of ['high', 'medium', 'low', 'xhigh']) {
    const candidate = `${prefix}${preferred}`;
    if (variants.includes(candidate)) return candidate;
  }
  return variants[0];
}

function formatAcpError(error: any, stage: string, resuming: boolean): { message: string; kind?: HandoffTriggerKind } {
  const code = typeof error?.code === 'number' ? error.code : undefined;
  const msg = typeof error?.message === 'string' ? error.message : '';
  const dataMsg = typeof error?.data?.details === 'string' ? error.data.details
    : typeof error?.data?.message === 'string' ? error.data.message : '';
  const combined = `${msg} ${dataMsg}`.toLowerCase();

  if (code === -32000 || /auth|sign.?in|unauthenticated|login/.test(combined)) {
    return { message: 'Antigravity could not authenticate your account. Run `agy login` in a terminal, then try again.' };
  }
  const limitKind = classifyLimitError(combined);
  if (limitKind === 'credits_depleted') {
    return {
      message: 'Antigravity reported depleted credits. Check your billing in `agy usage` or continue with another agent.',
      kind: 'credits_depleted',
    };
  }
  if (limitKind === 'usage_limit' || /subscription_required|quota|usage limit/.test(combined)) {
    return {
      message: 'Antigravity reported a quota or plan limit. Check your usage in `agy usage` or try again later.',
      kind: 'usage_limit',
    };
  }
  if (/rate.?limit/.test(combined)) {
    return { message: 'Antigravity reached a temporary rate limit. Wait a moment and try again.' };
  }
  if (/model/.test(combined) && /not found|unavailable|invalid/.test(combined)) {
    return { message: 'The selected Antigravity model is unavailable for this account. Choose another model and try again.' };
  }
  if (stage === 'session' && resuming) {
    return { message: 'Antigravity could not resume the original session. Check the project or start a new chat.' };
  }
  return { message: 'Antigravity rejected the request. Check the CLI version, sign-in and model access.' };
}

type Stage = 'init' | 'session' | 'model' | 'effort' | 'mode' | 'prompt';

interface PendingDecision {
  id: string;
  rpc: RpcId;
  toolCallId?: string;
  kind: 'permission' | 'elicitation';
}

const POST_SETTLE_MAX_MS = 30 * 60_000;
const POST_SETTLE_IDLE_GRACE_MS = 1_500;

function parseAvailableCommands(raw: unknown): ChatSlashCommand[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ChatSlashCommand[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim().replace(/^\//, '') : '';
    if (!name || name.length > 64 || seen.has(name)) continue;
    seen.add(name);
    const description = typeof obj.description === 'string' && obj.description.trim()
      ? obj.description.trim().slice(0, 240)
      : undefined;
    const input = obj.input && typeof obj.input === 'object' ? (obj.input as Record<string, unknown>) : undefined;
    const hint = typeof input?.hint === 'string' && input.hint.trim()
      ? input.hint.trim().slice(0, 120)
      : undefined;
    out.push({ name, ...(description ? { description } : {}), ...(hint ? { hint } : {}) });
    if (out.length >= 64) break;
  }
  return out;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractSubagentLaunchMeta(toolCall: { name?: unknown; title?: unknown; rawInput?: unknown }):
  { role: string; description?: string; prompt?: string; model?: string } | undefined {
  const input = toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)
    ? (toolCall.rawInput as Record<string, unknown>)
    : undefined;
  const name = typeof toolCall.name === 'string' ? toolCall.name.trim() : '';
  const title = typeof toolCall.title === 'string' ? toolCall.title.trim() : '';

  const isInvoke = ['invoke_subagent', 'start_subagent'].includes(name) ||
    ['Run invoke_subagent', 'Running invoke_subagent', 'Run invoke_subagent?', 'Running start_subagent', 'Run start_subagent?'].includes(title);
  if (isInvoke) {
    const rawRole = input?.Role ?? input?.role ?? input?.TypeName ?? input?.agent_type;
    const role = typeof rawRole === 'string' && rawRole.trim() ? rawRole.trim() : 'subagent';
    const rawPrompt = input?.Prompt ?? input?.prompt ?? input?.Task ?? input?.task;
    const prompt = typeof rawPrompt === 'string' && rawPrompt.trim() ? rawPrompt.trim() : undefined;
    const description = firstLine(prompt);
    const model = typeof input?.Model === 'string' && input.Model.trim() && input.Model !== 'inherit' ? input.Model.trim() : undefined;
    return { role, description, prompt, model };
  }

  const isSwarm = name === 'swarm' || ['Run swarm', 'Running swarm', 'Run swarm?'].includes(title);
  if (isSwarm && typeof input?.action === 'string' && input.action.trim().toLowerCase() === 'add') {
    const worker = typeof input.name === 'string' && input.name.trim() ? `@${input.name.trim().replace(/^@/, '')}` : 'swarm';
    const prompt = typeof input.brief === 'string' && input.brief.trim() ? input.brief.trim() : undefined;
    const description = firstLine(prompt);
    const model = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined;
    return { role: worker, description, prompt, model };
  }
}

function extractKilledSubagentIds(toolCall: { name?: unknown; title?: unknown; rawInput?: unknown }): string[] {
  const input = toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)
    ? (toolCall.rawInput as Record<string, unknown>)
    : undefined;
  const name = typeof toolCall.name === 'string' ? toolCall.name.trim() : '';
  const title = typeof toolCall.title === 'string' ? toolCall.title.trim() : '';
  if (name === 'manage_subagents' || ['Run manage_subagents', 'Running manage_subagents'].includes(title)) {
    if (input?.Action === 'kill' && Array.isArray(input.ConversationIds)) {
      return input.ConversationIds.filter((v): v is string => typeof v === 'string' && UUID_RE.test(v.trim())).map(v => v.trim());
    }
  }
  return [];
}

export interface AntigravityProtocolOptions {
  postSettleMaxMs?: number;
  postSettleGraceMs?: number;
}

// ACP v2 JSON-RPC protocol over stdio. Supports models + thought_level configOptions,
// session/resume, full file/command/MCP approvals, elicitation & interaction questions,
// steering, slash commands, subagent linkage, answer-image reads, and post-settle background work.
export function antigravityProtocol(
  chat: ChatSummary,
  text: string,
  send: Send,
  emit: (event: ChatEvent) => void,
  images: ChatImage[] = [],
  options: AntigravityProtocolOptions = {},
) {
  const profile = activeProfile(chat);
  const fullAccess = chat.permission === 'full';
  const postSettleMaxMs = options.postSettleMaxMs ?? POST_SETTLE_MAX_MS;
  const postSettleGraceMs = options.postSettleGraceMs ?? POST_SETTLE_IDLE_GRACE_MS;
  let sessionId = chat.sessionId;
  let stage: Stage = 'init';
  let stopped = false;
  let ended = false;
  let canResume = false;
  let canSteer = false;
  let configOptions: unknown[] = [];
  let availableModels: string[] = [];
  let legacyMode: string | undefined;
  let advertisedMode: Record<string, unknown> | undefined;
  let legacyModes: string[] = [];
  let requestedMode: string | undefined;
  const modeOption = (options: unknown) =>
    findConfigOption(options, o => o.category === 'mode' && o.type === 'select');
  const modeError = 'Antigravity could not confirm the requested permission mode. Check your CLI settings.';
  let effortEncodedInModel = false;
  let promptCounter = 0;
  let activePromptId: string | undefined;
  const supersededPrompts = new Set<string>();
  let separateNextText = false;
  let postSettle = false;
  let sawPostSettleOutput = false;
  let postSettleMaxTimer: NodeJS.Timeout | undefined;
  let postSettleGraceTimer: NodeJS.Timeout | undefined;

  const pending = new Map<string, PendingDecision>();
  const trackedTools = new Map<string, TrackedToolCall>();
  const pendingSubagentLaunches = new Map<string, { role: string; description?: string; prompt?: string; model?: string }>();
  const trackedChildTools = new Map<string, { childId: string; innerKey: string; kind?: string; rawInput?: unknown }>();
  const outlivingTools = new Set<string>();
  const acceptedEdits = new Map<string, Pick<PermissionBuildResult, 'request' | 'paths'>>();
  const answerImageChecks: ((file: string) => boolean)[] = [];

  const write = (data: object, flush = false) => send({ jsonrpc: '2.0', ...data }, flush);
  const call = (id: RpcId, method: string, params: object) => write({ id, method, params });

  function clearPostSettleTimers() {
    clearTimeout(postSettleMaxTimer);
    clearTimeout(postSettleGraceTimer);
    postSettleMaxTimer = undefined;
    postSettleGraceTimer = undefined;
  }

  function schedulePostSettleGrace() {
    if (!postSettle || outlivingTools.size > 0 || pending.size > 0) return;
    clearTimeout(postSettleGraceTimer);
    postSettleGraceTimer = setTimeout(() => {
      if (postSettle && outlivingTools.size === 0 && pending.size === 0) finish();
    }, postSettleGraceMs);
    postSettleGraceTimer.unref?.();
  }

  function finish(error?: string, errorKind?: HandoffTriggerKind) {
    if (ended) return;
    ended = true;
    postSettle = false;
    clearPostSettleTimers();
    pending.clear();
    emit({ type: 'end', error, ...(errorKind ? { errorKind } : {}) });
  }

  function updateConfigCache(raw: unknown) {
    if (Array.isArray(raw)) {
      configOptions = raw;
      advertisedMode = modeOption(raw) ?? advertisedMode;
    }
  }

  function startPrompt() {
    stage = 'prompt';
    const id = `prompt-${promptCounter++}`;
    activePromptId = id;
    const blocks: object[] = [{ type: 'text', text }];
    for (const { mime, data } of images) blocks.push({ type: 'image', mimeType: mime, data });
    call(id, 'session/prompt', { sessionId, prompt: blocks });
    if (canSteer) emit({ type: 'steeringReady' });
  }

  function applyModeOrPrompt() {
    // Native Auto can execute tools without consulting our profile filter.
    const option = advertisedMode;
    const available = option ? flattenSelectOptions(option.options).map(o => o.value) : legacyModes;
    const current = option ? option.currentValue : legacyMode;
    requestedMode = chat.permission === 'auto' && profile === 'full' && available.includes('auto')
      ? 'auto' : ['default', 'manual'].find(value => available.includes(value) || current === value);
    if (!requestedMode) return finish(modeError);
    if (current === requestedMode) return startPrompt();
    stage = 'mode';
    if (option && typeof option.id === 'string') {
      call('mode', 'session/set_config_option', { sessionId, configId: option.id, value: requestedMode });
    } else {
      call('mode', 'session/set_mode', { sessionId, modeId: requestedMode });
    }
  }

  function applyEffortOrMode() {
    if (chat.effort && !effortEncodedInModel) {
      const thoughtOpt = findConfigOption(
        configOptions,
        o => (o.category === 'thought_level' || o.category === 'thinking') && o.type === 'select',
      );
      if (thoughtOpt && typeof thoughtOpt.id === 'string') {
        const choices = flattenSelectOptions(thoughtOpt.options);
        const target = chat.effort.toLowerCase();
        const match = choices.find(c => c.value.toLowerCase() === target);
        if (match && thoughtOpt.currentValue !== match.value) {
          stage = 'effort';
          call('effort', 'session/set_config_option', {
            sessionId,
            configId: thoughtOpt.id,
            value: match.value,
          });
          return;
        }
      }
    }
    applyModeOrPrompt();
  }

  function applyModelOrEffort() {
    if (!chat.model) return applyEffortOrMode();
    const modelOpt = findConfigOption(configOptions, o => (o.id === 'model' || o.category === 'model') && o.type === 'select');
    const listed = modelOpt
      ? flattenSelectOptions(modelOpt.options).map(o => o.value)
      : availableModels;

    let chosen = chat.model;
    if (listed.length > 0 && !listed.includes(chosen)) {
      const withEffort = chat.effort ? `${chat.model}-${chat.effort}` : '';
      if (withEffort && listed.includes(withEffort)) {
        chosen = withEffort;
        effortEncodedInModel = true;
      } else {
        const variant = !chat.effort ? legacyVariant(listed, chosen) : undefined;
        if (variant) {
          chosen = variant;
          effortEncodedInModel = true;
        } else if (!legacyFamily(listed, chosen)) {
          return finish('The selected Antigravity model is unavailable for this account. Choose another model and try again.');
        }
      }
    }

    if (modelOpt && typeof modelOpt.id === 'string') {
      if (modelOpt.currentValue === chosen) return applyEffortOrMode();
      stage = 'model';
      call('model', 'session/set_config_option', { sessionId, configId: modelOpt.id, value: chosen });
      return;
    }
    stage = 'model';
    call('model', 'session/set_model', { sessionId, modelId: chosen });
  }

  function handlePermissionRequest(id: RpcId, params: any) {
    const cancel = () => write({ id, result: { outcome: { outcome: 'cancelled' } } });
    if (stopped || stage !== 'prompt' || params?.sessionId !== sessionId) return cancel();
    if ([...pending.values()].some(entry => entry.rpc === id)) {
      return finish('Duplicate Antigravity request ID.');
    }

    // 1. Permission-encoded interactive question (`interaction_*`)
    if (isInteractionQuestion(params)) {
      const extracted = extractInteractionQuestion(params);
      if (!extracted) {
        cancel();
        emit({ type: 'tool', name: 'Unsupported', detail: 'AgentVan skipped an unsupported Antigravity question.' });
        return;
      }
      const entry: PendingDecision = {
        id: extracted.request.id,
        rpc: id,
        toolCallId: String(params.toolCall.toolCallId),
        kind: 'permission',
      };
      pending.set(entry.id, entry);
      emit({
        type: 'request',
        request: extracted.request,
        answer(allow, answers, _automatic, owns) {
          if (stopped || ended || !pending.delete(entry.id)) return;
          if (allow && owns) answerImageChecks.push(owns);
          write({ id, result: extracted.respond(allow, answers) });
        },
      });
      return;
    }

    const toolCallId = typeof params?.toolCall?.toolCallId === 'string' ? params.toolCall.toolCallId : undefined;
    const tracked = toolCallId ? trackedTools.get(toolCallId) : undefined;

    // 1b. Allow Antigravity to read temporary answer images uploaded by the user during this turn.
    if (answerImageChecks.length > 0 && params?.toolCall && typeof params.toolCall === 'object') {
      const mergedTool = { ...(tracked ?? {}), ...params.toolCall } as Record<string, unknown>;
      const kind = typeof mergedTool.kind === 'string' ? mergedTool.kind : '';
      const name = typeof mergedTool.name === 'string' ? mergedTool.name : '';
      if (kind === 'read' || name === 'read_file' || name === 'view_file') {
        const targetPath = extractReadPath(mergedTool);
        const allowOnce = permissionOptionId(params?.options, 'allow_once');
        if (targetPath && allowOnce && answerImageChecks.some(fn => fn(targetPath))) {
          write({ id, result: { outcome: { outcome: 'selected', optionId: allowOnce } } });
          return;
        }
      }
    }

    // 2. One-turn Full access: auto-approve verified requests on the client without switching to unsupported `yolo` mode.
    if (fullAccess && profile === 'full') {
      const allowOnce = permissionOptionId(params?.options, 'allow_once');
      if (allowOnce) {
        const built = buildPermissionRequest(chat.cwd, params, tracked, 'full');
        if (toolCallId && built?.paths.length) acceptedEdits.set(toolCallId, built);
        write({ id, result: { outcome: { outcome: 'selected', optionId: allowOnce } } });
        return;
      }
      return cancel();
    }

    // 3. Standard approval card (Edit / Write / Patch / Command / AntigravityTool)
    const built = buildPermissionRequest(chat.cwd, params, tracked, profile);
    if (!built) {
      const rejectOnce = permissionOptionId(params?.options, 'reject_once');
      write({
        id,
        result: rejectOnce
          ? { outcome: { outcome: 'selected', optionId: rejectOnce } }
          : { outcome: { outcome: 'cancelled' } },
      });
      emit({
        type: 'tool',
        name: 'Denied',
        detail: 'AgentVan blocked an unsupported or profile-restricted Antigravity request.',
      });
      return;
    }

    if (fullAccess) {
      if (toolCallId && built.paths.length) acceptedEdits.set(toolCallId, built);
      write({ id, result: { outcome: { outcome: 'selected', optionId: built.allowOnce } } });
      return;
    }
    const entry: PendingDecision = { id: built.request.id, rpc: id, toolCallId, kind: 'permission' };
    pending.set(entry.id, entry);
    emit({
      type: 'request',
      request: built.request,
      answer(allow) {
        if (stopped || ended || !pending.delete(entry.id)) return;
        if (allow && toolCallId && built.paths.length) acceptedEdits.set(toolCallId, built);
        write({
          id,
          result: { outcome: { outcome: 'selected', optionId: allow ? built.allowOnce : built.rejectOnce } },
        });
      },
    });
  }

  function handleElicitationRequest(id: RpcId, params: any) {
    const decline = () => write({ id, result: { action: 'decline' } });
    if (stopped || stage !== 'prompt') return decline();
    if (params?.sessionId !== undefined && params.sessionId !== sessionId) return decline();
    if ([...pending.values()].some(entry => entry.rpc === id)) {
      return finish('Duplicate Antigravity elicitation ID.');
    }

    const extracted = extractElicitationQuestions(params);
    if (!extracted) {
      decline();
      emit({ type: 'tool', name: 'Unsupported', detail: 'AgentVan skipped an unsupported or private question.' });
      return;
    }

    const entry: PendingDecision = { id: extracted.request.id, rpc: id, kind: 'elicitation' };
    pending.set(entry.id, entry);
    emit({
      type: 'request',
      request: extracted.request,
      answer(allow, answers, _automatic, owns) {
        if (stopped || ended || !pending.delete(entry.id)) return;
        if (allow && owns) answerImageChecks.push(owns);
        write({ id, result: extracted.respond(allow, answers) });
      },
    });
  }

  function handleSessionUpdate(params: any) {
    if (params?.sessionId !== sessionId) return;
    const u = params.update;
    if (!u || typeof u !== 'object') return;

    if (u.sessionUpdate === 'config_option_update' && Array.isArray(u.configOptions)) {
      updateConfigCache(u.configOptions);
      const mode = modeOption(configOptions);
      if (stage === 'prompt' && mode && mode.currentValue !== requestedMode) return finish(modeError);
      return;
    }
    if (u.sessionUpdate === 'current_mode_update') {
      if (stage === 'prompt' && u.currentModeId !== requestedMode) return finish(modeError);
      legacyMode = u.currentModeId;
      if (advertisedMode) advertisedMode = { ...advertisedMode, currentValue: legacyMode };
      return;
    }

    if (u.sessionUpdate === 'available_commands_update') {
      const commands = parseAvailableCommands(u.availableCommands);
      if (commands.length) emit({ type: 'commands', commands });
      return;
    }

    // session/load replays history. Only stream output once the prompt is active.
    if (stopped || stage !== 'prompt') return;

    if (u.sessionUpdate === 'usage_update') {
      separateNextText = true;
      if (postSettle && sawPostSettleOutput && outlivingTools.size === 0 && pending.size === 0) {
        finish();
      }
      return;
    }

    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') {
      if (postSettle) {
        sawPostSettleOutput = true;
        clearTimeout(postSettleGraceTimer);
      }
      emit({ type: 'text', text: u.content.text, ...(separateNextText ? { separate: true } : {}) });
      separateNextText = false;
      return;
    }

    // Route forwarded child-subagent tool calls (`<childUUID>:<toolCallId>`) to subagent tracking
    // instead of polluting the root chat stream.
    const forwardedChildId =
      (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update' || u.sessionUpdate === 'tool_call_content_chunk')
        ? childToolSessionId(u.toolCallId, sessionId)
        : undefined;
    if (forwardedChildId !== undefined) {
      if (typeof u.toolCallId === 'string') {
        const innerKey = u.toolCallId.slice(forwardedChildId.length + 1);
        if (u.sessionUpdate === 'tool_call') {
          if (postSettle) clearTimeout(postSettleGraceTimer);
          const desc = describeAntigravityToolCall(u);
          trackedChildTools.set(u.toolCallId, {
            childId: forwardedChildId,
            innerKey,
            kind: typeof u.kind === 'string' ? u.kind : undefined,
            rawInput: u.rawInput,
          });
          emit({
            type: 'subagent',
            id: forwardedChildId,
            childId: forwardedChildId,
            status: 'running',
            activity: formatSubagentActivity(desc.name, desc.detail),
            item: {
              kind: 'tool',
              key: innerKey,
              name: desc.name,
              detail: desc.detail,
              ...(desc.files ? { files: desc.files } : {}),
            },
          });
        } else if (u.sessionUpdate === 'tool_call_update' && (u.status === 'completed' || u.status === 'failed')) {
          const tracked = trackedChildTools.get(u.toolCallId);
          trackedChildTools.delete(u.toolCallId);
          const cmd = extractCommandInfo(tracked?.rawInput ?? u.rawInput, u.rawOutput);
          const isFailed = u.status === 'failed' || (tracked?.kind === 'execute' && cmd.exitCode !== undefined && cmd.exitCode !== 0);
          emit({
            type: 'subagent',
            id: forwardedChildId,
            childId: forwardedChildId,
            item: { kind: 'result', key: innerKey, status: isFailed ? 'Failed' : 'Completed' },
          });
        }
      }
      return;
    }

    if (u.sessionUpdate === 'tool_call' && typeof u.toolCallId === 'string') {
      if (postSettle) {
        sawPostSettleOutput = true;
        clearTimeout(postSettleGraceTimer);
      }
      const cmd = extractCommandInfo(u.rawInput);
      trackedTools.set(u.toolCallId, {
        toolCallId: u.toolCallId,
        name: typeof u.name === 'string' ? u.name : undefined,
        title: typeof u.title === 'string' ? u.title : undefined,
        kind: typeof u.kind === 'string' ? u.kind : undefined,
        rawInput: u.rawInput,
        content: u.content,
        locations: u.locations,
        command: cmd.command,
      });
      if (isOutlivingToolCall(u) && u.status !== 'completed' && u.status !== 'failed') {
        outlivingTools.add(u.toolCallId);
      }
      const desc = describeAntigravityToolCall(u);
      const launch = extractSubagentLaunchMeta(u);
      if (launch) pendingSubagentLaunches.set(u.toolCallId, launch);
      emit({
        type: 'tool',
        key: u.toolCallId,
        name: desc.name,
        ...toolSignature(u.kind, u.rawInput),
        detail: desc.detail,
        files: desc.files,
        ...(desc.subagentId ? { subagentId: desc.subagentId } : {}),
      });
      if (desc.subagentId) {
        emit({
          type: 'subagent',
          id: desc.subagentId,
          childId: desc.subagentId,
          role: launch?.role ?? 'subagent',
          ...(launch?.description ? { description: launch.description } : {}),
          activity: launch?.description ?? 'Working…',
          status: 'running',
          ...(launch?.model ? { model: launch.model } : {}),
          ...(launch?.prompt ? { item: { kind: 'user', text: launch.prompt } } : {}),
        });
      }
      return;
    }

    if (u.sessionUpdate === 'tool_call_update' && typeof u.toolCallId === 'string') {
      const pendingMatch = [...pending.values()].find(entry => entry.toolCallId === u.toolCallId);
      if (pendingMatch && (u.content || u.args || u.rawInput)) {
        return finish('The request changed during review. No approval was sent.');
      }
      if (pendingMatch && u.status && u.status !== 'pending') {
        pending.delete(pendingMatch.id);
        emit({ type: 'cancel', id: pendingMatch.id });
      }

      const prev = trackedTools.get(u.toolCallId);
      if (prev) {
        const cmd = extractCommandInfo(u.rawInput ?? prev.rawInput, u.rawOutput);
        const merged = {
          ...prev,
          ...(typeof u.name === 'string' ? { name: u.name } : {}),
          ...(typeof u.title === 'string' ? { title: u.title } : {}),
          ...(typeof u.kind === 'string' ? { kind: u.kind } : {}),
          ...(u.rawInput !== undefined ? { rawInput: u.rawInput } : {}),
          ...(u.content !== undefined ? { content: u.content } : {}),
          ...(u.locations !== undefined ? { locations: u.locations } : {}),
          ...(cmd.command ? { command: cmd.command } : {}),
        };
        trackedTools.set(u.toolCallId, merged);
        if (!pendingSubagentLaunches.has(u.toolCallId)) {
          const launch = extractSubagentLaunchMeta(merged);
          if (launch) pendingSubagentLaunches.set(u.toolCallId, launch);
        }
        if (isOutlivingToolCall(merged) && u.status !== 'completed' && u.status !== 'failed') {
          outlivingTools.add(u.toolCallId);
        }
      }

      if (u.status === 'completed' || u.status === 'failed') {
        const current = trackedTools.get(u.toolCallId);
        const cmd = extractCommandInfo(current?.rawInput, u.rawOutput);
        // agy reports run_command as completed even on non-zero exit codes.
        const isFailed = u.status === 'failed' || (current?.kind === 'execute' && cmd.exitCode !== undefined && cmd.exitCode !== 0);
        // Native auto or full-access may complete an edit without a captured approval payload.
        const nativeAuto = chat.permission === 'auto' && profile === 'full' && requestedMode === 'auto';
        const unprompted = nativeAuto || (fullAccess && profile === 'full');
        const isEditTool = current?.kind === 'edit' || current?.kind === 'delete' || current?.kind === 'move' ||
          ['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content'].includes(current?.name ?? '');
        const edit = acceptedEdits.get(u.toolCallId) ?? (!isFailed && unprompted && isEditTool
          ? extractFileApproval({ ...current }, true) : undefined);
        const fallbackPaths = !isFailed && !edit && unprompted && isEditTool && current
          ? (describeAntigravityToolCall({ ...current }).files ?? []) : undefined;
        const paths = edit?.paths ?? (fallbackPaths?.length ? fallbackPaths : undefined);
        const subagentId = extractSubagentSessionId(u.rawOutput);
        const launch = pendingSubagentLaunches.get(u.toolCallId);
        pendingSubagentLaunches.delete(u.toolCallId);
        acceptedEdits.delete(u.toolCallId);
        trackedTools.delete(u.toolCallId);
        outlivingTools.delete(u.toolCallId);
        if (subagentId) {
          emit({
            type: 'subagent',
            id: subagentId,
            childId: subagentId,
            role: launch?.role ?? 'subagent',
            ...(launch?.description ? { description: launch.description } : {}),
            activity: isFailed ? 'Failed' : launch?.description ?? 'Working…',
            status: isFailed ? 'failed' : 'running',
            ...(launch?.model ? { model: launch.model } : {}),
            ...(launch?.prompt ? { item: { kind: 'user', text: launch.prompt } } : {}),
          });
        }
        if (!isFailed && current) {
          for (const killedId of extractKilledSubagentIds(current)) {
            emit({ type: 'subagent', id: killedId, childId: killedId, status: 'stopped', activity: 'Stopped' });
          }
        }
        emit({
          type: 'result',
          key: u.toolCallId,
          status: isFailed ? 'Failed' : paths?.length ? 'Applied' : 'Completed',
          ...(paths?.length ? { files: paths } : {}),
          ...(subagentId ? { subagentId } : {}),
        });
        if (!isFailed && edit && paths?.length) {
          emit({ type: 'edited', paths, itemId: u.toolCallId, changes: appliedChanges(edit.request) });
        } else if (!isFailed && !edit && unprompted && isEditTool && current) {
          // Oversized or unrecognized file mutations in auto/full access must not be silently omitted.
          const raw = current.rawInput && typeof current.rawInput === 'object' && !Array.isArray(current.rawInput)
            ? (current.rawInput as Record<string, unknown>) : undefined;
          const rawPath = ['Path', 'TargetFile', 'target_file', 'AbsolutePath', 'absolute_path', 'file_path', 'filePath', 'path']
            .map(k => raw?.[k]).find((v): v is string => typeof v === 'string' && v.trim().length > 0);
          const rawBody = typeof raw?.Content === 'string' ? raw.Content
            : typeof raw?.CodeContent === 'string' ? raw.CodeContent
            : typeof raw?.content === 'string' ? raw.content : undefined;
          if ((current.name === 'write_file' || current.name === 'write_to_file') && rawPath && rawBody !== undefined) {
            emit({ type: 'edited', paths: [rawPath], itemId: u.toolCallId, changes: [{ path: rawPath, kind: 'add', diff: rawBody }] });
          } else {
            emit({ type: 'edited', paths: paths ?? [], itemId: u.toolCallId, invalidEvidence: true });
          }
        }
        if (postSettle && outlivingTools.size === 0) schedulePostSettleGrace();
      }
    }
  }

  function receive({ id, method, params, result, error }: any) {
    if (ended) return;

    // Incoming JSON-RPC requests from the agent
    if (method && id != null) {
      if (method === 'session/request_permission') return handlePermissionRequest(id, params);
      if (method === 'elicitation/create') return handleElicitationRequest(id, params);
      return write({ id, error: { code: -32601, message: 'Unsupported client capability' } });
    }

    // Incoming JSON-RPC notifications
    if (method) {
      if (method === 'session/update') handleSessionUpdate(params);
      return;
    }

    // Responses to superseded pre-steer prompts are expected (`end_turn`) and ignored.
    if (typeof id === 'string' && supersededPrompts.delete(id)) {
      return;
    }

    const expectedId = stage === 'prompt' ? activePromptId : stage;
    if (id !== expectedId) return;

    if (error) {
      const formatted = formatAcpError(error, stage, Boolean(chat.sessionId));
      return finish(formatted.message, formatted.kind);
    }

    if (stage === 'init') {
      const protocolVersion = result?.protocolVersion;
      if (protocolVersion !== 1 && protocolVersion !== 2) {
        return finish('This Antigravity version uses an unsupported ACP protocol. Update `agy` or use the terminal.');
      }
      const caps = result?.agentCapabilities ?? {};
      canResume = caps.sessionCapabilities?.resume != null;
      if (!canResume && !caps.loadSession) {
        return finish('This Antigravity version lacks ACP session support. Update `agy` or use the terminal.');
      }
      if (images.length && caps.promptCapabilities?.image !== true) {
        return finish('This Antigravity installation does not accept images. Send text or choose another agent.');
      }
      canSteer = supportsPromptSteering(result?.agentInfo?.version);
      stage = 'session';
      if (sessionId) {
        call('session', canResume ? 'session/resume' : 'session/load', { cwd: chat.cwd, mcpServers: [], sessionId });
      } else {
        call('session', 'session/new', { cwd: chat.cwd, mcpServers: [] });
      }
      return;
    }

    if (stage === 'session') {
      const resolvedId = typeof result?.sessionId === 'string' && result.sessionId
        ? result.sessionId
        : sessionId;
      if (!resolvedId || (sessionId && resolvedId !== sessionId)) {
        return finish('Antigravity returned an unexpected session.');
      }
      sessionId = resolvedId;
      updateConfigCache(result?.configOptions);
      if (Array.isArray(result?.models?.availableModels)) {
        availableModels = result.models.availableModels
          .map((m: any) => m?.modelId)
          .filter((v: unknown): v is string => typeof v === 'string' && v.length > 0);
      }
      legacyMode = result?.modes?.currentModeId;
      if (Array.isArray(result?.modes?.availableModes)) {
        legacyModes = result.modes.availableModes
          .map((m: any) => m?.id)
          .filter((v: unknown): v is string => typeof v === 'string' && v.length > 0);
      }
      emit({ type: 'session', id: resolvedId });
      applyModelOrEffort();
      return;
    }

    if (stage === 'model') {
      updateConfigCache(result?.configOptions);
      applyEffortOrMode();
      return;
    }

    if (stage === 'effort') {
      updateConfigCache(result?.configOptions);
      applyModeOrPrompt();
      return;
    }

    if (stage === 'mode') {
      updateConfigCache(result?.configOptions);
      const mode = modeOption(result?.configOptions);
      const actual = mode ? mode.currentValue : result?.modes?.currentModeId ?? result?.currentModeId;
      // Legacy set_mode acknowledges success with an empty object.
      if (!result || ((advertisedMode || actual !== undefined) && actual !== requestedMode)) return finish(modeError);
      startPrompt();
      return;
    }

    if (stage === 'prompt') {
      if (result?.stopReason === 'end_turn') {
        if (!stopped && outlivingTools.size > 0) {
          // A background command or scheduled timer outlives the prompt and will wake the agent later.
          postSettle = true;
          sawPostSettleOutput = false;
          activePromptId = undefined;
          clearPostSettleTimers();
          postSettleMaxTimer = setTimeout(() => {
            if (postSettle) finish();
          }, postSettleMaxMs);
          postSettleMaxTimer.unref?.();
          return;
        }
        finish();
      } else if (stopped && result?.stopReason === 'cancelled') {
        finish();
      } else {
        finish('Antigravity did not complete the turn. Check the project before continuing.');
      }
    }
  }

  return {
    receive,
    start() {
      call('init', 'initialize', {
        protocolVersion: 2,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} },
        },
        clientInfo: { name: 'AgentVan', version: '1.8.0' },
      });
    },
    canSteer() {
      return canSteer && stage === 'prompt' && !!sessionId && !stopped && !ended;
    },
    async steer(_messageId: string, steerText: string) {
      if (!canSteer || stage !== 'prompt' || !sessionId || stopped || ended) {
        throw new Error('Antigravity steering is unavailable for this turn.');
      }
      if (activePromptId) supersededPrompts.add(activePromptId);
      postSettle = false;
      clearPostSettleTimers();
      const id = `prompt-${promptCounter++}`;
      activePromptId = id;
      separateNextText = true;
      // ACP returns session/prompt at turn completion. Wait for the transport write here,
      // and let receive() report asynchronous provider errors on the active prompt.
      await write({ id, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: steerText }] } }, true);
    },
    interrupt() {
      stopped = true;
      clearPostSettleTimers();
      if (stage !== 'prompt') return finish();
      for (const entry of pending.values()) {
        write({
          id: entry.rpc,
          result: entry.kind === 'elicitation'
            ? { action: 'cancel' }
            : { outcome: { outcome: 'cancelled' } },
        });
      }
      pending.clear();
      write({ method: 'session/cancel', params: { sessionId } });
      if (postSettle) finish();
    },
  };
}

export function antigravityChat(bin: string): ChatProvider {
  return (chat, _resume, text, emit, images, options) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(AGENTVAN_|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENAI_USE_|GOOGLE_APPLICATION_CREDENTIALS)/.test(key)) {
        delete env[key];
      }
    }
    env.AGENTVAN_MANAGED = '1';
    if (options?.outputDir) env.AGENTVAN_TURN_OUTPUT_DIR = options.outputDir;
    const child = spawn(bin, antigravityChatArgs(chat), {
      cwd: chat.cwd,
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let closed = false;
    let exited = false;
    const lost = (code?: number | null) => {
      if (closed || exited) return;
      exited = true;
      const error = code === 2
        ? 'Antigravity exited unexpectedly (possible full disk or database error). Check free space and try again.'
        : 'Antigravity disconnected. Check the CLI version and sign-in, then continue or start a new chat.';
      emit({ type: 'end', error });
    };
    child.once('error', () => lost());
    child.once('close', code => lost(code));
    child.stdin.on('error', () => lost());
    const lines = createInterface({ input: child.stdout });
    const rpc = antigravityProtocol(chat, text, (data, flush) => {
      const line = JSON.stringify(data) + '\n';
      if (flush) {
        return new Promise<void>((resolve, reject) => {
          if (closed) return reject(new Error('Antigravity disconnected.'));
          child.stdin.write(line, error => error ? reject(error) : resolve());
        });
      }
      if (!closed) child.stdin.write(line);
    }, emit, images);
    lines.on('line', line => {
      if (closed) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      try { rpc.receive(JSON.parse(trimmed)); }
      catch { emit({ type: 'end', error: 'Unreadable Antigravity event. Check your CLI version.' }); }
    });
    rpc.start();
    return {
      canSteer: rpc.canSteer,
      steer: (messageId, steerText) => rpc.steer(messageId, steerText),
      closed: new Promise<void>(resolve => child.once('close', () => resolve())),
      interrupt: rpc.interrupt,
      close() {
        closed = true;
        lines.close();
        child.stdin.end();
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, 2000).unref();
      },
    };
  };
}
