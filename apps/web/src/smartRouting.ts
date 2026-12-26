import {
  fold,
  type AgentModelChoice,
  type ChatAgent,
  type ChatPermission,
  type ChatToolProfile,
  type UsageWindow,
} from '@agentvan/shared';
import { defaultModelChoice, findModelChoice } from './chatModels.ts';

export const ROUTABLE_CHAT_AGENTS: readonly ChatAgent[] = ['claude-code', 'codex', 'antigravity'];
export const USAGE_FRESHNESS_MS = 60_000;
export const NEAR_LIMIT_THRESHOLD = 90;
export const EXHAUSTED_THRESHOLD = 100;

const MAX_WINDOW_MINUTES = 31 * 1440;
const VALID_CHAT_AGENTS = new Set<string>(ROUTABLE_CHAT_AGENTS);
const VALID_TOOL_PROFILES = new Set<string>(['files', 'core', 'lean', 'full']);
const SUPPORTED_PERMISSIONS: Readonly<Record<ChatAgent, ReadonlySet<ChatPermission>>> = {
  'claude-code': new Set<ChatPermission>(['deny-edits', 'plan', 'ask', 'accept-edits', 'auto']),
  codex: new Set<ChatPermission>(['deny-edits', 'ask', 'supervised', 'accept-edits', 'auto', 'full']),
  antigravity: new Set<ChatPermission>(['deny-edits', 'ask', 'supervised', 'accept-edits', 'auto', 'full']),
  gemini: new Set<ChatPermission>(['deny-edits']),
};

export type ChatTaskClass = 'investigation' | 'implementation' | 'small-edit' | 'unclear';
export type DefiniteChatTaskClass = Exclude<ChatTaskClass, 'unclear'>;

export const TASK_EFFORT_PREFERENCE: Readonly<Record<DefiniteChatTaskClass, string>> = {
  investigation: 'high',
  implementation: 'medium',
  'small-edit': 'low',
};

export interface TaskClassification {
  task: ChatTaskClass;
  preferredEffort: string | null;
  matchedSignals: string[];
  conflicting: boolean;
}

export type UsageObservationStatus = 'ok' | 'unsupported' | 'failed' | 'timed-out';

export interface UsageObservation {
  status: UsageObservationStatus;
  /** Local receipt timestamp in epoch milliseconds. */
  receivedAt?: number;
  windows?: readonly UsageWindow[];
}

export type UsageAvailability = 'available' | 'near-limit' | 'exhausted' | 'unknown';
export type UnknownUsageReason =
  | 'missing'
  | 'unsupported'
  | 'empty'
  | 'stale'
  | 'timed-out'
  | 'failed'
  | 'expired'
  | 'invalid';

export interface LimitingUsageWindow {
  minutes: number;
  used: number;
  remaining: number;
  resetsAt: number;
}

export interface AgentUsageEvaluation {
  status: UsageAvailability;
  unknownReason?: UnknownUsageReason;
  limitingWindow: LimitingUsageWindow | null;
  exhaustedWindows: LimitingUsageWindow[];
  /** When exhausted, the timestamp at which every exhausted active window has reset. */
  retryAt: number | null;
  receivedAt?: number;
  /** Earliest freshness or active-window reset deadline for this agent's reading. */
  expiresAt: number | null;
}

export interface CurrentChatSelection {
  agent: ChatAgent;
  model: string;
  effort?: string;
  fast?: boolean;
}

export interface ChatRoutingSettings {
  permission: ChatPermission;
  toolProfile: ChatToolProfile;
  /**
   * Optional effective permission a target agent would run with if selected
   * (for example, when a project default would take effect).
   */
  targetPermissions?: Partial<Record<ChatAgent, ChatPermission>>;
  /**
   * Optional effective tool profile a target agent would run with if selected.
   */
  targetToolProfiles?: Partial<Record<ChatAgent, ChatToolProfile>>;
}

export type RouteExclusionCode = 'incompatible_permission' | 'incompatible_tools' | 'quota_exhausted';

export interface RouteExclusion {
  agent: ChatAgent;
  reason: RouteExclusionCode;
  isCurrentAgent: boolean;
  limitingWindow: LimitingUsageWindow | null;
  exhaustedWindows: LimitingUsageWindow[];
  retryAt: number | null;
}

export type RouteReasonCode =
  | 'quota_available'
  | 'quota_near_limit'
  | 'usage_unknown'
  | 'all_usage_unknown'
  | 'effort_matched'
  | 'effort_default_fallback'
  | 'effort_preserved'
  | 'effort_unspecified'
  | 'current_pair'
  | 'current_agent'
  | 'catalog_default'
  | 'cli_default'
  | 'more_headroom'
  | 'current_agent_exhausted'
  | 'current_agent_near_limit'
  | 'current_agent_incompatible';

