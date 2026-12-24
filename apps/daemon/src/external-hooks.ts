import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExternalAgentHookStatus, ExternalMonitoringStatusDTO, LaunchAgent } from '@agentvan/shared';
import { writeAntigravityPlugin } from './adapters/antigravity/index.ts';
import type { DB } from './db.ts';
import { shellQuote } from './util.ts';

export class ExternalHooksError extends Error {}

const WRAPPER_MARKER = 'external-hook.sh';
const ANTIGRAVITY_META_KEY = 'external_hooks:antigravity';

const CLAUDE_EVENTS: ReadonlyArray<{ event: string; matcher?: string }> = [
  { event: 'SessionStart' },
  { event: 'UserPromptSubmit' },
  { event: 'PostToolUse' },
  { event: 'PostToolUseFailure' },
  { event: 'PermissionRequest' },
  { event: 'Elicitation' },
  { event: 'Notification', matcher: 'idle_prompt|elicitation_dialog' },
  { event: 'Stop' },
  { event: 'StopFailure' },
  { event: 'PostCompact' },
  { event: 'SubagentStart' },
  { event: 'SubagentStop' },
  { event: 'SessionEnd' },
];

const GEMINI_EVENTS: ReadonlyArray<{ event: string; name: string }> = [
  { event: 'SessionStart', name: 'agentvan-external-session-start' },
  { event: 'BeforeAgent', name: 'agentvan-external-before-agent' },
  { event: 'AfterTool', name: 'agentvan-external-after-tool' },
  { event: 'Notification', name: 'agentvan-external-notification' },
  { event: 'AfterAgent', name: 'agentvan-external-after-agent' },
  { event: 'SessionEnd', name: 'agentvan-external-session-end' },
];

const CODEX_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PermissionRequest', 'Stop', 'SessionEnd'] as const;

type JsonObject = Record<string, unknown>;
type ReadJsonResult = { ok: true; value: JsonObject; exists: boolean } | { ok: false; reason: string };

function readJsonFile(filePath: string): ReadJsonResult {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, value: {}, exists: false };
    return { ok: false, reason: err instanceof Error ? err.message : 'could not read file' };
  }
  if (!text.trim()) return { ok: true, value: {}, exists: true };
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'not a JSON object' };
    return { ok: true, value: parsed as JsonObject, exists: true };
  } catch {
    return { ok: false, reason: 'not valid JSON' };
  }
}

function writeJsonAtomic(filePath: string, value: JsonObject): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

function ensureBackup(sourcePath: string, backupPath: string): string | null {
  if (fs.existsSync(backupPath)) return backupPath;
  if (!fs.existsSync(sourcePath)) return null;
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  fs.copyFileSync(sourcePath, backupPath);
  return backupPath;
}

function isManagedCommand(command: unknown, agent: string): boolean {
  return typeof command === 'string' && command.includes(WRAPPER_MARKER) && command.includes(agent);
}

function entryContainsManagedHook(entry: unknown, agent: string): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const obj = entry as { command?: unknown; hooks?: unknown };
  if (isManagedCommand(obj.command, agent)) return true;
  if (Array.isArray(obj.hooks)) {
    return obj.hooks.some((h) => h && typeof h === 'object' && isManagedCommand((h as { command?: unknown }).command, agent));
  }
  return false;
}

function stripManagedFromMatcherList(list: unknown, agent: string): unknown[] {
  if (!Array.isArray(list)) return [];
  const kept: unknown[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') {
      kept.push(item);
      continue;
    }
    const obj = item as { command?: unknown; hooks?: unknown; [k: string]: unknown };
    if (isManagedCommand(obj.command, agent)) continue;
    if (Array.isArray(obj.hooks)) {
      const remainingHooks = obj.hooks.filter(
        (h) => !(h && typeof h === 'object' && isManagedCommand((h as { command?: unknown }).command, agent)),
      );
      if (remainingHooks.length === 0 && obj.hooks.length > 0) continue;
      kept.push(remainingHooks.length === obj.hooks.length ? item : { ...obj, hooks: remainingHooks });
      continue;
    }
    kept.push(item);
  }
  return kept;
}

