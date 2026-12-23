import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import type { CodeFilePreviewResponse } from '@agentvan/shared';
import type { ProjectCatalog } from './projects.ts';

const MAX_BYTES = 256 * 1024;
const DEFAULT_CONTEXT_LINES = 120;
const MAX_CONTEXT_LINES = 300;

export class CodePreviewError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function isDisallowedPath(relPath: string): boolean {
  if (!relPath || path.isAbsolute(relPath) || /[\x00-\x1f\x7f]/.test(relPath)) return true;
  const parts = relPath.split(/[\\/]/);
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p === '.git')) return true;
  const base = parts[parts.length - 1] ?? '';
  if (base === '.env' || base.startsWith('.env.') || /\.(?:pem|key|p12|pfx)$/i.test(base)) return true;
  return false;
}

/**
 * Safely reads a window of lines from a file inside a known AgentVan project.
 * Enforces project allowlist, realpath containment, O_NOFOLLOW, binary rejection, and byte caps.
 */
export async function readCodePreview(
  catalog: ProjectCatalog,
  opts: { project: string; relPath: string; line?: number; context?: number },
): Promise<CodeFilePreviewResponse> {
  const project = catalog.resolveKnownProject(opts.project);
  if (!project || !project.exists) {
    throw new CodePreviewError(404, 'Unknown or unavailable project.');
  }

  const relPath = opts.relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (isDisallowedPath(relPath)) {
    throw new CodePreviewError(403, 'File path is not allowed.');
  }

  const absolute = path.resolve(project.path, relPath);
  const relative = path.relative(project.path, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new CodePreviewError(403, 'File path escapes the project directory.');
  }

  let realFile: string;
  try {
    realFile = await fs.realpath(absolute);
  } catch {
    throw new CodePreviewError(404, 'File not found.');
  }
  const realRel = path.relative(project.path, realFile);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new CodePreviewError(403, 'Symlink escapes the project directory.');
  }

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(realFile, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new CodePreviewError(404, 'File cannot be opened.');
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new CodePreviewError(400, 'Not a regular file.');
    }
    const buffer = Buffer.alloc(Math.min(stat.size, MAX_BYTES + 1));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const hitByteLimit = bytesRead > MAX_BYTES;
    const slice = buffer.subarray(0, Math.min(bytesRead, MAX_BYTES));
    if (slice.includes(0)) {
      return {
        projectPath: project.path,
        projectName: project.name,
        relPath,
        startLine: 1,
        totalLines: 0,
        lines: [],
        truncated: false,
        notice: 'Binary file cannot be previewed.',
      };
    }

    const allLines = slice.toString('utf8').replace(/\r\n/g, '\n').split('\n');
    const totalLines = allLines.length;
    const context = Math.min(MAX_CONTEXT_LINES, Math.max(20, Math.floor(opts.context ?? DEFAULT_CONTEXT_LINES)));
    const targetLine = Math.min(totalLines, Math.max(1, Math.floor(opts.line ?? 1)));
    const startLine = Math.max(1, targetLine - context);
    const endLine = Math.min(totalLines, targetLine + context);

    return {
      projectPath: project.path,
      projectName: project.name,
      relPath,
      startLine,
      totalLines,
      lines: allLines.slice(startLine - 1, endLine),
      truncated: hitByteLimit || startLine > 1 || endLine < totalLines,
      ...(hitByteLimit ? { notice: 'Showing the first 256 KiB of this file.' } : {}),
    };
  } finally {
    await handle.close();
  }
}
