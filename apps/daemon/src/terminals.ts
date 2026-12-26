import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EFFORT_CHOICES,
  HANDOFF_BUDGETS,
  isShellTerminal,
  LAUNCH_PROFILES,
  type LaunchRequest,
  type LaunchResponse,
  type LoadSelection,
  type PermissionMode,
  type TerminalDTO,
} from '@agentvan/shared';
import * as pty from 'node-pty';
import type { AgentAdapter } from './adapters/types.ts';
import type { SessionService } from './sessions.ts';
import type { Store, TerminalLaunch } from './store.ts';
import type { Tmux } from './tmux.ts';
import { agentPid, deliver } from './mobile/composer.ts';
import { expandHome, nowIso, shellQuote } from './util.ts';

const PERMISSION_MODES: readonly PermissionMode[] = ['manual', 'acceptEdits', 'auto', 'plan'];
const MODEL_NAME = /^[A-Za-z0-9._\-[\]]{1,64}$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class LaunchError extends Error {}

const NAME = /^[\w .:@/+-]{1,120}$/u;

/** Validates the custom selection from the client; names reach the agent as flags or settings. */
function validLoad(raw: unknown): LoadSelection {
  if (!raw || typeof raw !== 'object') throw new LaunchError('The custom profile requires a selection.');
  const r = raw as Record<string, unknown>;
  const names = (key: string): string[] => {
    const v = r[key];
    if (!Array.isArray(v) || v.length > 200 || !v.every((x) => typeof x === 'string' && NAME.test(x))) {
      throw new LaunchError(`Invalid selection: ${key}`);
    }
    return [...new Set(v as string[])];
  };
  if (typeof r.otherTools !== 'boolean' || typeof r.chrome !== 'boolean') throw new LaunchError('Invalid selection.');
  return { servers: names('servers'), tools: names('tools'), offPlugins: names('offPlugins'), otherTools: r.otherTools, chrome: r.chrome };
}

/** Lifecycle of terminals (tmux sessions). */
export class TerminalManager {
  private readonly starting = new Set<string>();
  private readonly launching = new Map<string, Promise<void>>();
  private reconciling: Promise<Set<string>> | null = null;
  /** Consecutive listings that found no tmux server */
  private serverMissing = 0;

  constructor(
    private readonly tmux: Tmux,
    private readonly store: Store,
    private readonly sessions: SessionService,
    private readonly adapters: Map<string, AgentAdapter>,
    private readonly gate?: import('./launch-gate.ts').LaunchGate,
  ) {
    gate?.register(() => this.store.listTerminals({ openOnly: true }).map(t => {
      const id = 'terminal:' + t.id;
      if (isShellTerminal(t)) return { id, kind: 'shell', label: t.id };
      return {
        id, kind: 'terminal', label: t.agentKind + ' · ' + t.id,
        stop: async () => {
          await this.launching.get(t.id);
          const current = this.store.getTerminal(t.id);
          if (!current || current.createdAt !== t.createdAt || current.agentKind !== t.agentKind) return 'unsupported';
          const session = current.currentSessionId && this.store.getSession(current.currentSessionId);
          if (session && (session.origin !== 'panel' || session.terminalId !== t.id || session.agentKind !== t.agentKind)) {
            return 'unsupported';
          }
          const result = await this.tmux.stopAgentSession(t.id);
          if (result === 'stopped' && !current.closedAt) this.sessions.terminalClosed(t.id);
          return result;
        },
      };
    }));
  }

