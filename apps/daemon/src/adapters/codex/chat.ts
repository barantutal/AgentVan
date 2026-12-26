import type { ChatImage } from '../../chat/attachments.ts';
import { toolSignature } from '../../loop-warning.ts';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { codexAgentsEnabled, nativeChatCommand, type ChatFileChange, type ChatRequest, type ChatSummary, type HandoffTriggerKind } from '@agentvan/shared';
import { codexSkills } from '../../chat/nativeCommands.ts';
import type { ChatEvent, ChatProvider } from '../../chat/service.ts';
import { chatQuestions } from '../../chat/questions.ts';
import { codexSubagents, commandTool } from './subagents.ts';
import { accessApproval, commandApproval, mcpApproval, type McpInvocation } from './approvals.ts';

type RpcId = number | string;
type Send = (frame: object) => void;

interface TurnFailure {
  message: string;
  kind?: HandoffTriggerKind;
}

// Turn errors are saved in chat history. Never forward raw provider diagnostics.
function turnFailure(error?: { codexErrorInfo?: unknown; message?: unknown }): TurnFailure | undefined {
  const message = typeof error?.message === 'string' ? error.message : '';
  const code = error?.codexErrorInfo;
  // Codex uses the same usage limit code for depleted credits and rolling limits.
  if (code == null || code === 'other' || code === 'usageLimitExceeded') {
    if (/^Your workspace is out of credits\b/i.test(message)) {
      return {
        message: 'Your Codex workspace is out of credits. Add credits or contact your workspace admin to continue.',
        kind: 'credits_depleted',
      };
    }
    if (code === 'usageLimitExceeded' || /^You['’]ve hit your usage limit\b/i.test(message)) {
      return {
        message: 'You’ve reached your Codex usage limit. Check your usage in Codex or try again after the limit resets.',
        kind: 'usage_limit',
      };
    }
  }
  switch (code) {
    case 'rateLimitExceeded': return { message: 'Codex reached a temporary rate limit. Wait a moment and try again.' };
    case 'serverOverloaded': return { message: 'Codex is overloaded. Try again in a few minutes.' };
    case 'contextWindowExceeded': return { message: 'This chat exceeds the Codex context window. Start a new chat with less context.' };
    case 'unauthorized': return { message: 'Codex could not authenticate your account. Sign in to Codex again with ChatGPT.' };
    case 'modelNotFound': return { message: 'The selected Codex model is unavailable. Choose another model and try again.' };
  }
}

type ToolSettings = Pick<ChatSummary, 'permission' | 'codexProfile'>;
function toolProfile(chat: ToolSettings) {
  return chat.permission === 'deny-edits' ? undefined : chat.codexProfile;
}

// App Server is started afresh for each turn. Keep discovery separate from sandbox
// and review policy, including when resuming a thread that used a different profile.
export function codexChatArgs(chat: ToolSettings) {
  const profile = toolProfile(chat);
  const agents = codexAgentsEnabled(profile);
  const external = profile === 'full' ? '--enable' : '--disable';
  return [
    'app-server', '--stdio', '--disable', 'hooks',
    external, 'plugins', external, 'apps', external, 'browser_use',
    // The legacy multi_agent feature flag alone no longer hides spawn_agent.
    '-c', 'agents.enabled=' + agents,
    ...(agents ? ['--enable', 'multi_agent'] : ['--disable', 'multi_agent', '--disable', 'multi_agent_v2']),
    '-c', profile ? 'web_search="live"' : 'web_search="disabled"', '-c', 'model_provider="openai"',
  ];
}

function patch(raw: unknown): ChatFileChange[] | undefined {
  if (!Array.isArray(raw) || !raw.length || JSON.stringify(raw).length > 150000) return;
  const changes: ChatFileChange[] = [];
  for (const c of raw) {
    const kind = c?.kind?.type;
    const moveTo = c?.kind?.move_path ?? undefined;
    if (!['add', 'update', 'delete'].includes(kind) || typeof c.path !== 'string' || !c.path ||
      typeof c.diff !== 'string' || (moveTo !== undefined && typeof moveTo !== 'string')) return;
    changes.push({ path: c.path, kind, diff: c.diff, moveTo });
  }
  return changes;
}

// One App Server connection handles one local turn. Protocol IDs never come from browser actions.
export function codexProtocol(chat: ChatSummary, text: string, send: Send, emit: (event: ChatEvent) => void, images: ChatImage[] = []) {
  const command = nativeChatCommand('codex', text);
  const goal = command?.kind === 'goal' ? command.args : undefined;
  const goalRun = !!goal && goal !== 'clear' && goal !== 'pause';
  let goalCheck = 0;
  let goalState: string | undefined;
  let resetTier = false;
  const fork = !chat.sessionId && chat.source?.mode === 'fork' ? chat.source.id : undefined;
  const full = chat.permission === 'full';
  const externalTools = toolProfile(chat) === 'full';
  const auto = chat.permission === 'auto';
  const review = ['supervised', 'accept-edits', 'auto'].includes(chat.permission ?? '');
  const approvalPolicy = full ? 'never' : 'on-request';
  const approvalsReviewer = auto ? 'auto_review' : 'user';
  let steer: { id: string; done: (ok: boolean) => void } | undefined;
  let threadId: string | undefined;
  let subagents: ReturnType<typeof codexSubagents> | undefined;
  let turnId: string | undefined;
  let defaultModel: string | undefined;
  let defaultEffort: string | undefined;
  let terminalError: TurnFailure | undefined;
  const pending = new Map<string, { rpc?: RpcId; item?: string }>();
  let stopped = false;
  let ended = false;
  let started = false;
  let previousMessage: string | undefined;
  const streamed = new Set<string>();
  const accepted = new Map<string, ChatFileChange[]>();
  const changes = new Map<string, ChatFileChange[]>();
  const mcpCalls = new Map<string, McpInvocation>();
  const call = (id: string, method: string, params: object) => send({ id, method, params });
  const reply = (id: RpcId, result: object) => send({ id, result });
  const input = (value: string) => [{ type: 'text', text: value, text_elements: [] }];
  function startPrompt(parts: object[]) {
    const pictures = images.map(({ mime, data }) => ({ type: 'image', url: 'data:' + mime + ';base64,' + data }));
    call('turn', 'turn/start', { threadId, input: [...parts, ...pictures], clientUserMessageId: chat.turnId,
      effort: chat.effort || (chat.sessionId ? defaultEffort : undefined),
      ...(resetTier ? { serviceTier: null } : {}) });
  }
  function reportGoal(value: any) {
    if (value && (value.threadId !== threadId || typeof value.objective !== 'string' ||
        !['active', 'paused', 'complete', 'blocked', 'budgetLimited', 'usageLimited'].includes(value.status))) {
      return finish('Codex returned an unexpected goal.');
    }
    const status = value?.status ?? 'none';
    if (status !== goalState) emit({ type: 'text', separate: true, text: value
      ? 'Goal ' + status + ' · ' + value.objective.slice(0, 2000) : 'No active goal.' });
    goalState = status;
    if (!turnId && (!goalRun || status !== 'active')) finish();
  }
  function finish(error?: string, errorKind?: HandoffTriggerKind) {
    if (ended) return;
    ended = true;
    steer?.done(false);
    pending.clear();
    emit({ type: 'end', error, ...(errorKind ? { errorKind } : {}) });
  }
  function ask(request: ChatRequest, callback: (allow: boolean, answer?: string[][], automatic?: boolean) => void, rpc?: RpcId, item?: string) {
    pending.set(request.id, { rpc, item });
    emit({ type: 'request', request, answer(allow, answer, automatic) {
      if (ended || stopped || !pending.delete(request.id)) return;
      callback(allow, answer, automatic);
    } });
  }
  function cancel(id: string) {
    pending.delete(id);
    emit({ type: 'cancel', id });
  }
  function delta(id: string, value: unknown) {
    if (typeof value !== 'string' || !value) return;
    emit({ type: 'text', text: value, separate: !!previousMessage && previousMessage !== id });
    previousMessage = id;
    streamed.add(id);
  }

  // Keep the CLI's versioned JSON types at the adapter boundary.
  function response(id: RpcId, result: any) {
    if (steer && steer.id === id) return steer.done(result.turnId === turnId);
    if (id === 'init') {
      send({ method: 'initialized' });
      call('account', 'account/read', { refreshToken: false });
    } else if (id === 'account') {
      if (result.account?.type !== 'chatgpt') return finish('Sign in to Codex with ChatGPT, then start a new chat.');
      call('config', 'config/read', { cwd: chat.cwd, includeLayers: false });
    } else if (id === 'config') {
      defaultModel = typeof result.config?.model === 'string' && result.config.model ? result.config.model : undefined;
      defaultEffort = typeof result.config?.model_reasoning_effort === 'string' && result.config.model_reasoning_effort
        ? result.config.model_reasoning_effort : undefined;
      // Full inherits enabled servers and their native tool policies. Never enable disabled servers.
      const servers = Object.keys(result.config.mcp_servers ?? {});
      // Replacing mcp_servers wholesale loses CLI-supplied transports on resume.
      // Only build dotted keys from plain server IDs.
      const disabled = servers.every(name => /^[\w-]+$/.test(name))
        ? Object.fromEntries(servers.map(name => [`mcp_servers.${name}.enabled`, false]))
        : { mcp_servers: Object.fromEntries(servers.map(name => [name, { enabled: false }])) };
      const policy = full ? 'Full access for this turn only.' : auto ? 'Codex automatic approval review.' :
        chat.permission === 'accept-edits' ? 'Project edits via apply_patch are automatically reviewed. Ask before elevated commands.' :
        chat.permission === 'deny-edits'
        ? 'Read only. AgentVan automatically blocks edits, elevated commands and access grants.'
        : chat.permission === 'supervised'
          ? 'Supervised. Request command approval once per command or explicit filesystem/network access for this turn.'
          : 'Ask before edits. Only patches can be approved. AgentVan automatically blocks elevated commands and access grants.';
      const resumeModel = chat.model || (chat.sessionId ? defaultModel : undefined);
      // Explicit null on resume clears a prior turn's priority service tier back to standard.
      const serviceTier = chat.fast ? 'priority' : (chat.sessionId ? null : undefined);
      call('thread', fork ? 'thread/fork' : chat.sessionId ? 'thread/resume' : 'thread/start', {
        cwd: chat.cwd, model: resumeModel, modelProvider: 'openai',
        serviceTier,
        ...(fork || chat.sessionId ? { threadId: fork ?? chat.sessionId, excludeTurns: true } : {}),
        approvalPolicy, approvalsReviewer, sandbox: full ? 'danger-full-access' : 'read-only',
        developerInstructions: [result.config.developer_instructions, 'AgentVan Chat mode: ' + policy,
          'Use apply_patch for edits when permitted. A rejection can be automatic. Do not attribute it to the user, ask if a dialog appeared, or retry a blocked action. Explain the limitation. Question answers cannot grant permissions.'].filter(Boolean).join('\n'),
        config: {
          ...(!externalTools && disabled),
          'features.request_permissions_tool': review,
        },
      });
    } else if (id === 'thread') {
      const actual = result.thread?.id;
      if (threadId || typeof actual !== 'string' || actual === fork || (chat.sessionId && actual !== chat.sessionId) ||
        (fork && result.thread.forkedFromId != null && result.thread.forkedFromId !== fork) ||
        result.cwd !== chat.cwd || result.modelProvider !== 'openai' || (full
          ? result.sandbox?.type !== 'dangerFullAccess'
          : result.sandbox?.type !== 'readOnly' || result.sandbox.networkAccess !== false) ||
        result.approvalPolicy !== approvalPolicy || result.approvalsReviewer !== approvalsReviewer) {
        return finish('Codex could not confirm the project, thread or selected permission policy. No prompt was sent.');
      }
      threadId = actual;
      subagents = codexSubagents(actual, emit);
      emit({ type: 'session', id: actual });
      resetTier = !chat.fast && result.serviceTier === 'priority';
      if (command?.kind === 'compact') return call('compact', 'thread/compact/start', { threadId });
      if (command?.kind === 'skill') return call('skills', 'skills/list', { cwds: [chat.cwd], forceReload: true });
      if (goal !== undefined) {
        if (!goal) return call('goal', 'thread/goal/get', { threadId });
        if (goal === 'clear') return call('clear', 'thread/goal/clear', { threadId, origin: 'user' });
        // Setting an active goal starts native turns. A second turn/start would race them.
        return call('goal', 'thread/goal/set', { threadId, origin: 'user', status: goal === 'pause' ? 'paused' : 'active',
          ...(goal === 'pause' || goal === 'resume' ? {} : { objective: goal }) });
      }
      startPrompt(input(text));
    } else if (id === 'skills' && command?.kind === 'skill') {
      const skill = codexSkills(result, chat.cwd).get(command.name);
      if (!skill) return finish('That skill is unavailable in this project or profile. Reopen the command menu.');
      startPrompt([...input('$' + command.name + (command.args ? ' ' + command.args : '')),
        { type: 'skill', name: command.name, path: skill.path }]);
    } else if (id === 'clear') {
      emit({ type: 'text', text: result.cleared ? 'Goal cleared.' : 'No active goal.' });
      finish();
    } else if (id === 'goal' || id === 'goal-check-' + goalCheck) {
      if (!stopped) reportGoal(result.goal);
    } else if (id === 'pause-on-stop' && !turnId) {
      finish();
    } else if (id === 'turn') {
      if (!result.turn?.id || (turnId && result.turn.id !== turnId)) return finish('Unexpected Codex turn.');
      turnId = result.turn.id;
    } else if (typeof id === 'string' && id.startsWith('answer-') && result.turnId !== turnId) {
      finish('Codex could not confirm the answer.');
    }
  }

  function serverRequest(id: RpcId, method: string, p: any) {
    if (method === 'mcpServer/elicitation/request' && p.turnId == null) {
      return reply(id, { action: 'decline', content: null, _meta: null });
    }
    if (!threadId || !turnId || p.threadId !== threadId || p.turnId !== turnId) {
      return finish('Received a request for another Codex turn.');
    }
    if (stopped) return;
    if ([...pending.values()].some(entry => entry.rpc === id)) return finish('Duplicate Codex request ID.');
    if (method === 'mcpServer/elicitation/request') {
      const approval = externalTools && mcpApproval(chat.cwd, p, mcpCalls.values());
      const decide = (allow: boolean) => reply(id, {
        action: allow ? 'accept' : 'decline', content: allow ? {} : null, _meta: null,
      });
      if (approval && ![...pending.values()].some(entry => entry.item === approval.item)) {
        return ask(approval.request, decide, id, approval.item);
      }
      decide(false);
      emit({ type: 'tool', name: 'Unsupported', detail: 'AgentVan declined an unsupported or unverified MCP request.' });
    } else if (method === 'item/fileChange/requestApproval') {
      const files = changes.get(p.itemId);
      if (files && p.grantRoot == null) {
        ask({ id: randomUUID(), tool: 'Patch', changes: files },
          allow => {
            if (allow) accepted.set(p.itemId, files);
            reply(id, { decision: allow ? 'accept' : 'decline' });
          }, id, p.itemId);
        return;
      }
      reply(id, { decision: 'decline' });
      emit({ type: 'tool', name: 'Unsupported', detail: 'AgentVan blocked a directory grant or incomplete patch.' });
    } else if (method === 'item/tool/requestUserInput') {
      const questions = chatQuestions(p.questions, 'codex');
      if (!questions) {
        reply(id, { answers: {} });
        return emit({ type: 'tool', name: 'Unsupported', detail: 'AgentVan skipped a private or unsupported question.' });
      }
      ask({ id: randomUUID(), tool: 'AskUserQuestion', questions, blocking: p.isBlocking !== false },
        (allow, answers) => reply(id, { answers: allow
          ? Object.fromEntries(questions.map((q, i) => [q.id, { answers: answers![i] }])) : {} }), id, p.itemId);
    } else if (method === 'item/commandExecution/requestApproval') {
      const request = commandApproval(p);
      if (request) return ask(request, allow => reply(id, { decision: allow ? 'accept' : 'decline' }), id, p.itemId);
      reply(id, { decision: 'decline' });
      emit({ type: 'tool', name: 'Unsupported', detail: 'AgentVan blocked an unsupported or incomplete command request.' });
    } else if (method === 'item/permissions/requestApproval') {
      const access = accessApproval(p);
      if (access) return ask(access.request, allow => reply(id, {
        permissions: allow ? access.permissions : {}, scope: 'turn',
      }), id, p.itemId);
      reply(id, { permissions: {}, scope: 'turn' });
      emit({ type: 'tool', name: 'Unsupported', detail: 'AgentVan could not verify all requested permissions. No access granted.' });
    } else finish('This Codex request is unsupported in Chat Preview. Start a terminal session to use it.');
  }

  function receive({ id, method, params: p, result, error }: any) {
    if (ended) return;
    if (error && steer && steer.id === id) return steer.done(false);
    if (error && id === 'turn') {
      const reason = turnFailure({
        codexErrorInfo: error.data?.codexErrorInfo ?? error.codexErrorInfo,
        message: error.data?.message ?? error.message,
      });
      if (reason) return finish(reason.message, reason.kind);
    }
    if (error) return finish(id === 'thread' && chat.sessionId
      ? 'Codex could not resume the original thread. Check the project or start a new chat.'
      : 'Codex rejected the request. Check the CLI version, sign-in and model access.');
    if (result !== undefined) return response(id, result);
    if (id !== undefined) return serverRequest(id, method, p);
    if (!threadId || p?.threadId !== threadId) {
      if (turnId && !stopped) subagents?.notification(method, p);
      return;
    }
    if (method === 'thread/goal/updated' && goalRun && goalState && !stopped) {
      reportGoal(p.goal);
    } else if (method === 'turn/started') {
      if (turnId && turnId !== p.turn.id) return finish('Unexpected Codex turn.');
      turnId = p.turn.id;
    } else if (method === 'turn/completed' && turnId && p.turn.id === turnId) {
      if (p.turn.status === 'completed' && !stopped && goalRun) {
        // Keep the same connection, permission callbacks and Stop control across native turns.
        turnId = undefined;
        terminalError = undefined;
        for (const key of pending.keys()) cancel(key);
        changes.clear();
        accepted.clear();
        mcpCalls.clear();
        call('goal-check-' + ++goalCheck, 'thread/goal/get', { threadId });
      } else if (p.turn.status === 'completed' || (stopped && p.turn.status === 'interrupted')) {
        if (command?.kind === 'compact' && !stopped) emit({ type: 'text', text: 'Context compacted.' });
        finish();
      }
      else {
        const failure = turnFailure(p.turn.error) ?? terminalError;
        finish(failure?.message ?? 'Codex did not complete the turn. Check the project before continuing.', failure?.kind);
      }
    } else if (method === 'serverRequest/resolved' && p.requestId != null) {
      for (const [key, entry] of pending) if (entry.rpc === p.requestId) cancel(key);
    } else if (turnId && p.turnId === turnId && !stopped) {
      if (method === 'error' && p.willRetry === false) terminalError = turnFailure(p.error);
      const item = p.item;
      if (method === 'item/completed' && item?.id) {
        for (const [key, entry] of pending) if (entry.item === item.id) cancel(key);
      }
      if (method === 'item/agentMessage/delta') delta(p.itemId, p.delta);
      else if (method === 'item/completed' && item.type === 'agentMessage') {
        if (!streamed.has(item.id)) delta(item.id, item.text);
        if (item.questions?.length) {
          const questions = chatQuestions(item.questions, 'async');
          if (!questions) return emit({ type: 'tool', name: 'Unsupported', detail: 'AgentVan skipped a private or unsupported question.' });
          const questionId = randomUUID();
          ask({ id: questionId, tool: 'AskUserQuestion', questions, blocking: false }, (allow, answers, automatic) => {
            if (automatic) return;
            const reply = !allow ? 'Skip this question.' : questions.length === 1 ? answers![0]![0]! :
              questions.map((q, i) => q.question + ' — ' + answers![i]!.join(', ')).join('\n');
            call('answer-' + questionId, 'turn/steer', { threadId, expectedTurnId: turnId, input: input(reply) });
          });
        }
      } else if (method === 'item/fileChange/patchUpdated' || (method === 'item/started' && item.type === 'fileChange')) {
        const key = p.itemId ?? item?.id;
        if (typeof key !== 'string' || !key) return finish('Codex sent a patch without an item ID.');
        const files = patch(p.changes ?? item.changes);
        if ([...pending.values()].some(entry => entry.item === key) && JSON.stringify(files) !== JSON.stringify(changes.get(key))) {
          return finish('The patch changed during review. No approval was sent.');
        }
        if (files) changes.set(key, files);
        else changes.delete(key);
        if (method === 'item/started') emit({ type: 'tool', key, name: 'Patch', detail: '', files: files?.map(f => f.path) });
      } else if ((method === 'item/started' || method === 'item/completed') &&
          (item?.type === 'collabAgentToolCall' || item?.type === 'subAgentActivity')) {
        subagents?.parentItem(item, method === 'item/completed');
      } else if ((method === 'item/started' || method === 'item/completed') &&
          ['mcpToolCall', 'webSearch'].includes(item.type)) {
        if (method === 'item/started') {
          if (item.type === 'mcpToolCall') {
            if (typeof item.id !== 'string' || !item.id || mcpCalls.has(item.id)) return finish('Unexpected Codex MCP call ID.');
            mcpCalls.set(item.id, item);
          }
          const name = item.type === 'webSearch' ? 'WebSearch' : 'MCP';
          const detail = name === 'MCP' ? item.server + ' / ' + item.tool : item.query;
          emit({ type: 'tool', key: item.id, name, detail: String(detail ?? '').slice(0, 2000),
            ...(name === 'MCP' && item.server && item.tool ? toolSignature(detail, item.arguments) : {}) });
        } else {
          mcpCalls.delete(item.id);
          emit({ type: 'result', key: item.id, status: item.status === 'failed' || item.error ? 'Failed' :
            item.status === 'interrupted' ? 'Stopped' : 'Completed' });
        }
      } else if (method === 'item/started' && item.type === 'commandExecution') {
        emit({ type: 'tool', key: item.id, ...commandTool(item),
          ...toolSignature('command', typeof item.command === 'string' && item.command ? [item.command, item.cwd] : null) });
      } else if (method === 'item/completed' && item.type === 'commandExecution') {
        const status = item.status === 'declined' ? 'Blocked' : item.status === 'failed' || item.exitCode > 0
          ? 'Failed' : item.status === 'completed' ? 'Completed' : 'Stopped';
        emit({ type: 'result', key: item.id, status });
      } else if (method === 'item/completed' && item.type === 'fileChange') {
        const itemId = typeof item.id === 'string' && item.id ? item.id : undefined;
        const acceptedFiles = itemId ? accepted.get(itemId) : undefined;
        const trackedFiles = itemId ? changes.get(itemId) : undefined;
        const hasCompletedChanges = item.changes !== undefined;
        const completedFiles = hasCompletedChanges ? patch(item.changes) : undefined;
        const files = acceptedFiles ?? ((full || auto) ? (completedFiles ?? trackedFiles) : undefined);
        emit({ type: 'result', key: item.id, files: (files ?? trackedFiles)?.map(f => f.path),
          status: item.status === 'completed' ? 'Applied' : item.status === 'failed' ? 'Failed' : 'Blocked' });
        if (item.status === 'completed') {
          let evidence: ChatFileChange[] | undefined;
          let invalidEvidence = false;
          if (acceptedFiles) {
            if (hasCompletedChanges && (!completedFiles || JSON.stringify(completedFiles) !== JSON.stringify(acceptedFiles))) {
              invalidEvidence = true;
            } else {
              evidence = acceptedFiles;
            }
          } else if (full || auto) {
            if (hasCompletedChanges && !completedFiles) {
              invalidEvidence = true;
            } else if (completedFiles && trackedFiles && JSON.stringify(completedFiles) !== JSON.stringify(trackedFiles)) {
              invalidEvidence = true;
            } else if (files) {
              evidence = files;
            }
          }
          if (files || invalidEvidence) {
            const paths = (files ?? trackedFiles ?? []).flatMap(f => f.moveTo ? [f.path, f.moveTo] : [f.path]);
            emit({
              type: 'edited',
              paths,
              ...(itemId ? { itemId } : {}),
              ...(evidence ? { changes: evidence.map(c => ({ ...c })) } : {}),
              ...(invalidEvidence ? { invalidEvidence: true } : {}),
            });
          }
        }
        accepted.delete(item.id);
        changes.delete(item.id);
      }
    }
  }
  return {
    start() {
      if (started) return;
      started = true;
      call('init', 'initialize', { clientInfo: { name: 'agentvan', version: '1.8.0' } });
    },
    receive,
    steer(messageId: string, text: string) {
      return new Promise<void>((resolve, reject) => {
        if (!threadId || !turnId || stopped || ended || steer) return reject(new Error('No available turn.'));
        const id = 'steer-' + messageId;
        const timer = setTimeout(() => steer?.done(false), 10000);
        steer = { id, done(ok) {
          clearTimeout(timer);
          steer = undefined;
          if (ok) resolve();
          else reject(new Error('Steer not confirmed.'));
        } };
        call(id, 'turn/steer', { threadId, expectedTurnId: turnId, clientUserMessageId: messageId, input: input(text) });
      });
    },
    disconnect() { steer?.done(false); },
    interrupt() {
      steer?.done(false);
      stopped = true;
      pending.clear();
      if (goalRun && threadId) call('pause-on-stop', 'thread/goal/set', { threadId, status: 'paused', origin: 'user' });
      if (turnId) call('interrupt', 'turn/interrupt', { threadId, turnId });
      else if (!goalRun || !threadId) finish();
    },
  };
}

export function codexChat(bin: string): ChatProvider {
  return (chat, _resume, text, emit, images, options) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(AGENTVAN_|CODEX_(THREAD|SESSION|TOOL_CALL)_ID|OPENAI_API_KEY)/.test(key)) delete env[key];
    }
    env.AGENTVAN_MANAGED = '1';
    if (options?.outputDir) env.AGENTVAN_TURN_OUTPUT_DIR = options.outputDir;
    const child = spawn(bin, codexChatArgs(chat), { cwd: chat.cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
    let closed = false;
    const lost = () => {
      if (!closed) emit({ type: 'end', error: 'Codex disconnected. Check your sign-in and review the project before continuing.' });
    };
    child.once('error', lost);
    child.once('close', lost);
    child.stdin.on('error', lost);
    const lines = createInterface({ input: child.stdout });
    const rpc = codexProtocol(chat, text, data => {
      if (!closed) child.stdin.write(JSON.stringify(data) + '\n');
    }, emit, images);
    lines.on('line', line => {
      if (closed) return;
      try { rpc.receive(JSON.parse(line)); }
      catch { emit({ type: 'end', error: 'Unreadable Codex event. Check your CLI version.' }); }
    });
    rpc.start();
    return {
      closed: new Promise<void>(resolve => child.once('close', () => resolve())),
      interrupt: rpc.interrupt,
      steer: rpc.steer,
      close() {
        closed = true;
        rpc.disconnect();
        lines.close();
        child.stdin.end();
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, 2000).unref();
      },
    };
  };
}
