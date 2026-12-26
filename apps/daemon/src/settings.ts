import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CODEX_DISPLAY_MODES,
  CONFIGURABLE_CHAT_AGENTS,
  DEFAULT_ACTIVE_TAB_WINDOW_MINUTES,
  DEFAULT_CHAT_DEFAULTS,
  DEFAULT_CODEX_DISPLAY_MODE,
  DEFAULT_LAUNCH_AGENT,
  DEFAULT_LAUNCH_EFFORT,
  DEFAULT_LAUNCH_MODEL,
  DEFAULT_LAUNCH_PERMISSION_MODE,
  DEFAULT_LAUNCH_PROFILE,
  DEFAULT_MEMORY_APPROVAL_MODE,
  DEFAULT_SUMMARY_MODEL,
  DEFAULT_SUMMARY_PROVIDER,
  LAUNCH_AGENTS,
  LAUNCH_SURFACES,
  LAUNCH_BASE_PROFILES,
  LAUNCH_PERMISSION_MODES,
  DEFAULT_HANDOFF_EFFORT,
  DEFAULT_HANDOFF_MODEL,
  EFFORT_CHOICES,
  type ChatAgentDefaults,
  type ChatGlobalDefaults,
  type ConfigurableChatAgent,
  type GeminiApiKeySource,
  MAX_ACTIVE_TAB_WINDOW_MINUTES,
  MEMORY_APPROVAL_MODES,
  type MemoryApprovalMode,
  MIN_ACTIVE_TAB_WINDOW_MINUTES,
  MODEL_CHOICES,
  SUMMARY_PROVIDERS,
  type SummaryProvider,
  type SettingsDTO,
  type SettingsUpdateRequest,
  validChatToolProfile,
  validProjectMode,
} from '@agentvan/shared';
import type { DB } from './db.ts';

// Settings changed from the panel. Stored in the `meta` table with a `setting:` prefix;
// the desktop app and the browser see the same value.

const KEY = {
  handoffModel: 'setting:handoff_model',
  handoffEffort: 'setting:handoff_effort',
  notifyAttention: 'setting:notify_attention',
  notifyDone: 'setting:notify_done',
  monitorExternalSessions: 'setting:monitor_external_sessions',
  notifyExternal: 'setting:notify_external',
  memoryRequireApproval: 'setting:memory_require_approval',
  memoryApprovalMode: 'setting:memory_approval_mode',
  summaryProvider: 'setting:summary_provider',
  summaryModel: 'setting:summary_model',
  activeTabWindowMinutes: 'setting:active_tab_window_minutes',
  geminiApiKey: 'setting:gemini_api_key',
  launchSurface: 'setting:launch_surface',
  launchAgent: 'setting:launch_agent',
  launchModel: 'setting:launch_model',
  launchEffort: 'setting:launch_effort',
  launchPermissionMode: 'setting:launch_permission_mode',
  launchProfile: 'setting:launch_profile',
  launchCodexDisplayMode: 'setting:launch_codex_display_mode',
} as const;

/** Launcher defaults stored as plain strings, with the values each may take. */
const LAUNCH_CHOICES = {
  launchSurface: LAUNCH_SURFACES,
  launchAgent: LAUNCH_AGENTS,
  launchModel: ['', ...MODEL_CHOICES.map((c) => c.value)],
  launchEffort: ['', ...EFFORT_CHOICES.map((c) => c.value)],
  launchPermissionMode: LAUNCH_PERMISSION_MODES,
  launchProfile: LAUNCH_BASE_PROFILES,
  launchCodexDisplayMode: CODEX_DISPLAY_MODES,
} as const satisfies Partial<Record<keyof SettingsDTO, readonly string[]>>;
type LaunchKey = keyof typeof LAUNCH_CHOICES;
const LAUNCH_KEYS = Object.keys(LAUNCH_CHOICES) as LaunchKey[];

const CHAT_DEFAULT_KEY = {
  'claude-code': {
    mode: 'setting:chat_default_mode_claude',
    toolProfile: 'setting:chat_default_tools_claude',
  },
  codex: {
    mode: 'setting:chat_default_mode_codex',
    toolProfile: 'setting:chat_default_tools_codex',
  },
  antigravity: {
    mode: 'setting:chat_default_mode_antigravity',
    toolProfile: 'setting:chat_default_tools_antigravity',
  },
} as const satisfies Record<ConfigurableChatAgent, { mode: string; toolProfile: string }>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isConfigurableChatAgent(value: string): value is ConfigurableChatAgent {
  return (CONFIGURABLE_CHAT_AGENTS as readonly string[]).includes(value);
}