export interface RankedChatRoute {
  agent: ChatAgent;
  model: string;
  label: string | null;
  resolvedModel?: string;
  effort: string;
  supportedEfforts: readonly string[];
  fast: boolean;
  isCurrentPair: boolean;
  isCurrentAgent: boolean;
  isCatalogDefault: boolean;
  isCliDefault: boolean;
  isLegacy: boolean;
  offersRequestedEffort: boolean;
  usage: {
    status: Exclude<UsageAvailability, 'exhausted'>;
    unknownReason?: UnknownUsageReason;
    limitingWindow: LimitingUsageWindow | null;
    receivedAt?: number;
  };
  reasons: RouteReasonCode[];
}

export interface RankChatRoutesInput {
  task: ChatTaskClass;
  availableAgents: readonly string[];
  catalogs: Partial<Record<ChatAgent, readonly AgentModelChoice[]>>;
  usage?: Partial<Record<ChatAgent, UsageObservation>>;
  current: CurrentChatSelection;
  settings: ChatRoutingSettings;
  /** Optional override for the task-to-effort heuristic. */
  effortPolicy?: Partial<Record<DefiniteChatTaskClass, string>>;
}

export interface RankChatRoutesResult {
  task: ChatTaskClass;
  preferredEffort: string | null;
  winner: RankedChatRoute | null;
  alternative: RankedChatRoute | null;
  routes: RankedChatRoute[];
  exclusions: RouteExclusion[];
  keepsCurrentSelection: boolean;
  allUsageUnknown: boolean;
  earliestRetryAt: number | null;
  expiresAt: number | null;
}

interface TaskSignalRule {
  id: string;
  task: DefiniteChatTaskClass;
  pattern: RegExp;
}

