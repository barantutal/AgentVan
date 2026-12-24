import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { LaunchAgent } from '@agentvan/shared';
import type { SessionService } from './sessions.ts';
import type { Store } from './store.ts';

const run = promisify(execFile);

/** How many consecutive ticks without a matching process before an external session is marked ended. */
const EXIT_CONFIRM_TICKS = 2;
/** Grace window after a fresh live hook so a momentary ps/lsof race never closes an active session. */
const HOOK_GRACE_MS = 15_000;

const UUID_RE = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

export interface ProcEntry {
  pid: number;
  ppid: number;
  args: string;
}

export interface ExternalAgentProcess {
  pid: number;
  agentKind: LaunchAgent;
  sessionId?: string;
  cwd?: string;
  host: string | null;
}

export interface ProcessProbe {
  listProcesses(): Promise<ProcEntry[]>;
  resolveCwds(pids: number[]): Promise<Map<number, string>>;
}

/** Parses `ps -axo pid=,ppid=,args=` output into process entries. */
export function parsePsOutput(stdout: string): ProcEntry[] {
  const out: ProcEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) continue;
    out.push({ pid, ppid, args: match[3]!.trim() });
  }
  return out;
}

/** Parses `lsof -a -p ... -d cwd -Fn` output into a pid -> cwd map. */
export function parseLsofCwds(stdout: string): Map<number, string> {
  const map = new Map<number, string>();
  let currentPid: number | null = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const prefix = rawLine[0];
    const value = rawLine.slice(1);
    if (prefix === 'p') {
      const parsed = Number(value);
      currentPid = Number.isSafeInteger(parsed) ? parsed : null;
    } else if (prefix === 'n' && currentPid !== null && value.startsWith('/')) {
      map.set(currentPid, value);
    }
  }
  return map;
}

function firstArgTokens(args: string): string[] {
  // Split conservatively on whitespace; sufficient for matching CLI binaries and flags.
  return args.trim().split(/\s+/).filter(Boolean);
}

function flagValue(tokens: string[], flag: string): string | undefined {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === flag && tokens[i + 1]) return tokens[i + 1];
    if (tok.startsWith(`${flag}=`)) return tok.slice(flag.length + 1);
  }
  return undefined;
}

function extractUuid(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return UUID_RE.exec(value)?.[1];
}

function isRuntimeBin(base: string): boolean {
  return base === 'node' || base === 'nodejs' || base === 'bun' || base === 'deno';
}

function executableBase(tokens: string[]): { bin: string; rest: string[] } | null {
  if (!tokens.length) return null;
  const first = path.basename(tokens[0]!).toLowerCase();
  if (!isRuntimeBin(first)) return { bin: first, rest: tokens.slice(1) };

  // When launched via node/bun, inspect the script path (first non-flag token).
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.startsWith('-')) continue;
    const lower = tok.toLowerCase();
    const base = path.basename(lower);
    if (base === 'claude' || lower.includes('claude-code')) return { bin: 'claude', rest: tokens.slice(i + 1) };
    if (base === 'codex' || lower.includes('/@openai/codex/')) return { bin: 'codex', rest: tokens.slice(i + 1) };
    if (base === 'gemini' || lower.includes('/@google/gemini-cli/')) return { bin: 'gemini', rest: tokens.slice(i + 1) };
    if (base === 'agy' || lower.includes('antigravity')) return { bin: 'agy', rest: tokens.slice(i + 1) };
    return null;
  }
  return null;
}

/**
 * Classifies whether a process command line is an interactive coding agent CLI
 * supported by AgentVan, returning its kind and any explicit session UUID flag.
 */