/** Reads global per-agent chat permission and tool defaults directly from the `meta` table. */
export function readChatGlobalDefaults(db: DB): ChatGlobalDefaults {
  const stmt = db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?');
  const read = (key: string) => stmt.get(key)?.value ?? null;
  const resolve = (agent: ConfigurableChatAgent): ChatAgentDefaults => {
    const mode = read(CHAT_DEFAULT_KEY[agent].mode);
    const toolProfile = read(CHAT_DEFAULT_KEY[agent].toolProfile);
    return {
      mode: validProjectMode(agent, mode) ? mode : DEFAULT_CHAT_DEFAULTS[agent].mode,
      toolProfile: validChatToolProfile(toolProfile) ? toolProfile : DEFAULT_CHAT_DEFAULTS[agent].toolProfile,
    };
  };
  return {
    'claude-code': resolve('claude-code'),
    codex: resolve('codex'),
    antigravity: resolve('antigravity'),
  };
}

const FLAGS = ['notifyAttention', 'notifyDone', 'monitorExternalSessions', 'notifyExternal', 'memoryRequireApproval'] as const;

export class SettingsError extends Error {}

const oneOf =
  (choices: ReadonlyArray<{ value: string }>) =>
  (value: unknown): value is string =>
    typeof value === 'string' && choices.some((c) => c.value === value);
export const isModel = oneOf(MODEL_CHOICES);
export const isEffort = oneOf(EFFORT_CHOICES);
export function isSummaryProvider(value: unknown): value is SummaryProvider {
  return typeof value === 'string' && (SUMMARY_PROVIDERS as readonly string[]).includes(value);
}
export function isMemoryApprovalMode(value: unknown): value is MemoryApprovalMode {
  return typeof value === 'string' && (MEMORY_APPROVAL_MODES as readonly string[]).includes(value);
}
export function isSummaryModel(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length <= 120 && !/[\r\n\0]/.test(value);
}
export function isActiveTabWindowMinutes(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_ACTIVE_TAB_WINDOW_MINUTES &&
    value <= MAX_ACTIVE_TAB_WINDOW_MINUTES
  );
}

function parseDotEnvValue(filePath: string, keyName: string): string | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  const re = new RegExp(`^\\s*(?:export\\s+)?${keyName}\\s*=\\s*(.+?)\\s*$`);
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const match = re.exec(line);
    if (!match?.[1]) continue;
    let value = match[1].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1).trim();
    }
    if (value) return value;
  }
  return null;
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length <= 8) return '••••';
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

export interface SettingsDefaults {
  summaryModel?: string;
}

export class Settings {
  constructor(
    private readonly db: DB,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly homeDir: string = os.homedir(),
    private readonly defaults: SettingsDefaults = {},
  ) {}