function buildWrapperScript(portFilePath: string): string {
  const quotedPortFile = shellQuote(portFilePath);
  return [
    '#!/bin/sh',
    '# Managed by AgentVan for live monitoring of external coding agent sessions.',
    '# Exits immediately for AgentVan-managed terminals, chats, and background tasks.',
    'AGENT="${1:-}"',
    'if [ -n "${AGENTVAN_TERMINAL_ID:-}" ] || [ -n "${AGENTVAN_MANAGED:-}" ]; then',
    '  case "$AGENT" in gemini|antigravity) printf \'{}\' ;; esac',
    '  exit 0',
    'fi',
    `PORT_FILE=${quotedPortFile}`,
    'PORT=""',
    'if [ -r "$PORT_FILE" ]; then',
    '  PORT=$(tr -dc \'0-9\' < "$PORT_FILE" 2>/dev/null || true)',
    'fi',
    'if [ -n "$AGENT" ] && [ -n "$PORT" ]; then',
    '  curl -s -o /dev/null --noproxy \'*\' --connect-timeout 1 -m 2 -X POST \\',
    '    -H \'content-type: application/json\' \\',
    '    -H \'X-AgentVan-External: 1\' \\',
    '    --data-binary @- "http://127.0.0.1:${PORT}/hooks/${AGENT}" || true',
    'fi',
    'case "$AGENT" in gemini|antigravity) printf \'{}\' ;; esac',
    'exit 0',
    '',
  ].join('\n');
}

export function buildCodexSnippet(wrapperPath: string): string {
  const command = `${shellQuote(wrapperPath)} codex`;
  const lines = [
    '# Optional: add to ~/.codex/config.toml for instant permission & exit hooks.',
    '# AgentVan already tracks Codex working/waiting/error status live from transcripts.',
  ];
  for (const event of CODEX_EVENTS) {
    lines.push(`hooks.${event} = [{ hooks = [{ type = "command", command = ${JSON.stringify(command)}, timeout = 3 }] }]`);
  }
  return lines.join('\n');
}

export interface ExternalHooksOptions {
  home: string;
  port: number;
  db: DB;
  enabled: () => boolean;
  isCliInstalled: (agent: LaunchAgent) => boolean;
  /** Override paths (used in tests). */
  claudeSettingsPath?: string;
  geminiSettingsPath?: string;
  codexConfigPath?: string;
  antigravityPluginDir?: string;
}

/**
 * Manages the opt-in external session hook wrapper and per-agent hook installations.
 * User settings files are never touched unless the user explicitly installs hooks;
 * automatic backups are saved under `~/.agentvan/settings-backups/` before the first edit.
 */
export class ExternalHooksManager {
  readonly wrapperPath: string;
  readonly portFilePath: string;
  private readonly backupDir: string;
  private readonly claudeSettingsPath: string;
  private readonly geminiSettingsPath: string;
  private readonly codexConfigPath: string;
  private readonly antigravityPluginDir: string;

  constructor(private readonly opts: ExternalHooksOptions) {
    this.wrapperPath = path.join(opts.home, 'hooks', WRAPPER_MARKER);
    this.portFilePath = path.join(opts.home, 'daemon-port');
    this.backupDir = path.join(opts.home, 'settings-backups');

    const claudeDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
    const geminiHome = process.env.GEMINI_CLI_HOME ?? os.homedir();
    const codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');

    this.claudeSettingsPath = opts.claudeSettingsPath ?? path.join(claudeDir, 'settings.json');
    this.geminiSettingsPath = opts.geminiSettingsPath ?? path.join(geminiHome, '.gemini', 'settings.json');
    this.codexConfigPath = opts.codexConfigPath ?? path.join(codexHome, 'config.toml');
    this.antigravityPluginDir =
      opts.antigravityPluginDir ??
      process.env.AGENTVAN_ANTIGRAVITY_PLUGIN_DIR ??
      path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agentvan');
  }