export function classifyAgentProcess(args: string): { agentKind: LaunchAgent; sessionId?: string } | null {
  if (!args || args.includes('external-hook.sh') || args.includes('mcp-bridge.sh') || args.includes('/hooks/')) {
    return null;
  }
  const tokens = firstArgTokens(args);
  const parsed = executableBase(tokens);
  if (!parsed) return null;
  const { bin, rest } = parsed;
  const hasAny = (...candidates: string[]) => candidates.some((c) => rest.includes(c));
  const firstSub = rest.find((t) => !t.startsWith('-'));

  if (bin === 'claude') {
    // Skip non-interactive / probe / helper invocations (including Chat, Summarizer, model probe).
    if (
      hasAny('-p', '--print', '--version', '-v', '--help', '-h', '--no-session-persistence') ||
      rest.includes('stream-json') ||
      (firstSub && ['mcp', 'doctor', 'update', 'plugin', 'install', 'config', 'migrate-installer'].includes(firstSub))
    ) {
      return null;
    }
    const sessionId = extractUuid(flagValue(rest, '--resume')) ?? extractUuid(flagValue(rest, '--session-id'));
    return { agentKind: 'claude-code', ...(sessionId ? { sessionId } : {}) };
  }

  if (bin === 'codex') {
    if (
      hasAny('--version', '-V', '--help', '-h') ||
      (firstSub && ['app-server', 'exec', 'login', 'logout', 'mcp', 'completion', 'features'].includes(firstSub))
    ) {
      return null;
    }
    let sessionId: string | undefined;
    if (firstSub === 'resume') {
      for (const tok of rest.slice(rest.indexOf('resume') + 1)) {
        const id = extractUuid(tok);
        if (id) {
          sessionId = id;
          break;
        }
      }
    }
    return { agentKind: 'codex', ...(sessionId ? { sessionId } : {}) };
  }

  if (bin === 'gemini') {
    if (
      hasAny('--version', '-v', '--help', '-h', '-p', '--prompt') ||
      rest.includes('stream-json') ||
      (firstSub && ['extensions', 'mcp', 'hooks'].includes(firstSub))
    ) {
      return null;
    }
    const sessionId = extractUuid(flagValue(rest, '--resume'));
    return { agentKind: 'gemini', ...(sessionId ? { sessionId } : {}) };
  }

  if (bin === 'agy') {
    if (
      hasAny('--version', '-v', '--help', '-h') ||
      (firstSub && ['acp', 'models', 'usage', 'mcp', 'plugin', 'plugins', 'login', 'logout'].includes(firstSub))
    ) {
      return null;
    }
    const sessionId = extractUuid(flagValue(rest, '--conversation'));
    return { agentKind: 'antigravity', ...(sessionId ? { sessionId } : {}) };
  }

  return null;
}

const HOST_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\bCursor\.app\b|\bCursor Helper\b|\/cursor\b/i, 'Cursor'],
  [/\bVisual Studio Code\.app\b|\bCode Helper\b|\/vscode\b|\bcode-insiders\b/i, 'VS Code'],
  [/\bWindsurf\.app\b|\bWindsurf Helper\b/i, 'Windsurf'],
  [/\bZed\.app\b|\/zed(?:\s|$)/i, 'Zed'],
  [/\biTerm\.app\b|\biTerm2\b|\biTermServer\b/i, 'iTerm2'],
  [/\bGhostty\.app\b|\/ghostty(?:\s|$)/i, 'Ghostty'],
  [/\bWarp\.app\b|\/warp(?:\s|$)/i, 'Warp'],
  [/\bWezTerm\.app\b|\bwezterm-gui\b|\bwezterm-mux-server\b/i, 'WezTerm'],
  [/\bAlacritty\.app\b|\/alacritty(?:\s|$)/i, 'Alacritty'],
  [/\bkitty\.app\b|\/kitty(?:\s|$)/i, 'Kitty'],
  [/\bHyper\.app\b/i, 'Hyper'],
  [/\/Terminal\.app\//i, 'Terminal'],
  [/\bIntelliJ IDEA\.app\b/i, 'IntelliJ'],
  [/\bWebStorm\.app\b/i, 'WebStorm'],
  [/\bPyCharm\.app\b/i, 'PyCharm'],
  [/\bGoLand\.app\b/i, 'GoLand'],
  [/\bRustRover\.app\b/i, 'RustRover'],
  [/\bCLion\.app\b/i, 'CLion'],
  [/\bPhpStorm\.app\b/i, 'PhpStorm'],
];