  private read(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  /** Resolves the active Gemini API key from AgentVan settings, environment, or `.gemini/.env`. */
  resolveGeminiApiKey(cwd?: string): { key: string | null; source: GeminiApiKeySource } {
    const stored = this.read(KEY.geminiApiKey)?.trim();
    if (stored) return { key: stored, source: 'settings' };

    const fromEnv = this.env.GEMINI_API_KEY?.trim();
    if (fromEnv) return { key: fromEnv, source: 'env' };

    if (cwd) {
      const fromProject = parseDotEnvValue(path.join(cwd, '.gemini', '.env'), 'GEMINI_API_KEY');
      if (fromProject) return { key: fromProject, source: 'dotenv' };
    }

    const geminiHome = this.env.GEMINI_CLI_HOME?.trim() || this.homeDir;
    const fromHome = parseDotEnvValue(path.join(geminiHome, '.gemini', '.env'), 'GEMINI_API_KEY');
    if (fromHome) return { key: fromHome, source: 'dotenv' };

    return { key: null, source: null };
  }

  private launch<K extends LaunchKey>(key: K, fallback: SettingsDTO[K]): SettingsDTO[K] {
    const value = this.read(KEY[key]);
    return value !== null && (LAUNCH_CHOICES[key] as readonly string[]).includes(value)
      ? (value as SettingsDTO[K])
      : fallback;
  }

  private flag(key: (typeof FLAGS)[number], fallback: boolean): boolean {
    const raw = this.read(KEY[key]);
    if (raw === '1') return true;
    if (raw === '0') return false;
    return fallback;
  }

  get(): SettingsDTO {
    const model = this.read(KEY.handoffModel);
    const effort = this.read(KEY.handoffEffort);
    const rawWindow = this.read(KEY.activeTabWindowMinutes);
    const parsedWindow = rawWindow !== null && /^\d+$/.test(rawWindow) ? Number(rawWindow) : null;
    const rawProvider = this.read(KEY.summaryProvider);
    const rawSummaryModel = this.read(KEY.summaryModel);
    const defaultSummaryModel =
      typeof this.defaults.summaryModel === 'string' && isSummaryModel(this.defaults.summaryModel)
        ? this.defaults.summaryModel.trim()
        : DEFAULT_SUMMARY_MODEL;
    const gemini = this.resolveGeminiApiKey();
    const rawApprovalMode = this.read(KEY.memoryApprovalMode);
    const legacyRequireApproval = this.flag('memoryRequireApproval', true);
    const memoryApprovalMode: MemoryApprovalMode = isMemoryApprovalMode(rawApprovalMode)
      ? rawApprovalMode
      : legacyRequireApproval
        ? DEFAULT_MEMORY_APPROVAL_MODE
        : 'auto';
    return {
      handoffModel: isModel(model) ? model : DEFAULT_HANDOFF_MODEL,
      handoffEffort: isEffort(effort) ? effort : DEFAULT_HANDOFF_EFFORT,
      // Notifications and external session monitoring are on unless turned off.
      notifyAttention: this.flag('notifyAttention', true),
      notifyDone: this.flag('notifyDone', true),
      monitorExternalSessions: this.flag('monitorExternalSessions', true),
      notifyExternal: this.flag('notifyExternal', true),
      memoryRequireApproval: memoryApprovalMode !== 'auto',
      memoryApprovalMode,
      summaryProvider: isSummaryProvider(rawProvider) ? rawProvider : DEFAULT_SUMMARY_PROVIDER,
      summaryModel: rawSummaryModel !== null && isSummaryModel(rawSummaryModel) ? rawSummaryModel.trim() : defaultSummaryModel,
      activeTabWindowMinutes: isActiveTabWindowMinutes(parsedWindow) ? parsedWindow : DEFAULT_ACTIVE_TAB_WINDOW_MINUTES,
      launchSurface: this.launch('launchSurface', 'chat'),
      launchAgent: this.launch('launchAgent', DEFAULT_LAUNCH_AGENT),
      launchModel: this.launch('launchModel', DEFAULT_LAUNCH_MODEL),
      launchEffort: this.launch('launchEffort', DEFAULT_LAUNCH_EFFORT),
      launchPermissionMode: this.launch('launchPermissionMode', DEFAULT_LAUNCH_PERMISSION_MODE),
      launchProfile: this.launch('launchProfile', DEFAULT_LAUNCH_PROFILE),
      launchCodexDisplayMode: this.launch('launchCodexDisplayMode', DEFAULT_CODEX_DISPLAY_MODE),
      chatDefaults: readChatGlobalDefaults(this.db),
      geminiApiKeyMasked: gemini.key ? maskApiKey(gemini.key) : null,
      geminiApiKeySource: gemini.source,
    };
  }

  update(change: Partial<Record<keyof SettingsUpdateRequest, unknown>>): SettingsDTO {
    if (change.handoffModel !== undefined && !isModel(change.handoffModel)) throw new SettingsError('Unknown model.');
    if (change.handoffEffort !== undefined && !isEffort(change.handoffEffort)) {
      throw new SettingsError('Unknown effort level.');
    }
    for (const flag of FLAGS) {
      if (change[flag] !== undefined && typeof change[flag] !== 'boolean') throw new SettingsError(`${flag} must be true or false.`);
    }
    if (change.summaryProvider !== undefined && !isSummaryProvider(change.summaryProvider)) {
      throw new SettingsError('Unknown summary provider.');
    }
    if (change.memoryApprovalMode !== undefined && !isMemoryApprovalMode(change.memoryApprovalMode)) {
      throw new SettingsError('Unknown memory approval mode.');
    }
    if (change.summaryModel !== undefined && !isSummaryModel(change.summaryModel)) {
      throw new SettingsError('Invalid summary model.');
    }
    if (change.activeTabWindowMinutes !== undefined && !isActiveTabWindowMinutes(change.activeTabWindowMinutes)) {
      throw new SettingsError(
        `activeTabWindowMinutes must be a whole number between ${MIN_ACTIVE_TAB_WINDOW_MINUTES} and ${MAX_ACTIVE_TAB_WINDOW_MINUTES}.`,
      );
    }
    for (const key of LAUNCH_KEYS) {
      const value = change[key];
      if (value !== undefined && (typeof value !== 'string' || !(LAUNCH_CHOICES[key] as readonly string[]).includes(value))) {
        throw new SettingsError(`Unknown value for ${key}.`);
      }
    }
    if (change.geminiApiKey !== undefined) {
      if (typeof change.geminiApiKey !== 'string') throw new SettingsError('geminiApiKey must be a string.');
      const trimmed = change.geminiApiKey.trim();
      if (trimmed.length > 256 || /[\r\n\0]/.test(trimmed)) {
        throw new SettingsError('Invalid Gemini API key format.');
      }
    }
    const chatDefaultWrites: Array<[string, string]> = [];
    if (change.chatDefaults !== undefined) {
      if (!isPlainRecord(change.chatDefaults)) {
        throw new SettingsError('chatDefaults must be an object.');
      }
      for (const [agent, patch] of Object.entries(change.chatDefaults)) {
        if (!isConfigurableChatAgent(agent)) {
          throw new SettingsError(`Unknown chat agent for chatDefaults: ${agent}.`);
        }
        if (patch === undefined) continue;
        if (!isPlainRecord(patch)) {
          throw new SettingsError(`chatDefaults.${agent} must be an object.`);
        }
        for (const field of Object.keys(patch)) {
          if (field !== 'mode' && field !== 'toolProfile') {
            throw new SettingsError(`Unknown chatDefaults.${agent} field: ${field}.`);
          }
        }
        if (patch.mode !== undefined) {
          if (!validProjectMode(agent, patch.mode)) {
            throw new SettingsError(`Unknown permission mode for ${agent}.`);
          }
          chatDefaultWrites.push([CHAT_DEFAULT_KEY[agent].mode, patch.mode]);
        }
        if (patch.toolProfile !== undefined) {
          if (!validChatToolProfile(patch.toolProfile)) {
            throw new SettingsError(`Unknown tool profile for ${agent}.`);
          }
          chatDefaultWrites.push([CHAT_DEFAULT_KEY[agent].toolProfile, patch.toolProfile]);
        }
      }
    }
    const write = this.db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    if (typeof change.handoffModel === 'string') write.run(KEY.handoffModel, change.handoffModel);
    if (typeof change.handoffEffort === 'string') write.run(KEY.handoffEffort, change.handoffEffort);
    for (const flag of FLAGS) {
      if (typeof change[flag] === 'boolean') write.run(KEY[flag], change[flag] ? '1' : '0');
    }
    if (typeof change.memoryApprovalMode === 'string') {
      write.run(KEY.memoryApprovalMode, change.memoryApprovalMode);
      write.run(KEY.memoryRequireApproval, change.memoryApprovalMode === 'auto' ? '0' : '1');
    } else if (typeof change.memoryRequireApproval === 'boolean') {
      write.run(KEY.memoryApprovalMode, change.memoryRequireApproval ? 'always' : 'auto');
    }
    if (typeof change.summaryProvider === 'string') write.run(KEY.summaryProvider, change.summaryProvider);
    if (typeof change.summaryModel === 'string') write.run(KEY.summaryModel, change.summaryModel.trim());
    if (typeof change.activeTabWindowMinutes === 'number') {
      write.run(KEY.activeTabWindowMinutes, String(change.activeTabWindowMinutes));
    }
    for (const key of LAUNCH_KEYS) {
      const value = change[key];
      if (typeof value === 'string') write.run(KEY[key], value);
    }
    for (const [key, value] of chatDefaultWrites) {
      write.run(key, value);
    }
    if (typeof change.geminiApiKey === 'string') {
      const trimmed = change.geminiApiKey.trim();
      if (trimmed) write.run(KEY.geminiApiKey, trimmed);
      else this.db.prepare('DELETE FROM meta WHERE key = ?').run(KEY.geminiApiKey);
    }
    return this.get();
  }
}