// Specific phrases are evaluated before isolated words so multi-word intent wins
// (e.g. "complex refactor" over "refactor", "fix typo in architecture doc" over "architecture").
const TASK_PHRASE_RULES: readonly TaskSignalRule[] = [
  // Investigation or design (EN)
  { id: 'en:root-cause', task: 'investigation', pattern: /\broot cause\w*\b/ },
  { id: 'en:intermittent-failure', task: 'investigation', pattern: /\bintermittent (?:\w+ )?fail\w*\b/ },
  { id: 'en:flaky-test', task: 'investigation', pattern: /\bflaky tests?\b/ },
  { id: 'en:test-failure', task: 'investigation', pattern: /\b(?:test failures?|failing tests?)\b/ },
  { id: 'en:race-condition', task: 'investigation', pattern: /\brace conditions?\b/ },
  { id: 'en:memory-leak', task: 'investigation', pattern: /\bmemory leaks?\b/ },
  { id: 'en:stack-trace', task: 'investigation', pattern: /\bstack traces?\b/ },
  { id: 'en:infinite-loop', task: 'investigation', pattern: /\binfinite loops?\b/ },
  { id: 'en:performance-bottleneck', task: 'investigation', pattern: /\bperformance bottlenecks?\b/ },
  { id: 'en:complex-refactor', task: 'investigation', pattern: /\b(?:complex|major|large|architectural) refactor\w*\b/ },
  { id: 'en:system-design', task: 'investigation', pattern: /\b(?:system|architecture|architectural|api|schema|technical) design\w*\b/ },
  { id: 'en:design-doc', task: 'investigation', pattern: /\bdesign docs?\b/ },
  { id: 'en:migration-plan', task: 'investigation', pattern: /\bmigration plans?\b/ },
  // Investigation or design (TR)
  { id: 'tr:kok-neden', task: 'investigation', pattern: /\bkok neden\w*\b/ },
  { id: 'tr:hata-ayiklama', task: 'investigation', pattern: /\bhata ayikla\w*\b/ },
  { id: 'tr:hata-analizi', task: 'investigation', pattern: /\bhata analiz\w*\b/ },
  { id: 'tr:karmasik-refactor', task: 'investigation', pattern: /\b(?:karmasik|kapsamli|buyuk) refactor\w*\b/ },
  { id: 'tr:mimari-tasarim', task: 'investigation', pattern: /\b(?:mimari|sistem|teknik) tasarim\w*\b/ },
  { id: 'tr:bellek-sizintisi', task: 'investigation', pattern: /\bbellek sizinti\w*\b/ },
  { id: 'tr:performans-darbogazi', task: 'investigation', pattern: /\bperformans darbogaz\w*\b/ },
  { id: 'tr:yaris-kosulu', task: 'investigation', pattern: /\byaris kosul\w*\b/ },
  { id: 'tr:neden-bozuluyor', task: 'investigation', pattern: /\bneden (?:fail\w*|basarisiz\w*|cok\w*|patl\w*|bozul\w*|hata ver\w*)\b/ },

  // Implementation or review (EN)
  { id: 'en:add-tests', task: 'implementation', pattern: /\b(?:add|write) (?:a |some |new |unit |integration |e2e )?tests?\b/ },
  { id: 'en:unit-tests', task: 'implementation', pattern: /\b(?:unit|integration|e2e) tests?\b/ },
  { id: 'en:review-diff', task: 'implementation', pattern: /\breview (?:a |this |the |my )?(?:diff|pr|pull request|patch|changes|code|commit)\b/ },
  { id: 'en:code-review', task: 'implementation', pattern: /\b(?:code|pr|diff|pull request) reviews?\b/ },
  { id: 'en:add-feature', task: 'implementation', pattern: /\b(?:add|build) (?:a |the |new )?feature\w*\b/ },
  { id: 'en:add-support', task: 'implementation', pattern: /\badd support for\b/ },
  { id: 'en:create-endpoint', task: 'implementation', pattern: /\b(?:create|add|build) (?:an? |the )?(?:endpoint|component|hook|handler)\b/ },
  // Implementation or review (TR)
  { id: 'tr:test-ekle', task: 'implementation', pattern: /\b(?:birim |entegrasyon )?test\w* (?:ekle\w*|yaz\w*)\b/ },
  { id: 'tr:kod-inceleme', task: 'implementation', pattern: /\b(?:kod\w*|diff(?: (?:i|ini))?|pr(?: (?:i|yi|ini))?|degisiklik\w*) incele\w*\b/ },
  { id: 'tr:ozellik-ekle', task: 'implementation', pattern: /\bozellik (?:ekle\w*|gelistir\w*)\b/ },
  { id: 'tr:kod-yaz', task: 'implementation', pattern: /\bkod yaz\w*\b/ },
  { id: 'tr:destek-ekle', task: 'implementation', pattern: /\bdestek ekle\w*\b/ },
  { id: 'tr:endpoint-ekle', task: 'implementation', pattern: /\bendpoint (?:ekle\w*|olustur\w*)\b/ },

  // Small edit (EN)
  { id: 'en:fix-typo', task: 'small-edit', pattern: /\bfix (?:a |the |this |some )?typos?\b/ },
  { id: 'en:short-summary', task: 'small-edit', pattern: /\b(?:short|brief|quick|one line) summary\b/ },
  { id: 'en:summarize-briefly', task: 'small-edit', pattern: /\bsummarize briefly\b/ },
  { id: 'en:fix-formatting', task: 'small-edit', pattern: /\b(?:fix (?:the )?formatting|format (?:this |the )?(?:file|code|json|markdown|table|doc\w*))\b/ },
  { id: 'en:fix-spelling', task: 'small-edit', pattern: /\bfix (?:the )?(?:spelling|grammar|whitespace|indentation|lint)\b/ },
  { id: 'en:rename-symbol', task: 'small-edit', pattern: /\brename (?:this |the )?(?:variable|symbol|file|field|prop|function|method)\b/ },
  { id: 'en:small-edit', task: 'small-edit', pattern: /\b(?:small|minor|quick) (?:edit|change|tweak)s?\b/ },
  { id: 'en:add-comment', task: 'small-edit', pattern: /\badd (?:a )?(?:comment|docstring|jsdoc)\b/ },
  // Small edit (TR)
  { id: 'tr:yazim-hatasi', task: 'small-edit', pattern: /\b(?:yazim|imla) hata\w*\b/ },
  { id: 'tr:kisa-ozet', task: 'small-edit', pattern: /\bkisa (?:bir )?ozet\w*\b/ },
  { id: 'tr:ozet-cikar', task: 'small-edit', pattern: /\bozet cikar\w*\b/ },
  { id: 'tr:basit-duzenleme', task: 'small-edit', pattern: /\b(?:basit|kucuk|ufak) (?:bir )?(?:duzenleme\w*|duzeltme\w*|degisiklik\w*)\b/ },
  { id: 'tr:isim-degistir', task: 'small-edit', pattern: /\b(?:ad(?:i|ini)|isim|ismini) degistir\w*\b/ },
  { id: 'tr:yorum-ekle', task: 'small-edit', pattern: /\byorum ekle\w*\b/ },
];

