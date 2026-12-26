/**
 * Pure parser and sanitizer for coding-agent assistant directives embedded in
 * Markdown (e.g., Codex `:codex-file-citation{...}`, `::code-comment{...}`,
 * `:codex-followup[...]{...}`, `:codex-terminal-citation{...}`,
 * `::git-create-pr{...}`, `::git-push{...}`, `::automation-update{...}`,
 * `::artifact-template{...}`). Zero UI/React dependencies.
 */

export interface RawAssistantDirective {
  name: string;
  colons: 1 | 2 | 3;
  label?: string;
  attrs: Record<string, string>;
  hasBracket: boolean;
  hasBraces: boolean;
  raw: string;
  start: number;
  end: number;
}

export type AssistantDirective =
  | {
      kind: 'file-citation';
      name: string;
      path: string;
      label?: string;
      line?: number;
      endLine?: number;
      purpose?: string;
      raw: string;
      start: number;
      end: number;
    }
  | {
      kind: 'code-comment';
      name: string;
      title?: string;
      body?: string;
      path?: string;
      line?: number;
      endLine?: number;
      priority?: string;
      label?: string;
      raw: string;
      start: number;
      end: number;
    }
  | {
      kind: 'followup';
      name: string;
      label: string;
      prompt?: string;
      raw: string;
      start: number;
      end: number;
    }
  | {
      kind: 'terminal-citation';
      name: string;
      label: string;
      command?: string;
      exitCode?: number;
      raw: string;
      start: number;
      end: number;
    }
  | {
      kind: 'web-citation';
      name: string;
      url: string;
      label: string;
      raw: string;
      start: number;
      end: number;
    }
  | {
      kind: 'action';
      name: string;
      label: string;
      detail?: string;
      path?: string;
      raw: string;
      start: number;
      end: number;
    };

const KNOWN_NON_PREFIX_DIRECTIVES = new Set([
  'code-comment',
  'git-create-pr',
  'git-push',
  'automation-update',
  'artifact-template',
]);

const ACTION_LABELS: Record<string, string> = {
  'git-create-pr': 'Create PR',
  'git-push': 'Push branch',
  'automation-update': 'Automation update',
  'artifact-template': 'Artifact template',
};

const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})/;
const DIRECTIVE_NAME_RE = /^[a-z][a-z0-9-]*/;
const ATTR_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*/;
const HTTP_URL_RE = /^https?:\/\/\S+$/i;

function isRecognizedDirectiveName(name: string): boolean {
  return name.startsWith('codex-') || KNOWN_NON_PREFIX_DIRECTIVES.has(name);
}

