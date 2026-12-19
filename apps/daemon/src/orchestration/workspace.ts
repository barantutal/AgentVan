import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { command } from './process.ts';

function gitCommand(cwd: string, args: string[], input?: string | Buffer) {
  return command('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
    '-c', 'user.name=AgentVan', '-c', 'user.email=agentvan@localhost', ...args], { cwd, input });
}

export async function git(cwd: string, args: string[], input?: string | Buffer) {
  return (await gitCommand(cwd, args, input)).stdout;
}

export class Workspace {
  constructor(readonly root: string, readonly project: string) {}
  get repo() { return path.join(this.root, 'repository'); }

  async init() {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    await git(this.root, ['clone', '--local', '--no-hardlinks', '--no-checkout', '--', this.project, this.repo]);
    // Only the daemon fetches from the source. Workers have no configured push destination.
    await git(this.repo, ['remote', 'remove', 'origin']);
  }

  async remove(dir: string) {
    await git(this.repo, ['worktree', 'remove', '--force', dir]);
  }

  async checkout(commit: string) {
    const dir = path.join(this.root, randomUUID());
    await git(this.repo, ['worktree', 'add', '--detach', dir, commit]);
    return dir;
  }

  async snapshot(includeLocal: boolean) {
    const head = (await git(this.project, ['rev-parse', 'HEAD'])).trim();
    await git(this.repo, ['fetch', '--no-tags', '--', this.project, head]);
    if (!includeLocal) return { head, base: head };
    const dir = await this.checkout(head);
    try {
      const patch = await diff(this.project, head);
      if (patch.length) await git(dir, ['apply', '--binary', '--whitespace=nowarn', '-'], patch);
      const files = await git(this.project, ['ls-files', '--others', '--exclude-standard', '-z']);
      for (const file of files.split('\0').filter(Boolean)) {
        const dest = path.join(dir, file);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.cp(path.join(this.project, file), dest, { verbatimSymlinks: true });
      }
      const base = await commit(dir, 'Snapshot local changes');
      return { head, base };
    } finally { await git(this.repo, ['worktree', 'remove', '--force', dir]); }
  }
}

export async function diff(cwd: string, from: string, to?: string) {
  return (await gitCommand(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', from, ...(to ? [to] : []), '--'])).bytes;
}
export async function commit(cwd: string, subject: string) {
  await git(cwd, ['add', '-A']);
  if ((await git(cwd, ['diff', '--cached', '--name-only'])).trim()) await git(cwd, ['commit', '-m', subject]);
  return (await git(cwd, ['rev-parse', 'HEAD'])).trim();
}
