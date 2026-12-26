import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { ChatFileChange, ChatRequest, ChatToolProfile, DesktopApproval } from '@agentvan/shared';

type RecordObj = Record<string, unknown>;

const isRecord = (value: unknown): value is RecordObj =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const nonEmpty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const bound = (value: string, max: number) =>
  value.length <= max ? value : `${value.slice(0, max - 3)}...`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const COMMAND_KEYS = ['CommandLine', 'command_line', 'commandLine', 'command'] as const;
const CWD_KEYS = ['Cwd', 'WorkingDirectory', 'working_dir', 'workingDir', 'cwd'] as const;
const PATH_KEYS = ['Path', 'TargetFile', 'target_file', 'AbsolutePath', 'absolute_path', 'file_path', 'filePath', 'path'] as const;
const SUBAGENT_TITLES = new Set([
  'Running start_subagent', 'Run start_subagent?', 'Run start_subagent',
  'Running invoke_subagent', 'Run invoke_subagent?', 'Run invoke_subagent',
  'Running swarm', 'Run swarm?', 'Run swarm',
  'Running manage_subagents', 'Run manage_subagents?', 'Run manage_subagents',
  'Running send_message', 'Run send_message?', 'Run send_message',
  'Running define_subagent', 'Run define_subagent?', 'Run define_subagent',
  'Running run_workflow', 'Run run_workflow?', 'Run run_workflow',
]);
const WEB_TOOL_NAMES = new Set(['search_web', 'read_url_content', 'web_search', 'web_fetch', 'browser_subagent']);
const MCP_DIRECT_TITLE = /^Run mcp_(?<server>[A-Za-z0-9_-]+?)_(?<tool>[A-Za-z0-9_]+)\??$/;
const MCP_PROXIED_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_]+)\??$/;

const SCHEDULE_TITLES = new Set(['Run schedule', 'Running schedule']);
const SWARM_TOOLS = new Set(['swarm', 'post_message', 'read_board', 'swarm_wait']);
const SWARM_TITLE_MAP = new Map<string, string>([
  ['Running swarm', 'swarm'], ['Run swarm?', 'swarm'], ['Run swarm', 'swarm'],
  ['Running post_message', 'post_message'], ['Run post_message?', 'post_message'], ['Run post_message', 'post_message'],
  ['Running read_board', 'read_board'], ['Run read_board?', 'read_board'], ['Run read_board', 'read_board'],
  ['Running swarm_wait', 'swarm_wait'], ['Run swarm_wait?', 'swarm_wait'], ['Run swarm_wait', 'swarm_wait'],
]);

function firstString(obj: unknown, keys: readonly string[]): string | undefined {
  if (!isRecord(obj)) return;
  for (const key of keys) {
    const val = obj[key];
    if (nonEmpty(val)) return val;
  }
}

/**
 * `agy acp` forwards concurrent child subagent tool calls onto the root session with
 * `toolCallId = "<childConversationId>:<toolCallId>"`.
 */
export function childToolSessionId(toolCallId: unknown, sessionId: string | undefined): string | undefined {
  if (typeof toolCallId !== 'string') return;
  const sep = toolCallId.indexOf(':');
  if (sep <= 0) return;
  const prefix = toolCallId.slice(0, sep);
  const suffix = toolCallId.slice(sep + 1);
  if (!suffix.trim() || !UUID_RE.test(prefix)) return;
  if (sessionId && prefix.toLowerCase() === sessionId.trim().toLowerCase()) return;
  return prefix;
}

export function extractCommandInfo(rawInput: unknown, rawOutput?: unknown) {
  const command = firstString(rawInput, COMMAND_KEYS) ?? firstString(rawOutput, ['commandLine', 'command_line']);
  const cwd = firstString(rawInput, CWD_KEYS) ?? firstString(rawOutput, ['workingDir', 'working_dir']);
  const exitCodeRaw = isRecord(rawOutput) ? (rawOutput.exitCode ?? rawOutput.exit_code) : undefined;
  const exitCode = typeof exitCodeRaw === 'number' && Number.isInteger(exitCodeRaw) ? exitCodeRaw : undefined;
  const isDaemon = isRecord(rawInput) && rawInput.IsDaemon === true;
  return { command, cwd, exitCode, isDaemon };
}