function isDirectiveBoundaryBefore(source: string, index: number): boolean {
  if (index === 0) return true;
  const prev = source[index - 1]!;
  // Reject adjacent colons, path/URL slashes, backslashes, or identifier chars.
  if (prev === ':' || prev === '/' || prev === '\\' || /[A-Za-z0-9_]/.test(prev)) return false;
  return /[\s(\["'>|—–,;*_\-~•]/.test(prev);
}

function isEscaped(source: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === '\\'; i--) slashes++;
  return slashes % 2 === 1;
}

function fencedCodeRanges(source: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let offset = 0;
  let fenceChar = '';
  let fenceLen = 0;
  let blockStart = -1;

  while (offset <= source.length) {
    const nl = source.indexOf('\n', offset);
    const lineEnd = nl === -1 ? source.length : nl;
    const line = source.slice(offset, lineEnd).replace(/\r$/, '');

    if (blockStart === -1) {
      const m = FENCE_OPEN_RE.exec(line);
      if (m) {
        const marker = m[1]!;
        const rest = line.slice(m[0].length);
        if (marker[0] !== '`' || !rest.includes('`')) {
          fenceChar = marker[0]!;
          fenceLen = marker.length;
          blockStart = offset;
        }
      }
    } else {
      const trimmed = line.trim();
      if (
        trimmed.length >= fenceLen &&
        trimmed[0] === fenceChar &&
        [...trimmed].every((ch) => ch === fenceChar)
      ) {
        ranges.push([blockStart, nl === -1 ? source.length : nl + 1]);
        blockStart = -1;
      }
    }

    if (nl === -1) break;
    offset = nl + 1;
  }

  if (blockStart !== -1) ranges.push([blockStart, source.length]);
  return ranges;
}

function parsePositiveLine(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
}

function parseInteger(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : undefined;
}

function splitEmbeddedPathLocation(rawPath: string): { path: string; line?: number; endLine?: number } {
  let path = rawPath.trim();
  let line: number | undefined;
  let endLine: number | undefined;

  const anchor = /#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/.exec(path);
  if (anchor) {
    path = path.slice(0, anchor.index);
    line = parsePositiveLine(anchor[1]);
    endLine = parsePositiveLine(anchor[2]);
  }

  if (/^file:\/\/\//i.test(path)) {
    try {
      path = decodeURIComponent(path.slice('file://'.length));
    } catch {
      // Keep original if malformed URI encoding.
    }
  }

  if (line === undefined) {
    const suffix = /:(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/.exec(path);
    if (suffix) {
      const parsedStart = parsePositiveLine(suffix[1]);
      if (parsedStart !== undefined) {
        path = path.slice(0, suffix.index);
        line = parsedStart;
        endLine = parsePositiveLine(suffix[2]);
      }
    }
  }

  if (line !== undefined && endLine !== undefined && endLine < line) {
    endLine = undefined;
  }

  return { path, line, endLine };
}

function unescapeQuoted(raw: string, quote: '"' | "'"): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === quote || next === '\\') {
        out += next;
        i++;
        continue;
      }
      if (next === 'n') {
        out += '\n';
        i++;
        continue;
      }
      if (next === 't') {
        out += '\t';
        i++;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function parseAttributes(
  source: string,
  openBrace: number,
): { attrs: Record<string, string>; closeBrace: number } | 'pending' | null {
  const attrs: Record<string, string> = {};
  let i = openBrace + 1;

  while (i < source.length) {
    // Skip whitespace; stop if a blank line is crossed so an unclosed `{` never swallows the document.
    while (i < source.length && (source[i] === ' ' || source[i] === '\t' || source[i] === '\r' || source[i] === '\n')) {
      if (source[i] === '\n') {
        const next = source[i + 1];
        if (next === '\n' || (next === '\r' && source[i + 2] === '\n')) return null;
      }
      i++;
    }

    if (i >= source.length) return 'pending';
    if (source[i] === '}') return { attrs, closeBrace: i };

    const keyMatch = ATTR_KEY_RE.exec(source.slice(i));
    if (!keyMatch) return null;
    const key = keyMatch[0]!;
    i += key.length;

    while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i++;
    if (i >= source.length) return 'pending';

    if (source[i] !== '=') {
      attrs[key] = '';
      continue;
    }

    i++; // consume '='
    while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i++;
    if (i >= source.length) return 'pending';

    const quote = source[i];
    if (quote === '"' || quote === "'") {
      i++;
      const valueStart = i;
      let closed = false;
      while (i < source.length) {
        if (source[i] === '\\' && i + 1 < source.length) {
          i += 2;
          continue;
        }
        if (source[i] === '\n') {
          const next = source[i + 1];
          if (next === '\n' || (next === '\r' && source[i + 2] === '\n')) return null;
        }
        if (source[i] === quote) {
          attrs[key] = unescapeQuoted(source.slice(valueStart, i), quote);
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return 'pending';
    } else {
      const valueStart = i;
      while (
        i < source.length &&
        source[i] !== '}' &&
        source[i] !== ' ' &&
        source[i] !== '\t' &&
        source[i] !== '\r' &&
        source[i] !== '\n'
      ) {
        i++;
      }
      if (i >= source.length) return 'pending';
      attrs[key] = source.slice(valueStart, i);
    }
  }

  return 'pending';
}

function prettifyDirectiveName(name: string): string {
  if (ACTION_LABELS[name]) return ACTION_LABELS[name]!;
  const clean = name.replace(/^codex-/, '').replace(/-/g, ' ').trim();
  return clean ? clean[0]!.toUpperCase() + clean.slice(1) : name;
}

function classifyDirective(raw: RawAssistantDirective): AssistantDirective {
  const { name, label, attrs, start, end } = raw;
  const trimmedLabel = label?.trim() || undefined;

  if (name === 'codex-file-citation') {
    const candidatePath = attrs.path ?? attrs.file ?? trimmedLabel ?? '';
    if (candidatePath.trim()) {
      const embedded = splitEmbeddedPathLocation(candidatePath);
      const line =
        parsePositiveLine(attrs.start ?? attrs.line ?? attrs.line_range_start ?? attrs.start_line) ??
        embedded.line;
      let endLine =
        parsePositiveLine(attrs.end ?? attrs.line_range_end ?? attrs.end_line) ?? embedded.endLine;
      if (line !== undefined && endLine !== undefined && endLine < line) endLine = undefined;
      return {
        kind: 'file-citation',
        name,
        path: embedded.path,
        ...(trimmedLabel && (attrs.path || attrs.file) ? { label: trimmedLabel } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(attrs.purpose?.trim() ? { purpose: attrs.purpose.trim() } : {}),
        raw: raw.raw,
        start,
        end,
      };
    }
  }

  if (name === 'code-comment') {
    const rawFile = attrs.file ?? attrs.path;
    const embedded = rawFile ? splitEmbeddedPathLocation(rawFile) : undefined;
    const line =
      parsePositiveLine(attrs.start ?? attrs.line ?? attrs.line_range_start ?? attrs.start_line) ??
      embedded?.line;
    let endLine =
      parsePositiveLine(attrs.end ?? attrs.line_range_end ?? attrs.end_line) ?? embedded?.endLine;
    if (line !== undefined && endLine !== undefined && endLine < line) endLine = undefined;
    const priorityRaw = (attrs.priority ?? attrs.severity)?.trim();
    const priority = priorityRaw
      ? /^\d+$/.test(priorityRaw)
        ? `P${priorityRaw}`
        : priorityRaw.toUpperCase()
      : undefined;
    return {
      kind: 'code-comment',
      name,
      ...(attrs.title?.trim() ? { title: attrs.title.trim() } : {}),
      ...(attrs.body?.trim() ? { body: attrs.body.trim() } : {}),
      ...(embedded?.path ? { path: embedded.path } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      ...(priority ? { priority } : {}),
      ...(trimmedLabel ? { label: trimmedLabel } : {}),
      raw: raw.raw,
      start,
      end,
    };
  }

  if (name === 'codex-followup') {
    const prompt = (attrs.prompt ?? attrs.text ?? attrs.message)?.trim() || undefined;
    const display = trimmedLabel ?? prompt ?? 'Follow up';
    return {
      kind: 'followup',
      name,
      label: display,
      ...(prompt ? { prompt } : {}),
      raw: raw.raw,
      start,
      end,
    };
  }

  if (name === 'codex-terminal-citation') {
    const command = (attrs.command ?? attrs.cmd)?.trim() || undefined;
    const exitCode = parseInteger(attrs.exit_code ?? attrs.exitCode);
    const display = trimmedLabel ?? attrs.title?.trim() ?? attrs.label?.trim() ?? command ?? 'Terminal output';
    return {
      kind: 'terminal-citation',
      name,
      label: display,
      ...(command ? { command } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      raw: raw.raw,
      start,
      end,
    };
  }

  if (name === 'codex-web-citation') {
    const url = (attrs.url ?? attrs.href)?.trim() ?? '';
    const display = trimmedLabel ?? attrs.title?.trim() ?? (url || 'Web source');
    if (HTTP_URL_RE.test(url)) {
      return {
        kind: 'web-citation',
        name,
        url,
        label: display,
        raw: raw.raw,
        start,
        end,
      };
    }
    return {
      kind: 'action',
      name,
      label: display,
      raw: raw.raw,
      start,
      end,
    };
  }

  // Future-proof fallback for any other `:codex-*` directive with path or URL attributes.
  if (name.startsWith('codex-')) {
    const rawPath = (attrs.path ?? attrs.file)?.trim();
    if (rawPath) {
      const embedded = splitEmbeddedPathLocation(rawPath);
      const line =
        parsePositiveLine(attrs.start ?? attrs.line ?? attrs.line_range_start ?? attrs.start_line) ??
        embedded.line;
      let endLine =
        parsePositiveLine(attrs.end ?? attrs.line_range_end ?? attrs.end_line) ?? embedded.endLine;
      if (line !== undefined && endLine !== undefined && endLine < line) endLine = undefined;
      return {
        kind: 'file-citation',
        name,
        path: embedded.path,
        ...(trimmedLabel ? { label: trimmedLabel } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(attrs.purpose?.trim() ? { purpose: attrs.purpose.trim() } : {}),
        raw: raw.raw,
        start,
        end,
      };
    }
    const url = (attrs.url ?? attrs.href)?.trim();
    if (url && HTTP_URL_RE.test(url)) {
      return {
        kind: 'web-citation',
        name,
        url,
        label: trimmedLabel ?? attrs.title?.trim() ?? url,
        raw: raw.raw,
        start,
        end,
      };
    }
  }

  // Git / automation / artifact / generic Codex directives.
  const baseLabel = trimmedLabel ?? attrs.title?.trim() ?? prettifyDirectiveName(name);
  const detailParts = [
    attrs.title?.trim() && attrs.title.trim() !== baseLabel ? attrs.title.trim() : '',
    attrs.branch?.trim() ? attrs.branch.trim() : '',
    attrs.name?.trim() && attrs.name.trim() !== baseLabel ? attrs.name.trim() : '',
    attrs.status?.trim() ? attrs.status.trim() : '',
    attrs.summary?.trim() ? attrs.summary.trim() : '',
    attrs.text?.trim() && attrs.text.trim() !== baseLabel ? attrs.text.trim() : '',
    attrs.prompt?.trim() && attrs.prompt.trim() !== baseLabel ? attrs.prompt.trim() : '',
  ].filter(Boolean);
  const rawPath = (attrs.path ?? attrs.file)?.trim();
  return {
    kind: 'action',
    name,
    label: baseLabel,
    ...(detailParts.length ? { detail: detailParts.join(' · ') } : {}),
    ...(rawPath ? { path: splitEmbeddedPathLocation(rawPath).path } : {}),
    raw: raw.raw,
    start,
    end,
  };
}

/**
 * Extracts known assistant directives from Markdown text while ignoring fenced
 * code blocks, inline code spans, CSS/Rust colons, and unknown directive names.
 * When supplied, `onPendingDirective` receives the start offset of an unfinished
 * trailing directive (useful for streaming redaction on paired clients).
 */
export function parseAssistantDirectives(
  source: string,
  onPendingDirective?: (start: number) => void,
): AssistantDirective[] {
  if (!source || !source.includes(':')) return [];
  const results: AssistantDirective[] = [];
  const fences = fencedCodeRanges(source);
  let fenceIdx = 0;
  let i = 0;

  while (i < source.length) {
    while (fenceIdx < fences.length && fences[fenceIdx]![1] <= i) fenceIdx++;
    if (fenceIdx < fences.length && i >= fences[fenceIdx]![0] && i < fences[fenceIdx]![1]) {
      i = fences[fenceIdx]![1];
      continue;
    }

    const ch = source[i]!;

    // Inline code span (single line, matching Markdown.tsx and CommonMark).
    if (ch === '`' && !isEscaped(source, i)) {
      let ticks = 1;
      while (i + ticks < source.length && source[i + ticks] === '`') ticks++;
      const marker = '`'.repeat(ticks);
      const nl = source.indexOf('\n', i + ticks);
      const searchEnd = nl === -1 ? source.length : nl;
      const close = source.indexOf(marker, i + ticks);
      if (close !== -1 && close < searchEnd) {
        i = close + ticks;
        continue;
      }
      i += ticks;
      continue;
    }

    if (ch === ':' && !isEscaped(source, i)) {
      const start = i;
      let colons = 0;
      while (i + colons < source.length && source[i + colons] === ':') colons++;

      if (colons > 3 || !isDirectiveBoundaryBefore(source, start)) {
        i += colons;
        continue;
      }

      const nameStart = start + colons;
      const nameMatch = DIRECTIVE_NAME_RE.exec(source.slice(nameStart));
      if (!nameMatch) {
        // Streaming partial directive right after `:` or `::` at EOF.
        if (onPendingDirective && nameStart === source.length) {
          onPendingDirective(start);
          break;
        }
        i += colons;
        continue;
      }

      const name = nameMatch[0]!;
      let cursor = nameStart + name.length;

      // Streaming partial directive name at EOF (e.g. `:codex-fi` or `::code-com`).
      if (onPendingDirective && cursor === source.length) {
        const couldMatch =
          'codex-'.startsWith(name) ||
          name.startsWith('codex-') ||
          [...KNOWN_NON_PREFIX_DIRECTIVES].some((known) => known.startsWith(name));
        if (couldMatch) {
          onPendingDirective(start);
          break;
        }
      }

      if (!isRecognizedDirectiveName(name)) {
        i = cursor;
        continue;
      }

      // Optional `[label]`
      let label: string | undefined;
      let hasBracket = false;
      if (source[cursor] === '[') {
        hasBracket = true;
        let j = cursor + 1;
        let depth = 0;
        let closeBracket = -1;
        while (j < source.length && source[j] !== '\n' && source[j] !== '\r') {
          if (source[j] === '\\' && j + 1 < source.length) {
            j += 2;
            continue;
          }
          if (source[j] === '[') depth++;
          else if (source[j] === ']') {
            if (depth === 0) {
              closeBracket = j;
              break;
            }
            depth--;
          }
          j++;
        }
        if (closeBracket === -1) {
          if (onPendingDirective && j === source.length) {
            onPendingDirective(start);
            break;
          }
          i = cursor + 1;
          continue;
        }
        label = source.slice(cursor + 1, closeBracket).replace(/\\([\[\]\\])/g, '$1');
        cursor = closeBracket + 1;
      }

      // Optional `{attrs}`
      let attrs: Record<string, string> = {};
      let hasBraces = false;
      if (source[cursor] === '{') {
        hasBraces = true;
        const parsedAttrs = parseAttributes(source, cursor);
        if (parsedAttrs === 'pending') {
          if (onPendingDirective) {
            onPendingDirective(start);
            break;
          }
          i = cursor + 1;
          continue;
        }
        if (!parsedAttrs) {
          i = cursor + 1;
          continue;
        }
        attrs = parsedAttrs.attrs;
        cursor = parsedAttrs.closeBrace + 1;
      }

      // Require at least `[...]` or `{...}`; non-codex names also require `::` or `{...}`.
      const validShape =
        (hasBracket || hasBraces) &&
        (name.startsWith('codex-') || colons >= 2 || hasBraces);

      if (!validShape) {
        if (onPendingDirective && cursor === source.length) {
          onPendingDirective(start);
          break;
        }
        i = cursor;
        continue;
      }

      results.push(
        classifyDirective({
          name,
          colons: colons as 1 | 2 | 3,
          label,
          attrs,
          hasBracket,
          hasBraces,
          raw: source.slice(start, cursor),
          start,
          end: cursor,
        }),
      );
      i = cursor;
      continue;
    }

    i++;
  }

  return results;
}

/**
 * Formats a cited path relative to `projectPath` when inside that root so
 * rendered citations stay compact and readable.
 */
export function formatDirectivePath(rawPath: string, projectPath?: string | null): string {
  const clean = rawPath.replace(/^\.\//, '');
  if (projectPath && clean.startsWith('/')) {
    const prefix = projectPath.replace(/\/+$/, '') + '/';
    if (clean.startsWith(prefix)) return clean.slice(prefix.length);
  }
  return clean;
}

/** Formats a path plus optional 1-based line / line range. */
export function formatDirectiveLocation(displayPath: string, line?: number, endLine?: number): string {
  if (line !== undefined && endLine !== undefined && endLine > line) return `${displayPath}:${line}-${endLine}`;
  if (line !== undefined) return `${displayPath}:${line}`;
  return displayPath;
}

function escapeDirectiveAttr(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t');
}

function sanitizeRemotePath(rawPath: string, projectPath?: string | null): string {
  const clean = rawPath.replace(/^\.\//, '');
  if (!clean.startsWith('/')) return clean;
  if (projectPath) {
    const prefix = projectPath.replace(/\/+$/, '') + '/';
    if (clean.startsWith(prefix)) return clean.slice(prefix.length);
  }
  const segments = clean.split('/').filter(Boolean);
  return segments.at(-1) || 'file';
}

function rebuildSanitizedDirective(directive: AssistantDirective, projectPath?: string | null): string {
  if (directive.kind === 'file-citation') {
    const safePath = sanitizeRemotePath(directive.path, projectPath);
    const attrs: string[] = [`path="${escapeDirectiveAttr(safePath)}"`];
    if (directive.line !== undefined) attrs.push(`start=${directive.line}`);
    if (directive.endLine !== undefined) attrs.push(`end=${directive.endLine}`);
    if (directive.purpose) attrs.push(`purpose="${escapeDirectiveAttr(directive.purpose)}"`);
    const safeLabel =
      directive.label &&
      directive.label !== directive.path &&
      !directive.label.startsWith('/') &&
      !directive.label.startsWith('file:///')
        ? `[${directive.label.replace(/([\[\]\\])/g, '\\$1')}]`
        : '';
    return `:${directive.name}${safeLabel}{${attrs.join(' ')}}`;
  }

  if (directive.kind === 'code-comment') {
    const attrs: string[] = [];
    if (directive.title) attrs.push(`title="${escapeDirectiveAttr(directive.title)}"`);
    if (directive.body) attrs.push(`body="${escapeDirectiveAttr(directive.body)}"`);
    if (directive.path) attrs.push(`file="${escapeDirectiveAttr(sanitizeRemotePath(directive.path, projectPath))}"`);
    if (directive.line !== undefined) attrs.push(`start=${directive.line}`);
    if (directive.endLine !== undefined) attrs.push(`end=${directive.endLine}`);
    if (directive.priority) attrs.push(`priority="${escapeDirectiveAttr(directive.priority)}"`);
    return `::${directive.name}{${attrs.join(' ')}}`;
  }

  if (directive.kind === 'action' && directive.path && directive.path.startsWith('/')) {
    const safePath = sanitizeRemotePath(directive.path, projectPath);
    const attrs: string[] = [];
    if (directive.label) attrs.push(`title="${escapeDirectiveAttr(directive.label)}"`);
    attrs.push(`path="${escapeDirectiveAttr(safePath)}"`);
    return `::${directive.name}{${attrs.join(' ')}}`;
  }

  return directive.raw;
}

/**
 * Strips host absolute paths from assistant directives for paired mobile/remote
 * clients and withholds unfinished trailing directives while streaming.
 */
export function sanitizeDirectivesForRemote(source: string, projectPath?: string | null): string {
  if (!source || !source.includes(':')) return source;
  let visibleEnd = source.length;
  const directives = parseAssistantDirectives(source, (start) => {
    visibleEnd = start;
  });
  if (!directives.length && visibleEnd === source.length) return source;

  let out = '';
  let cursor = 0;
  for (const directive of directives) {
    out += source.slice(cursor, directive.start);
    out += rebuildSanitizedDirective(directive, projectPath);
    cursor = directive.end;
  }
  return out + source.slice(cursor, visibleEnd);
}