const TASK_WORD_RULES: readonly TaskSignalRule[] = [
  // Investigation or design
  { id: 'en:debug', task: 'investigation', pattern: /\bdebug(?:ging|ged|ger|s)?\b/ },
  { id: 'en:architecture', task: 'investigation', pattern: /\barchitectur(?:e|al)\b/ },
  { id: 'en:investigate', task: 'investigation', pattern: /\binvestigat(?:e|ing|ed|ion)\b/ },
  { id: 'en:diagnose', task: 'investigation', pattern: /\bdiagnos(?:e|ing|ed|is|tic)\b/ },
  { id: 'en:troubleshoot', task: 'investigation', pattern: /\btroubleshoot(?:ing|ed)?\b/ },
  { id: 'en:deadlock', task: 'investigation', pattern: /\bdeadlocks?\b/ },
  { id: 'tr:mimari', task: 'investigation', pattern: /\bmimari\w*\b/ },

  // Implementation or review
  { id: 'en:implement', task: 'implementation', pattern: /\bimplement(?:ing|ed|ation|s)?\b/ },
  { id: 'en:refactor', task: 'implementation', pattern: /\brefactor(?:ing|ed|s)?\b/ },
  { id: 'en:review', task: 'implementation', pattern: /\breview(?:ing|ed|s)?\b/ },
  { id: 'tr:kodla', task: 'implementation', pattern: /\bkodla\w*\b/ },
  { id: 'tr:gelistir', task: 'implementation', pattern: /\bgelistir\w*\b/ },
  { id: 'tr:uygula', task: 'implementation', pattern: /\buygula\w*\b/ },

  // Small edit
  { id: 'en:typo', task: 'small-edit', pattern: /\btypos?\b/ },
  {
    id: 'en:formatting',
    task: 'small-edit',
    pattern: /(?<!\b(?:date|time|number|currency|string|text|price|money|phone) )\b(?:formatting|reformat(?:ting|ted)?)\b/,
  },
  { id: 'en:spelling', task: 'small-edit', pattern: /\bspelling\b/ },
  { id: 'en:whitespace', task: 'small-edit', pattern: /\b(?:whitespace|indentation)\b/ },
  { id: 'en:tldr', task: 'small-edit', pattern: /\btldr\b/ },
  { id: 'tr:bicimlendir', task: 'small-edit', pattern: /\bbicimlendir\w*\b/ },
  { id: 'tr:formatla', task: 'small-edit', pattern: /\bformatla\w*\b/ },
  { id: 'tr:ozetle', task: 'small-edit', pattern: /\bozetle\w*\b/ },
];

function normalizePrompt(text: string): string {
  return fold(text).replace(/[^a-z0-9]+/g, ' ').trim();
}

export function preferredEffortForTask(
  task: ChatTaskClass,
  effortPolicy?: Partial<Record<DefiniteChatTaskClass, string>>,
): string | null {
  if (task === 'unclear') return null;
  const configured = effortPolicy?.[task];
  if (typeof configured === 'string') {
    const trimmed = configured.trim();
    return trimmed || null;
  }
  return TASK_EFFORT_PREFERENCE[task];
}

function matchSignalTier(
  normalized: string,
  rules: readonly TaskSignalRule[],
): { classes: Set<DefiniteChatTaskClass>; signals: string[] } {
  const classes = new Set<DefiniteChatTaskClass>();
  const signals: string[] = [];
  for (const rule of rules) {
    if (rule.pattern.test(normalized)) {
      classes.add(rule.task);
      signals.push(rule.id);
    }
  }
  return { classes, signals };
}

/**
 * Classifies a chat draft into a task class using English and Turkish phrase/word signals.
 * Specific phrases take precedence over isolated words; conflicting signals fall back to `unclear`.
 */
export function classifyChatTask(
  text: string,
  effortPolicy?: Partial<Record<DefiniteChatTaskClass, string>>,
): TaskClassification {
  const normalized = normalizePrompt(text);
  if (!normalized) {
    return { task: 'unclear', preferredEffort: null, matchedSignals: [], conflicting: false };
  }

  const phrases = matchSignalTier(normalized, TASK_PHRASE_RULES);
  if (phrases.classes.size === 1) {
    const [task] = phrases.classes;
    return {
      task: task!,
      preferredEffort: preferredEffortForTask(task!, effortPolicy),
      matchedSignals: phrases.signals,
      conflicting: false,
    };
  }
  if (phrases.classes.size > 1) {
    return {
      task: 'unclear',
      preferredEffort: null,
      matchedSignals: phrases.signals,
      conflicting: true,
    };
  }

  const words = matchSignalTier(normalized, TASK_WORD_RULES);
  if (words.classes.size === 1) {
    const [task] = words.classes;
    return {
      task: task!,
      preferredEffort: preferredEffortForTask(task!, effortPolicy),
      matchedSignals: words.signals,
      conflicting: false,
    };
  }
  if (words.classes.size > 1) {
    return {
      task: 'unclear',
      preferredEffort: null,
      matchedSignals: words.signals,
      conflicting: true,
    };
  }

  return { task: 'unclear', preferredEffort: null, matchedSignals: [], conflicting: false };
}

