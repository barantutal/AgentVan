import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import type { ChatFileChange, ChatReviewReasonCode, ProjectReviewScope } from '@agentvan/shared';
import { command } from '../orchestration/process.ts';
import { cleanEnv } from '../util.ts';
import { maskSecrets } from '../summarizer.ts';
import { normalizeReviewPath, ReviewEvidenceCollector, type ReviewEvidenceResult } from './reviewEvidence.ts';

const PROJECT_FILES = 128;
const PROJECT_BYTES = 1024 * 1024;
const unsupported = 'Review requires complete text diffs of regular files. Check for binary files, links, renames or mode changes.';
const tooLarge = 'Project review covers up to 128 files and 1 MiB of annotated changes. Select a smaller comparison.';

export interface ProjectSource {
  cwd: string;
  scope: ProjectReviewScope;
  target?: string;
}

class SnapshotError extends Error {
  constructor(message: string, readonly reasonCode: ChatReviewReasonCode = 'unsupported_patch') {
    super(message);
  }
}

function checkPath(cwd: string, file: string) {
  const checked = normalizeReviewPath(cwd, file);
  if (!checked.ok || checked.path !== file) throw new SnapshotError('Review stopped at an unsafe or sensitive path.');
}

// Git's untracked list can include links and special files. Check again on the open descriptor.
async function readRegular(cwd: string, file: string, limit: number) {
  checkPath(cwd, file);
  const absolute = path.join(cwd, file);
  const stat = await fs.lstat(absolute);
  if (!stat.isFile() || stat.nlink !== 1 || await fs.realpath(absolute) !== absolute) throw new SnapshotError(unsupported);
  if (stat.size > limit) throw new SnapshotError(tooLarge, 'limit_bytes');
  const handle = await fs.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await handle.stat();
    if (actual.ino !== stat.ino || actual.dev !== stat.dev || !actual.isFile()) throw new SnapshotError(unsupported);
    const bytes = Buffer.alloc(stat.size + 1);
    let read = 0;
    while (read < bytes.length) {
      const result = await handle.read(bytes, read, bytes.length - read);
      if (!result.bytesRead) break;
      read += result.bytesRead;
    }
    if (read !== stat.size || (await handle.stat()).mtimeMs !== stat.mtimeMs) {
      throw new SnapshotError('Files changed during capture. Retry the review.');
    }
    return bytes.toString('utf8', 0, read);
  } finally { await handle.close(); }
}

// Keep only the actual hunks. Validate both header paths before discarding metadata.
export function projectPatches(diff: string): ChatFileChange[] {
  if (!diff) return [];
  if (!diff.startsWith('diff --git ') || !diff.endsWith('\n')) throw new SnapshotError(unsupported);
  if (Buffer.byteLength(diff) > PROJECT_BYTES) throw new SnapshotError(tooLarge, 'limit_bytes');
  return diff.split(/(?=^diff --git )/m).map(block => {
    const lines = block.split('\n');
    const pair = lines[0]!.slice(11);
    const file = pair.slice(2, (pair.length - 1) / 2);
    if (!file || pair !== 'a/' + file + ' b/' + file) throw new SnapshotError(unsupported);
    const add = /^new file mode 100(644|755)$/.test(lines[1]!);
    const del = /^deleted file mode 100(644|755)$/.test(lines[1]!);
    const i = add || del ? 2 : 1;
    const index = /^index [a-f0-9]{4,64}\.\.[a-f0-9]{4,64}( 100(?:644|755))?$/.exec(lines[i]!);
    if (!index || !!index[1] !== (!add && !del)) throw new SnapshotError(unsupported);
    // Git prints no hunks when an empty file is added or deleted.
    if ((add || del) && lines.length === i + 2 && lines[i + 1] === '') return { path: file, kind: add ? 'add' : 'delete', diff: '' };
    if (lines[i + 1]?.replace(/\t$/, '') !== '--- ' + (add ? '/dev/null' : 'a/' + file) ||
        lines[i + 2]?.replace(/\t$/, '') !== '+++ ' + (del ? '/dev/null' : 'b/' + file) ||
        !lines[i + 3]?.startsWith('@@ ')) throw new SnapshotError(unsupported);
    return { path: file, kind: 'update', diff: lines.slice(i + 3).join('\n') };
  });
}

