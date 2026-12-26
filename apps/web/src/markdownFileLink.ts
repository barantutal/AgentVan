import type { Pane } from './store.ts';

export interface FileReference {
  path: string;
  line?: number;
}

export function extractMarkdownLinkHref(rawDest: string): string {
  const trimmed = rawDest.trim();
  if (trimmed.startsWith('<')) {
    const close = trimmed.indexOf('>');
    if (close > 1) return trimmed.slice(1, close);
  }
  return trimmed.replace(/\s+(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')$/, '');
}

function validateLocalFilePath(rawPath: string, line?: number): FileReference | null {
  if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) return null;
  if (/[\\:\x00-\x1f\x7f]/.test(rawPath)) return null;
  const parts = rawPath.replace(/^\.?\//, '').split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part === '.git')) return null;
  return { path: rawPath.replace(/^\.\//, ''), line };
}

export function markdownFileLink(href: string): FileReference | null {
  // Split URL delimiters before decoding literal # and ? characters in filenames.
  const anchor = /#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/.exec(href);
  const rawPath = anchor ? href.slice(0, anchor.index) : href;
  if (/[?#]/.test(rawPath)) return null;
  let path: string;
  try {
    path = decodeURIComponent(rawPath.replace(/^file:\/\/(?=\/)/i, ''));
  } catch {
    return null;
  }

  const suffix = anchor ? null : /:(\d+)(?::\d+)?(?:-\d+(?::\d+)?)?$/.exec(path);
  const location = anchor ?? suffix;
  const line = location ? Number(location[1]) : undefined;
  if (suffix) path = path.slice(0, suffix.index);

  return validateLocalFilePath(path, line);
}

/**
 * Validates a raw filesystem path from an assistant directive (e.g. `:codex-file-citation`)
 * without URI-decoding literal `%` characters unless an explicit `file:///` prefix is present.
 */
export function localFileReference(rawPath: string, explicitLine?: number): FileReference | null {
  let path = rawPath.trim();
  if (!path) return null;
  if (/^(?:https?|mailto|data|javascript|vbscript|blob|about):/i.test(path) || path.startsWith('//')) return null;

  let line = explicitLine;
  const anchor = /#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/.exec(path);
  if (anchor) {
    path = path.slice(0, anchor.index);
    line ??= Number(anchor[1]);
  }

  if (/^file:/i.test(path)) {
    if (!/^file:\/\/(?=\/)/i.test(path)) return null;
    try {
      path = decodeURIComponent(path.slice('file://'.length));
    } catch {
      return null;
    }
  }

  const suffix = anchor ? null : /:(\d+)(?::\d+)?(?:-\d+(?::\d+)?)?$/.exec(path);
  if (suffix) {
    path = path.slice(0, suffix.index);
    line ??= Number(suffix[1]);
  }

  return validateLocalFilePath(path, line);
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