export function checkAgentSettingsCompatibility(
  agent: ChatAgent,
  settings: ChatRoutingSettings,
  isCurrentAgent: boolean,
): { compatible: true } | { compatible: false; reason: 'incompatible_permission' | 'incompatible_tools' } {
  const supportedPermissions = SUPPORTED_PERMISSIONS[agent];
  if (!supportedPermissions.has(settings.permission)) {
    return { compatible: false, reason: 'incompatible_permission' };
  }
  if (!VALID_TOOL_PROFILES.has(settings.toolProfile)) {
    return { compatible: false, reason: 'incompatible_tools' };
  }
  // Read-only mode requires the Files/Local profile and must never broaden tools.
  if (settings.permission === 'deny-edits' && settings.toolProfile !== 'files') {
    return { compatible: false, reason: 'incompatible_tools' };
  }
  if (!isCurrentAgent) {
    const targetPermission = settings.targetPermissions?.[agent];
    if (targetPermission !== undefined && targetPermission !== settings.permission) {
      return { compatible: false, reason: 'incompatible_permission' };
    }
    const targetToolProfile = settings.targetToolProfiles?.[agent];
    if (targetToolProfile !== undefined && targetToolProfile !== settings.toolProfile) {
      return { compatible: false, reason: 'incompatible_tools' };
    }
  }
  return { compatible: true };
}