  async create(req: LaunchRequest, stillAllowed?: () => boolean): Promise<LaunchResponse> {
    const agentKind = req.agentKind ?? 'claude-code';
    if (agentKind === 'shell') return this.createShell(req.cwd);
    const allowed = this.gate?.permit();
    if (allowed && !allowed()) throw new LaunchError('Agent launches are locked.');

    const adapter = this.adapters.get(agentKind);
    if (!adapter) throw new LaunchError(`Unknown agent: ${agentKind}`);
    if (agentKind === 'codex' && !(await adapter.detect()).installed) throw new LaunchError('Codex CLI is not installed. Install it and sign in first.');
    if (agentKind === 'gemini' && !(await adapter.detect()).installed) {
      throw new LaunchError('Gemini CLI is not installed. Install it with: npm install -g @google/gemini-cli');
    }
    if (agentKind === 'antigravity' && !(await adapter.detect()).installed) {
      throw new LaunchError('Antigravity CLI is not installed. Install it with: curl -fsSL https://antigravity.google/cli/install.sh | bash');
    }
    if (req.resumeSessionId && this.store.ownsChat(req.resumeSessionId)) {
      throw new LaunchError('Open this conversation in Chat Preview.');
    }
    if (req.resumeSessionId && this.store.getSession(req.resumeSessionId)?.agentKind !== agentKind) throw new LaunchError('Session belongs to a different agent or does not exist.');

    if (typeof req.cwd !== 'string' || !req.cwd.trim()) throw new LaunchError('Project directory is required.');
    const cwd = path.resolve(expandHome(req.cwd.trim()));
    let stat: fs.Stats;
    try {
      stat = fs.statSync(cwd);
    } catch {
      throw new LaunchError(`Directory not found: ${cwd}`);
    }
    if (!stat.isDirectory()) throw new LaunchError(`Not a directory: ${cwd}`);

    if (req.model !== undefined && !MODEL_NAME.test(req.model)) throw new LaunchError('Invalid model name.');
    if (req.effort !== undefined && !EFFORT_CHOICES.some((c) => c.value === req.effort) && !(agentKind === 'codex' && ['minimal', 'none', 'ultra'].includes(req.effort))) {
      throw new LaunchError('Invalid effort level.');
    }
    if (req.permissionMode !== undefined && !PERMISSION_MODES.includes(req.permissionMode)) {
      throw new LaunchError('Invalid permission mode.');
    }
    if (req.codexDisplayMode !== undefined && (agentKind !== 'codex' || !['fullscreen', 'inline'].includes(req.codexDisplayMode))) {
      throw new LaunchError('Invalid Codex display mode.');
    }
    if (agentKind !== 'claude-code' && req.profile && req.profile !== 'full') {
      throw new LaunchError('This option is specific to Claude Code.');
    }
    if (req.resumeSessionId !== undefined && !SESSION_ID.test(req.resumeSessionId)) {
      throw new LaunchError('Invalid session id.');
    }
    if (req.prompt !== undefined && req.prompt.includes('\0')) {
      throw new LaunchError('Initial prompt contains unsupported control characters.');
    }
    if (req.prompt !== undefined && req.prompt.length > HANDOFF_BUDGETS.terminal.detailed.hardMaxChars) {
      throw new LaunchError('Initial prompt is too long.');
    }
    if (req.profile !== undefined && !LAUNCH_PROFILES.includes(req.profile)) throw new LaunchError('Invalid profile.');
    const profile = req.profile ?? 'full';
    const load = profile === 'custom' ? validLoad(req.load) : null;

    const sessionId = req.resumeSessionId ?? (adapter.capabilities.presetSessionId ? crypto.randomUUID() : null);
    const terminal: TerminalDTO = {
      id: `t${crypto.randomBytes(4).toString('hex')}`,
      agentKind,
      cwd,
      profile,
      load,
      currentSessionId: sessionId,
      createdAt: nowIso(),
      closedAt: null,
    };
    const launch: TerminalLaunch = {
      model: req.model,
      effort: req.effort,
      permissionMode: req.permissionMode,
      codexDisplayMode: req.codexDisplayMode,
    };
    // Agent detection may have yielded while the desktop revoked a phone's project.
    if ((allowed && !allowed()) || (stillAllowed && !stillAllowed())) throw new LaunchError('Task access changed.');
    await this.createTerminal(terminal, launch, () =>
      this.start(adapter, terminal, launch, { resume: req.resumeSessionId, initialPrompt: req.prompt, allowed }));
    return { terminal: this.store.getTerminal(terminal.id) ?? terminal, sessionId };
  }

  /** Creates a plain interactive shell terminal backed by its own tmux session. */
  private async createShell(rawCwd?: string): Promise<LaunchResponse> {
    let cwd: string;
    if (typeof rawCwd === 'string' && rawCwd.trim()) {
      cwd = path.resolve(expandHome(rawCwd.trim()));
      let stat: fs.Stats;
      try {
        stat = fs.statSync(cwd);
      } catch {
        throw new LaunchError(`Directory not found: ${cwd}`);
      }
      if (!stat.isDirectory()) throw new LaunchError(`Not a directory: ${cwd}`);
    } else {
      cwd = os.homedir();
    }

    const terminal: TerminalDTO = {
      id: `t${crypto.randomBytes(4).toString('hex')}`,
      agentKind: 'shell',
      cwd,
      profile: 'full',
      load: null,
      currentSessionId: null,
      createdAt: nowIso(),
      closedAt: null,
    };
    await this.createTerminal(terminal, {}, () => this.startShell(terminal));
    return { terminal: this.store.getTerminal(terminal.id) ?? terminal, sessionId: null };
  }

