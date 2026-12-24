import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/** Largest file a terminal drop can copy; full-screen Retina screenshots are well under this. */
export const TERMINAL_FILE_LIMIT = 64 * 1024 * 1024;
/** Copies older than this are removed on the next drop. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/** Keeps the dropped file's name readable while making it safe as a single path component. */
export function safeFileName(name: unknown): string {
  const base = typeof name === 'string' ? name.split(/[/\\]/).pop() ?? '' : '';
  const clean = base.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 200);
  return !clean || clean === '.' || clean === '..' ? 'file' : clean;
}

async function removeOld(dir: string, now: number): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return;
  }
  await Promise.all(entries.map(async (entry) => {
    const full = path.join(dir, entry);
    try {
      if (now - (await fs.stat(full)).mtimeMs > KEEP_MS) await fs.rm(full, { recursive: true, force: true });
    } catch {
      // another drop may be cleaning up at the same time
    }
  }));
}

/**
 * Saves a file dropped onto a terminal under AgentVan's home and returns its path.
 * Used when the dropped file has no stable path the agent can read later, e.g. the macOS
 * screenshot thumbnail, whose temporary file is protected and deleted right after the drop.
 */
export async function saveTerminalFile(home: string, name: unknown, bytes: Buffer, now = Date.now()): Promise<string> {
  const root = path.join(home, 'terminal-files');
  await removeOld(root, now);
  const dir = path.join(root, crypto.randomUUID());
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, safeFileName(name));
  await fs.writeFile(file, bytes, { mode: 0o600 });
  return file;
}