function roundPercent(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function isStructurallyValidWindow(window: UsageWindow | null | undefined): window is UsageWindow {
  if (!window || typeof window !== 'object') return false;
  return (
    typeof window.minutes === 'number' &&
    Number.isInteger(window.minutes) &&
    window.minutes >= 1 &&
    window.minutes <= MAX_WINDOW_MINUTES &&
    typeof window.used === 'number' &&
    Number.isFinite(window.used) &&
    window.used >= 0 &&
    window.used <= EXHAUSTED_THRESHOLD &&
    typeof window.resetsAt === 'number' &&
    Number.isFinite(window.resetsAt) &&
    window.resetsAt > 0
  );
}

function toLimitingWindow(window: UsageWindow): LimitingUsageWindow {
  return {
    minutes: window.minutes,
    used: window.used,
    remaining: roundPercent(Math.max(0, EXHAUSTED_THRESHOLD - window.used)),
    resetsAt: window.resetsAt,
  };
}

function compareLimitingWindows(a: LimitingUsageWindow, b: LimitingUsageWindow): number {
  // Higher used percentage is tighter; break ties by later reset, then longer window.
  if (a.used !== b.used) return b.used - a.used;
  if (a.resetsAt !== b.resetsAt) return b.resetsAt - a.resetsAt;
  return b.minutes - a.minutes;
}

export function evaluateAgentUsage(observation: UsageObservation | undefined, now: number): AgentUsageEvaluation {
  const unknown = (reason: UnknownUsageReason): AgentUsageEvaluation => ({
    status: 'unknown',
    unknownReason: reason,
    limitingWindow: null,
    exhaustedWindows: [],
    retryAt: null,
    expiresAt: null,
  });

  if (!observation) return unknown('missing');
  if (observation.status === 'unsupported') return unknown('unsupported');
  if (observation.status === 'timed-out') return unknown('timed-out');
  if (observation.status === 'failed') return unknown('failed');

  const { receivedAt, windows } = observation;
  if (typeof receivedAt !== 'number' || !Number.isFinite(receivedAt) || receivedAt <= 0) {
    return unknown('invalid');
  }
  if (now - receivedAt >= USAGE_FRESHNESS_MS) {
    return unknown('stale');
  }
  if (!Array.isArray(windows) || windows.length === 0) {
    return unknown('empty');
  }

  let sawStructurallyValid = false;
  const active: LimitingUsageWindow[] = [];
  for (const raw of windows) {
    // A model-scoped limit (e.g. Claude's weekly Fable limit) does not block the whole provider.
    if (raw && typeof raw === 'object' && raw.label !== undefined) continue;
    if (!isStructurallyValidWindow(raw)) continue;
    sawStructurallyValid = true;
    if (raw.resetsAt <= now) continue;
    active.push(toLimitingWindow(raw));
  }

  if (!sawStructurallyValid) return unknown('invalid');
  if (active.length === 0) return unknown('expired');

  active.sort(compareLimitingWindows);
  const limitingWindow = active[0]!;
  const exhaustedWindows = active.filter(w => w.used >= EXHAUSTED_THRESHOLD);
  const freshnessDeadline = receivedAt + USAGE_FRESHNESS_MS;
  const earliestReset = Math.min(...active.map(w => w.resetsAt));
  const expiresAt = Math.min(freshnessDeadline, earliestReset);

  if (exhaustedWindows.length > 0) {
    return {
      status: 'exhausted',
      limitingWindow,
      exhaustedWindows,
      retryAt: Math.max(...exhaustedWindows.map(w => w.resetsAt)),
      receivedAt,
      expiresAt,
    };
  }

  return {
    status: limitingWindow.used >= NEAR_LIMIT_THRESHOLD ? 'near-limit' : 'available',
    limitingWindow,
    exhaustedWindows: [],
    retryAt: null,
    receivedAt,
    expiresAt,
  };
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface CandidateModel {
  model: string;
  label: string | null;
  resolvedModel?: string;
  efforts: readonly string[];
  fastSupported: boolean;
  isCurrentPair: boolean;
  isCatalogDefault: boolean;
  isCliDefault: boolean;
  isLegacy: boolean;
}

function preferDedupChoice(
  incoming: { choice: AgentModelChoice; isCurrent: boolean },
  existing: { choice: AgentModelChoice; isCurrent: boolean },
): boolean {
  if (incoming.isCurrent !== existing.isCurrent) return incoming.isCurrent;
  if (Boolean(incoming.choice.legacy) !== Boolean(existing.choice.legacy)) return !incoming.choice.legacy;
  if (Boolean(incoming.choice.isDefault) !== Boolean(existing.choice.isDefault)) return Boolean(incoming.choice.isDefault);
  return compareStrings(incoming.choice.value, existing.choice.value) < 0;
}

function collectAgentCandidates(
  agent: ChatAgent,
  catalog: readonly AgentModelChoice[],
  current: CurrentChatSelection,
): CandidateModel[] {
  const isCurrentAgent = agent === current.agent;
  const validCatalog = catalog.filter(entry => Boolean(entry && typeof entry.value === 'string' && entry.value.length > 0));
  const explicitDefault = defaultModelChoice(validCatalog);
  const currentMatched = isCurrentAgent && current.model !== '' ? findModelChoice(validCatalog, current.model) : undefined;

  const deduped = new Map<string, { choice: AgentModelChoice; isCurrent: boolean; isDefault: boolean }>();
  for (const choice of validCatalog) {
    const isCurrent = currentMatched !== undefined && choice === currentMatched;
    if (choice.legacy && !isCurrent) continue;
    const key = choice.resolvedModel || choice.value;
    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, { choice, isCurrent, isDefault: Boolean(choice.isDefault) });
      continue;
    }
    const mergedDefault = existing.isDefault || Boolean(choice.isDefault);
    const mergedCurrent = existing.isCurrent || isCurrent;
    if (preferDedupChoice({ choice, isCurrent }, existing)) {
      deduped.set(key, { choice, isCurrent: mergedCurrent, isDefault: mergedDefault });
    } else {
      existing.isCurrent = mergedCurrent;
      existing.isDefault = mergedDefault;
    }
  }

  const candidates: CandidateModel[] = Array.from(deduped.values(), ({ choice, isCurrent, isDefault }) => ({
    model: choice.value,
    label: choice.label,
    ...(choice.resolvedModel ? { resolvedModel: choice.resolvedModel } : {}),
    efforts: Array.isArray(choice.efforts) ? choice.efforts : [],
    fastSupported: Boolean(choice.fast),
    isCurrentPair: isCurrent,
    isCatalogDefault: isDefault,
    isCliDefault: false,
    isLegacy: Boolean(choice.legacy),
  }));

  const includeCliDefault = (isCurrentAgent && current.model === '') || candidates.length === 0;
  if (includeCliDefault) {
    // Only infer CLI default efforts from an explicit `isDefault` catalog entry.
    candidates.push({
      model: '',
      label: explicitDefault?.label ?? null,
      ...(explicitDefault?.resolvedModel ? { resolvedModel: explicitDefault.resolvedModel } : {}),
      efforts: explicitDefault && Array.isArray(explicitDefault.efforts) ? explicitDefault.efforts : [],
      fastSupported: Boolean(explicitDefault?.fast),
      isCurrentPair: isCurrentAgent && current.model === '',
      isCatalogDefault: true,
      isCliDefault: true,
      isLegacy: false,
    });
  }

  return candidates;
}