  private async createTerminal(terminal: TerminalDTO, launch: TerminalLaunch, start: () => Promise<void>) {
    this.starting.add(terminal.id);
    try {
      this.store.saveTerminal(terminal, launch);
      await start();
    } finally {
      this.starting.delete(terminal.id);
    }
  }

  /** Starts a plain interactive login shell in a new tmux session. Closes the terminal if that fails. */
  private async startShell(terminal: TerminalDTO): Promise<void> {
    try {
      // Do not pass AGENTVAN_TERMINAL_ID: commands run inside a plain shell must not bind agent hooks to this tab.
      await this.tmux.newSession({
        id: terminal.id,
        cwd: terminal.cwd,
        env: {},
      });
    } catch (err) {
      this.sessions.terminalClosed(terminal.id);
      throw err;
    }
  }

  /** Starts the agent of a saved terminal in a new tmux session. Closes the terminal if that fails. */
  private async start(
    adapter: AgentAdapter,
    terminal: TerminalDTO,
    launch: TerminalLaunch,
    o: { resume?: string; initialPrompt?: string; restoring?: boolean; allowed?: () => boolean },
  ): Promise<void> {
    const { id: terminalId, cwd, profile, load } = terminal;
    const sessionId = terminal.currentSessionId;
    try {
      // Turning off all but the selected servers requires knowing which servers exist.
      const knownServers = load && load.servers.length > 0 ? await adapter.knownServers?.(cwd) : undefined;
      const spec = adapter.buildLaunch({
        cwd,
        sessionId: sessionId ?? '',
        resume: o.resume,
        ...launch,
        profile,
        load: load ?? undefined,
        knownServers,
        initialPrompt: o.initialPrompt,
      });

      // If the agent exits with an error code, keep the window open so the user can see the error.
      const agent = [spec.command, ...spec.args].map(shellQuote).join(' ');
      const shellCommand =
        `${agent}; code=$?; if [ "$code" -ne 0 ]; then echo; ` +
        `${shellQuote(this.tmux.bin || 'tmux')} set-option -t ${shellQuote(terminalId)} @agentvan_exit "$code" 2>/dev/null; ` +
        `echo "[agentvan] Agent exited with code $code. Press Enter to close the window."; read _; fi`;

      if (Buffer.byteLength(shellCommand) > HANDOFF_BUDGETS.terminal.maxCommandBytes) {
        throw new LaunchError('Initial prompt exceeds safe shell command size after quoting.');
      }

      if (o.allowed && !o.allowed()) throw new LaunchError('Agent launches are locked.');
      if (sessionId) this.sessions.registerLaunch({
        sessionId, terminalId, agentKind: terminal.agentKind, cwd, resumed: Boolean(o.resume),
        restoreCreatedAt: o.restoring ? terminal.createdAt : undefined,
      });
      const launching = this.tmux.newSession({
        id: terminalId,
        cwd,
        shellCommand,
        env: { ...spec.env, AGENTVAN_TERMINAL_ID: terminalId },
      });
      this.launching.set(terminalId, launching);
      try { await launching; }
      finally { this.launching.delete(terminalId); }
    } catch (err) {
      this.sessions.terminalClosed(terminalId);
      throw err;
    }
  }

  phoneInput(terminal: string, agent: string, text: string | undefined, current: () => boolean) {
    const allowed = this.gate?.permit();
    return deliver(this.tmux, terminal, agent, text, () => current() && (text === undefined || !allowed || allowed()), agentPid, () => {
      const id = this.store.getTerminal(terminal)?.currentSessionId;
      if (id) this.sessions.turnInterrupted(id);
    });
  }

  async kill(id: string): Promise<void> {
    await this.tmux.killSession(id);
    if ((await this.tmux.listSessions())?.includes(id)) throw new Error('Terminal is still running.');
    this.sessions.terminalClosed(id);
  }

  /** Attaches the browser terminal to the tmux session. Each connection is a separate tmux client. */
  attach(id: string, cols: number, rows: number): pty.IPty {
    const { file, args, env } = this.tmux.attachCommand(id);
    return pty.spawn(file, args, {
      name: 'xterm-256color',
      cols: clamp(cols, 20, 500),
      rows: clamp(rows, 5, 300),
      cwd: os.homedir(),
      env,
    });
  }

