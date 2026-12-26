// Types shared between the daemon and the web panel.
// Design: docs/01-adapter-and-event-model.md

export type AgentKind = 'claude-code' | 'codex' | 'gemini' | 'antigravity' | 'shell' | (string & {});
export interface AgentModelChoice {
  value: string;
  label: string;
  efforts: string[];
  /** The model offers a faster service tier */
  fast?: boolean;
  /** Older / legacy model version tucked under an expandable section in pickers */
  legacy?: boolean;
  /** True when this choice is what the CLI's default model currently resolves to */
  isDefault?: boolean;
  /** Concrete versioned model ID reported by the CLI (e.g. `claude-opus-5-6`) */
  resolvedModel?: string;
}
export interface AgentStatusDTO { kind: LaunchAgent; installed: boolean; version?: string }

export const GEMINI_MODEL_CHOICES: ReadonlyArray<AgentModelChoice> = [
  { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', efforts: [] },
  { value: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', efforts: [] },
  { value: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite', efforts: [] },
  { value: 'gemini-3-pro-preview', label: 'Gemini 3 Pro Preview', efforts: [] },
  { value: 'gemini-3-flash-preview', label: 'Gemini 3 Flash Preview', efforts: [] },
];

export type SessionStatus =
  | 'starting' // launched by the panel, no event from the agent yet
  | 'working'
  | 'needs_permission'
  | 'waiting' // turn finished, user's move
  | 'error'
  | 'ended'
  | 'unknown'; // missed an event or session started outside the panel; status can't be verified

export type SessionStartSource = 'new' | 'resume' | 'clear' | 'compact' | 'fork';

export type AgentEvent =
  | { kind: 'session.started'; source: SessionStartSource; transcriptPath?: string; contextTokens?: number }
  | { kind: 'turn.started'; prompt?: string }
  | { kind: 'turn.delegated' }
  | { kind: 'tool.finished'; tool: string; ok: boolean }
  | { kind: 'attention.needed'; reason: 'permission' | 'question' | 'idle'; tool?: string; message?: string }
  | { kind: 'turn.ended'; lastMessage?: string }
  | { kind: 'turn.failed'; error?: string }
  | { kind: 'context.compacted'; trigger: 'manual' | 'auto'; summary?: string }
  | { kind: 'subagent.started'; agentId: string; agentType?: string }
  | { kind: 'subagent.ended'; agentId: string; transcriptPath?: string }
  | { kind: 'session.ended'; reason: 'exit' | 'clear' | 'resume' | 'other' };

export interface SessionRef {
  agentKind: AgentKind;
  agentSessionId: string;
}

export interface EventEnvelope {
  session: SessionRef;
  /** Native turn identity when supplied by the agent. */
  turnId?: string;
  terminalId: string | null;
  cwd: string | null;
  transcriptPath: string | null;
  at: string;
  event: AgentEvent;
  raw: unknown;
}

export interface Attention {
  reason: 'permission' | 'question';
  tool?: string;
  message?: string;
  since: string;
}

/** Latest local calendar day with metered activity. Missing values are unknown. */
export interface DailyUsage {
  midnight: number;
  tokens?: number;
  costUsd?: number;
  partialCost?: boolean;
}

export interface SessionDTO {
  id: string;
  turnStartedAt?: string;
  dailyUsage?: DailyUsage;
  agentKind: AgentKind;
  /** Stable starting project/workspace, used to group History independently of the current cwd. */
  projectCwd: string | null;
  /** Main Git repository root when the session belongs to a linked worktree, used for project grouping. */
  repoRoot?: string | null;
  cwd: string | null;
  terminalId: string | null;
  origin: 'panel' | 'external';
  status: SessionStatus;
  unread: boolean;
  attention: Attention | null;
  title: string | null;
  firstPrompt: string | null;
  lastPrompt: string | null;
  lastAssistantText: string | null;
  model: string | null;
  /** Reasoning effort of the last model call (e.g. `high`); null if unknown or the model has none */
  effort: string | null;
  gitBranch: string | null;
  permissionMode: string | null;
  messageCount: number;
  costUsd: number | null;
  contextTokens: number | null;
  /** `contextTokens` is an estimate rather than a measured model call (e.g. right after a compaction) */
  contextEstimated: boolean;
  startedAt: string | null;
  lastActivityAt: string | null;
  /** Time of the last model call; the prompt cache age is computed from this */
  lastModelCallAt: string | null;
  endedAt: string | null;
  hasTranscript: boolean;
  /** Most recent turn failure (cleared when a new turn starts or completes). */
  lastError?: SessionErrorDTO | null;
  /** How live status for an external session is currently observed (`hook` = exact live events, `transcript` = inferred). */
  liveSource?: 'hook' | 'transcript';
  /** Short host application hint for a live external session (e.g. `iTerm2`, `Cursor`, `VS Code`). */
  externalHost?: string | null;
}

/** True when a session started outside AgentVan is currently live (not ended and not attached to a panel terminal). */
export function isLiveExternalSession(session: Pick<SessionDTO, 'origin' | 'terminalId' | 'status'>): boolean {
  return session.origin === 'external' && !session.terminalId && session.status !== 'ended';
}

export interface TerminalDTO {
  id: string;
  agentKind: AgentKind;
  cwd: string;
  profile: LaunchProfile;
  /** The selection itself, if launched with a custom selection */
  load: LoadSelection | null;
  currentSessionId: string | null;
  createdAt: string;
  closedAt: string | null;
}

/** Whether a terminal runs a plain interactive shell rather than an AI agent. */
export function isShellTerminal(terminal: Pick<TerminalDTO, 'agentKind'>): boolean {
  return terminal.agentKind === 'shell';
}

export interface ProjectDTO {
  path: string;
  name: string;
  sessionCount: number;
  chatCount?: number;
  memoryCount?: number;
  terminalCount?: number;
  exists?: boolean;
  lastActivityAt: string | null;
}

export * from './chat.ts';
export * from './agentEvents.ts';
export * from './handoffPolicy.ts';
export * from './markdown.ts';
export * from './search.ts';
export * from './textSelect.ts';
import type { ChatAgent, ChatFileInfo, ChatGlobalDefaults, ChatGlobalDefaultsPatch, PhoneChatRequest, ChatSummary } from './chat.ts';

export type StopKind = 'chat' | 'terminal' | 'run' | 'delivery' | 'summary' | 'review' | 'memory' | 'shell' | 'external';
export type StopOutcome = 'pending' | 'stopped' | 'completed' | 'unsupported' | 'failed' | 'unverified' | 'inspect';
export interface StopItem {
  id: string;
  kind: StopKind;
  label: string;
  outcome: StopOutcome;
}
export interface StopReport {
  id: string;
  startedAt: number;
  stopping: boolean;
  items: StopItem[];
}

export interface LaunchLockState {
  emergencyEnabled?: boolean;
  report?: StopReport;
  locked: boolean;
  revision: string;
  persisted: boolean;
}

export interface StateSnapshot {
  launchLock?: LaunchLockState;
  agentCursor?: import('./agentEvents.ts').AgentCursor;
  settings?: SettingsDTO;
  chats?: ChatSummary[];
  chatAgents?: ChatAgent[];
  sessions: SessionDTO[];
  removedHistory: string[];
  terminals: TerminalDTO[];
  indexing: IndexingState;
  episodes: EpisodeInfoDTO[];
  orchestrationRuns?: OrchestrationRunSummary[];
}

// --- session summary (episode) ---

export type EpisodeState = 'queued' | 'running' | 'ready' | 'failed';

/** Short info carried in lists and the live stream */
export interface EpisodeInfoDTO {
  sessionId: string;
  state: EpisodeState;
  title: string | null;
  updatedAt: string | null;
  error: string | null;
  /** New messages were added to the session after the summary was written */
  stale: boolean;
}

/** Structure produced by the model; written to the file under fixed headings */
export interface EpisodeContent {
  title: string;
  goal: string;
  done: string[];
  decisions: string[];
  open: string[];
  files: string[];
}

export interface EpisodeDTO extends EpisodeInfoDTO {
  content: EpisodeContent | null;
  /** Path of the summary file */
  path: string | null;
  project: string | null;
  model: string | null;
  costUsd: number | null;
  /** If the session didn't fit in one call, how many chunks it was summarized in */
  chunks: number;
  /** Hit the chunk limit; the end of the session is not in the summary */
  truncated: boolean;
  maskedSecrets: number;
}

export interface EpisodeResponse {
  episode: EpisodeDTO | null;
  /** Whether summarization is enabled in this installation */
  enabled: boolean;
  /** Whether it can be summarized; if not, why */
  eligible: boolean;
  reason: string | null;
}

/** Manual summary request; if `model` is given, the summary is rewritten from scratch with that model */
export interface SummarizeRequest {
  model?: string;
  /** `claude --effort` value; only valid together with `model` */
  effort?: string;
}

// --- settings ---

/** Models selectable in settings; values are `claude --model` aliases */
export const MODEL_CHOICES: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'fable', label: 'Fable' },
  { value: 'opus', label: 'Opus' },
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'haiku', label: 'Haiku' },
];