const QUOTA_TIER_RANK: Readonly<Record<Exclude<UsageAvailability, 'exhausted'>, number>> = {
  available: 0,
  'near-limit': 1,
  unknown: 2,
};

function compareRankedRoutes(a: RankedChatRoute, b: RankedChatRoute, hasRequestedEffort: boolean): number {
  // 1. Prefer available over near-limit, and both over unknown.
  const quotaDiff = QUOTA_TIER_RANK[a.usage.status] - QUOTA_TIER_RANK[b.usage.status];
  if (quotaDiff !== 0) return quotaDiff;

  // 2. Prefer a model offering the requested effort (skipped for unclear tasks).
  if (hasRequestedEffort && a.offersRequestedEffort !== b.offersRequestedEffort) {
    return a.offersRequestedEffort ? -1 : 1;
  }

  // 3. Prefer current pair, then current agent, then catalog default.
  if (a.isCurrentPair !== b.isCurrentPair) return a.isCurrentPair ? -1 : 1;
  if (a.isCurrentAgent !== b.isCurrentAgent) return a.isCurrentAgent ? -1 : 1;
  if (a.isCatalogDefault !== b.isCatalogDefault) return a.isCatalogDefault ? -1 : 1;

  // Break remaining ties by more reported headroom (lower used percentage).
  if (a.usage.limitingWindow && b.usage.limitingWindow) {
    const usedDiff = a.usage.limitingWindow.used - b.usage.limitingWindow.used;
    if (usedDiff !== 0) return usedDiff;
  }

  // Finally break ties by stable agent and model IDs so response order never decides.
  const agentDiff = compareStrings(a.agent, b.agent);
  if (agentDiff !== 0) return agentDiff;
  return compareStrings(a.model, b.model);
}

function wonOnHeadroom(winner: RankedChatRoute, other: RankedChatRoute, hasRequestedEffort: boolean): boolean {
  if (QUOTA_TIER_RANK[winner.usage.status] !== QUOTA_TIER_RANK[other.usage.status]) return false;
  if (hasRequestedEffort && winner.offersRequestedEffort !== other.offersRequestedEffort) return false;
  if (winner.isCurrentPair !== other.isCurrentPair) return false;
  if (winner.isCurrentAgent !== other.isCurrentAgent) return false;
  if (winner.isCatalogDefault !== other.isCatalogDefault) return false;
  if (!winner.usage.limitingWindow || !other.usage.limitingWindow) return false;
  return winner.usage.limitingWindow.used < other.usage.limitingWindow.used;
}

function buildRoute(
  agent: ChatAgent,
  candidate: CandidateModel,
  usage: AgentUsageEvaluation & { status: Exclude<UsageAvailability, 'exhausted'> },
  current: CurrentChatSelection,
  preferredEffort: string | null,
): RankedChatRoute {
  const isCurrentAgent = agent === current.agent;
  const offersRequestedEffort = preferredEffort !== null && candidate.efforts.includes(preferredEffort);
  const currentEffort = current.effort ?? '';

  let effort = '';
  let effortReason: RouteReasonCode;
  if (preferredEffort !== null) {
    if (offersRequestedEffort) {
      effort = preferredEffort;
      effortReason = 'effort_matched';
    } else {
      effort = '';
      effortReason = 'effort_default_fallback';
    }
  } else if (currentEffort && candidate.efforts.includes(currentEffort)) {
    effort = currentEffort;
    effortReason = 'effort_preserved';
  } else {
    effort = '';
    effortReason = 'effort_unspecified';
  }

  // Never enable Codex priority tier as a side effect.
  const fast = candidate.isCurrentPair && agent === 'codex' && Boolean(current.fast) && candidate.fastSupported;

  const reasons: RouteReasonCode[] = [];
  if (usage.status === 'available') reasons.push('quota_available');
  else if (usage.status === 'near-limit') reasons.push('quota_near_limit');
  else reasons.push('usage_unknown');

  reasons.push(effortReason);

  if (candidate.isCurrentPair) reasons.push('current_pair');
  else if (isCurrentAgent) reasons.push('current_agent');
  if (candidate.isCliDefault) reasons.push('cli_default');
  else if (candidate.isCatalogDefault) reasons.push('catalog_default');

  return {
    agent,
    model: candidate.model,
    label: candidate.label,
    ...(candidate.resolvedModel ? { resolvedModel: candidate.resolvedModel } : {}),
    effort,
    supportedEfforts: candidate.efforts,
    fast,
    isCurrentPair: candidate.isCurrentPair,
    isCurrentAgent,
    isCatalogDefault: candidate.isCatalogDefault,
    isCliDefault: candidate.isCliDefault,
    isLegacy: candidate.isLegacy,
    offersRequestedEffort,
    usage: {
      status: usage.status,
      ...(usage.unknownReason ? { unknownReason: usage.unknownReason } : {}),
      limitingWindow: usage.limitingWindow,
      ...(usage.receivedAt !== undefined ? { receivedAt: usage.receivedAt } : {}),
    },
    reasons,
  };
}

