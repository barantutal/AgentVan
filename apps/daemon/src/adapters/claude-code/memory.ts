import fs from 'node:fs';
import path from 'node:path';
import type { NativeMemoryProject } from '../types.ts';

// Reads Claude Code's built-in memory, read-only.
// Design: docs/02-memory-format.md, section 7, Phase 1. Nothing is written from here.

const INDEX_FILE = 'MEMORY.md';
const POINTER = /^- \[[^\]]+\]\([^)]+\.md\)/;
const LINK = /\[\[([^\]\n]+)\]\]/g;

export interface Frontmatter {
  fields: Record<string, string>;
  /** One level of nested keys, e.g. `metadata.type` */
  nested: Record<string, Record<string, string>>;
  body: string;
}

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    return v.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

/**
 * Parses the YAML subset used in memory files: plain `key: value` lines, quoted
 * values and one level of indentation. All 60 files on this machine use this form;
 * a full YAML parser isn't needed.
 */
export function parseFrontmatter(source: string): Frontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(source);
  if (!match) return { fields: {}, nested: {}, body: source };

  const fields: Record<string, string> = {};
  const nested: Record<string, Record<string, string>> = {};
  let parent: string | null = null;

  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const m = /^(\s*)([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!m) continue;
    const [, indent = '', key = '', raw = ''] = m;
    if (indent.length === 0) {
      if (raw === '') {
        parent = key;
        nested[key] = {};
      } else {
        parent = null;
        fields[key] = unquote(raw);
      }
    } else if (parent) {
      (nested[parent] ??= {})[key] = unquote(raw);
    }
  }
  return { fields, nested, body: source.slice(match[0].length) };
}

export async function listNativeMemory(projectsDir: string): Promise<NativeMemoryProject[]> {
  let dirs: fs.Dirent[];
  try {
    dirs = await fs.promises.readdir(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const projects: NativeMemoryProject[] = [];
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const memoryDir = path.join(projectsDir, dir.name, 'memory');
    let files: string[];
    try {
      if (!(await fs.promises.lstat(memoryDir)).isDirectory()) continue;
      files = (await fs.promises.readdir(memoryDir, { withFileTypes: true }))
        .filter((f) => f.isFile() && f.name.endsWith('.md'))
        .map((f) => f.name);
    } catch {
      continue; // this project has no memory directory
    }
    if (files.length === 0) continue;

    const project: NativeMemoryProject = { dir: dir.name, index: null, memories: [] };
    for (const file of files.sort()) {
      const full = path.join(memoryDir, file);
      let source: string;
      let mtime: Date;
      try {
        source = await fs.promises.readFile(full, 'utf8');
        mtime = (await fs.promises.stat(full)).mtime;
      } catch {
        continue;
      }

      if (file === INDEX_FILE) {
        const lines = source.split('\n');
        project.index = {
          chars: source.length,
          lines: source.endsWith('\n') ? lines.length - 1 : lines.length,
          pointers: lines.filter((l) => POINTER.test(l)).length,
        };
        continue;
      }

      const { fields, nested, body } = parseFrontmatter(source);
      const meta = nested.metadata ?? {};
      project.memories.push({
        file,
        path: full,
        name: fields.name || file.replace(/\.md$/, ''),
        description: fields.description ?? '',
        type: meta.type ?? fields.type ?? 'unknown',
        modifiedAt: meta.modified ?? mtime.toISOString(),
        originSessionId: meta.originSessionId ?? null,
        body: body.trim(),
        links: [...new Set([...body.matchAll(LINK)].map((m) => (m[1] ?? '').trim()).filter(Boolean))],
      });
    }
    if (project.index || project.memories.length) projects.push(project);
  }
  return projects;
}
