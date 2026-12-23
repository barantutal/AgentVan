import { realpath } from 'node:fs/promises';
import type { HandoffGit } from '@agentvan/shared';
import { command } from '../orchestration/process.ts';
import { maskSecrets } from '../summarizer.ts';
import { cleanEnv } from '../util.ts';

export class HandoffGitError extends Error {}
const unsupported = 'Use a text diff of up to 96 KiB with regular tracked files and no sensitive content.';
const unavailable = 'Choose a Git repository root with a commit.';
const dirty = 'Use a clean checkout on the same commit. Check staged, unstaged and untracked files.';
const incompatible = 'Cannot apply these changes safely. Check the destination files and permissions.';
const active = new Set<string>();

async function git(cwd: string, args: string[], input?: string) {
  const result = await command('git', [
    '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.quotePath=false', '-c', 'apply.ignoreWhitespace=false', ...args,
  ], { cwd, input, timeout: 5000, env: { ...cleanEnv(), LC_ALL: 'C', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' } });
  return result.stdout;
}

async function head(cwd: string) {
  try {
    if (await realpath(cwd) !== cwd || await git(cwd, ['rev-parse', '--show-toplevel']) !== cwd + '\n')
      throw new Error();
    return (await git(cwd, ['rev-parse', '--verify', 'HEAD'])).trim();
  } catch { throw new HandoffGitError(unavailable); }
}

// Accept only the exact file headers generated below. Never accept a binary,
// symlink, gitlink, rename, permission change or metadata-only patch.
function paths(patch: string) {
  const reject = () => { throw new HandoffGitError(unsupported); };
  if (typeof patch !== 'string' || !patch.startsWith('diff --git ') || !patch.endsWith('\n') ||
      Buffer.byteLength(patch) > 96 * 1024 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD\u202a-\u202e\u2066-\u2069]|\r(?!\n)/.test(patch) ||
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(patch) || maskSecrets(patch).count) reject();
  const names = new Set<string>();
  for (const block of patch.split(/(?=^diff --git )/m)) {
    const lines = block.trimEnd().split('\n');
    const pair = lines[0]!.slice(11);
    const file = pair.slice(2, (pair.length - 1) / 2);
    if (pair !== 'a/' + file + ' b/' + file || names.has(file) || names.size >= 50 ||
        /[\\:"\t\r]/.test(file) || file.split('/').some(part => !part || /[. ]$/.test(part) ||
          /^(?:\.git$|\.gitmodules$|\.gitattributes$|\.env|\.ssh|\.npmrc|\.netrc|id_rsa|id_ed25519)|\.(?:key|pem|p12|pfx)$/i.test(part))) reject();
    names.add(file);
    const add = lines[1] === 'new file mode 100644' || lines[1] === 'new file mode 100755';
    const del = lines[1] === 'deleted file mode 100644' || lines[1] === 'deleted file mode 100755';
    const i = add || del ? 2 : 1;
    const index = lines[i] ?? '';
    const match = /^index [0-9a-f]{40,64}\.\.[0-9a-f]{40,64}( 100(?:644|755))?$/.exec(index);
    if (!match || Boolean(match[1]) !== (!add && !del) ||
        lines[i + 1]?.replace(/\t$/, '') !== '--- ' + (add ? '/dev/null' : 'a/' + file) ||
        lines[i + 2]?.replace(/\t$/, '') !== '+++ ' + (del ? '/dev/null' : 'b/' + file) ||
        !lines[i + 3]?.startsWith('@@ ') ||
        lines.slice(i + 3).some(line => !/^(?:[-+ ]|@@ |\\ No newline at end of file$)/.test(line))) reject();
  }
  return [...names];
}

export async function exportGit(cwd: string): Promise<Required<HandoffGit>> {
  const base = await head(cwd);
  try {
    if (await git(cwd, ['ls-files', '-u'])) throw new HandoffGitError('Resolve Git conflicts first.');
    const patch = await git(cwd, ['diff', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
      '--src-prefix=a/', '--dst-prefix=b/', '--ignore-submodules=none', '--submodule=short', base, '--', '.']);
    if (!patch) throw new HandoffGitError('No tracked changes to transfer.');
    paths(patch);
    if (await head(cwd) !== base) throw new HandoffGitError('Source commit changed. Refresh the diff.');
    return { base, patch };
  } catch (error) {
    if (error instanceof HandoffGitError) throw error;
    throw new HandoffGitError(unsupported);
  }
}

// A request without patch only checks the destination. No file contents
// leave the reviewing desktop until the user confirms the transfer.
export async function receiveGit(cwd: string, input: HandoffGit, authorized: () => boolean) {
  const { base, patch } = input;
  if (active.has(cwd)) throw new HandoffGitError('Another transfer is in progress.');
  active.add(cwd);
  try {
    const clean = async () => {
      if (!authorized() || await head(cwd) !== base ||
          await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none']))
        throw new HandoffGitError(dirty);
    };
    await clean();
    if (patch === undefined) return { applied: false };
    const files = paths(patch);
    // Git status can omit sparse/skip-worktree and assume-unchanged paths.
    const tracked = await git(cwd, ['ls-files', '-v', '-z', '--', ...files]);
    if (tracked.split('\0').some(entry => entry && !entry.startsWith('H '))) throw new HandoffGitError(incompatible);
    const stats = await git(cwd, ['apply', '--numstat', '-z', '-'], patch);
    const names = stats.split('\0').filter(Boolean).map(s => s.replace(/^\d+\t\d+\t/, ''));
    if (JSON.stringify(files) !== JSON.stringify(names)) throw new HandoffGitError(unsupported);
    await git(cwd, ['apply', '--check', '--index', '--whitespace=nowarn', '-'], patch);
    await clean();
    if (!authorized()) throw new HandoffGitError(incompatible);
    await git(cwd, ['apply', '--whitespace=nowarn', '-'], patch);
    return { applied: true };
  } catch (error) {
    if (error instanceof HandoffGitError) throw error;
    throw new HandoffGitError(incompatible);
  } finally { active.delete(cwd); }
}