  /**
   * Syncs the database with the actual state in tmux and returns the live terminal ids.
   *
   * A terminal whose tmux session is gone while the server runs has closed (the agent
   * exited or the user closed it). If the server itself is gone, it was killed (reboot,
   * crash; the server is configured not to exit when empty): the terminals that were open
   * are started again under the same id, resuming their sessions.
   *
   * `restoreAfter`: how many consecutive listings must find the server gone before
   * restoring. At daemon start it is 1; while running, a short grace keeps a dying system
   * (shutdown in progress) from starting agents.
   */
  async reconcile(o: { restoreAfter?: number } = {}): Promise<Set<string>> {
    // Restoring takes a while; an overlapping run would see a half-restored server and close the rest.
    this.reconciling ??= this.reconcileOnce(o.restoreAfter ?? RESTORE_AFTER_LISTINGS).finally(() => {
      this.reconciling = null;
    });
    return this.reconciling;
  }

  private async reconcileOnce(restoreAfter: number): Promise<Set<string>> {
    // A launch may finish while tmux is listing. Only reconcile terminals already started at snapshot time.
    const eligible = new Set(this.store.listTerminals({ openOnly: true })
      .filter(t => !this.starting.has(t.id)).map(t => t.id));
    const failed = new Set<string>();
    const allowed = this.gate?.permit();
    const listed = await this.tmux.listSessions(failed);
    if (listed === null) {
      this.serverMissing += 1;
      return this.serverMissing >= restoreAfter ? this.restoreAll(eligible, allowed) : new Set();
    }
    this.serverMissing = 0;
    const live = new Set(listed);
    const open = this.store.listTerminals({ openOnly: true });
    const hasLiveShell = open.some((terminal) => isShellTerminal(terminal) && live.has(terminal.id));
    const paths = hasLiveShell && typeof this.tmux.listSessionPaths === 'function' ? await this.tmux.listSessionPaths() : null;
    for (const terminal of open) {
      if (!eligible.has(terminal.id)) continue;
      if (!live.has(terminal.id)) {
        this.sessions.terminalClosed(terminal.id, true);
        continue;
      }
      if (!isShellTerminal(terminal) && failed.has(terminal.id)) this.sessions.agentFailed(terminal.id);
      if (isShellTerminal(terminal) && paths) {
        const liveCwd = paths.get(terminal.id);
        if (liveCwd && liveCwd !== terminal.cwd && isDirectory(liveCwd)) {
          this.store.saveTerminal({ ...terminal, cwd: liveCwd });
        }
      }
    }
    return live;
  }

  /** Starts every open terminal again; ones that can't be resumed are closed. */
  private async restoreAll(eligible: Set<string>, allowed?: () => boolean): Promise<Set<string>> {
    this.serverMissing = 0;
    const restored = new Set<string>();
    for (const terminal of this.store.listTerminals({ openOnly: true })) {
      if (!eligible.has(terminal.id)) continue;
      if (isShellTerminal(terminal)) {
        const cwd = isDirectory(terminal.cwd) ? terminal.cwd : os.homedir();
        const next = cwd === terminal.cwd ? terminal : { ...terminal, cwd };
        if (next !== terminal) this.store.saveTerminal(next);
        try {
          await this.startShell(next);
          restored.add(terminal.id);
        } catch (err) {
          console.warn(`[terminals] could not restore ${terminal.id}:`, err instanceof Error ? err.message : err);
        }
        continue;
      }
      const adapter = this.adapters.get(terminal.agentKind);
      const sessionId = terminal.currentSessionId;
      if ((allowed && !allowed()) || !adapter?.capabilities.resume || !sessionId || !isDirectory(terminal.cwd)) {
        this.sessions.terminalClosed(terminal.id);
        continue;
      }
      try {
        await this.start(adapter, terminal, this.store.terminalLaunch(terminal.id), { resume: sessionId, restoring: true, allowed });
        restored.add(terminal.id);
      } catch (err) {
        console.warn(`[terminals] could not restore ${terminal.id}:`, err instanceof Error ? err.message : err);
      }
    }
    if (restored.size) console.log(`[terminals] restored ${restored.size} terminal(s) after the tmux server was lost`);
    return restored;
  }
}

/** Consecutive listings (one per reconcile tick) without a tmux server before terminals are restored. */
const RESTORE_AFTER_LISTINGS = 2;

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
