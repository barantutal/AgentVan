import { execFile } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ChatChanges, ChatCheckout } from '@agentvan/shared';

const run = promisify(execFile);
const limit = 128 * 1024;
export class ReviewError extends Error {}

async function git(cwd: string, args: string[], maxBuffer = limit) {
  const { stdout } = await run('git', [
    '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false', ...args,
  ], { cwd, timeout: 3500, maxBuffer, env: { ...process.env, LC_ALL: 'C' } });
  return stdout;
}

// Desktop path mentions only. Never read file contents or follow directory links.
export async function chatFiles(folder: string): Promise<string[]> {
  if (!path.isAbsolute(folder)) return [];
  const safe = (file: string) => !!file && !/[\x00-\x1f\x7f]/.test(file) &&
    !file.split('/').some(part => part === '..' || part === '.git' || part === 'node_modules');
  try {
    const names = await git(folder, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'], 4 * 1024 * 1024);
    return [...new Set(names.split('\0').filter(safe))].slice(0, 30000);
  } catch (error) {
    // Never expose ignored files when Git times out or its output exceeds the buffer.
    if (!(error instanceof Error) || !error.message.includes('not a git repository')) throw error;
    // Also support small non-Git projects. Bound the traversal even for a home directory.
    const files: string[] = [];
    const dirs = [''];
    for (let i = 0; i < dirs.length && i < 150; i++) {
      const dir = dirs[i]!;
      const entries = await fs.readdir(path.join(folder, dir), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const file = dir + entry.name;
        if (!safe(file) || entry.name.startsWith('.')) continue;
        if (entry.isDirectory() && dirs.length < 150) dirs.push(file + '/');
        if (entry.isFile()) files.push(file);
        if (files.length === 5000) return files;
      }
    }
    return files;
  }
}

// List existing worktrees without changing branches, creating directories or running hooks.
export async function chatCheckouts(folder: string): Promise<ChatCheckout[]> {
  if (!path.isAbsolute(folder)) return [];
  try {
    const cwd = await fs.realpath(folder);
    const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).replace(/\n$/, '');
    const raw = await git(root, ['worktree', 'list', '--porcelain', '-z']);
    const records = raw.split('\0\0').filter(Boolean);
    const firstFields = records[0]?.split('\0') ?? [];
    const firstDir = firstFields[0]?.startsWith('worktree ') ? firstFields[0].slice('worktree '.length) : '';
    const mainIsBare = firstFields.includes('bare');
    const rawMainDir = firstDir && path.isAbsolute(firstDir) && !mainIsBare ? firstDir : undefined;
    const mainDir = rawMainDir ? await fs.realpath(rawMainDir).catch(() => rawMainDir) : undefined;
    const choices: ChatCheckout[] = [];
    for (const record of records) {
      const fields = record.split('\0');
      const dir = fields[0]?.startsWith('worktree ') ? fields[0].slice('worktree '.length) : '';
      if (!dir || !path.isAbsolute(dir) || fields.some(f => f === 'bare' || f.startsWith('prunable'))) continue;
      const realDir = await fs.realpath(dir).catch(() => dir);
      const branch = fields.find(f => f.startsWith('branch '))?.replace(/^branch (refs\/heads\/)?/, '')
        ?? 'Detached · ' + (fields.find(f => f.startsWith('HEAD '))?.slice(5, 13) ?? 'HEAD');
      const current = realDir === root;
      const main = mainDir ? realDir === mainDir : false;
      choices.push({
        path: current ? folder : realDir,
        branch,
        current,
        main,
        ...(mainDir ? { repoRoot: mainDir } : {}),
      });
    }
    return choices.sort((a, b) => Number(b.current) - Number(a.current) || Number(!!b.main) - Number(!!a.main));
  } catch { return []; } // Non-Git directories remain valid chat projects.
}

export async function checkout(cwd: string): Promise<ChatChanges> {
  let root: string;
  try {
    if (await fs.realpath(cwd) !== cwd) throw new Error();
    root = (await git(cwd, ['rev-parse', '--show-toplevel'])).replace(/\n$/, '');
    if (!path.isAbsolute(root) || path.relative(root, cwd).split(path.sep)[0] === '..') throw new Error();
  } catch {
    throw new ReviewError('No Git checkout available for this folder.');
  }
  try {
    const status = await git(root, ['status', '--porcelain=v1', '-z', '--no-renames',
      '--ignore-submodules=all', '--untracked-files=all'], 1024 * 1024);
    const files = status.split('\0').filter(Boolean).map(line => ({
      path: line.slice(3), status: line.slice(0, 2), preexisting: false, edited: false,
    }));
    if (files.length > 5000) throw new Error();
    return { root, files };
  } catch {
    throw new ReviewError('Git status failed or the checkout has too many changes to review.');
  }
}

async function untracked(root: string, file: string): Promise<ChatChanges['diff']> {
  const absolute = path.join(root, file);
  if (await fs.realpath(absolute) !== absolute || !(await fs.lstat(absolute)).isFile()) {
    return { notice: 'Preview unavailable for links and special files.' };
  }
  const handle = await fs.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead > limit) return { notice: 'File exceeds the 128 KiB preview limit.' };
    const text = buffer.toString('utf8', 0, bytesRead);
    if (text.includes('\0')) return { notice: 'Binary file.' };
    if (!text) return { notice: 'Empty file.' };
    return { unstaged: text.replace(/\n$/, '').split('\n').map(line => '+' + line).join('\n') };
  } finally { await handle.close(); }
}

export async function fileDiff(tree: ChatChanges, file: string): Promise<ChatChanges['diff']> {
  const entry = tree.files.find(f => f.path === file);
  if (!entry || !file || file.includes('\uFFFD') || path.isAbsolute(file) || file.split('/').includes('..')) {
    throw new ReviewError('File unavailable. Refresh the changes list.');
  }
  try {
    if (entry.status === '??') return await untracked(tree.root, file);
    const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=all'];
    const staged = entry.status[0] !== ' ' ? await git(tree.root, [...args, '--cached', '--', file]) : '';
    const unstaged = entry.status[1] !== ' ' ? await git(tree.root, [...args, '--', file]) : '';
    return staged || unstaged ? { staged, unstaged } : { notice: 'No diff available. Refresh to check for changes.' };
  } catch {
    return { notice: 'File unavailable or diff exceeds 128 KiB. Inspect it in the shell.' };
  }
}