  /** Writes the hook wrapper script and records the daemon's active port for external hooks. */
  ensureRuntimeFiles(): void {
    fs.mkdirSync(path.dirname(this.wrapperPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.wrapperPath, buildWrapperScript(this.portFilePath), { mode: 0o755 });
    fs.chmodSync(this.wrapperPath, 0o755);
    fs.writeFileSync(this.portFilePath, `${this.opts.port}\n`, { mode: 0o600 });
  }

  /** Removes the port file on clean daemon shutdown so external hooks skip curl immediately. */
  clearPortFile(): void {
    try {
      fs.unlinkSync(this.portFilePath);
    } catch {
      // already gone
    }
  }

  isAntigravityExternalEnabled(): boolean {
    const row = this.opts.db
      .prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?')
      .get(ANTIGRAVITY_META_KEY);
    return row?.value === '1';
  }

  private setAntigravityExternalEnabled(enabled: boolean): void {
    this.opts.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(ANTIGRAVITY_META_KEY, enabled ? '1' : '0');
  }

  private claudeStatus(): ExternalAgentHookStatus {
    const backupPath = path.join(this.backupDir, 'claude-user-settings.json');
    const read = readJsonFile(this.claudeSettingsPath);
    let installed = false;
    let warning: string | undefined;
    if (!read.ok) {
      warning = `Could not parse ${this.claudeSettingsPath} (${read.reason}). Fix it before installing hooks.`;
    } else {
      const hooks = read.value.hooks && typeof read.value.hooks === 'object' ? (read.value.hooks as Record<string, unknown>) : {};
      const hasStart = Array.isArray(hooks.SessionStart) && hooks.SessionStart.some((e) => entryContainsManagedHook(e, 'claude-code'));
      const hasStop = Array.isArray(hooks.Stop) && hooks.Stop.some((e) => entryContainsManagedHook(e, 'claude-code'));
      installed = hasStart && hasStop;
    }
    return {
      agent: 'claude-code',
      installed,
      cliInstalled: this.opts.isCliInstalled('claude-code'),
      mode: 'managed',
      configPath: this.claudeSettingsPath,
      backupPath: fs.existsSync(backupPath) ? backupPath : null,
      note: installed
        ? 'Instant live status, permission prompts, errors and exits via ~/.claude/settings.json hooks.'
        : 'Tracks working/waiting via transcripts automatically. Install hooks for instant permission prompts and exit detection.',
      ...(warning ? { warning } : {}),
    };
  }

  private antigravityStatus(): ExternalAgentHookStatus {
    const hooksPath = path.join(this.antigravityPluginDir, 'hooks.json');
    let installed = this.isAntigravityExternalEnabled();
    if (installed && fs.existsSync(hooksPath)) {
      try {
        const raw = fs.readFileSync(hooksPath, 'utf8');
        installed = raw.includes(WRAPPER_MARKER);
      } catch {
        // fall back to persisted preference
      }
    }
    return {
      agent: 'antigravity',
      installed,
      cliInstalled: this.opts.isCliInstalled('antigravity'),
      mode: 'managed',
      configPath: hooksPath,
      backupPath: null,
      note: installed
        ? 'Live hooks enabled inside the AgentVan Antigravity plugin (external sessions never block on mobile approvals).'
        : 'Tracks working/waiting via transcripts automatically. Enable hooks inside the AgentVan Antigravity plugin for instant updates.',
    };
  }

  private geminiStatus(): ExternalAgentHookStatus {
    const backupPath = path.join(this.backupDir, 'gemini-user-settings.json');
    const read = readJsonFile(this.geminiSettingsPath);
    let installed = false;
    let warning: string | undefined;
    if (!read.ok) {
      warning = `Could not parse ${this.geminiSettingsPath} (${read.reason}). Fix it before installing hooks.`;
    } else {
      const hooks = read.value.hooks && typeof read.value.hooks === 'object' ? (read.value.hooks as Record<string, unknown>) : {};
      const hasStart = Array.isArray(hooks.SessionStart) && hooks.SessionStart.some((e) => entryContainsManagedHook(e, 'gemini'));
      const hasAfter = Array.isArray(hooks.AfterAgent) && hooks.AfterAgent.some((e) => entryContainsManagedHook(e, 'gemini'));
      installed = hasStart && hasAfter;
    }
    return {
      agent: 'gemini',
      installed,
      cliInstalled: this.opts.isCliInstalled('gemini'),
      mode: 'managed',
      configPath: this.geminiSettingsPath,
      backupPath: fs.existsSync(backupPath) ? backupPath : null,
      note: installed
        ? 'Instant live status, notifications and exits via ~/.gemini/settings.json hooks.'
        : 'Tracks working/waiting via transcripts automatically. Install hooks for instant permission notifications and exit detection.',
      ...(warning ? { warning } : {}),
    };
  }

  private codexStatus(): ExternalAgentHookStatus {
    let installed = false;
    try {
      const raw = fs.readFileSync(this.codexConfigPath, 'utf8');
      installed = raw.includes(WRAPPER_MARKER) && raw.includes('codex');
    } catch {
      installed = false;
    }
    return {
      agent: 'codex',
      installed,
      cliInstalled: this.opts.isCliInstalled('codex'),
      mode: 'snippet',
      configPath: this.codexConfigPath,
      backupPath: null,
      note: installed
        ? 'External Codex hooks detected in config.toml alongside live transcript tracking.'
        : 'Already tracks working, waiting, aborted and failed turns live from rollout transcripts. Optionally copy the TOML snippet below for instant permission prompts.',
      snippet: buildCodexSnippet(this.wrapperPath),
    };
  }

  status(): ExternalMonitoringStatusDTO {
    return {
      enabled: this.opts.enabled(),
      wrapperPath: this.wrapperPath,
      portFilePath: this.portFilePath,
      agents: [this.claudeStatus(), this.codexStatus(), this.antigravityStatus(), this.geminiStatus()],
    };
  }

  apply(agent: LaunchAgent, action: 'install' | 'uninstall'): ExternalMonitoringStatusDTO {
    if (agent === 'codex') {
      throw new ExternalHooksError('Codex uses automatic transcript tracking; paste the optional TOML snippet into ~/.codex/config.toml manually.');
    }
    this.ensureRuntimeFiles();
    if (agent === 'claude-code') this.applyClaude(action);
    else if (agent === 'gemini') this.applyGemini(action);
    else if (agent === 'antigravity') this.applyAntigravity(action);
    else throw new ExternalHooksError(`Unsupported agent: ${agent}`);
    return this.status();
  }

  private applyClaude(action: 'install' | 'uninstall'): void {
    const read = readJsonFile(this.claudeSettingsPath);
    if (!read.ok) {
      throw new ExternalHooksError(`Could not parse ${this.claudeSettingsPath} (${read.reason}).`);
    }
    const backupPath = path.join(this.backupDir, 'claude-user-settings.json');
    if (read.exists) ensureBackup(this.claudeSettingsPath, backupPath);

    const doc: JsonObject = { ...read.value };
    const existingHooks = doc.hooks && typeof doc.hooks === 'object' && !Array.isArray(doc.hooks)
      ? { ...(doc.hooks as Record<string, unknown>) }
      : {};

    const command = `${shellQuote(this.wrapperPath)} claude-code`;
    const hookEntry = { type: 'command', command, timeout: 5 };

    for (const { event, matcher } of CLAUDE_EVENTS) {
      const cleaned = stripManagedFromMatcherList(existingHooks[event], 'claude-code');
      if (action === 'install') {
        cleaned.push(matcher ? { matcher, hooks: [hookEntry] } : { hooks: [hookEntry] });
        existingHooks[event] = cleaned;
      } else if (cleaned.length > 0) {
        existingHooks[event] = cleaned;
      } else {
        delete existingHooks[event];
      }
    }

    if (Object.keys(existingHooks).length > 0) doc.hooks = existingHooks;
    else delete doc.hooks;

    writeJsonAtomic(this.claudeSettingsPath, doc);
  }

  private applyGemini(action: 'install' | 'uninstall'): void {
    const read = readJsonFile(this.geminiSettingsPath);
    if (!read.ok) {
      throw new ExternalHooksError(`Could not parse ${this.geminiSettingsPath} (${read.reason}).`);
    }
    const backupPath = path.join(this.backupDir, 'gemini-user-settings.json');
    if (read.exists) ensureBackup(this.geminiSettingsPath, backupPath);

    const doc: JsonObject = { ...read.value };
    const existingHooks = doc.hooks && typeof doc.hooks === 'object' && !Array.isArray(doc.hooks)
      ? { ...(doc.hooks as Record<string, unknown>) }
      : {};

    const command = `${shellQuote(this.wrapperPath)} gemini`;

    for (const { event, name } of GEMINI_EVENTS) {
      const cleaned = stripManagedFromMatcherList(existingHooks[event], 'gemini');
      if (action === 'install') {
        cleaned.push({ matcher: '*', hooks: [{ name, type: 'command', command, timeout: 3000 }] });
        existingHooks[event] = cleaned;
      } else if (cleaned.length > 0) {
        existingHooks[event] = cleaned;
      } else {
        delete existingHooks[event];
      }
    }

    if (Object.keys(existingHooks).length > 0) doc.hooks = existingHooks;
    else delete doc.hooks;

    if (action === 'install') {
      const existingConfig =
        doc.hooksConfig && typeof doc.hooksConfig === 'object' && !Array.isArray(doc.hooksConfig)
          ? { ...(doc.hooksConfig as Record<string, unknown>) }
          : {};
      if (existingConfig.enabled === undefined) existingConfig.enabled = true;
      doc.hooksConfig = existingConfig;
    }

    writeJsonAtomic(this.geminiSettingsPath, doc);
  }

  private applyAntigravity(action: 'install' | 'uninstall'): void {
    const enabled = action === 'install';
    this.setAntigravityExternalEnabled(enabled);
    writeAntigravityPlugin(this.antigravityPluginDir, this.opts.port, {
      externalWrapperPath: enabled ? this.wrapperPath : undefined,
    });
  }
}