/** Effort levels selectable in settings and the launcher; values are `claude --effort` values */
export const EFFORT_CHOICES: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
  { value: 'max', label: 'Max' },
];

export const DEFAULT_HANDOFF_MODEL = 'opus';
export const DEFAULT_HANDOFF_EFFORT = 'high';
export const DEFAULT_ACTIVE_TAB_WINDOW_MINUTES = 15;
export const MIN_ACTIVE_TAB_WINDOW_MINUTES = 0;
export const MAX_ACTIVE_TAB_WINDOW_MINUTES = 1440;

export const SUMMARY_PROVIDERS = ['auto', 'claude-code', 'codex', 'gemini', 'antigravity'] as const;
export type SummaryProvider = (typeof SUMMARY_PROVIDERS)[number];
export const DEFAULT_SUMMARY_PROVIDER: SummaryProvider = 'auto';
export const DEFAULT_SUMMARY_MODEL = '';
export const MEMORY_APPROVAL_MODES = ['always', 'confident', 'auto'] as const;
export type MemoryApprovalMode = (typeof MEMORY_APPROVAL_MODES)[number];
export const DEFAULT_MEMORY_APPROVAL_MODE: MemoryApprovalMode = 'always';

/** Agents the launcher can start; the first is the default. */
export const LAUNCH_SURFACES = ['chat', 'terminal'] as const;
export const LAUNCH_AGENTS = ['claude-code', 'codex', 'gemini', 'antigravity'] as const;
export type LaunchAgent = (typeof LAUNCH_AGENTS)[number];
export const LAUNCH_PERMISSION_MODES = ['auto', 'acceptEdits', 'manual', 'plan', ''] as const;
export const LAUNCH_BASE_PROFILES = ['full', 'lean', 'core'] as const;
export const CODEX_DISPLAY_MODES = ['fullscreen', 'inline'] as const;
export const DEFAULT_LAUNCH_AGENT: LaunchAgent = 'claude-code';
export const DEFAULT_LAUNCH_MODEL = '';
export const DEFAULT_LAUNCH_EFFORT = '';
export const DEFAULT_LAUNCH_PERMISSION_MODE: PermissionMode | '' = '';
export const DEFAULT_LAUNCH_PROFILE: Exclude<LaunchProfile, 'custom'> = 'lean';
export const DEFAULT_CODEX_DISPLAY_MODE: CodexDisplayMode = 'fullscreen';

export type GeminiApiKeySource = 'settings' | 'env' | 'dotenv' | null;

export interface SettingsDTO {
  /** Model that writes the "Summarize and start a new session" summary */
  handoffModel: string;
  /** Effort level of that summary call */
  handoffEffort: string;
  /** Notify when a session asks for permission, asks a question or fails */
  notifyAttention: boolean;
  /** Notify when a session finishes its turn */
  notifyDone: boolean;
  /** Monitor live status of coding agent sessions started outside AgentVan */
  monitorExternalSessions: boolean;
  /** Send desktop notifications for external sessions when they need attention or finish */
  notifyExternal: boolean;
  /** Require user approval in the review queue before applying agent memory changes (legacy mirror of memoryApprovalMode !== 'auto') */
  memoryRequireApproval: boolean;
  /** How agent memory writes are approved: 'always' (queue all), 'confident' (auto-apply clearly confirmed low-risk facts), 'auto' (apply all) */
  memoryApprovalMode: MemoryApprovalMode;
  /** Which CLI runs session summarization ('auto' picks the first installed CLI) */
  summaryProvider: SummaryProvider;
  /** Model override for session summarization; '' uses the provider's fast default */
  summaryModel: string;
  /** Include tabs active within this many minutes in the "Active tabs" filter (0 = working only) */
  activeTabWindowMinutes: number;
  /** Preferred UI for new sessions with a supported agent. */
  launchSurface: (typeof LAUNCH_SURFACES)[number];
  /** Agent preselected in the "New session" launcher */
  launchAgent: LaunchAgent;
  /** Claude Code model preselected in the launcher; '' = the CLI's own default */
  launchModel: string;
  /** Claude Code effort preselected in the launcher; '' = the CLI's own default */
  launchEffort: string;
  /** Permission mode preselected in the launcher, for every agent; '' = the CLI's own default */
  launchPermissionMode: PermissionMode | '';
  /** Claude Code load profile preselected in the launcher */
  launchProfile: Exclude<LaunchProfile, 'custom'>;
  /** Codex display mode preselected in the launcher */
  launchCodexDisplayMode: CodexDisplayMode;
  /** Global default permission mode and tool profile for new desktop/web chats, per agent */
  chatDefaults: ChatGlobalDefaults;
  /** Masked preview of the active Gemini API key (e.g. "AIza…9aBc"), or null */
  geminiApiKeyMasked: string | null;
  /** Where the active Gemini API key comes from */
  geminiApiKeySource: GeminiApiKeySource;
}

export interface SettingsUpdateRequest
  extends Partial<Omit<SettingsDTO, 'geminiApiKeyMasked' | 'geminiApiKeySource' | 'chatDefaults'>> {
  /** Non-empty string saves a key in AgentVan settings; empty string clears the saved key */
  geminiApiKey?: string;
  /** Partial per-agent updates to global chat permission and tool defaults */
  chatDefaults?: ChatGlobalDefaultsPatch;
}