export function permissionOptionId(options: unknown, kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'): string | undefined {
  if (!Array.isArray(options)) return;
  for (const entry of options) {
    if (isRecord(entry) && entry.kind === kind && nonEmpty(entry.optionId)) return entry.optionId;
  }
}

/** Surfaces `option._meta["agy.security.warning"]` (`message` or `title`) on approval cards. */
export function extractSecurityWarning(options: unknown): string | undefined {
  if (!Array.isArray(options)) return;
  for (const preferredKind of ['allow_always', 'allow_once'] as const) {
    const opt = options.find(entry => isRecord(entry) && entry.kind === preferredKind);
    if (!isRecord(opt) || !isRecord(opt._meta)) continue;
    const warning = opt._meta['agy.security.warning'];
    if (!isRecord(warning)) continue;
    const text = nonEmpty(warning.message) ? warning.message.trim() : nonEmpty(warning.title) ? warning.title.trim() : undefined;
    if (text) return bound(text, 512);
  }
}

export function stripToolSummary(value: unknown): RecordObj {
  if (!isRecord(value)) return {};
  const out: RecordObj = {};
  for (const [key, val] of Object.entries(value)) {
    if (key === 'toolSummary') continue;
    if (key === 'Arguments' && isRecord(val)) {
      out[key] = stripToolSummary(val);
    } else {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Builds a clean unified diff hunk for snippet replacements, locating the line in the pre-edit file when readable.
 * An applied edit no longer contains its target, so keep those hunks patch-relative instead of guessing a line.
 */
function formatSnippetDiff(
  filePath: string, chunks: readonly { target: string; replacement: string; startLine?: number }[], applied: boolean,
): string {
  let fileText: string | undefined;
  if (!applied) {
    try {
      const stat = fs.statSync(filePath);
      if (stat.isFile() && stat.size <= 1024 * 1024) {
        fileText = fs.readFileSync(filePath, 'utf8').replaceAll('\r\n', '\n');
      }
    } catch { /* File may not exist yet or be unreadable. */ }
  }

  const sections: string[] = [];
  for (const chunk of chunks) {
    const before = chunk.target.replaceAll('\r\n', '\n');
    const after = chunk.replacement.replaceAll('\r\n', '\n');
    let lineNo = chunk.startLine ?? 1;
    if (fileText && before) {
      const idx = fileText.indexOf(before);
      if (idx >= 0 && fileText.indexOf(before, idx + 1) === -1) {
        lineNo = fileText.slice(0, idx).split('\n').length;
      }
    }
    const oldLines = before === '' ? [] : before.replace(/\n$/, '').split('\n');
    const newLines = after === '' ? [] : after.replace(/\n$/, '').split('\n');
    const header = applied ? '@@' : `@@ -${lineNo},${oldLines.length} +${lineNo},${newLines.length} @@`;
    sections.push([
      header,
      ...oldLines.map(line => '-' + line),
      ...newLines.map(line => '+' + line),
    ].join('\n'));
  }
  return sections.join('\n');
}

function readReplacementChunks(input: RecordObj): { target: string; replacement: string; startLine?: number }[] | undefined {
  const list = Array.isArray(input.ReplacementChunks) ? input.ReplacementChunks
    : Array.isArray(input.replacement_chunks) ? input.replacement_chunks : undefined;
  if (list && list.length > 0) {
    const out: { target: string; replacement: string; startLine?: number }[] = [];
    for (const entry of list) {
      if (!isRecord(entry)) return;
      const target = typeof entry.TargetContent === 'string' ? entry.TargetContent
        : typeof entry.target_content === 'string' ? entry.target_content : undefined;
      const replacement = typeof entry.ReplacementContent === 'string' ? entry.ReplacementContent
        : typeof entry.replacement_content === 'string' ? entry.replacement_content : undefined;
      if (target === undefined || replacement === undefined) return;
      const start = typeof entry.StartLine === 'number' ? entry.StartLine
        : typeof entry.start_line === 'number' ? entry.start_line : undefined;
      out.push({ target, replacement, startLine: start && start > 0 ? start : undefined });
    }
    return out;
  }
  const target = typeof input.TargetContent === 'string' ? input.TargetContent
    : typeof input.target_content === 'string' ? input.target_content : undefined;
  const replacement = typeof input.ReplacementContent === 'string' ? input.ReplacementContent
    : typeof input.replacement_content === 'string' ? input.replacement_content : undefined;
  if (target !== undefined && replacement !== undefined) {
    const start = typeof input.StartLine === 'number' ? input.StartLine
      : typeof input.start_line === 'number' ? input.start_line : undefined;
    return [{ target, replacement, startLine: start && start > 0 ? start : undefined }];
  }
}

export interface FileApprovalResult {
  request: Extract<ChatRequest, { tool: 'Edit' | 'Write' | 'Patch' }>;
  paths: string[];
}

export function extractFileApproval(toolCall: RecordObj, applied = false): FileApprovalResult | undefined {
  const input = isRecord(toolCall.rawInput) ? toolCall.rawInput : {};
  const content = Array.isArray(toolCall.content) ? toolCall.content : [];
  const diffs = content.filter(entry => isRecord(entry) && entry.type === 'diff') as RecordObj[];
  const name = typeof toolCall.name === 'string' ? toolCall.name : '';

  if (JSON.stringify({ input, diffs }).length > 200_000) return;

  // 1. Single-file Write (`write_file` or a single diff with no oldText)
  const inputPath = firstString(input, PATH_KEYS);
  if ((name === 'write_file' || name === 'write_to_file') && inputPath) {
    const body = typeof input.Content === 'string' ? input.Content
      : typeof input.CodeContent === 'string' ? input.CodeContent
        : typeof input.content === 'string' ? input.content : undefined;
    if (body !== undefined) {
      return {
        request: { id: randomUUID(), tool: 'Write', path: inputPath, after: body },
        paths: [inputPath],
      };
    }
  }

  // 2. Single-file Edit (`edit_file` with Target/Replacement)
  if (name === 'edit_file' && inputPath && typeof input.Target === 'string' && typeof input.Replacement === 'string') {
    return {
      request: { id: randomUUID(), tool: 'Edit', path: inputPath, before: input.Target, after: input.Replacement },
      paths: [inputPath],
    };
  }

  // 3. `edit_file` with `Edits` array
  if (name === 'edit_file' && inputPath && Array.isArray(input.Edits) && input.Edits.length > 0) {
    const chunks: { target: string; replacement: string }[] = [];
    for (const edit of input.Edits) {
      if (!isRecord(edit) || typeof edit.Target !== 'string' || typeof edit.Replacement !== 'string') return;
      chunks.push({ target: edit.Target, replacement: edit.Replacement });
    }
    const change: ChatFileChange = { path: inputPath, kind: 'update', diff: formatSnippetDiff(inputPath, chunks, applied) };
    return { request: { id: randomUUID(), tool: 'Patch', changes: [change] }, paths: [inputPath] };
  }

  // 4. `replace_file_content` / `multi_replace_file_content` chunks
  const chunks = readReplacementChunks(input);
  if (chunks && inputPath) {
    const change: ChatFileChange = { path: inputPath, kind: 'update', diff: formatSnippetDiff(inputPath, chunks, applied) };
    return { request: { id: randomUUID(), tool: 'Patch', changes: [change] }, paths: [inputPath] };
  }

  // 5. Native ACP `diff` content blocks
  if (diffs.length > 0) {
    if (diffs.length === 1) {
      const only = diffs[0]!;
      const filePath = nonEmpty(only.path) ? only.path : inputPath;
      if (filePath && typeof only.newText === 'string' && !Array.isArray(only.changes)) {
        if (only.oldText == null) {
          return {
            request: { id: randomUUID(), tool: 'Write', path: filePath, after: only.newText },
            paths: [filePath],
          };
        }
        if (typeof only.oldText === 'string') {
          return {
            request: { id: randomUUID(), tool: 'Edit', path: filePath, before: only.oldText, after: only.newText },
            paths: [filePath],
          };
        }
      }
    }

    const changes: ChatFileChange[] = [];
    const paths: string[] = [];
    for (const diff of diffs) {
      if (Array.isArray(diff.changes)) {
        for (const item of diff.changes) {
          if (!isRecord(item) || !nonEmpty(item.path)) return;
          const op = item.operation;
          const kind = op === 'add' ? 'add' : op === 'delete' ? 'delete' : 'update';
          const moveTo = op === 'move' && nonEmpty(item.oldPath) ? item.path : undefined;
          const sourcePath = op === 'move' && nonEmpty(item.oldPath) ? item.oldPath : item.path;
          const text = typeof item.diff === 'string' ? item.diff : '';
          changes.push({ path: sourcePath, kind, diff: text, ...(moveTo ? { moveTo } : {}) });
          paths.push(sourcePath);
          if (moveTo) paths.push(moveTo);
        }
        continue;
      }
      const filePath = nonEmpty(diff.path) ? diff.path : inputPath;
      if (!filePath || typeof diff.newText !== 'string') return;
      const isAdd = diff.oldText == null;
      const oldText = typeof diff.oldText === 'string' ? diff.oldText : '';
      const patchText = isAdd
        ? diff.newText.replaceAll('\r\n', '\n').split('\n').map(l => '+' + l).join('\n')
        : formatSnippetDiff(filePath, [{ target: oldText, replacement: diff.newText }], applied);
      changes.push({ path: filePath, kind: isAdd ? 'add' : 'update', diff: patchText });
      paths.push(filePath);
    }
    if (changes.length > 0) {
      return { request: { id: randomUUID(), tool: 'Patch', changes }, paths: [...new Set(paths)] };
    }
  }
}

export interface TrackedToolCall {
  toolCallId: string;
  name?: string;
  title?: string;
  kind?: string;
  rawInput?: unknown;
  content?: unknown;
  locations?: unknown;
  command?: string;
}

function classifyToolCategory(toolCall: RecordObj): 'edit' | 'command' | 'web' | 'subagent' | 'mcp' | 'read' | 'other' {
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind : '';
  const name = typeof toolCall.name === 'string' ? toolCall.name : '';
  const title = typeof toolCall.title === 'string' ? toolCall.title.trim() : '';
  const meta = isRecord(toolCall._meta) ? toolCall._meta : undefined;

  if (kind === 'execute' || name === 'run_command' || extractCommandInfo(toolCall.rawInput).command) return 'command';
  if (kind === 'edit' || kind === 'delete' || kind === 'move' ||
      ['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content'].includes(name)) {
    return 'edit';
  }
  if (meta?.is_mcp_tool_call === true || MCP_DIRECT_TITLE.test(title) || MCP_PROXIED_TITLE.test(title) || name === 'call_mcp_tool') {
    return 'mcp';
  }
  if (SUBAGENT_TITLES.has(title) || ['invoke_subagent', 'start_subagent', 'define_subagent', 'manage_subagents', 'send_message', 'swarm', 'run_workflow'].includes(name)) {
    return 'subagent';
  }
  if (WEB_TOOL_NAMES.has(name) || title === 'Run search_web?' || title === 'Run read_url_content?') return 'web';
  if (kind === 'read' || kind === 'search') return 'read';
  return 'other';
}

export function profileAllowsCategory(profile: ChatToolProfile, category: ReturnType<typeof classifyToolCategory>): boolean {
  if (category === 'edit') return true;
  if (profile === 'files') return false;
  if (category === 'command' || category === 'web' || category === 'read') return true;
  if (profile === 'core') return false;
  if (category === 'subagent') return true;
  if (profile === 'lean') return false;
  return true; // full
}

function displayToolName(toolCall: RecordObj): string {
  const title = typeof toolCall.title === 'string' ? toolCall.title.trim() : '';
  const input = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined;
  const directMcp = MCP_DIRECT_TITLE.exec(title)?.groups;
  if (directMcp?.server && directMcp.tool) return `${directMcp.server} / ${directMcp.tool}`;
  const proxiedMcp = MCP_PROXIED_TITLE.exec(title)?.groups;
  if (proxiedMcp?.tool && nonEmpty(input?.ServerName)) return `${input.ServerName.trim()} / ${proxiedMcp.tool}`;
  if (nonEmpty(toolCall.name)) {
    if (toolCall.name === 'call_mcp_tool' && nonEmpty(input?.ServerName) && nonEmpty(input?.ToolName)) {
      return `${input.ServerName.trim()} / ${input.ToolName.trim()}`;
    }
    return toolCall.name;
  }
  if (title) return title.replace(/^Run(?:ning)?\s+/i, '').replace(/\?$/, '');
  return 'Tool';
}

export interface PermissionBuildResult {
  request: ChatRequest;
  paths: string[];
  allowOnce: string;
  rejectOnce: string;
}

/**
 * Validates and converts an ACP `session/request_permission` call into a typed AgentVan `ChatRequest`.
 * Merges tracked `tool_call` fields when the permission frame omits full command or diff payloads.
 */
export function buildPermissionRequest(
  chatCwd: string,
  params: unknown,
  tracked: TrackedToolCall | undefined,
  profile: ChatToolProfile,
): PermissionBuildResult | undefined {
  if (!isRecord(params) || !isRecord(params.toolCall)) return;
  const allowOnce = permissionOptionId(params.options, 'allow_once');
  const rejectOnce = permissionOptionId(params.options, 'reject_once');
  if (!allowOnce || !rejectOnce || allowOnce === rejectOnce) return;

  const rawTool = params.toolCall;
  const merged: RecordObj = {
    ...(tracked?.name ? { name: tracked.name } : {}),
    ...(tracked?.title ? { title: tracked.title } : {}),
    ...(tracked?.kind ? { kind: tracked.kind } : {}),
    ...(tracked?.content ? { content: tracked.content } : {}),
    ...(tracked?.locations ? { locations: tracked.locations } : {}),
    ...(tracked?.rawInput ? { rawInput: tracked.rawInput } : {}),
    ...rawTool,
  };
  if (isRecord(tracked?.rawInput) && (!isRecord(rawTool.rawInput) || Object.keys(rawTool.rawInput).length === 0)) {
    merged.rawInput = tracked.rawInput;
  }
  if (Array.isArray(tracked?.content) && (!Array.isArray(rawTool.content) || rawTool.content.length === 0)) {
    merged.content = tracked.content;
  }

  const warning = extractSecurityWarning(params.options);
  const subject = isRecord(params.subject) ? params.subject : undefined;
  const category = subject?.type === 'command' ? 'command' : classifyToolCategory(merged);

  if (!profileAllowsCategory(profile, category)) return;

  // 1. File Edit / Write / Patch
  if (category === 'edit') {
    const fileApproval = extractFileApproval(merged);
    if (!fileApproval) return;
    return { request: fileApproval.request, paths: fileApproval.paths, allowOnce, rejectOnce };
  }

  // 2. Shell Command Execution
  if (category === 'command') {
    const cmdInfo = extractCommandInfo(merged.rawInput);
    const subjectCmd = subject?.type === 'command' && nonEmpty(subject.command) ? subject.command : undefined;
    const command = subjectCmd ?? cmdInfo.command ?? tracked?.command;
    if (!nonEmpty(command) || command.length > 64_000) return;
    const cwd = cmdInfo.cwd && cmdInfo.cwd.trim() ? cmdInfo.cwd.trim() : chatCwd;
    const reason = isRecord(merged.rawInput) && nonEmpty(merged.rawInput.toolSummary)
      ? bound(merged.rawInput.toolSummary.trim(), 512)
      : undefined;
    const request: DesktopApproval = {
      id: randomUUID(),
      tool: 'Command',
      command,
      cwd,
      ...(reason ? { reason } : {}),
      ...(warning ? { warning } : {}),
    };
    return { request, paths: [], allowOnce, rejectOnce };
  }

  // 3. MCP / Web / Subagent / Outside-Workspace Read / Other Tools
  const cleanInput = stripToolSummary(merged.rawInput);
  if (JSON.stringify(cleanInput).length > 150_000) return;
  const reason = isRecord(merged.rawInput) && nonEmpty(merged.rawInput.toolSummary)
    ? bound(merged.rawInput.toolSummary.trim(), 512)
    : undefined;
  const request: DesktopApproval = {
    id: randomUUID(),
    tool: 'AntigravityTool',
    name: displayToolName(merged),
    cwd: chatCwd,
    input: cleanInput,
    ...(reason ? { reason } : {}),
    ...(warning ? { warning } : {}),
  };
  return { request, paths: [], allowOnce, rejectOnce };
}

/** Formats `Run update_steps` into a compact checklist summary for the turn transcript. */
export function formatUpdateSteps(title: unknown, rawInput: unknown): string | undefined {
  if (title !== 'Run update_steps' || !isRecord(rawInput) || !Array.isArray(rawInput.steps)) return;
  const lines: string[] = [];
  for (const step of rawInput.steps) {
    if (!isRecord(step) || !nonEmpty(step.title)) continue;
    const icon = step.status === 'done' ? '✓' : step.status === 'in_progress' ? '●' : step.status === 'failed' ? '✗' : '○';
    lines.push(`${icon} ${step.title.trim()}`);
  }
  return lines.length ? lines.join('\n') : undefined;
}

export function extractReadPath(toolCall: RecordObj): string | undefined {
  const fromInput = firstString(toolCall.rawInput, PATH_KEYS);
  if (fromInput) return fromInput;
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (isRecord(loc) && nonEmpty(loc.path)) return loc.path;
    }
  }
}

/** True when a non-daemon command or scheduled timer can outlive `session/prompt` and wake the agent later. */
export function isOutlivingToolCall(toolCall: { kind?: unknown; title?: unknown; rawInput?: unknown }): boolean {
  const title = typeof toolCall.title === 'string' ? toolCall.title.trim() : '';
  if (SCHEDULE_TITLES.has(title)) return true;
  if (toolCall.kind !== 'execute') return false;
  return !(isRecord(toolCall.rawInput) && toolCall.rawInput.IsDaemon === true);
}

/** Extracts a child conversation UUID from `invoke_subagent` or `swarm add` output. */
export function extractSubagentSessionId(rawOutput: unknown): string | undefined {
  if (isRecord(rawOutput)) {
    for (const key of ['conversation_id', 'conversationId', 'sessionId', 'childSessionId']) {
      const val = rawOutput[key];
      if (typeof val === 'string' && UUID_RE.test(val.trim())) return val.trim();
    }
  }
  if (typeof rawOutput === 'string') {
    const match = /\b(?:conversation_id|conversationId|sessionId)["'\s:=]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(rawOutput);
    if (match?.[1]) return match[1];
  }
}

function formatSwarmPresentation(tool: string, rawInput: unknown): { name: string; detail: string } {
  const input = isRecord(rawInput) ? rawInput : undefined;
  const cleanHandle = (v: unknown) => typeof v === 'string' ? v.trim().replace(/^@/, '') : '';
  const cleanChannel = (v: unknown) => typeof v === 'string' ? v.trim().replace(/^#/, '') : '';

  if (tool === 'swarm') {
    const action = typeof input?.action === 'string' ? input.action.trim().toLowerCase() : '';
    const name = cleanHandle(input?.name);
    switch (action) {
      case 'add': {
        const tasks = Array.isArray(input?.tasks) ? input.tasks.length : 0;
        const n = typeof input?.n === 'number' && Number.isFinite(input.n) ? Math.trunc(input.n) : 0;
        const count = Math.max(tasks, n);
        const title = count > 1
          ? (name ? `Add ${count} swarm workers (@${name}-1..${count})` : `Add ${count} swarm workers`)
          : (name ? `Add swarm worker @${name}` : 'Add swarm worker');
        const brief = nonEmpty(input?.brief) ? bound(input.brief.trim(), 600) : '';
        return { name: 'Swarm', detail: brief ? `${title} · ${brief}` : title };
      }
      case 'kill':
        return { name: 'Swarm', detail: name ? `Stop swarm worker @${name}` : 'Stop swarm worker' };
      case 'status':
        return { name: 'Swarm', detail: 'Check swarm status' };
      case 'models':
        return { name: 'Swarm', detail: 'List swarm models' };
      case 'model': {
        const model = nonEmpty(input?.model) ? input.model.trim() : '';
        return { name: 'Swarm', detail: [name ? `Switch @${name}` : 'Switch swarm model', model && `to ${model}`].filter(Boolean).join(' ') };
      }
      case 'title':
        return { name: 'Swarm', detail: nonEmpty(input?.title) ? `Set swarm title "${input.title.trim()}"` : 'Set swarm title' };
      case 'channel': {
        const op = nonEmpty(input?.op) ? input.op.trim() : '';
        const ch = cleanChannel(input?.channel);
        return { name: 'Swarm', detail: [op ? `Swarm channel ${op}` : 'Manage swarm channels', ch && `#${ch}`].filter(Boolean).join(' ') };
      }
      case 'join':
        return { name: 'Swarm', detail: nonEmpty(input?.swarm) ? `Join swarm ${input.swarm.trim()}` : 'Join swarm' };
      default:
        return { name: 'Swarm', detail: 'Run swarm' };
    }
  }
  if (tool === 'post_message') {
    const ch = cleanChannel(input?.channel);
    return { name: 'Swarm', detail: ch && ch !== 'main' ? `Post to #${ch}` : 'Post to swarm board' };
  }
  if (tool === 'read_board') {
    if (input?.status === true) return { name: 'Swarm', detail: 'Read swarm status' };
    const ch = cleanChannel(input?.channel);
    return { name: 'Swarm', detail: ch && ch !== 'main' && ch !== '*' ? `Read #${ch}` : 'Read swarm board' };
  }
  return { name: 'Swarm', detail: 'Wait for swarm board' };
}

/** Produces a concise tool name and summary for streaming `tool_call` updates. */
export function describeAntigravityToolCall(update: RecordObj): { name: string; detail: string; files?: string[]; subagentId?: string } {
  const kind = typeof update.kind === 'string' ? update.kind : '';
  const title = typeof update.title === 'string' ? update.title.trim() : '';
  const rawName = typeof update.name === 'string' ? update.name.trim() : '';
  const input = isRecord(update.rawInput) ? update.rawInput : undefined;
  const subagentId = extractSubagentSessionId(update.rawOutput);

  const cmd = extractCommandInfo(input);
  if (kind === 'execute' || cmd.command) {
    return { name: 'Command', detail: bound(cmd.command ?? title, 1000) };
  }
  const locations = Array.isArray(update.locations)
    ? update.locations.filter(l => isRecord(l) && nonEmpty(l.path)).map(l => String((l as RecordObj).path))
    : [];
  const filePath = firstString(input, PATH_KEYS) ?? locations[0];
  if (kind === 'read') return { name: 'Read', detail: bound(filePath ?? title, 1000) };
  if (kind === 'search') {
    const query = firstString(input, ['Query', 'query', 'Pattern', 'pattern', 'SearchPath', 'DirectoryPath']);
    return { name: 'Grep', detail: bound(query ?? title, 1000) };
  }
  if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    const files = locations.length ? locations : filePath ? [filePath] : undefined;
    return { name: 'Edit', detail: bound(filePath ?? title, 1000), ...(files ? { files } : {}) };
  }
  const steps = formatUpdateSteps(title, input);
  if (steps) return { name: 'Plan', detail: bound(steps, 1000) };

  const swarmTool = SWARM_TOOLS.has(rawName) ? rawName : SWARM_TITLE_MAP.get(title);
  if (swarmTool && !(isRecord(update._meta) && update._meta.is_mcp_tool_call === true)) {
    const formatted = formatSwarmPresentation(swarmTool, input);
    return { ...formatted, ...(subagentId ? { subagentId } : {}) };
  }

  if (['invoke_subagent', 'start_subagent'].includes(rawName) ||
      ['Run invoke_subagent', 'Running invoke_subagent', 'Run invoke_subagent?', 'Running start_subagent', 'Run start_subagent?'].includes(title)) {
    const role = firstString(input, ['Role', 'role', 'TypeName', 'agent_type']);
    const prompt = firstString(input, ['Prompt', 'prompt', 'Task', 'task']);
    const detail = [role, prompt].filter(Boolean).join(' · ') || title;
    return { name: 'Subagent', detail: bound(detail, 1000), ...(subagentId ? { subagentId } : {}) };
  }

  const name = displayToolName(update);
  const summary = firstString(input, ['toolSummary', 'Prompt', 'Role', 'Query', 'Url', 'url', 'Path']) ?? title;
  return { name, detail: bound(summary, 1000), ...(subagentId ? { subagentId } : {}) };
}