/** Infers the host terminal or IDE by walking the process ancestor chain. */
export function detectHostApp(pid: number, byPid: ReadonlyMap<number, ProcEntry>): string | null {
  let cursor = byPid.get(pid)?.ppid;
  let sawTmux = false;
  const visited = new Set<number>([pid]);
  for (let depth = 0; depth < 32 && cursor && cursor > 1; depth++) {
    if (visited.has(cursor)) break;
    visited.add(cursor);
    const proc = byPid.get(cursor);
    if (!proc) break;
    for (const [pattern, label] of HOST_PATTERNS) {
      if (pattern.test(proc.args)) return label;
    }
    if (/(?:^|\/)tmux(?:\s|$)/i.test(proc.args)) sawTmux = true;
    cursor = proc.ppid;
  }
  return sawTmux ? 'tmux' : null;
}

/** True if `pid` descends from the AgentVan daemon itself or AgentVan's dedicated tmux server. */
export function isAgentVanOwned(
  pid: number,
  byPid: ReadonlyMap<number, ProcEntry>,
  opts: { selfPid: number; tmuxSocket: string },
): boolean {
  let cursor: number | undefined = pid;
  const visited = new Set<number>();
  const socketPattern = new RegExp(`(?:^|\\s)-L\\s+${opts.tmuxSocket.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`);
  for (let depth = 0; depth < 32 && cursor && cursor > 1; depth++) {
    if (visited.has(cursor)) break;
    visited.add(cursor);
    if (cursor === opts.selfPid) return true;
    const proc = byPid.get(cursor);
    if (!proc) break;
    if (/(?:^|\/)tmux(?:\s|$)/.test(proc.args) && socketPattern.test(proc.args)) return true;
    cursor = proc.ppid;
  }
  return false;
}

function normalizePath(p: string): string {
  const trimmed = p.replace(/(.)\/+$/, '$1');
  try {
    return fs.realpathSync.native(trimmed);
  } catch {
    return trimmed;
  }
}

export const defaultProcessProbe: ProcessProbe = {
  async listProcesses() {
    if (process.platform === 'win32') return [];
    const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,args='], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 });
    return parsePsOutput(stdout);
  },

  async resolveCwds(pids) {
    const out = new Map<number, string>();
    if (!pids.length) return out;
    if (process.platform === 'linux') {
      await Promise.all(
        pids.map(async (pid) => {
          try {
            const cwd = await fs.promises.readlink(`/proc/${pid}/cwd`);
            if (cwd) out.set(pid, cwd);
          } catch {
            // process may have exited or belong to another user
          }
        }),
      );
      return out;
    }
    if (process.platform === 'darwin') {
      try {
        const { stdout } = await run('lsof', ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fn'], {
          timeout: 3000,
          maxBuffer: 1024 * 1024,
        });
        return parseLsofCwds(stdout);
      } catch {
        return out;
      }
    }
    return out;
  },
};

/**
 * Periodically inspects OS processes to track liveness and host application of coding
 * agent sessions started outside AgentVan. Complements live hooks and transcript watching:
 * - Keeps idle external sessions alive while their process is still running.
 * - Ends external sessions promptly after the external CLI exits.
 */
export class ExternalProcessMonitor {
  private readonly misses = new Map<string, number>();
  private readonly aliveIds = new Set<string>();
  private readonly selfPid: number;
  private running = false;

  constructor(
    private readonly store: Store,
    private readonly sessions: SessionService,
    private readonly opts: {
      tmuxSocket: string;
      enabled: () => boolean;
      probe?: ProcessProbe;
      selfPid?: number;
      now?: () => number;
    },
  ) {
    this.selfPid = opts.selfPid ?? process.pid;
  }

  /** True if the session matched a live external process on the last scan. */
  isAlive(sessionId: string): boolean {
    return this.aliveIds.has(sessionId);
  }

