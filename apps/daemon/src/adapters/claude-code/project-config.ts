import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ConfigToggle, ProjectConfigChange, ProjectConfigDTO } from '@agentvan/shared';
import { CONNECTORS_ENV, HEAVY_TOOLS } from './profiles.ts';

// Persistent per-project load settings. Design and measurements: docs/09-settings-management.md.
//
// The only file written is the project's `.claude/settings.local.json`. User settings
// (~/.claude/settings.json) and shared project settings are only read.
// Keys and entries in the file that AgentVan doesn't know about are left untouched.

export class ConfigError extends Error {}

interface Settings {
  permissions?: { deny?: unknown[]; [key: string]: unknown };
  enabledPlugins?: Record<string, unknown>;
  env?: Record<string, unknown>;
  deniedMcpServers?: unknown[];
  [key: string]: unknown;
}

type ReadResult = { ok: true; value: Settings; exists: boolean } | { ok: false; reason: string };

function readJson(file: string): ReadResult {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { ok: true, value: {}, exists: false };
  }
  if (!text.trim()) return { ok: true, value: {}, exists: true };
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'not a JSON object' };
    return { ok: true, value: parsed as Settings, exists: true };
  } catch {
    return { ok: false, reason: 'not valid JSON' };
  }
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
const denied = (s: Settings) => strings(s.permissions?.deny);
const deniedServers = (s: Settings): string[] =>
  (Array.isArray(s.deniedMcpServers) ? s.deniedMcpServers : [])
    .map((e) => (e && typeof e === 'object' ? (e as { serverName?: unknown }).serverName : null))
    .filter((n): n is string => typeof n === 'string');

function fileSize(file: string): number | null {
  try {
    return fs.readFileSync(file, 'utf8').length;
  } catch {
    return null;
  }
}

export interface ProjectConfigPaths {
  /** Claude Code's settings directory (~/.claude) */
  claudeDir: string;
  /** File holding user-level MCP servers (~/.claude.json) */
  claudeJson: string;
  /** Directory holding the original versions of local settings files (inside AgentVan's own directory) */
  backupDir: string;
}

export function defaultPaths(backupDir: string): ProjectConfigPaths {
  const claudeDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
  return {
    claudeDir,
    claudeJson: process.env.CLAUDE_CONFIG_DIR ? path.join(claudeDir, '.claude.json') : path.join(os.homedir(), '.claude.json'),
    backupDir,
  };
}

const localPath = (cwd: string) => path.join(cwd, '.claude', 'settings.local.json');
// The backup goes to AgentVan's directory, not into the project, so no untracked file is left in the repo.
const backupPath = (cwd: string, paths: ProjectConfigPaths) => path.join(paths.backupDir, `${cwd.replace(/[^A-Za-z0-9]/g, '-')}.settings.local.json`);

