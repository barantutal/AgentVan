/**
 * Paths the agent can't rely on: macOS temporary items, e.g. the screenshot thumbnail dragged
 * from the corner of the screen. That file is only readable by the app receiving the drop and
 * is deleted right after it, so the agent would only see a dead path.
 */
export function isTransientPath(path: string): boolean {
  return /\/TemporaryItems\/|^(\/private)?\/var\/folders\//.test(path);
}

// Only Electron can supply the filesystem path. Never use File.name or an input's fake path.
export function localFilePath(file: File, pathForFile?: (file: File) => string): string | undefined {
  let path: string | undefined;
  try { path = pathForFile?.(file); }
  catch { return; }
  if (!path || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(path) || isTransientPath(path)) return;
  if (/^\/(?!\/)/.test(path)) return path;
  if (/^[a-z]:[\\/]/i.test(path) && !/^[a-z]:[\\/]fakepath[\\/]/i.test(path)) return path;
}