// --- external session monitoring ---

export type ExternalHookMode = 'managed' | 'snippet';

export interface ExternalAgentHookStatus {
  agent: LaunchAgent;
  installed: boolean;
  cliInstalled: boolean;
  mode: ExternalHookMode;
  /** Settings or plugin file AgentVan edits (managed) or where the user pastes the snippet. */
  configPath: string;
  /** Automatic backup created before AgentVan's first edit, if any. */
  backupPath: string | null;
  /** Short explanation of what monitoring works out of the box vs with hooks. */
  note: string;
  /** Optional copyable config snippet for agents whose config file AgentVan doesn't auto-edit (e.g. Codex TOML). */
  snippet?: string;
  /** Warning when an existing config file could not be parsed cleanly. */
  warning?: string;
}

export interface ExternalMonitoringStatusDTO {
  enabled: boolean;
  wrapperPath: string;
  portFilePath: string;
  agents: ExternalAgentHookStatus[];
}

export interface ExternalHookActionRequest {
  agent: LaunchAgent;
  action: 'install' | 'uninstall';
}

export interface SleepStateDTO {
  /** Whether macOS pmset sleep control is supported on this host */
  supported: boolean;
  /** True when `pmset -a disablesleep 1` is active */
  sleepDisabled: boolean;
}

// --- notifications ---

export type NotificationKind = 'permission' | 'question' | 'done' | 'error';

/** A desktop notification decided by the daemon; panels show it unless the user is looking at that session. */
export interface AgentVanNotification {
  chatId?: string;
  sessionId: string;
  terminalId: string | null;
  kind: NotificationKind;
  title: string;
  body: string;
  /** Repeat of an earlier notification for the same, still unanswered state */
  repeat: boolean;
}

export interface IndexingState {
  done: number;
  total: number;
  running: boolean;
}

/** Messages from the server over /ws/events */
export type ServerMessage =
  | { type: 'launch-lock'; state: LaunchLockState }
  | { type: 'agent-events'; cursor: import('./agentEvents.ts').AgentCursor }
  | ({ type: 'snapshot' } & StateSnapshot)
  | { type: 'chat'; chat: ChatSummary }
  | { type: 'session'; session: SessionDTO }
  | { type: 'history-removed'; sessionIds: string[] }
  | { type: 'terminal'; terminal: TerminalDTO }
  | { type: 'indexing'; indexing: IndexingState }
  | { type: 'episode'; episode: EpisodeInfoDTO }
  | { type: 'memory' }
  | { type: 'settings'; settings: SettingsDTO }
  | { type: 'sleep'; sleep: SleepStateDTO }
  | { type: 'notify'; notification: AgentVanNotification }
  | { type: 'orchestration'; summary: OrchestrationRunSummary; run?: OrchestrationRun };

/** Messages from the client over /ws/events */
export type EventsClientMessage =
  /** Whether this panel can show desktop notifications (permission granted); the daemon notifies natively otherwise */
  { type: 'hello'; canNotify: boolean };

/** Messages from the client over /ws/term/:id */
export type TermClientMessage = { t: 'i'; d: string } | { t: 'r'; cols: number; rows: number };

export type PermissionMode = 'manual' | 'acceptEdits' | 'auto' | 'plan';

/**
 * How much a session loads at startup (docs/06-lean-profile.md).
 * - full: all of the user's MCP servers and tools
 * - lean: no MCP servers are loaded (except AgentVan memory)
 * - core: additionally, built-in tools are limited to file, shell and web search
 * - custom: items picked one by one in the launcher (docs/10-session-load-selection.md)
 */
export type LaunchProfile = 'full' | 'lean' | 'core' | 'custom';
export const LAUNCH_PROFILES: readonly LaunchProfile[] = ['full', 'lean', 'core', 'custom'];

// --- per-session load selection (docs/10-session-load-selection.md) ---

/**
 * Built-in tool groups selectable at session start. `ToolSearch` is never here
 * and is never turned off by any selection: without it MCP tools can't be deferred
 * and all of them load up front (measured: 191,274 tokens instead of 18,043).
 */
export const OPTIONAL_TOOL_GROUPS: ReadonlyArray<{ key: string; label: string; hint: string; tools: readonly string[] }> = [
  { key: 'artifact', label: 'Artifact', hint: 'The largest single tool (about 38,600 characters)', tools: ['Artifact'] },
  { key: 'workflow', label: 'Workflow', hint: 'Multi-agent workflows', tools: ['Workflow'] },
  { key: 'schedule', label: 'Scheduling', hint: '/loop and scheduled tasks', tools: ['ScheduleWakeup', 'CronCreate', 'CronDelete', 'CronList'] },
  { key: 'agents', label: 'Subagents', hint: 'Agent tool', tools: ['Agent'] },
  {
    key: 'misc',
    label: 'Other helpers',
    hint: 'SendFeedback, DesignSync, PublishPlugin, RemoteTrigger, ShareOnboardingGuide, PushNotification',
    tools: ['SendFeedback', 'DesignSync', 'PublishPlugin', 'RemoteTrigger', 'ShareOnboardingGuide', 'PushNotification'],
  },
];

/**
 * What a session loads. Profiles are presets of this; when a box is changed in the
 * launcher the profile becomes `custom` and the selection is sent as is.
 */
export interface LoadSelection {
  /** MCP servers, claude.ai connectors and plugin servers left on (by their Claude Code names). AgentVan memory is always on. */
  servers: string[];
  /** Optional built-in tools left on (names from OPTIONAL_TOOL_GROUPS) */
  tools: string[];
  /** Other non-core built-in tools: skills, worktree, task and agent messaging tools */
  otherTools: boolean;
  /** Claude in Chrome */
  chrome: boolean;
  /** Plugins turned off for this session */
  offPlugins: string[];
}

export type LaunchServerKind = 'connector' | 'local' | 'plugin';

export interface LaunchServerOption {
  name: string;
  kind: LaunchServerKind;
  status: 'connected' | 'needs-auth' | 'failed' | 'unknown';
  /** Why, if it is off in another setting; can't be turned on for this session */
  locked: string | null;
}

export interface LaunchOptionsDTO {
  cwd: string;
  servers: LaunchServerOption[];
  plugins: Array<{ id: string; locked: string | null }>;
  /** Why, if the server list couldn't be fetched */
  error: string | null;
}

const ALL_OPTIONAL_TOOLS = OPTIONAL_TOOL_GROUPS.flatMap((g) => g.tools);

