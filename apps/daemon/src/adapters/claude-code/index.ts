import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgentModelChoice } from '@agentvan/shared';
import type { AgentAdapter, InstallContext, LaunchOptions, LaunchSpec } from '../types.ts';
import { defaultBinDirs, findBin } from '../../util.ts';
import { addUsageStatusLine } from './usage.ts';
import { parseHook } from './hooks.ts';
import { inspectTranscript } from './inspect.ts';
import { listNativeMemory } from './memory.ts';
import { CLAUDE_FALLBACK_MODELS, probeClaudeModels, readClaudeModelsCache, writeClaudeModelsCache } from './models.ts';
import { writePlugin } from './plugin.ts';
import { createLaunchOptions } from './launch-options.ts';
import { CORE_TOOLS, HEAVY_TOOLS, loadArgs } from './profiles.ts';
import { applyProjectConfig, defaultPaths, readProjectConfig } from './project-config.ts';
import { foldLine, readItems } from './transcript.ts';

const run = promisify(execFile);

const SESSION_FILE = /^[^/]+\/[^/]+\.jsonl$/;
const MODELS_TTL_MS = 5 * 60 * 1000;

export function createClaudeCodeAdapter(opts: {
  projectsDir: string;
  usagePort?: () => number | undefined;
  pluginDir: string;
  mcpConfigPath: string;
  /** Directory holding the original versions of project settings files */
  backupDir: string;
  /** Optional path to persist the last discovered Claude model catalog across restarts */
  modelsCachePath?: string;
}): AgentAdapter {
  let bin = 'claude';
  let detected = false;
  const initialDiskModels = readClaudeModelsCache(opts.modelsCachePath);
  // Seed from disk with `at: 0` so the first request returns instantly while triggering one background refresh.
  let cachedModels: { at: number; list: AgentModelChoice[] } | null = initialDiskModels
    ? { at: 0, list: initialDiskModels }
    : null;
  let inFlightModels: Promise<AgentModelChoice[]> | null = null;
  const launchOptions = createLaunchOptions(
    () => bin,
    () => defaultPaths(opts.backupDir),
  );

  async function refreshModels(adapter: AgentAdapter): Promise<AgentModelChoice[]> {
    if (inFlightModels) return inFlightModels;
    inFlightModels = (async () => {
      if (!detected && !(await adapter.detect()).installed) return cachedModels?.list ?? [];
      try {
        const list = await probeClaudeModels(bin);
        if (list.length > 0) {
          cachedModels = { at: Date.now(), list };
          writeClaudeModelsCache(opts.modelsCachePath, list);
          return list;
        }
        return cachedModels?.list ?? CLAUDE_FALLBACK_MODELS;
      } catch {
        return cachedModels?.list ?? CLAUDE_FALLBACK_MODELS;
      } finally {
        inFlightModels = null;
      }
    })();
    return inFlightModels;
  }

  return {
    kind: 'claude-code',
    capabilities: {
      liveEvents: true,
      presetSessionId: true,
      resume: true,
      contextInjection: true,
      mcp: true,
      costReporting: true,
    },

    async detect() {
      const nativeBin = path.join(os.homedir(), '.local', 'bin', 'claude');
      let found: string | null = null;
      try {
        fs.accessSync(nativeBin, fs.constants.X_OK);
        if (fs.statSync(nativeBin).isFile()) found = nativeBin;
      } catch {
        // fall back to PATH and standard dirs
      }
      found ??= findBin('claude', defaultBinDirs());
      if (!found) {
        detected = false;
        return { installed: false };
      }
      bin = found;
      detected = true;
      const version = await run(bin, ['--version']).then(
        (r) => r.stdout.trim(),
        () => undefined,
      );
      return { installed: true, bin, version };
    },

    async listModels() {
      if (cachedModels && Date.now() - cachedModels.at < MODELS_TTL_MS) return cachedModels.list;
      if (cachedModels && cachedModels.list.length > 0) {
        void refreshModels(this);
        return cachedModels.list;
      }
      return refreshModels(this);
    },

    async install(ctx: InstallContext) {
      writePlugin(ctx);
    },

    buildLaunch(o: LaunchOptions): LaunchSpec {
      const args = ['--plugin-dir', opts.pluginDir];
      if (o.resume) args.push('--resume', o.resume);
      else args.push('--session-id', o.sessionId);
      if (o.model) args.push('--model', o.model);
      if (o.effort) args.push('--effort', o.effort);
      if (o.permissionMode) args.push('--permission-mode', o.permissionMode);
      if (o.profile === 'custom' && o.load) {
        args.push(...loadArgs(o.load, o.knownServers ?? [], opts.mcpConfigPath));
      } else if (o.profile === 'lean' || o.profile === 'core') {
        // The user's MCP servers are not loaded; only the memory server remains.
        args.push('--strict-mcp-config', '--mcp-config', opts.mcpConfigPath);
        if (o.profile === 'lean') args.push('--disallowedTools', HEAVY_TOOLS.join(','));
        // The core list includes ToolSearch; without it MCP tools can't be deferred and
        // all load upfront (measured: 191,274 tokens instead of 18,043).
        else args.push('--tools', CORE_TOOLS.join(','), '--no-chrome');
      }
      const port = opts.usagePort?.();
      if (port) addUsageStatusLine(args, o.cwd, path.dirname(opts.projectsDir), port);
      // Everything after `--` is the prompt; a prompt starting with a dash isn't taken for a flag.
      if (o.initialPrompt?.trim()) args.push('--', o.initialPrompt);
      return { command: bin, args };
    },

    parseEvent(payload, headers) {
      return parseHook(payload, headers, new Date().toISOString());
    },

    transcriptRoot: opts.projectsDir,

    isSessionTranscript(relativePath) {
      // Subagent transcripts (<session>/subagents/...) are not top-level sessions.
      return SESSION_FILE.test(relativePath.split(path.sep).join('/'));
    },

    sessionIdFromTranscript(filePath) {
      return path.basename(filePath, '.jsonl');
    },

    async listTranscripts() {
      const out: string[] = [];
      let projects: fs.Dirent[];
      try {
        projects = await fs.promises.readdir(opts.projectsDir, { withFileTypes: true });
      } catch {
        return out;
      }
      for (const dir of projects) {
        if (!dir.isDirectory()) continue;
        const full = path.join(opts.projectsDir, dir.name);
        let files: string[];
        try {
          files = await fs.promises.readdir(full);
        } catch {
          continue;
        }
        for (const f of files) if (f.endsWith('.jsonl')) out.push(path.join(full, f));
      }
      return out;
    },

    // Claude Code shows this hint on the bottom line while working (verified on 2.1.326).
    inferBusy(screenTail) {
      if (!screenTail.trim()) return null;
      return /esc to interrupt/i.test(screenTail);
    },

    foldLine,
    readItems,

    inspect: inspectTranscript,
    readLaunchOptions: (cwd) => launchOptions.read(cwd),
    knownServers: (cwd) => launchOptions.knownServers(cwd),
    readProjectConfig: (cwd) => readProjectConfig(cwd, defaultPaths(opts.backupDir)),
    applyProjectConfig: (cwd, change) => applyProjectConfig(cwd, change, defaultPaths(opts.backupDir)),

    listNativeMemory: () => listNativeMemory(opts.projectsDir),
    // Claude Code loads the first 200 lines or 25 KB of MEMORY.md (per its documentation).
    nativeMemoryIndexLimit: { lines: 200, bytes: 25_000 },
  };
}
