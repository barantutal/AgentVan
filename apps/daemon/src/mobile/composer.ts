import { execFile } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify, stripVTControlCharacters } from 'node:util';
import type { Tmux } from '../tmux.ts';

type Target = Pick<Tmux, 'inspectPane' | 'pasteText' | 'agentKey'>;
type Pane = Awaited<ReturnType<Target['inspectPane']>>;
const run = promisify(execFile);

export const supportsContinue = (agent: string) => ['claude-code', 'codex', 'gemini', 'antigravity'].includes(agent);

// npm starts Gemini as "node .../bin/gemini", sometimes with a second Node child.
// Only inspect the candidate process, and match the entry point, never a later prompt argument.
export function geminiCommand(args: string) {
  const entry = /^(?:\S*\/)?node(?: --max-old-space-size=\d+)? (\S+)/.exec(args.trim())?.[1];
  return !!entry && /(?:^|\/)(?:gemini|@google\/gemini-cli\/(?:bundle\/gemini|dist\/index)\.js)$/.test(entry);
}

// The foreground command reported by tmux on macOS is often the launcher shell.
// Check the actual agent child, allowing one Node wrapper for npm installations.
export async function agentPid(root: number, agent: string) {
  const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,comm='], { timeout: 1500, maxBuffer: 4 * 1024 * 1024 });
  const rows = stdout.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    return m ? [{ pid: Number(m[1]), parent: Number(m[2]), name: path.basename(m[3]!), command: m[3]! }] : [];
  });
  const wrappers = new Set(rows.filter((p) => p.parent === root && p.name === 'node').map((p) => p.pid));
  for (const p of rows) {
    if (p.pid !== root && p.parent !== root && !wrappers.has(p.parent)) continue;
    if (agent === 'codex' && p.name === 'codex') return p.pid;
    if (agent === 'claude-code' && (p.name === 'claude' || /\/claude\/versions\/\d+\.\d+\.\d+$/.test(p.command))) return p.pid;
    if (agent === 'antigravity' && p.name === 'agy') return p.pid;
    if (agent === 'gemini') {
      if (p.name === 'gemini') return p.pid;
      if (p.name !== 'node') continue;
      const args = await run('ps', ['-ww', '-p', String(p.pid), '-o', 'args='], { timeout: 1500 });
      if (geminiCommand(args.stdout)) return p.pid;
    }
  }
}

// Both Google CLIs use ">" in ordinary output too. Require the ruled input box at
// the live cursor, and only read the cancellation hint from the CLI's status row.
function googlePrompt(pane: Pane, agent: string) {
  const gemini = agent === 'gemini';
  const marker = gemini ? ' >' : '>';
  const lines = pane.lines.map(stripVTControlCharacters);
  const start = lines.slice(0, pane.y + 1).findLastIndex((line) => line === marker || line.startsWith(marker + ' '));
  if (start < 1 || start < lines.length - 22) return;
  const top = lines[start - 1]!;
  const bottom = lines[pane.y + 1] ?? '';
  const rule = /^─{8,}$/;
  const shaded = gemini && /^▄{8,}$/.test(top) && /^▀{8,}$/.test(bottom);
  if (!shaded && !(rule.test(top) && top === bottom)) return;
  const footer = lines.slice(pane.y + 2);
  if (gemini) {
    if (!footer[0]?.includes('/model') || footer.length > 3) return;
  } else if (footer.length > 1) return;

  // Gemini puts the spinner just above the mode bar. Ignore examples or
  // cancellation messages in the conversation above the current turn.
  const bar = lines.slice(0, start - 1).findLastIndex((line) => rule.test(line));
  if (gemini && (bar < 1 || start - bar > 5)) return;
  const busy = gemini
    ? /^\s*[\u2800-\u28ff]\s+.*\(esc to cancel[,)]/i.test(lines[bar - 1]!)
    : /^esc to cancel(?:\s|$)/i.test(footer[0] ?? '');
  const first = lines[start]!.slice(marker.length).trim();
  const raw = pane.lines[start]!;
  const placeholder = gemini
    ? first === 'Type your message or @path/to/file' && /\x1b\[7m(?:\x1b\[[\d;]+m)* /.test(raw)
    : />\x1b\[39m \x1b\[38;[\d;]+m/.test(raw) &&
      /^(?:Auto mode: edits & safe commands auto-approved|Plan mode: research & plan only|Accept-edits mode: file edits auto-approved) \(shift\+tab to cycle\)$/.test(first);
  const empty = start === pane.y && pane.x === marker.length + 1 && (!first || placeholder);
  const text = [first, ...lines.slice(start + 1, pane.y + 1)].join('').replace(/\s/g, '');
  const interrupted = gemini
    ? lines.slice(0, bar - 1).findLast((line) => line.trim())?.trim() === 'ℹ Request cancelled.'
    : /^\s*⎿\s+Interrupted ·/.test(lines[start - 2] ?? '');
  return { empty, text, busy, interrupted };
}

function busy(pane: Pane, agent: string) {
  if (agent === 'gemini' || agent === 'antigravity') return googlePrompt(pane, agent)?.busy;
  return /\besc to (?:interrupt|stop)\b/i.test(stripVTControlCharacters(pane.lines.slice(-10).join('\n')));
}

function composer(pane: Pane, agent: string) {
  if (agent === 'gemini' || agent === 'antigravity') {
    const prompt = googlePrompt(pane, agent);
    return prompt?.busy ? undefined : prompt;
  }
  const marker = agent === 'codex' ? '›' : '❯';
  const lines = pane.lines.slice(0, pane.y + 1).map(stripVTControlCharacters);
  const start = lines.findLastIndex((l) => l.startsWith(marker));
  if (pane.y >= pane.lines.length || start < 0 || start < pane.lines.length - 22 || busy(pane, agent)) return;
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
  onInterrupted?: () => void,
) {
  if (!/^t[0-9a-f]{8}$/.test(terminal) || !supportsContinue(agent)) return false;
  const before = await tmux.inspectPane(terminal);
  const pid = await pidFor(before.pid, agent);
  if (!pid || !current()) return false;
  if (text === undefined) {
    if (!busy(before, agent)) return false;
    await tmux.agentKey(before.id, 'Escape');
    // Gemini can omit AfterAgent on Escape. Wait for a visible cancellation
    // before restoring Ready, and leave newer turns or hook decisions alone.
    if (onInterrupted && (agent === 'gemini' || agent === 'antigravity')) {
      for (const wait of [160, 300, 500]) {
        await delay(wait);
        if (!current()) break;
        const after = await tmux.inspectPane(terminal);
        if (after.id !== before.id || after.pid !== before.pid) break;
        const prompt = googlePrompt(after, agent);
        if (prompt?.interrupted && !prompt.busy && (await pidFor(after.pid, agent)) === pid && current()) {
          onInterrupted();
          break;
        }
      }
    }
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