export function readProjectConfig(cwd: string, paths: ProjectConfigPaths): ProjectConfigDTO {
  const file = localPath(cwd);
  const warnings: string[] = [];

  const localRead = readJson(file);
  const local: Settings = localRead.ok ? localRead.value : {};
  if (!localRead.ok) {
    warnings.push(`Could not read the project's local settings file (${localRead.reason}). No changes can be made from here until it is fixed.`);
  }
  const userRead = readJson(path.join(paths.claudeDir, 'settings.json'));
  const user: Settings = userRead.ok ? userRead.value : {};
  const sharedRead = readJson(path.join(cwd, '.claude', 'settings.json'));
  const shared: Settings = sharedRead.ok ? sharedRead.value : {};

  const elsewhereDeny = new Set([...denied(user), ...denied(shared)]);
  const localDeny = new Set(denied(local));
  const toggle = (offHere: boolean, offElsewhere: boolean): ConfigToggle => ({ offHere, offElsewhere });

  // Large helper tools: all are turned on and off together.
  const heavyTools = {
    names: HEAVY_TOOLS,
    ...toggle(
      HEAVY_TOOLS.every((t) => localDeny.has(t)),
      HEAVY_TOOLS.every((t) => elsewhereDeny.has(t)),
    ),
  };

  const envOff = (s: Settings) => String(s.env?.[CONNECTORS_ENV] ?? '').toLowerCase() === 'false';
  const connectors = toggle(envOff(local), envOff(user) || envOff(shared));

  // Servers whose names are known for certain: user-level ones and those specific to this project.
  const claudeJson = readJson(paths.claudeJson);
  const root = (claudeJson.ok ? claudeJson.value : {}) as { mcpServers?: Record<string, unknown>; projects?: Record<string, { mcpServers?: Record<string, unknown> }> };
  const names = new Map<string, 'user' | 'project'>();
  for (const name of Object.keys(root.mcpServers ?? {})) names.set(name, 'user');
  for (const name of Object.keys(root.projects?.[cwd]?.mcpServers ?? {})) names.set(name, 'project');
  const mcpJson = readJson(path.join(cwd, '.mcp.json'));
  if (mcpJson.ok) for (const name of Object.keys((mcpJson.value as { mcpServers?: Record<string, unknown> }).mcpServers ?? {})) names.set(name, 'project');
  const localServers = new Set(deniedServers(local));
  const elsewhereServers = new Set([...deniedServers(user), ...deniedServers(shared)]);
  const servers = [...names.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, source]) => ({ name, source, ...toggle(localServers.has(name), elsewhereServers.has(name)) }));

  // Plugins: those named in user or shared settings.
  const pluginIds = new Set([...Object.keys(user.enabledPlugins ?? {}), ...Object.keys(shared.enabledPlugins ?? {}), ...Object.keys(local.enabledPlugins ?? {})]);
  const plugins = [...pluginIds].sort().map((id) => {
    const base = shared.enabledPlugins?.[id] ?? user.enabledPlugins?.[id];
    return { id, ...toggle(local.enabledPlugins?.[id] === false, base === false) };
  });

  // Instruction and memory files loaded into every session (read-only).
  const instructions: ProjectConfigDTO['instructions'] = [];
  const add = (file2: string, label: string) => {
    const chars = fileSize(file2);
    if (chars !== null) instructions.push({ path: file2, label, chars });
  };
  add(path.join(paths.claudeDir, 'CLAUDE.md'), 'User instructions (CLAUDE.md)');
  add(path.join(cwd, 'CLAUDE.md'), 'Project instructions (CLAUDE.md)');
  add(path.join(cwd, '.claude', 'CLAUDE.md'), 'Project instructions (.claude/CLAUDE.md)');
  add(path.join(cwd, 'CLAUDE.local.md'), 'Local instructions (CLAUDE.local.md)');
  add(path.join(paths.claudeDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), 'memory', 'MEMORY.md'), 'Built-in memory index (MEMORY.md)');
  try {
    for (const rule of fs.readdirSync(path.join(cwd, '.claude', 'rules'))) {
      if (rule.endsWith('.md')) add(path.join(cwd, '.claude', 'rules', rule), `Rule: ${rule}`);
    }
  } catch {
    // no rules directory
  }

  // If the file gets into the shared repo, it affects everyone's sessions on the team.
  if (localRead.ok && localRead.exists) {
    try {
      execFileSync('git', ['-C', cwd, 'check-ignore', '-q', file], { stdio: 'ignore' });
    } catch (err) {
      // Exit code 1: it's a repo but the file isn't ignored. Other codes: not a repo.
      if ((err as { status?: number }).status === 1) {
        warnings.push('`.claude/settings.local.json` is not ignored by git. If committed, it affects everyone on the team; add it to `.gitignore`.');
      }
    }
  }

  const backup = backupPath(cwd, paths);
  return {
    cwd,
    localSettingsPath: file,
    exists: localRead.ok && localRead.exists,
    backupPath: fs.existsSync(backup) ? backup : null,
    heavyTools,
    connectors,
    servers,
    plugins,
    instructions,
    warnings,
  };
}

export interface LoadBlocks {
  /** Servers turned off in another layer, with the reason */
  servers: Map<string, string>;
  /** Reason, if claude.ai connectors are turned off wholesale */
  connectors: string | null;
}

/**
 * Servers that can't be turned on at session start. Deny lists are merged across settings
 * layers, so settings passed by the launcher can't turn them back on (docs/09, A8).
 */
