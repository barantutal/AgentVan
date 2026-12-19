import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Standard binary search directories for GUI/daemon processes where shell profile managers may not be on PATH. */
export function defaultBinDirs(home: string = os.homedir()): string[] {
  const nvmRoot = path.join(home, '.nvm', 'versions', 'node');
  let nvmBins: string[] = [];
  try {
    nvmBins = fs
      .readdirSync(nvmRoot)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((v) => path.join(nvmRoot, v, 'bin'));
  } catch {
    // nvm not installed
  }
  return [
    path.dirname(process.execPath),
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.volta', 'bin'),
    path.join(home, '.bun', 'bin'),
    ...nvmBins,
  ];
}

/** Looks for an executable on PATH, then in the given extra directories. */
export function findBin(name: string, extraDirs: string[] = []): string | null {
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter), ...extraDirs].filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // try the next directory
    }
  }
  return null;
}

// The daemon may have been started from inside a Claude Code session. If these variables
// leak into child sessions they think they are nested sessions. The TMUX variables also
// trigger tmux's nesting warning.
const LEAKY_ENV = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'TMUX',
  'TMUX_PANE',
];

export function cleanEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || LEAKY_ENV.includes(key)) continue;
    out[key] = value;
  }
  return out;
}

/** Safe single-quote quoting for a POSIX shell */
export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_\/.:=@%+,-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export const nowIso = () => new Date().toISOString();

export function clipJson(value: unknown, maxChars: number): string {
  const text = JSON.stringify(value) ?? 'null';
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}
