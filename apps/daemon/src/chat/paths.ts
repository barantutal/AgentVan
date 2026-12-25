import fs from 'node:fs';
import path from 'node:path';
import type { PhoneChatRequest } from '@agentvan/shared';

export function filesInProject(cwd: string, request: Exclude<PhoneChatRequest, { tool: 'AskUserQuestion' }>) {
  const files = request.tool === 'Patch'
    ? request.changes.flatMap(c => c.moveTo ? [c.path, c.moveTo] : [c.path]) : [request.path];
  return files.every(file => {
    if (file.split(path.sep).includes('..')) return false;
    const absolute = path.resolve(cwd, file);
    if (!absolute.startsWith(cwd + path.sep)) return false;
    // Includes nested repositories and the .git file in a linked worktree.
    if (absolute.split(path.sep).some(part => /^\.git$/i.test(part))) return false;
    try {
      if (fs.realpathSync(path.dirname(absolute)) !== path.dirname(absolute)) return false;
      const info = fs.lstatSync(absolute, { throwIfNoEntry: false });
      return !info || (info.isFile() && info.nlink === 1);
    } catch { return false; }
  });
}
