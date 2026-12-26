import type { HandoffTriggerKind, PhoneMessage, PhoneQuestion, TranscriptItem } from './index.ts';

export type ChatAgent = 'claude-code' | 'codex' | 'antigravity' | 'gemini';
export const CHAT_TOOL_PROFILES = ['files', 'core', 'lean', 'full'] as const;
export type ChatToolProfile = (typeof CHAT_TOOL_PROFILES)[number];
export type CodexChatProfile = Exclude<ChatToolProfile, 'files'>;
export function codexAgentsEnabled(profile?: CodexChatProfile) {
  return profile === 'lean' || profile === 'full';
}
export type ChatSummaryAgent = ChatAgent;
export const CHAT_FILE_LIMIT = 4;
export const CHAT_BYTE_LIMIT = 4 * 1024 * 1024;
export const CHAT_TEXT_LIMIT = 128 * 1024;
export const CHAT_UPLOAD_FILE_LIMIT = 20 * 1024 * 1024;
export const CHAT_UPLOAD_COMBINED_LIMIT = 20 * 1024 * 1024;
export type ChatPermission = 'ask' | 'deny-edits' | 'plan' | 'supervised' | 'accept-edits' | 'auto' | 'full';
export type ProjectMode = Exclude<ChatPermission, 'full'>;

export type ConfigurableChatAgent = Exclude<ChatAgent, 'gemini'>;
export const CONFIGURABLE_CHAT_AGENTS: readonly ConfigurableChatAgent[] = ['claude-code', 'codex', 'antigravity'] as const;

export interface ChatAgentDefaults {
  mode: ProjectMode;
  toolProfile: ChatToolProfile;
}

export type ChatGlobalDefaults = Record<ConfigurableChatAgent, ChatAgentDefaults>;
export type ChatGlobalDefaultsPatch = Partial<Record<ConfigurableChatAgent, Partial<ChatAgentDefaults>>>;

export const DEFAULT_CHAT_DEFAULTS: ChatGlobalDefaults = {
  'claude-code': { mode: 'ask', toolProfile: 'full' },
  codex: { mode: 'supervised', toolProfile: 'full' },
  antigravity: { mode: 'supervised', toolProfile: 'full' },
};

export function validProjectMode(agent: ChatAgent, value: unknown): value is ProjectMode {
  if (agent === 'gemini') return value === 'deny-edits';
  return (
    value === 'ask' ||
    value === 'deny-edits' ||
    value === 'accept-edits' ||
    value === 'auto' ||
    (agent === 'claude-code' && value === 'plan') ||
    ((agent === 'codex' || agent === 'antigravity') && value === 'supervised')
  );
}

export function validChatToolProfile(value: unknown): value is ChatToolProfile {
  return value === 'files' || value === 'core' || value === 'lean' || value === 'full';
}

export function projectModeOptions(agent: ChatAgent): ProjectMode[] {
  if (agent === 'gemini') return ['deny-edits'];
  if (agent === 'codex' || agent === 'antigravity') {
    return ['supervised', 'ask', 'deny-edits', 'accept-edits', 'auto'];
  }
  return ['ask', 'plan', 'deny-edits', 'accept-edits', 'auto'];
}

export function defaultChatPermission(agent: ChatAgent, chatDefaults?: ChatGlobalDefaultsPatch): ProjectMode {
  if (agent === 'gemini') return 'deny-edits';
  const configured = chatDefaults?.[agent]?.mode;
  return validProjectMode(agent, configured) ? configured : DEFAULT_CHAT_DEFAULTS[agent].mode;
}

export function configuredChatToolProfile(agent: ChatAgent, chatDefaults?: ChatGlobalDefaultsPatch): ChatToolProfile {
  if (agent === 'gemini') return 'files';
  const configured = chatDefaults?.[agent]?.toolProfile;
  return validChatToolProfile(configured) ? configured : DEFAULT_CHAT_DEFAULTS[agent].toolProfile;
}

export function defaultChatToolProfile(
  agent: ChatAgent,
  permission: ChatPermission,
  chatDefaults?: ChatGlobalDefaultsPatch,
): ChatToolProfile {
  if (agent === 'gemini' || permission === 'deny-edits') return 'files';
  return configuredChatToolProfile(agent, chatDefaults);
}

/** Tool profiles and automatic approvals are independent restrictions. */
export function phoneChatRestriction(profile?: ChatToolProfile, permission?: ChatPermission): 'tools' | 'permissions' | undefined {
  if (profile && profile !== 'files') return 'tools';
  if (permission === 'accept-edits' || permission === 'auto' || permission === 'full') return 'permissions';
}