/** The selection equivalent of a profile; fills the launcher's boxes. */
export function profileSelection(profile: Exclude<LaunchProfile, 'custom'>, options: LaunchOptionsDTO | null): LoadSelection {
  if (profile === 'full') {
    return {
      servers: (options?.servers ?? []).filter((s) => !s.locked).map((s) => s.name),
      tools: [...ALL_OPTIONAL_TOOLS],
      otherTools: true,
      chrome: true,
      offPlugins: [],
    };
  }
  // Lean keeps subagents, skills and the browser; core keeps only file, shell and web tools.
  if (profile === 'lean') return { servers: [], tools: ['Agent'], otherTools: true, chrome: true, offPlugins: [] };
  return { servers: [], tools: [], otherTools: false, chrome: false, offPlugins: [] };
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

export function sameSelection(a: LoadSelection, b: LoadSelection): boolean {
  return (
    sameSet(a.servers, b.servers) &&
    sameSet(a.tools, b.tools) &&
    sameSet(a.offPlugins, b.offPlugins) &&
    a.otherTools === b.otherTools &&
    a.chrome === b.chrome
  );
}

/** The profile the selection matches, otherwise `custom`. */
export function matchProfile(selection: LoadSelection, options: LaunchOptionsDTO | null): LaunchProfile {
  for (const p of ['full', 'lean', 'core'] as const) {
    if (sameSelection(selection, profileSelection(p, options))) return p;
  }
  return 'custom';
}

export type CodexDisplayMode = 'fullscreen' | 'inline';

export interface LaunchRequest {
  /** Working directory; required for agent sessions, defaults to home directory for plain shell terminals. */
  cwd?: string;
  agentKind?: AgentKind;
  model?: string;
  /** `claude --effort` value; Claude Code's default if omitted */
  effort?: string;
  permissionMode?: PermissionMode;
  /** Codex terminal rendering; fullscreen by default. */
  codexDisplayMode?: CodexDisplayMode;
  profile?: LaunchProfile;
  /** Only given with `profile: 'custom'` */
  load?: LoadSelection;
  prompt?: string;
  /** If given, this session is resumed instead of starting a new one */
  resumeSessionId?: string;
}

export interface LaunchResponse {
  terminal: TerminalDTO;
  sessionId: string | null;
}

export type TranscriptItem =
  | { kind: 'user'; id: string; at: string | null; text: string }
  | { kind: 'assistant'; id: string; at: string | null; text: string; model?: string }
  | { kind: 'tool'; id: string; at: string | null; name: string; summary: string; status?: string; files?: string[]; subagentId?: string }
  | { kind: 'marker'; id: string; at: string | null; label: string; phoneGrant?: string; responses?: { question: string; answer?: string; attachments?: ChatFileInfo[] }[] };

export interface TranscriptResponse {
  sessionId: string;
  items: TranscriptItem[];
  /** Whether there are more entries before or after the shown window */
  hasBefore: boolean;
  hasAfter: boolean;
}

// --- search ---

export interface SearchSnippet {
  itemId: string;
  kind: 'user' | 'assistant' | 'tool';
  at: string | null;
  text: string;
  /** Matching ranges in `text`: [start, end) */
  ranges: Array<[number, number]>;
  leading: boolean;
  trailing: boolean;
}

export interface SearchSessionHit {
  sessionId: string;
  hits: number;
  snippets: SearchSnippet[];
}

export interface SearchSummaryHit extends Omit<SearchSnippet, 'itemId' | 'kind'> {
  sessionId: string;
}

export interface SearchResponse {
  summaries: SearchSummaryHit[];
  summariesTruncated: boolean;
  query: string;
  /** No searchable term: all terms are shorter than three characters */
  tooShort: boolean;
  sessions: SearchSessionHit[];
  totalHits: number;
  /** Result limit reached; older matches may not be shown */
  truncated: boolean;
}

// --- built-in memory (read-only) ---

export interface MemoryImportRequest {
  projectDir: string;
  /** Null selects the source project's working directory, creating its card if needed. */
  scope: string | null;
  records: Array<{ id: string; revision: string }>;
}

export interface MemoryDTO {
  revision: string;
  importName: string;
  importType: MemoryType;
  id: string;
  projectDir: string;
  file: string;
  path: string;
  name: string;
  description: string;
  type: string;
  modifiedAt: string | null;
  originSessionId: string | null;
  body: string;
  /** [[name]] links in the body */
  links: string[];
}

export interface MemoryProjectDTO {
  /** The agent's project directory name */
  dir: string;
  /** Matching working directory; null if not found */
  path: string | null;
  /** Index file loaded into every session */
  index: { chars: number; lines: number; pointers: number } | null;
  memories: MemoryDTO[];
}

export interface MemoryResponse {
  projects: MemoryProjectDTO[];
  /** Upper limit the agent loads from the index file at session start */
  indexLimit: { lines: number; bytes: number };
}

// --- context weight and resume warning (docs/07-resume-warning.md) ---

/** Claude Code keeps the prompt cache for one hour; measured: valid at 55 minutes, expired at 99. */
export const CACHE_TTL_MINUTES = 60;
/** Above this size the context counts as "heavy": several times a new session's startup load. */
export const HEAVY_CONTEXT_TOKENS = 100_000;
/** Size at which the warning starts for a session whose cache has expired */
export const NOTABLE_CONTEXT_TOKENS = 50_000;
/** Size at which the compact suggestion starts while the cache is valid; every measured auto compaction was above 200,000. */
export const COMPACT_SUGGEST_TOKENS = 150_000;
/** After this much idle time a heavy session gets the "cache about to expire" suggestion. */
export const CACHE_CLOSING_MINUTES = 40;
/** A dismissed compact suggestion comes back once the context grows by this much. */
export const COMPACT_RESUGGEST_TOKENS = 50_000;

export interface ContextWeight {
  /** Context carried by the session (total input of the last model call) */
  tokens: number;
  idleMinutes: number;
  /** Cache expired: the next message rewrites the whole context */
  cacheExpired: boolean;
  /**
   * - warn: heavy and cache expired; resuming is expensive
   * - info: either heavy (re-read every turn) or medium-sized with an expired cache
   * - none: nothing worth saying
   */
  level: 'none' | 'info' | 'warn';
  /**
   * Compact suggestion; only while the cache is valid. A finished turn is checked separately.
   * - closing: heavy and cache about to expire; compacting is cheap now, expensive once expired
   * - now: big enough to be nearing auto compaction
   */
  compact: 'none' | 'now' | 'closing';
  /** Minutes until the cache expires; 0 if expired */
  cacheMinutesLeft: number;
}

export function contextWeight(
  session: Pick<SessionDTO, 'contextTokens' | 'lastActivityAt' | 'lastModelCallAt'>,
  now: number = Date.now(),
): ContextWeight {
  const tokens = session.contextTokens ?? 0;
  // The cache ages from the last model call. Closing or resuming a session
  // counts as activity but doesn't refresh the cache.
  const since = session.lastModelCallAt ?? session.lastActivityAt;
  const last = since ? Date.parse(since) : Number.NaN;
  const idleMinutes = Number.isFinite(last) ? Math.max(0, (now - last) / 60_000) : 0;
  const cacheExpired = idleMinutes >= CACHE_TTL_MINUTES;
  let level: ContextWeight['level'] = 'none';
  if (tokens >= HEAVY_CONTEXT_TOKENS) level = cacheExpired ? 'warn' : 'info';
  else if (cacheExpired && tokens >= NOTABLE_CONTEXT_TOKENS) level = 'info';
  let compact: ContextWeight['compact'] = 'none';
  if (!cacheExpired) {
    if (tokens >= HEAVY_CONTEXT_TOKENS && idleMinutes >= CACHE_CLOSING_MINUTES) compact = 'closing';
    else if (tokens >= COMPACT_SUGGEST_TOKENS) compact = 'now';
  }
  const cacheMinutesLeft = Math.max(0, Math.ceil(CACHE_TTL_MINUTES - idleMinutes));
  return { tokens, idleMinutes, cacheExpired, level, compact, cacheMinutesLeft };
}

/**
 * Whether a dismissed compact suggestion is still hidden. It comes back once the context
 * grows by `COMPACT_RESUGGEST_TOKENS`; if the context dropped below half (compaction) the dismissal is void.
 */
export function compactDismissalHolds(dismissedAtTokens: number | undefined, tokens: number): boolean {
  if (dismissedAtTokens === undefined) return false;
  return tokens >= dismissedAtTokens / 2 && tokens < dismissedAtTokens + COMPACT_RESUGGEST_TOKENS;
}

/**
 * Builds, from a session's summary, the first prompt for continuing the work in a new session.
 * The user can edit it before sending.
 */
export function continuationPrompt(content: EpisodeContent): string {
  const list = (title: string, items: string[]) => (items.length ? `${title}:\n${items.map((i) => `- ${i}`).join('\n')}` : null);
  return [
    "I'm continuing work from an earlier session. Its automatic summary is below; it may contain mistakes, so check the files when you need details.",
    `Topic: ${content.title}`,
    content.goal ? `Goal: ${content.goal}` : null,
    list('Done', content.done),
    list('Decisions', content.decisions),
    list('Open items', content.open),
    content.files.length ? `Relevant files: ${content.files.join(', ')}` : null,
    content.open.length
      ? 'First look at the open items and briefly tell me where we should pick up.'
      : "No open work was recorded; I'll tell you what I want to do.",
  ]
    .filter((part): part is string => part !== null)
    .join('\n\n');
}

// --- project settings (docs/09-settings-management.md) ---

/** A setting's state in this project and where it comes from */
export interface ConfigToggle {
  /** The value AgentVan writes to the project's local settings file: is it off */
  offHere: boolean;
  /** Already off in user or shared project settings; can't be turned on from here */
  offElsewhere: boolean;
}

export interface ProjectConfigDTO {
  cwd: string;
  /** The only file written: `<project>/.claude/settings.local.json` */
  localSettingsPath: string;
  exists: boolean;
  /** Copy of the state before the first change (in the AgentVan directory); null if nothing has been changed yet */
  backupPath: string | null;
  heavyTools: ConfigToggle & { names: string[] };
  connectors: ConfigToggle;
  servers: Array<ConfigToggle & { name: string; source: 'user' | 'project' }>;
  plugins: Array<ConfigToggle & { id: string }>;
  /** Instruction and memory files loaded into every session; read-only */
  instructions: Array<{ path: string; label: string; chars: number }>;
  warnings: string[];
}

export type ProjectConfigChange =
  | { kind: 'heavyTools'; off: boolean }
  | { kind: 'connectors'; off: boolean }
  | { kind: 'server'; name: string; off: boolean }
  | { kind: 'plugin'; id: string; off: boolean };

// --- context inspector (docs/08-context-inspector.md) ---

/** One item making up the context: a category or a single entry */
export interface LoadItem {
  key: string;
  label: string;
  chars: number;
  /** Estimated with the session's own token/character ratio; null if the ratio is unreliable */
  tokens: number | null;
  /** Largest sub-items within the category */
  detail?: Array<{ label: string; chars: number; tokens: number | null }>;
}

export interface ContextSection {
  /** Actual input tokens of the model call this section corresponds to */
  tokens: number | null;
  /** Total characters of the items */
  chars: number;
  items: LoadItem[];
}

export interface ContextCall {
  at: string | null;
  /** Total input: cache read + cache write + uncached */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** Cache was barely used: the whole context was rewritten */
  cold: boolean;
  /** Why the call was cold */
  coldReason?: 'idle' | 'compaction' | 'other';
}

export interface ContextReport {
  sessionId: string;
  model: string | null;
  /** Startup load: everything that went into the first model call */
  startup: ContextSection;
  /** What is in context now: since the last compaction */
  current: ContextSection;
  /** Whether the current window starts after a compaction */
  compacted: boolean;
  /** Largest single entries in the current window */
  largest: Array<{ label: string; kind: string; chars: number; tokens: number | null; at: string | null }>;
  /** Model calls in order; thinned out if very long */
  calls: ContextCall[];
  totalCalls: number;
  compactions: Array<{ at: string | null; preTokens: number | null; postTokens: number | null; trigger: string | null }>;
  cache: {
    coldCalls: number;
    /** Tokens rewritten in cold calls */
    coldTokens: number;
    coldAfterIdle: number;
    readTokens: number;
    writeTokens: number;
  };
  usage: Array<{ model: string; input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number | null }>;
  totalCostUsd: number | null;
  /** Observations drawn from the data; most important first */
  notes: string[];
}

// --- AgentVan memory store ---

export type MemoryStatus = 'active' | 'inbox' | 'rejected' | 'archive' | 'invalid';
export type MemoryType = 'user' | 'feedback' | 'project' | 'reference';
export const MEMORY_TYPES: readonly MemoryType[] = ['user', 'feedback', 'project', 'reference'];

export interface MemoryProposal {
  verified?: boolean;
  /** Revision of both proposal and current target during individual review. */
  quarantine?: string;
  action: 'create' | 'update' | 'archive';
  proposedBy: 'extractor' | 'agent' | 'user';
  proposedAt: string | null;
  /** Why this is worth remembering; for the person approving it */
  reason: string;
  evidence: Array<{ sessionId: string | null; quote: string }>;
}

export interface AgentVanMemoryDTO {
  /** Path relative to the store root, without extension: `projects/acme-app/inbox/rule-name` */
  id: string;
  /** `global` or a project name */
  scope: string;
  status: MemoryStatus;
  name: string;
  description: string;
  type: string;
  body: string;
  createdAt: string | null;
  modifiedAt: string | null;
  originAgent: string | null;
  originSessionId: string | null;
  source: string | null;
  /** Review date for project status entries (YYYY-MM-DD) */
  reviewAfter: string | null;
  reviewDue: boolean;
  proposal: MemoryProposal | null;
  links: string[];
  warnings: string[];
  path: string;
}

export interface AgentVanMemoryResponse {
  memories: AgentVanMemoryDTO[];
  scopes: Array<{ name: string; paths: string[] }>;
  root: string;
}

export interface MemoryFields {
  name: string;
  type: MemoryType;
  description: string;
  body: string;
}

export interface MemoryCreateRequest extends MemoryFields {
  scope: string;
}

export type MemoryAction = 'approve' | 'reject' | 'archive' | 'restore' | 'keep';

export interface MemoryActionRequest {
  id: string;
  action: MemoryAction;
  quarantine?: string;
  /** Fields changed while approving or editing */
  edits?: Partial<MemoryFields>;
}

/** Approves or rejects several pending proposals at once, as one commit. */
export interface MemoryBulkRequest {
  ids: string[];
  action: 'approve' | 'reject';
}

export interface MemoryBulkResult {
  done: AgentVanMemoryDTO[];
  failed: Array<{ id: string; error: string }>;
}

// --- text folding ---

const FOLD_MAP: Record<string, string> = {
  İ: 'i', I: 'i', ı: 'i', Ş: 's', ş: 's', Ğ: 'g', ğ: 'g', Ü: 'u', ü: 'u', Ö: 'o', ö: 'o', Ç: 'c', ç: 'c',
  Â: 'a', â: 'a', Î: 'i', î: 'i', Û: 'u', û: 'u',
};
const FOLD_CHARS = /[İIıŞşĞğÜüÖöÇçÂâÎîÛû]/g;

/**
 * Removes case and Turkish letter differences for search: "KISA", "kısa"
 * and "kisa" fold to the same text. Each character maps to a single character, so
 * a position in the folded text is the same position in the original.
 */
export function fold(text: string): string {
  return text.replace(FOLD_CHARS, (c) => FOLD_MAP[c] ?? c).toLowerCase();
}

/** Fold a memory title into a file name. An empty result needs a caller-specific fallback. */
export function memorySlug(text: string, max = 64): string {
  return fold(text)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
}

/** Splits the query into folded terms. */
export function searchTerms(query: string): string[] {
  return fold(query).split(/\s+/).filter(Boolean);
}

/** All positions of the folded terms in `text`, sorted and non-overlapping. */
export function matchRanges(text: string, terms: string[]): Array<[number, number]> {
  const folded = fold(text);
  const found: Array<[number, number]> = [];
  for (const term of terms) {
    if (!term) continue;
    let from = 0;
    for (;;) {
      const at = folded.indexOf(term, from);
      if (at === -1) break;
      found.push([at, at + term.length]);
      from = at + term.length;
    }
  }
  found.sort((x, y) => x[0] - y[0] || y[1] - x[1]);
  const merged: Array<[number, number]> = [];
  for (const range of found) {
    const last = merged.at(-1);
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  return merged;
}

export const ATTENTION_STATUSES: readonly SessionStatus[] = ['needs_permission', 'error'];

/** Whether the user needs to look at the session */
export function needsAttention(s: Pick<SessionDTO, 'status' | 'unread'>): boolean {
  return s.status === 'needs_permission' || s.status === 'error' || (s.status === 'waiting' && s.unread);
}

export function isLive(status: SessionStatus): boolean {
  return status !== 'ended';
}

/**
 * Whether a terminal tab belongs in the "Active tabs" filter: either its session is currently
 * running (`working` / `starting`), or it had activity within the last `windowMinutes` minutes.
 */
export function isActiveTab(
  session: Pick<SessionDTO, 'status' | 'lastActivityAt'> | null,
  windowMinutes: number,
  now: number = Date.now(),
  terminalCreatedAt?: string | null,
): boolean {
  if (session !== null && (session.status === 'working' || session.status === 'starting')) {
    return true;
  }
  if (windowMinutes <= 0) return false;
  const since = session?.lastActivityAt ?? terminalCreatedAt ?? null;
  if (!since) return false;
  const at = Date.parse(since);
  if (!Number.isFinite(at)) return false;
  return now - at <= windowMinutes * 60_000;
}

export const INTEGRATION_PROVIDERS = {
  gmail: 'Gmail',
  calendar: 'Google Calendar',
  slack: 'Slack',
} as const;

export type IntegrationProvider = keyof typeof INTEGRATION_PROVIDERS;

export interface IntegrationAccount {
  id: string;
  provider: IntegrationProvider;
  label: string;
  identity: string;
}

export interface IntegrationConnectRequest {
  provider: IntegrationProvider;
  label?: string;
  clientId: string;
  clientSecret?: string;
}

export interface IntegrationAuthorization {
  id: string;
  url: string;
}

export type IntegrationConnection =
  | { status: 'pending' }
  | { status: 'connected'; account: IntegrationAccount }
  | { status: 'failed'; error: string };

export interface AccountAssignment {
  /** Old provider-wide assignments are suggestions only. */
  taskId?: string;
  agent: string;
  accountId: string;
}
export * from './permissions.ts';

export const DEFAULT_ORCHESTRATION_PARALLEL = 2;
export const DEFAULT_MAX_TASK_DURATION_SEC = 600;
export const MIN_TASK_DURATION_SEC = 30;
export const MAX_TASK_DURATION_SEC = 3600;
export const DEFAULT_MAX_RETRIES = 2;
export const MAX_RETRIES_LIMIT = 5;
export const DEFAULT_MAX_PAID_USD = 2;

/** Headless orchestration is independent of interactive terminal sessions. */
export interface OrchestrationResource {
  kind: string;
  version?: string;
  installed: boolean;
  ready: boolean;
  quotaPool?: string;
  billing: 'subscription' | 'api' | 'unknown';
  /** Whether this CLI reports dollar spend on headless turns */
  costReported?: boolean;
  source: string;
  checkedAt: string;
  models: AgentModelChoice[];
  detail: string;
}

export interface RunOptions {
  checkProfile?: 'local' | 'isolated';
  cwd: string;
  goal: string;
  leader: string;
  model: string;
  allowed: string[];
  paid: boolean;
  parallel: number;
  includeLocal: boolean;
  accountAssignments?: AccountAssignment[];
  /** Per-turn wall-clock timeout in seconds */
  maxTaskDurationSec?: number;
  /** Maximum retries / repair cycles per task before pausing for user decision */
  maxRetries?: number;
  /** Maximum provider-reported paid spend in USD when `paid` is enabled (null = unlimited) */
  maxPaidUsd?: number | null;
  /** Optional token ceiling across turns in the run (null = unlimited) */
  maxTokens?: number | null;
}

export interface WorkItem {
  id: string;
  agent: string;
  model: string;
  effort: string;
  brief: string;
  reason: string;
  owns: string[];
  dependsOn: string[];
  acceptance: string;
}

export interface WorkPlan {
  tasks: WorkItem[];
  checks: string[][];
}

export interface AgentStepLog {
  at: string;
  text: string;
}

export interface AgentActivity {
  attemptId?: string;
  /** Dependencies whose results were included in this attempt's prompt. */
  receivedFrom?: string[];
  role: 'leader' | 'worker';
  taskId: string;
  agent: string;
  model: string;
  effort: string;
  status: 'queued' | 'blocked' | 'running' | 'prepared' | 'done' | 'failed';
  startedAt: string | null;
  updatedAt: string | null;
  /** Accumulated duration across finished turns for this task/role; add (now - startedAt) while running */
  elapsedMs: number;
  currentStep: string;
  lastOutput: string;
  recentSteps: AgentStepLog[];
  attempts: number;
  reworks: number;
  awaitingDecision: string | null;
}

export type DirectiveMode = 'interrupt' | 'next';

export interface AgentDirective {
  id: string;
  /** `'leader'` or a `WorkItem['id']` */
  target: string;
  text: string;
  mode: DirectiveMode;
  createdAt: string;
  appliedAt: string | null;
}

export interface RepairItem {
  taskId: string;
  reason: string;
  brief: string;
}

export interface RepairProposal {
  failedCheck: string[];
  output: string;
  analysis: string;
  outOfScope: boolean;
  items: RepairItem[];
}

export type PendingDecisionKind =
  | 'approve_plan'
  | 'approve_repair'
  | 'approve_delivery'
  | 'resolve_quota'
  | 'resolve_limit'
  | 'resolve_scope'
  | 'resolve_error';

export interface PendingDecision {
  kind: PendingDecisionKind;
  title: string;
  detail: string;
  taskId?: string;
}

export interface RunUsage {
  model?: string;
  effort?: string;
  phase?: 'planning' | 'worker' | 'triage' | 'reroute' | 'repair';
  failed?: boolean;
  quotaFailure?: boolean;
  steered?: boolean;
  agent: string;
  task: string;
  durationMs: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedTokens?: number | null;
  tokens: number | null;
  reportedUsd: number | null;
  billing?: OrchestrationResource['billing'];
}

export type OrchestrationPhase =
  | 'planning'
  | 'plan'
  | 'running'
  | 'verifying'
  | 'triaging'
  | 'repair'
  | 'review'
  | 'applying'
  | 'done'
  | 'paused'
  | 'cancelled';

export interface LoopWarning {
  id: string;
  kind: 'check' | 'tool';
  label: string;
  samples: { at: number; commit?: string }[];
}

export interface RouteTask {
  id: string;
  role: AgentActivity['role'];
  provider: string;
  model: string;
  status: AgentActivity['status'];
  dependsOn: string[];
  receivedFrom: string[];
  waiting: string | null;
  step: string;
  history: AgentStepLog[];
  elapsedMs: number | null;
  startedAt: string | null;
  attempts: number;
  tokens: number | null;
  usd: number | null;
}

export interface RouteRun {
  id: string;
  tasks: RouteTask[];
  checks: ('passed' | 'failed' | 'unknown')[];
}

export interface OrchestrationRunSummary {
  loopWarning?: LoopWarning;
  dailyUsage?: DailyUsage;
  waitingSince?: number | null;
  workspaces?: string[];
  id: string;
  cwd: string;
  goal: string;
  phase: OrchestrationPhase;
  leader: string;
  createdAt: string;
  updatedAt: string;
  pendingDecision: PendingDecision | null;
}

export interface OrchestrationRun extends RunOptions {
  dailyUsage?: DailyUsage;
  id: string;
  phase: OrchestrationPhase;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
  totalDurationMs?: number | null;
  revision: number;
  branch: string;
  base: string;
  tip: string;
  head: string;
  plan: WorkPlan | null;
  work: Record<string, { status: 'running' | 'prepared' | 'done'; commit?: string; attemptId?: string; summary?: string; workspace: string }>;
  verification?: { tip: string; results: ('passed' | 'failed' | 'unknown')[] };
  activities?: Record<string, AgentActivity>;
  directives?: AgentDirective[];
  repairProposal?: RepairProposal | null;
  pendingDecision?: PendingDecision | null;
  usage: RunUsage[];
  exhausted: string[];
  deliveryPending: boolean;
  waitingMs: number;
  waitingSince: number | null;
  reviews: number;
  failedChecks: number;
  reworks?: number;
  evidence: string[];
  diff: string;
  note: string;
  error: string;
}

// --- Agent-assisted inbox review ---
export const REVIEW_AGENTS = { codex: 'OpenAI · Codex', 'claude-code': 'Anthropic · Claude Code' } as const;
export interface ReviewRequest {
  ids: string[];
  kind: keyof typeof REVIEW_AGENTS;
  model: string;
  effort: string;
  paid: boolean;
  mode: 'preview' | 'apply';
  roots: Record<string, string>;
}

export interface ReviewResult {
  id: string;
  description: string;
  body: string;
  state: 'waiting' | 'ready' | 'applied' | 'undone' | 'failed' | 'stale' | 'manual';
  decision?: 'approve' | 'edit' | 'dismiss' | 'ask';
  edits?: Pick<MemoryFields, 'description' | 'body'>;
  reason?: string;
  evidence?: string[];
  note?: string;
}

export interface MemoryReview {
  id: string;
  started: string;
  options: Omit<ReviewRequest, 'ids'>;
  status: 'running' | 'stopped' | 'completed' | 'failed';
  items: ReviewResult[];
  error?: string;
  warning?: string;
  tokens: number | null;
  cost: number | null;
}
export type ReviewAction = { action: 'stop' } | { action: 'apply' | 'undo'; ids: string[] };
export type ReviewSummary = Pick<MemoryReview, 'id' | 'started' | 'status'>;

/** The phone receives a limited view of open panel sessions. */
export interface PhoneSession {
  watchId?: string;
  messageVersion?: number;
  reviewId?: string;
  id: string;
  terminalId: string;
  agent: AgentKind;
  project: string;
  title: string;
  status: SessionStatus;
  question?: string;
  updated: string;
  action?: { kind: 'message' | 'stop'; token: string };
}

export const PHONE_PAGE_SIZE = 12;

export interface PhoneMessage {
  id: number;
  kind: 'user' | 'assistant';
  text: string;
  truncated: boolean;
}

export interface PhoneStats {
  count: number;
  added: number;
  removed: number;
  untracked: number;
  names: string[];
}

export interface PhoneQuestion {
  question: string;
  multiSelect: boolean;
  options: { label: string; description?: string }[];
}

export interface PhoneApproval {
  id: string;
  sessionId: string;
  tool: string;
  cwd: string;
  input: string;
  preTool?: boolean;
  questions?: PhoneQuestion[];
  expires: number;
}

export interface PhoneDiff {
  files: { name: string; added: number; removed: number; lines: string[] }[];
  truncated: boolean;
}

export interface PhoneChanges {
  diff: PhoneDiff;
  untracked: number;
}

export interface PhoneRunSummary {
  id: string;
  goal: string;
  phase: OrchestrationPhase;
  updatedAt: string;
  decision?: string;
}

export interface PhoneRun extends PhoneRunSummary {
  branch: string;
  leader: string;
  tasks: { id: string; agent: string; brief: string; status: AgentActivity['status'] }[];
  checks: { command: string; status: 'passed' | 'failed' | 'pending' }[];
  diff?: PhoneDiff;
  truncated: boolean;
}

export interface UsageWindow {
  minutes: number;
  used: number;
  resetsAt: number;
  /** Set when the window covers one model only (e.g. Claude's weekly `Fable` limit). Absent for account-wide windows. */
  label?: string;
}

export interface AntigravityUsageLimit {
  group: string;
  minutes: number;
  remainingPct: number;
  resetsAt?: number;
}

export interface AntigravityUsageReport {
  limits: AntigravityUsageLimit[];
  partial?: boolean;
}

export interface ProviderUsage {
  agent: 'claude-code' | 'codex';
  reportedAt: number;
  windows: UsageWindow[];
}

/** Whole percentages only. Missing readings are unavailable, not zero. */
export interface HostResources {
  cpu?: number;
  ram?: number;
  disk?: number;
}

export interface HostBattery {
  percent: number;
  state: 'charging' | 'discharging' | 'full' | 'idle' | 'unknown';
}

export interface PhoneChatOptions {
  machineHandoff?: boolean;
  projects: { id: string; name: string; gitHandoff?: boolean }[];
  agents: { agent: ChatAgent; models: { value: string; label: string }[] }[];
  ticket: string;
}

export interface PhoneChat extends Pick<ChatSummary, 'id' | 'agent' | 'model' | 'title' | 'status' | 'updatedAt' | 'turnId'> {
  archived?: boolean;
  following?: boolean;
  project: string;
  grant: string;
  action?: 'send' | 'send-safe' | 'stop' | 'decide';
  restriction?: 'tools' | 'permissions';
  canQueue?: boolean;
  canSteer?: boolean;
  queuedCount?: number;
  question?: boolean;
}

export interface PhoneChatPage {
  messages: {
    kind: 'user' | 'assistant';
    text: string;
    truncated: boolean;
    turnStart?: boolean;
    turnKey?: string;
    itemId?: string;
    images?: import('./replyImages.ts').ReplyImageRef[];
    activity?: string[];
  }[];
  before?: number;
  turnId: string;
  pending?: PhoneChatRequest;
}

export type ActivityEventType =
  | 'task_started'
  | 'task_completed'
  | 'task_failed'
  | 'task_stopped'
  | 'approval_requested'
  | 'approval_approved'
  | 'approval_denied'
  | 'question_received'
  | 'question_answered';

export type ActivitySource = 'chat' | 'session';
export type ActivityFilter = 'all' | 'attention' | 'completed' | 'failed' | 'following';

export interface ActivityEventDTO {
  id: string;
  seq: number;
  source: ActivitySource;
  type: ActivityEventType;
  agent: AgentKind;
  project: string;
  targetId: string;
  terminalId?: string;
  title: string;
  requestId?: string;
  tool?: string;
  durationMs?: number;
  resolved?: boolean;
  pending?: boolean;
  following?: boolean;
  unread: boolean;
  createdAt: string;
}

export interface ActivityAwaySummary {
  since: string;
  unreadCount: number;
  completed: number;
  failed: number;
  stopped: number;
  needsAttention: number;
}

export interface ActivityFeedResponse {
  events: ActivityEventDTO[];
  resolvedIds?: string[];
  away: ActivityAwaySummary;
  latestSeq: number;
  rev: number;
  nextCursor?: number;
  hasMore: boolean;
  now: number;
}

export interface ActivityReadResponse {
  ok: true;
  away: ActivityAwaySummary;
  latestSeq: number;
  rev: number;
  now: number;
}

export function mobileSnapshot(chats: PhoneChat[], updated: number) {
  const active = chats.filter(c => !c.archived);
  return {
    updated,
    working: active.filter(c => c.status === 'working').length,
    // An approval may require the desktop. Counting it grants no decision rights.
    waiting: active.filter(c => c.status === 'approval').length,
    rows: active.map(c => ({
      id: c.id, title: c.title || c.project,
      status: c.action === 'decide' ? 'Needs you' : c.status === 'approval' ? 'On desktop' : c.status,
    })),
  };
}

export interface PhoneState {
  machineId?: string;
  chats: PhoneChat[];
  sharedChatFolders?: number;
  iosAlerts?: boolean;
  iosActivity?: boolean;
  draftKeys?: Record<string, string>;
  canCreateChat?: boolean;
  battery?: HostBattery;
  resources?: HostResources;
  usage: ProviderUsage[];
  reviews: { id: string; name: string }[];
  sessions: PhoneSession[];
  approvals: PhoneApproval[];
  canContinue: boolean;
  publicKey: string;
  subscribed: boolean;
  activityUnread?: number;
  activityAttention?: number;
  activityRev?: number;
  now: number;
}

export interface PhoneTaskOptions {
  projects: { id: string; name: string }[];
  agents: LaunchAgent[];
  ticket: string;
}

export interface MobileSettings {
  origin: string | null;
  port: number;
  running: boolean;
  routing: boolean;
  googleReviews: boolean;
  devices: {
    id: string;
    name: string;
    paired: number;
    subscribed: boolean;
    canContinue: boolean;
    chatProjects: { id: string; path: string; create?: boolean; gitHandoff?: boolean; unavailable?: boolean }[];
    projects: { id: string; path: string }[];
    reviews: { id: string; path: string }[];
  }[];
  pending: number;
}

export interface PairingCode { code: string; expires: number }

// --- smart agent handoff ---

export type HandoffTriggerKind = 'usage_limit' | 'credits_depleted';

export interface SessionErrorDTO {
  kind: HandoffTriggerKind | 'other';
  message: string;
  at: string;
}

export type HandoffSummarySource = 'local' | 'cached' | 'stale' | 'ai';

export interface HandoffFileAttribution {
  /** Files the provider reported editing after approval in this chat/session. */
  agentEdited: string[];
  /** Files reported by a fresh summary. */
  summaryReported: string[];
  /** Working-tree paths from git status not attributed to this agent (may include preexisting/unrelated edits). */
  workingTree: string[];
}

export interface HandoffSectionStatus {
  summary: boolean;
  files: boolean;
  completed: boolean;
  remaining: boolean;
  decisions: boolean;
  latestRequest?: boolean;
  excerpts?: boolean;
  proposals?: boolean;
  verification?: boolean;
  workingTree?: boolean;
}

export interface HandoffStructuredContent {
  title: string;
  goal: string;
  modifiedFiles: string[];
  completedSteps: string[];
  remainingWork: string[];
  decisions: string[];
  latestRequest?: string;
  constraints?: string[];
  findings?: string[];
  proposals?: string[];
  verification?: string[];
  fileAttribution?: HandoffFileAttribution;
}

export interface HandoffPackage {
  sourceKind: 'chat' | 'session';
  sourceId: string;
  sourceAgent: LaunchAgent;
  turnId?: string;
  cwd: string;
  aiSummarized: boolean;
  summaryProvider?: string;
  summarySource?: HandoffSummarySource;
  destination?: import('./handoffPolicy.ts').HandoffDestination;
  mode?: import('./handoffPolicy.ts').HandoffMode;
  coverage?: import('./handoffPolicy.ts').HandoffCoverage;
  chained?: boolean;
  summaryPartial?: boolean;
  structured: HandoffStructuredContent;
  sections: HandoffSectionStatus;
  prompt: string;
}

const CREDITS_DEPLETED_RE =
  /\bout of credits\b|\bworkspace is out of credits\b|\bcredit balance\b|\bcredits? (?:depleted|exhausted)\b|\binsufficient[ _-]?(?:credits|quota|balance)\b|\bout of extra usage\b/i;

const USAGE_LIMIT_RE =
  /\busage limit\b|\bhit your limit\b|\b5[- ]hour limit\b|\bweekly limit\b|\bsession limit reached\b|\bplan limit\b|\bquota(?: or plan)? limit\b|\bquota exceeded\b|\bsubscription_required\b|\busageLimitExceeded\b|\bover[_ ]?limit\b/i;

/**
 * Classifies an agent error message into a proactive handoff trigger (`usage_limit` or `credits_depleted`).
 * Deliberately excludes context-window limits and transient burst rate limits.
 */
export function classifyLimitError(message: string | null | undefined): HandoffTriggerKind | undefined {
  if (!message) return undefined;
  if (CREDITS_DEPLETED_RE.test(message)) return 'credits_depleted';
  if (USAGE_LIMIT_RE.test(message)) return 'usage_limit';
  return undefined;
}

export * from './replyImages.ts';