/**
 * Ranks eligible chat agent/model routes from pure inputs and a fixed timestamp.
 * Returns the best pair per eligible agent, an optional different-agent alternative,
 * structured reason codes, limiting windows, exclusions and retry/expiry timestamps.
 */
export function rankChatRoutes(input: RankChatRoutesInput, now: number): RankChatRoutesResult {
  const preferredEffort = preferredEffortForTask(input.task, input.effortPolicy);
  const hasRequestedEffort = preferredEffort !== null;

  // Filter to installed Chat agents only and deduplicate in deterministic ID order.
  const agents = Array.from(
    new Set(input.availableAgents.filter((agent): agent is ChatAgent => VALID_CHAT_AGENTS.has(agent))),
  ).sort(compareStrings);

  const routes: RankedChatRoute[] = [];
  const exclusions: RouteExclusion[] = [];
  const expiryCandidates: number[] = [];

  for (const agent of agents) {
    const isCurrentAgent = agent === input.current.agent;
    const compat = checkAgentSettingsCompatibility(agent, input.settings, isCurrentAgent);
    if (!compat.compatible) {
      exclusions.push({
        agent,
        reason: compat.reason,
        isCurrentAgent,
        limitingWindow: null,
        exhaustedWindows: [],
        retryAt: null,
      });
      continue;
    }

    const usage = evaluateAgentUsage(input.usage?.[agent], now);
    if (usage.expiresAt !== null) expiryCandidates.push(usage.expiresAt);

    if (usage.status === 'exhausted') {
      exclusions.push({
        agent,
        reason: 'quota_exhausted',
        isCurrentAgent,
        limitingWindow: usage.limitingWindow,
        exhaustedWindows: usage.exhaustedWindows,
        retryAt: usage.retryAt,
      });
      continue;
    }

    const eligibleUsage = usage as AgentUsageEvaluation & { status: Exclude<UsageAvailability, 'exhausted'> };
    const candidates = collectAgentCandidates(agent, input.catalogs[agent] ?? [], input.current);
    const evaluated = candidates.map(candidate =>
      buildRoute(agent, candidate, eligibleUsage, input.current, preferredEffort),
    );
    evaluated.sort((a, b) => compareRankedRoutes(a, b, hasRequestedEffort));
    const best = evaluated[0];
    if (best) routes.push(best);
  }

  routes.sort((a, b) => compareRankedRoutes(a, b, hasRequestedEffort));

  const allUsageUnknown = routes.length > 0 && routes.every(route => route.usage.status === 'unknown');
  if (allUsageUnknown) {
    for (const route of routes) {
      route.reasons.push('all_usage_unknown');
    }
  }

  const winner = routes[0] ?? null;
  const alternative = routes[1] ?? null;

  if (winner) {
    const currentExclusion = exclusions.find(e => e.isCurrentAgent);
    if (currentExclusion?.reason === 'quota_exhausted') {
      winner.reasons.push('current_agent_exhausted');
    } else if (currentExclusion) {
      winner.reasons.push('current_agent_incompatible');
    } else if (!winner.isCurrentAgent && winner.usage.status === 'available') {
      const currentRoute = routes.find(r => r.isCurrentAgent);
      if (currentRoute?.usage.status === 'near-limit') {
        winner.reasons.push('current_agent_near_limit');
      }
    }

    if (alternative && wonOnHeadroom(winner, alternative, hasRequestedEffort)) {
      winner.reasons.push('more_headroom');
    }
  }

  const currentEffort = input.current.effort ?? '';
  const keepsCurrentSelection =
    winner !== null &&
    winner.isCurrentPair &&
    winner.effort === currentEffort &&
    winner.fast === Boolean(input.current.fast);

  const exhaustedRetryTimes = exclusions
    .filter(e => e.reason === 'quota_exhausted' && e.retryAt !== null)
    .map(e => e.retryAt as number);
  const earliestRetryAt = winner === null && exhaustedRetryTimes.length > 0 ? Math.min(...exhaustedRetryTimes) : null;
  const expiresAt = expiryCandidates.length > 0 ? Math.min(...expiryCandidates) : null;

  return {
    task: input.task,
    preferredEffort,
    winner,
    alternative,
    routes,
    exclusions,
    keepsCurrentSelection,
    allUsageUnknown,
    earliestRetryAt,
    expiresAt,
  };
}