export async function captureProjectReview(
  chatId: string, turnId: string, { cwd, scope, target }: ProjectSource, signal: AbortSignal,
  run = command,
): Promise<ReviewEvidenceResult> {
  const env = { ...cleanEnv(), LC_ALL: 'C', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
    GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_PAGER: 'cat' };
  const git = async (...args: string[]) => (await run('git', [
    '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false', ...args,
  ], { cwd, signal, env, timeout: 10000 })).stdout;
  let failure = 'Open a Git checkout with a commit to review project changes.';
  try {
    if (await fs.realpath(cwd) !== cwd) throw new SnapshotError(failure);
    const root = (await git('rev-parse', '--show-toplevel')).trimEnd();
    const head = (await git('rev-parse', '--verify', 'HEAD')).trim();
    if (!/^[0-9a-f]{40,64}$/.test(head)) throw new SnapshotError(failure);
    let patches: ChatFileChange[];
    if (scope === 'pr') {
      if (cwd !== root) throw new SnapshotError('Open a chat at the repository root to review a pull request.');
      if (!target || !/^[1-9]\d{0,8}$/.test(target)) throw new SnapshotError('Invalid pull request number.');
      failure = 'Cannot read the pull request. Check the GitHub CLI (gh), sign-in, repository and PR number.';
      const gh = async (...args: string[]) => (await run('gh', ['pr', ...args], { cwd, signal, env, timeout: 25000 })).stdout;
      const info = async () => JSON.parse(await gh('view', target, '--json', 'baseRefOid,headRefOid,changedFiles,additions,deletions'));
      const before = await info();
      patches = projectPatches(await gh('diff', target, '--color', 'never'));
      const after = await info();
      const count = (prefix: string) => patches.reduce((n, p) => n + p.diff.split('\n').filter(line => line.startsWith(prefix)).length, 0);
      if (!before.headRefOid || !before.baseRefOid || before.headRefOid !== after.headRefOid || before.baseRefOid !== after.baseRefOid ||
          patches.length !== after.changedFiles || count('+') !== after.additions || count('-') !== after.deletions) {
        throw new SnapshotError('The pull request changed or its diff is incomplete. Refresh and retry.');
      }
    } else {
      let range = [head];
      if (scope === 'branch') {
        failure = 'Cannot resolve the base branch. Use an existing local or remote-tracking branch such as origin/main.';
        const refs = (await git('for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes')).split('\n');
        const ref = ['refs/heads/' + target, 'refs/remotes/' + target].find(name => refs.includes(name));
        if (!ref) throw new SnapshotError(failure);
        const base = (await git('merge-base', ref, head)).trim();
        if (!/^[0-9a-f]{40,64}$/.test(base)) throw new SnapshotError(failure);
        range = [base, head];
      } else if (await git('ls-files', '-u', '--', '.')) {
        throw new SnapshotError('Resolve Git conflicts before reviewing the working tree.');
      }
      failure = 'Cannot capture this Git comparison. Check repository state and file access.';
      patches = projectPatches(await git('diff', '--relative', '--no-color', '--no-ext-diff', '--no-textconv',
        '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '--submodule=short', '--ignore-submodules=none',
        '--unified=8', ...range, '--', '.'));
      if (scope === 'working-tree') {
        const files = (await git('ls-files', '--others', '--exclude-standard', '-z', '--', '.')).split('\0').filter(Boolean);
        if (files.length + patches.length > PROJECT_FILES) throw new SnapshotError(tooLarge, 'limit_files');
        let remaining = PROJECT_BYTES;
        for (const file of files) {
          signal.throwIfAborted();
          const text = await readRegular(cwd, file, remaining);
          remaining -= Buffer.byteLength(text);
          if (!/^[ \t\r\n]*$/.test(text)) patches.push({ path: file, kind: 'add', diff: text });
        }
      }
      if ((await git('rev-parse', '--verify', 'HEAD')).trim() !== head) throw new SnapshotError('HEAD changed. Retry the review.');
    }
    if (patches.length > PROJECT_FILES) throw new SnapshotError(tooLarge, 'limit_files');
    const collector = new ReviewEvidenceCollector(chatId, turnId, cwd, PROJECT_FILES, PROJECT_BYTES);
    if (patches.length) collector.record('snapshot', patches);
    const result = collector.freeze();
    if (!result.ok && result.reasonCode === 'no_patches') {
      return { ...result, reason: 'No changes in this comparison. Check the scope and base branch.' };
    }
    if (result.ok && scope !== 'pr') {
      // One optional context round, restricted to regular tracked source files inside this chat folder.
      const readContext = async (files: string[]) => {
        const snippets: { path: string; text: string }[] = [];
        let remaining = 64 * 1024;
        for (const file of new Set(files)) {
          signal.throwIfAborted();
          try {
            checkPath(cwd, file);
            if (!/\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|vue|svelte|css|sql|sh)$/i.test(file)) continue;
            const entry = await git('ls-tree', '-z', head, '--', file);
            const match = /^100(?:644|755) blob ([a-f0-9]{40,64})\t/.exec(entry);
            if (!match || entry.slice(match[0].length) !== file + '\0') continue;
            if (scope === 'branch' && Number(await git('cat-file', '-s', match[1]!)) > remaining) continue;
            const text = scope === 'branch' ? await git('cat-file', 'blob', match[1]!) : await readRegular(cwd, file, remaining);
            const bytes = Buffer.byteLength(text);
            if (bytes > remaining || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD\u202a-\u202e\u2066-\u2069]|-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) || maskSecrets(text).count) continue;
            snippets.push({ path: file, text });
            remaining -= bytes;
          } catch { signal.throwIfAborted(); }
        }
        return JSON.stringify(snippets);
      };
      return { ok: true, evidence: { ...result.evidence, readContext } };
    }
    return result;
  } catch (err) {
    signal.throwIfAborted();
    return {
      ok: false,
      reasonCode: err instanceof SnapshotError ? err.reasonCode : 'unsupported_patch',
      reason: err instanceof SnapshotError ? err.message : failure,
    };
  }
}