export function readLoadBlocks(cwd: string, paths: ProjectConfigPaths): LoadBlocks {
  const layers: Array<[string, Settings]> = [];
  for (const [label, file] of [
    ['Off in project settings', localPath(cwd)],
    ['Off in shared project settings', path.join(cwd, '.claude', 'settings.json')],
    ['Off in user settings', path.join(paths.claudeDir, 'settings.json')],
  ] as const) {
    const read = readJson(file);
    if (read.ok) layers.push([label, read.value]);
  }
  const servers = new Map<string, string>();
  let connectors: string | null = null;
  for (const [label, s] of layers) {
    for (const name of deniedServers(s)) if (!servers.has(name)) servers.set(name, label);
    if (!connectors && String(s.env?.[CONNECTORS_ENV] ?? '').toLowerCase() === 'false') connectors = label;
  }
  // Servers turned off for this project in the `/mcp` screen are stored in ~/.claude.json.
  const claudeJson = readJson(paths.claudeJson);
  const project = claudeJson.ok ? (claudeJson.value as { projects?: Record<string, { disabledMcpServers?: unknown }> }).projects?.[cwd] : undefined;
  for (const name of strings(project?.disabledMcpServers)) if (!servers.has(name)) servers.set(name, 'Turned off for this project via /mcp');
  return { servers, connectors };
}

/** Adds or removes elements in an array; leaves the order and content of other entries untouched. */
function withEntries<T>(list: T[], entries: T[], present: boolean, same: (a: T, b: T) => boolean): T[] {
  const rest = list.filter((item) => !entries.some((e) => same(item, e)));
  return present ? [...rest, ...entries] : rest;
}

/**
 * Applies a single change to the project's local settings file. Writes nothing if the file is
 * malformed. Before the first change, a copy of the original file is saved to AgentVan's directory.
 */
export function applyProjectConfig(cwd: string, change: ProjectConfigChange, paths: ProjectConfigPaths): ProjectConfigDTO {
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new ConfigError('Project directory not found.');
  const file = localPath(cwd);
  const read = readJson(file);
  if (!read.ok) throw new ConfigError(`Settings file is ${read.reason}; it can't be changed until fixed by hand.`);
  const settings: Settings = structuredClone(read.value);

  const sameString = (a: unknown, b: unknown) => a === b;
  switch (change.kind) {
    case 'heavyTools': {
      const deny = withEntries<unknown>(settings.permissions?.deny ?? [], HEAVY_TOOLS, change.off, sameString);
      settings.permissions = { ...settings.permissions, deny };
      break;
    }
    case 'connectors': {
      const env = { ...settings.env };
      if (change.off) env[CONNECTORS_ENV] = 'false';
      else delete env[CONNECTORS_ENV];
      settings.env = env;
      break;
    }
    case 'server': {
      if (!/^[\w .:@-]{1,80}$/.test(change.name)) throw new ConfigError('Invalid server name.');
      settings.deniedMcpServers = withEntries<unknown>(
        Array.isArray(settings.deniedMcpServers) ? settings.deniedMcpServers : [],
        [{ serverName: change.name }],
        change.off,
        (a, b) => (a as { serverName?: unknown })?.serverName === (b as { serverName?: unknown })?.serverName,
      );
      break;
    }
    case 'plugin': {
      if (!/^[\w.@:-]{1,120}$/.test(change.id)) throw new ConfigError('Invalid plugin ID.');
      const plugins = { ...settings.enabledPlugins };
      if (change.off) plugins[change.id] = false;
      else delete plugins[change.id];
      settings.enabledPlugins = plugins;
      break;
    }
    default:
      throw new ConfigError('Unknown change.');
  }

  // Remove emptied containers so no trace of AgentVan's additions remains.
  if (settings.permissions && Array.isArray(settings.permissions.deny) && settings.permissions.deny.length === 0) delete settings.permissions.deny;
  if (settings.permissions && Object.keys(settings.permissions).length === 0) delete settings.permissions;
  if (settings.env && Object.keys(settings.env).length === 0) delete settings.env;
  if (settings.enabledPlugins && Object.keys(settings.enabledPlugins).length === 0) delete settings.enabledPlugins;
  if (Array.isArray(settings.deniedMcpServers) && settings.deniedMcpServers.length === 0) delete settings.deniedMcpServers;

  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The backup is taken only on the first change. If the file doesn't exist yet, an empty object
  // is written so that AgentVan's own content isn't mistaken for the "original" on a later change.
  const backup = backupPath(cwd, paths);
  if (!fs.existsSync(backup)) {
    fs.mkdirSync(paths.backupDir, { recursive: true, mode: 0o700 });
    if (read.exists) fs.copyFileSync(file, backup);
    else fs.writeFileSync(backup, '{}\n');
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  fs.renameSync(tmp, file);

  return readProjectConfig(cwd, paths);
}
