import type { Pane } from './store.ts';

export interface FileReference {
  path: string;
  line?: number;
}

export function markdownFileLink(href: string): FileReference | null {
  // Split URL delimiters before decoding literal # and ? characters in filenames.
  const anchor = /#L(\d+)(?:C\d+)?(?:-L?\d+)?$/.exec(href);
  const rawPath = anchor ? href.slice(0, anchor.index) : href;
  if (/[?#]/.test(rawPath)) return null;
  let path: string;
  try {
    path = decodeURIComponent(rawPath.replace(/^file:\/\/(?=\/)/i, ''));
  } catch {
    return null;
  }

  const suffix = anchor ? null : /:(\d+)(?::\d+)?$/.exec(path);
  const location = anchor ?? suffix;
  const line = location ? Number(location[1]) : undefined;
  if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) return null;
  if (suffix) path = path.slice(0, suffix.index);

  if (/[\\:\x00-\x1f\x7f]/.test(path)) return null;
  const parts = path.replace(/^\.?\//, '').split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part === '.git')) return null;
  return { path: path.replace(/^\.\//, ''), line };
}

/** Only accept roots provided by the conversation or the daemon's project catalog. */
export function filePreview(
  { path, line }: FileReference,
  cwd: string | null | undefined,
  projects: readonly { path: string }[] = [],
): Extract<Pane, { kind: 'code' }> | null {
  let projectPath = cwd;
  let relPath = path;
  if (path.startsWith('/')) {
    projectPath = undefined;
    for (const root of [cwd, ...projects.map(p => p.path)]) {
      if (!root || !path.startsWith(root.replace(/\/+$/, '') + '/')) continue;
      if (!projectPath || root.length > projectPath.length) projectPath = root;
    }
    if (!projectPath) return null;
    relPath = path.slice(projectPath.replace(/\/+$/, '').length + 1);
  }
  if (!projectPath || !relPath) return null;

  return { kind: 'code', id: `${projectPath}:${relPath}:${line ?? 1}`, projectPath, relPath, line };
}
