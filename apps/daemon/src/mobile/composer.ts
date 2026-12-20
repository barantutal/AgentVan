import { execFile } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify, stripVTControlCharacters } from 'node:util';
import type { Tmux } from '../tmux.ts';

type Target = Pick<Tmux, 'inspectPane' | 'pasteText' | 'agentKey'>;
type Pane = Awaited<ReturnType<Target['inspectPane']>>;
const run = promisify(execFile);

// The foreground command reported by tmux on macOS is often the launcher shell.
// Check the actual agent child, allowing one Node wrapper for npm installations.
export async function agentPid(root: number, agent: string) {
  const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,comm='], { timeout: 1500, maxBuffer: 4 * 1024 * 1024 });
  const rows = stdout.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    return m ? [{ pid: Number(m[1]), parent: Number(m[2]), name: path.basename(m[3]!), command: m[3]! }] : [];
  });
  const wrappers = new Set(rows.filter((p) => p.parent === root && p.name === 'node').map((p) => p.pid));
  return rows.find(
    (p) =>
      (p.pid === root || p.parent === root || wrappers.has(p.parent)) &&
      (agent === 'codex'
        ? p.name === 'codex'
        : p.name === 'claude' || /\/claude\/versions\/\d+\.\d+\.\d+$/.test(p.command)),
  )?.pid;
}

const busy = (pane: Pane) =>
  /\besc to (?:interrupt|stop)\b/i.test(stripVTControlCharacters(pane.lines.slice(-10).join('\n')));

function composer(pane: Pane, agent: string) {
  const marker = agent === 'codex' ? '›' : '❯';
  const lines = pane.lines.slice(0, pane.y + 1).map(stripVTControlCharacters);
  const start = lines.findLastIndex((l) => l.startsWith(marker));
  if (pane.y >= pane.lines.length || start < 0 || start < pane.lines.length - 22 || busy(pane)) return;
  const first = lines[start]!.slice(1).trim();
  // A cursor at the start of a multiline draft must not be treated as a blank composer.
  const below = stripVTControlCharacters(pane.lines[pane.y + 1] ?? '').trim();
  if (below && !/^─+$/.test(below)) return;
  const placeholder =
    pane.x === 2 && start === pane.y && /[›❯](?:\x1b\[0?m)?\s*\x1b\[(?:2|90|38;[\d;]+)m/.test(pane.lines[start]!);
  return {
    empty: start === pane.y && pane.x === 2 && (!first || placeholder),
    text: [first, ...lines.slice(start + 1)].join('').replace(/\s/g, ''),
  };
}

export async function deliver(
  tmux: Target,
  terminal: string,
  agent: string,
  text: string | undefined,
  current: () => boolean,
  pidFor = agentPid,
) {
  if (!/^t[0-9a-f]{8}$/.test(terminal) || !['claude-code', 'codex'].includes(agent)) return false;
  const before = await tmux.inspectPane(terminal);
  const pid = await pidFor(before.pid, agent);
  if (!pid || !current()) return false;
  if (text === undefined) {
    if (!busy(before)) return false;
    await tmux.agentKey(before.id, 'Escape');
    return true;
  }
  if (!composer(before, agent)?.empty) return false;
  await tmux.pasteText(before.id, text, current);
  // The desktop may have started typing or opened a dialog. Submit only the exact visible draft.
  for (const wait of [160, 300, 500]) {
    await delay(wait);
    const after = await tmux.inspectPane(terminal);
    if (after.id !== before.id || after.pid !== before.pid || !current()) return false;
    const draft = composer(after, agent);
    if (!draft || draft.empty || draft.text !== text.replace(/\s/g, '')) continue;
    if ((await pidFor(after.pid, agent)) !== pid || !current()) return false;
    await tmux.agentKey(before.id, 'Enter');
    return true;
  }
  return false;
}