// Chat prompts go to the provider as structured input, never to a terminal.
export function phoneChatText(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 4000 ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(raw)) return;
  const text = raw.replace(/\r\n?/g, '\n').trim();
  if (/^[!/?#\\]/.test(text.normalize('NFKC')) || text.endsWith('\\')) return;
  return text;
}
export interface ChatPreferences {
  projectId: string;
  mode?: ProjectMode;
  toolProfile?: ChatToolProfile;
  /** Parent project path where project defaults are stored when different from the checkout `cwd` (linked Git worktree). */
  defaultScopePath?: string;
  rules: { id: string; label: string }[];
}
export type ChatPreferenceRequest = { cwd: string; agent: ChatAgent } & (
  | { action: 'read' }
  | { action: 'default'; projectId: string; mode: ProjectMode | null; toolProfile?: ChatToolProfile | null }
  | { action: 'revoke'; projectId: string; id: string }
);
export interface ChatQuestion extends PhoneQuestion {
  id: string;
  header?: string;
  allowCustom: boolean;
  recommended?: number;
}
export type ChatAnswer = { id: string; value: number[] | string; attachments?: ChatAttachment[] };
export interface ChatAttachment {
  name: string;
  /** File bytes in standard base64, never a local path or remote URL. */
  data: string;
}
export interface ChatFileInfo {
  name: string;
  mime: string;
  bytes: number;
  digest: string;
}
export interface ChatUploadResponse {
  id: string;
  file: ChatFileInfo;
  expiresAt: string;
}
export interface ChatCheckout {
  path: string;
  branch: string;
  current: boolean;
  /** True when this checkout is the primary (main) worktree of the Git repository. */
  main?: boolean;
  /** Main repository root shared across linked worktrees when the main worktree is non-bare. */
  repoRoot?: string;
}
export type ChatStatus = 'working' | 'approval' | 'stopping' | 'ready' | 'stopped' | 'error';

export function canArchiveChat(status: ChatStatus) {
  return status === 'ready' || status === 'stopped' || status === 'error';
}

export interface ChatArchiveRequest {
  chats: Pick<ChatSummary, 'id' | 'turnId'>[];
  archived: boolean;
}
export interface ChatSource {
  id: string;
  mode: 'fork' | 'summary';
  revision: string;
}
export interface SessionChatPreview {
  cwd: string;
  prompt: string;
  canFork: boolean;
  revision: string;
  hasSummary: boolean;
  messages: PhoneMessage[];
}

export interface ChatSummary {
  loopWarning?: import('./index.ts').LoopWarning;
  /** Only present when a provider had to restart within the current turn. */
  retryAttemptId?: string;
  turnStartedAt?: string;
  dailyUsage?: import('./index.ts').DailyUsage;
  /** Cumulative reported cost in USD across turns in this chat, when reported by the provider. */
  costUsd?: number;
  archived?: boolean;
  /** Independent continuation, never the provider session this chat owns. */
  source?: ChatSource;
  id: string;
  agent: ChatSummaryAgent;
  from?: { id: string; turnId: string };
  /** Claude uses the local ID. Codex assigns its thread ID at startup. */
  sessionId?: string;
  cwd: string;
  checkoutRoot?: string;
  /** Main Git repository root when `cwd` is a linked worktree, used for project grouping. */
  repoRoot?: string;
  /** Branch observed for a linked worktree checkout, used as a sidebar hint. */
  worktreeBranch?: string;
  claudeProfile?: ChatToolProfile;
  codexProfile?: CodexChatProfile;
  antigravityProfile?: ChatToolProfile;
  permission?: ChatPermission;
  model: string;
  /** Reasoning effort for the chat; the agent's default if absent. */
  effort?: string;
  /** Codex priority service tier */
  fast?: boolean;
  title: string;
  updatedAt: string;
  turnId: string;
  status: ChatStatus;
}

export type DesktopApproval = {
  id: string;
  cwd: string;
  reason?: string;
  environment?: string;
  warning?: string;
} & (
  | { tool: 'Command'; command: string; network?: { protocol: string; host: string } }
  | { tool: 'ClaudeTool'; name: string; input: Record<string, unknown> }
  | { tool: 'CodexTool'; name: string; input: Record<string, unknown> }
  | { tool: 'AntigravityTool'; name: string; input: Record<string, unknown> }
  | { tool: 'Permissions'; network: boolean; globScanMaxDepth?: number; files: { access: 'read' | 'write' | 'deny'; path: string }[] }
);

export type PhoneChatRequest =
  | { id: string; tool: 'Edit' | 'Write'; path: string; before?: string; after: string; replaceAll?: boolean }
  | { id: string; tool: 'Patch'; changes: ChatFileChange[] }
  | { id: string; tool: 'AskUserQuestion'; questions: ChatQuestion[]; blocking?: boolean };

export type ChatRequest = (PhoneChatRequest | DesktopApproval) & { projectRule?: string };

export interface ChatFileChange {
  path: string;
  kind: 'update' | 'add' | 'delete';
  moveTo?: string;
  diff: string;
}

export type ChatSubagentStatus = 'running' | 'completed' | 'failed' | 'stopped';

export interface ChatSubagent {
  /** Stable identifier within the chat turn (tool call ID, task ID, or child session UUID). */
  id: string;
  /** Provider transcript/session ID on disk when distinct from `id` (e.g. Antigravity child UUID, Claude agentId). */
  childId?: string;
  /** Native parent at launch, retained when a profile change starts a new Codex thread. */
  parentThreadId?: string;
  /** Short role or subagent type (e.g. "general-purpose", "research", "@reviewer"). */
  role: string;
  /** Brief task description or initial prompt summary. */
  description?: string;
  /** Most recent live action (e.g. "Reading OAuthServerRegistration.cs"). */
  activity?: string;
  status: ChatSubagentStatus;
  startedAt: string;
  endedAt?: string;
  /** Model reported for this subagent, when available. */
  model?: string;
  /** Token count reported for this subagent, when available. */
  tokens?: number;
  /** Number of live transcript updates captured so far (triggers refresh when viewing this subagent). */
  itemCount?: number;
}

export interface ChatTurn {
  id: string;
  claudeProfile?: ChatToolProfile;
  codexProfile?: CodexChatProfile;
  antigravityProfile?: ChatToolProfile;
  model?: string;
  effort?: string;
  fast?: boolean;
  items: TranscriptItem[];
  subagents?: ChatSubagent[];
  /** Last messages at the fork point, for display only. */
  history?: PhoneMessage[];
  attachments?: ChatFileInfo[];
  queued?: { id: string; text: string }[];
  permission?: ChatPermission;
  error?: string;
  errorKind?: HandoffTriggerKind;
}

export interface ChatSlashCommand {
  name: string;
  description?: string;
  hint?: string;
}

export type NativeChatCommand =
  | { kind: 'goal' | 'compact' | 'usage-limits'; args: string }
  | { kind: 'skill'; name: string; args: string };

/** Only explicit leading tokens have command semantics. ACP owns its own syntax. */
export function nativeChatCommand(agent: ChatAgent, text: string): NativeChatCommand | undefined {
  if (agent === 'antigravity' || agent === 'gemini') return;
  const token = /^\/(\S+)/.exec(text)?.[1];
  if (!token) return;
  const args = text.slice(token.length + 1).trim();
  if (token === 'goal' || token === 'compact' || token === 'usage-limits') return { kind: token, args };
  if (token.startsWith('skill:')) return { kind: 'skill', name: token.slice(6), args };
}

export interface ChatSubagentTranscript {
  childId: string;
  role?: string;
  description?: string;
  activity?: string;
  status?: ChatSubagentStatus;
  startedAt?: string;
  endedAt?: string;
  model?: string;
  tokens?: number;
  items: TranscriptItem[];
}

/** The initial frame replaces local state. Subsequent frames replace just the identified turn. */
export type ChatFrame = { canSteer?: boolean } & (
  | { type: 'snapshot'; chat: ChatSummary; turns: ChatTurn[]; pending?: ChatRequest; pendingCount?: number; commands?: ChatSlashCommand[] }
  | { type: 'turn'; chat: ChatSummary; turn: ChatTurn; pending?: ChatRequest; pendingCount?: number; commands?: ChatSlashCommand[] }
);

export interface HandoffGit {
  base: string;
  patch?: string;
}

export interface MachineDraft {
  turnId: string;
  prompt: string;
  readOnly: boolean;
}

interface ChatPrompt {
  text: string;
  claudeProfile?: ChatToolProfile;
  codexProfile?: CodexChatProfile;
  antigravityProfile?: ChatToolProfile;
  turnId: string;
  attachments?: ChatAttachment[];
  uploads?: string[];
  permission?: ChatPermission;
  confirmFull?: boolean;
  review?: ChatTurnReviewIntent;
}

export type ChatCommand =
  | (ChatPrompt & { action: 'create'; portable?: true; projectId?: string; source?: ChatSource; agent?: ChatAgent; from?: ChatSummary['from']; cwd: string; model: string; effort?: string; fast?: boolean })
  | (ChatPrompt & { action: 'send'; id: string; previous: string; model?: string; effort?: string; fast?: boolean })
  | { action: 'stop'; id: string; turnId: string }
  | { action: 'queue' | 'steer'; id: string; turnId: string; messageId: string; text: string }
  | { action: 'dequeue'; id: string; turnId: string; messageId: string }
  | { action: 'dismiss-unsent'; id: string; turnId: string; messageId: string }
  | { action: 'decide'; id: string; turnId: string; requestId: string; allow: boolean; answer?: string; answers?: ChatAnswer[]; grant?: 'once' | 'turn' | 'project' };

export interface ChatChanges {
  root: string;
  files: {
    path: string;
    /** Git's two-column index and working-tree status. */
    status: string;
    preexisting: boolean;
    edited: boolean;
  }[];
  diff?: { staged?: string; unstaged?: string; notice?: string };
}

export type ChatReviewMode = 'off' | 'next-turn' | 'auto';
export type ChatReviewPreferenceMode = 'off' | 'auto';
export type ChatReviewStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped';
export type ChatReviewSeverity = 'high' | 'medium' | 'low';
export type ChatReviewReasonCode =
  | 'no_patches'
  | 'limit_files'
  | 'limit_bytes'
  | 'secret_detected'
  | 'invalid_evidence'
  | 'unsupported_patch'
  | 'revoked'
  | 'queue_full'
  | 'reviewer_unavailable'
  | 'timeout'
  | 'invalid_output'
  | 'quota_or_error'
  | 'cancelled'
  | 'interrupted_restart'
  | 'storage_error';

export const CHAT_REVIEW_AGENTS: readonly ChatAgent[] = ['claude-code', 'codex', 'antigravity', 'gemini'];

export function defaultReviewer(author: ChatAgent): ChatAgent {
  return author === 'codex' ? 'claude-code' : 'codex';
}

export interface ChatReviewerConfig {
  reviewer: ChatAgent;
  available: boolean;
  unavailableReason?: string;
  defaultModel: string;
}

export type ProjectReviewScope = 'working-tree' | 'branch' | 'pr';
export interface ChatReviewOptions {
  scope?: 'auto' | 'turn' | ProjectReviewScope;
  allowWorkingTree?: boolean;
  target?: string;
  instructions?: string;
}

export interface ChatReviewSelection extends ChatReviewOptions {
  reviewer: ChatAgent;
  model: string;
  effort?: string;
}

export interface ManualReviewRequest extends ChatReviewSelection {
  scope: ProjectReviewScope;
  turnId: string;
  requestId: string;
}

export interface ChatTurnReviewIntent extends Partial<ChatReviewSelection> {
  mode: 'next-turn' | 'auto';
}

export interface ChatReviewFinding {
  id: string;
  patchId: string;
  patchOrdinal: number;
  lineId: string;
  lineNumber?: number;
  path: string;
  severity: ChatReviewSeverity;
  title: string;
  impact: string;
  suggestion: string;
  dismissed: boolean;
  /** Cited hunk excerpt while retained in bounded in-memory cache (up to 15 min). */
  excerpt?: string;
  /** Unix time in milliseconds when the client must discard the excerpt. */
  excerptExpiresAt?: number;
  /** 1-based line offset within `excerpt` corresponding to `lineId`. */
  highlightLine?: number;
  /** True once the cited hunk snapshot expired from memory. */
  excerptExpired?: boolean;
}

export interface ChatReviewRecord extends ChatReviewSelection {
  id: string;
  chatId: string;
  turnId: string;
  status: ChatReviewStatus;
  reasonCode?: ChatReviewReasonCode;
  reason?: string;
  fallback?: boolean;
  inputDigest?: string;
  fileCount: number;
  patchCount: number;
  durationMs?: number;
  costUsd?: number | null;
  findings: ChatReviewFinding[];
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface ChatReviewPreference extends ChatReviewSelection {
  chatId: string;
  mode: ChatReviewPreferenceMode;
  updatedAt?: string;
}

export interface ChatReviewsResponse {
  reviewers: ChatReviewerConfig[];
  preference: ChatReviewPreference;
  reviews: ChatReviewRecord[];
  available: boolean;
  unavailableReason?: string;
  defaultModel: string;
}