  async tick(): Promise<void> {
    if (this.running) return;
    if (!this.opts.enabled()) {
      this.misses.clear();
      this.aliveIds.clear();
      return;
    }
    this.running = true;
    try {
      const probe = this.opts.probe ?? defaultProcessProbe;
      let entries: ProcEntry[];
      try {
        entries = await probe.listProcesses();
      } catch {
        // If `ps` fails transiently, keep current state rather than falsely ending sessions.
        return;
      }

      const byPid = new Map<number, ProcEntry>();
      for (const entry of entries) byPid.set(entry.pid, entry);

      const candidates: Array<{ pid: number; agentKind: LaunchAgent; sessionId?: string; host: string | null }> = [];
      for (const entry of entries) {
        const classified = classifyAgentProcess(entry.args);
        if (!classified) continue;
        if (isAgentVanOwned(entry.pid, byPid, { selfPid: this.selfPid, tmuxSocket: this.opts.tmuxSocket })) continue;
        candidates.push({
          pid: entry.pid,
          agentKind: classified.agentKind,
          sessionId: classified.sessionId,
          host: detectHostApp(entry.pid, byPid),
        });
      }

      const cwds = candidates.length ? await probe.resolveCwds(candidates.map((c) => c.pid)) : new Map<number, string>();
      const processes: ExternalAgentProcess[] = candidates.map((c) => ({
        pid: c.pid,
        agentKind: c.agentKind,
        sessionId: c.sessionId,
        cwd: cwds.get(c.pid) ? normalizePath(cwds.get(c.pid)!) : undefined,
        host: c.host,
      }));

      const now = this.opts.now?.() ?? Date.now();
      const nextAlive = new Set<string>();

      for (const row of this.store.listSessions()) {
        if (row.origin !== 'external' || row.terminalId || row.summary?.codexSubagent) continue;
        if (this.store.ownsChat(row.id)) continue;

        const rowCwd = row.cwd ?? row.summary?.cwd ?? row.projectCwd;
        const normalizedRowCwd = rowCwd ? normalizePath(rowCwd) : null;

        // 1. Prefer an exact CLI session ID match (works even if the session was previously marked ended).
        let matched = processes.find((p) => p.agentKind === row.agentKind && p.sessionId === row.id);
        // 2. Otherwise match by agent + working directory for already-live sessions.
        if (!matched && row.status !== 'ended' && normalizedRowCwd) {
          matched = processes.find((p) => p.agentKind === row.agentKind && !p.sessionId && p.cwd === normalizedRowCwd);
        }
        // 3. If cwd resolution was unavailable for a running process of the same agent, avoid falsely ending the session.
        if (!matched && row.status !== 'ended') {
          const unresolved = processes.find((p) => p.agentKind === row.agentKind && !p.sessionId && p.cwd === undefined);
          if (unresolved) {
            nextAlive.add(row.id);
            this.misses.delete(row.id);
            continue;
          }
        }

        if (matched) {
          nextAlive.add(row.id);
          this.misses.delete(row.id);
          this.sessions.markExternalAlive(row.id, matched.host);
          continue;
        }

        if (row.status === 'ended') continue;

        // Protect freshly updated hook sessions against a brief ps/lsof race.
        const lastEventMs = row.lastEventAt ? Date.parse(row.lastEventAt) : Number.NaN;
        if (row.hookSeen && Number.isFinite(lastEventMs) && now - lastEventMs < HOOK_GRACE_MS) {
          continue;
        }

        const count = (this.misses.get(row.id) ?? 0) + 1;
        if (count >= EXIT_CONFIRM_TICKS) {
          this.misses.delete(row.id);
          this.sessions.markExternalEnded(row.id);
        } else {
          this.misses.set(row.id, count);
        }
      }

      this.aliveIds.clear();
      for (const id of nextAlive) this.aliveIds.add(id);
      for (const id of [...this.misses.keys()]) {
        const row = this.store.getSession(id);
        if (!row || row.status === 'ended' || row.origin !== 'external') this.misses.delete(id);
      }
    } finally {
      this.running = false;
    }
  }
}
