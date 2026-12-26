/**
 * Pure Markdown block and inline recognition rules shared between the web
 * renderer and daemon handoff/excerpt selection. Zero UI/React dependencies.
 */

export type MarkdownBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'quote'; text: string }
  | { kind: 'rule' }
  | { kind: 'list'; items: Array<{ depth: number; marker: string | null; text: string }> }
  | { kind: 'table'; head: string[]; rows: string[][] }
  | { kind: 'plan'; blocks: MarkdownBlock[] };

export interface MarkdownListItemSpan {
  depth: number;
  marker: string | null;
  text: string;
  start: number;
  end: number;
}

export type MarkdownBlockSpan =
  | { kind: 'heading'; level: number; text: string; start: number; end: number }
  | { kind: 'paragraph'; text: string; start: number; end: number }
  | { kind: 'code'; lang: string; text: string; closed: boolean; start: number; end: number }
  | { kind: 'quote'; text: string; start: number; end: number }
  | { kind: 'rule'; start: number; end: number }
  | { kind: 'list'; items: MarkdownListItemSpan[]; start: number; end: number }
  | { kind: 'table'; head: string[]; rows: string[][]; start: number; end: number }
  | { kind: 'plan'; text: string; closed: boolean; start: number; end: number };

export const MD_FENCE = /^\s*(```|~~~)\s*([\w+-]*)/;
export const MD_HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
export const MD_RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
export const MD_LIST_ITEM = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/;
export const MD_QUOTE = /^\s{0,3}>\s?(.*)$/;
export const MD_TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
export const MD_PLAN_OPEN = /^\s*<proposed_plan>\s*$/;
export const MD_PLAN_CLOSE = /^\s*<\/proposed_plan>\s*$/;

export const MD_INLINE =
  /(`[^`\n]+`|\*\*[^*\n]+?\*\*|__[^_\n]+?__|\*[^*\s][^*\n]*?\*|\[\[[^\]\n]+\]\]|!?\[[^\]\n]*\]\((?:<[^>\n]+>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'))?\))/g;

interface SourceLine {
  start: number;
  end: number;
  rawEnd: number;
  text: string;
}

function splitLinesWithSpans(source: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = 0;
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '\r' || ch === '\n') {
      const nlLen = ch === '\r' && source[i + 1] === '\n' ? 2 : 1;
      lines.push({ start, end: i, rawEnd: i + nlLen, text: source.slice(start, i) });
      i += nlLen;
      start = i;
    } else {
      i += 1;
    }
  }
  lines.push({ start, end: source.length, rawEnd: source.length, text: source.slice(start) });
  return lines;
}

const parseCells = (line: string) =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());

const startsBlock = (line: string, next: string | undefined) =>
  MD_FENCE.test(line) ||
  MD_PLAN_OPEN.test(line) ||
  MD_HEADING.test(line) ||
  MD_RULE.test(line) ||
  MD_LIST_ITEM.test(line) ||
  MD_QUOTE.test(line) ||
  (line.includes('|') && next !== undefined && MD_TABLE_SEP.test(next));

/**
 * Parses Markdown into blocks with exact character offsets `[start, end)` in
 * `source`, preserving LF/CRLF spans and tracking whether code fences are closed.
 */
export function parseMarkdownBlocks(source: string, allowPlan = true): MarkdownBlockSpan[] {
  const lines = splitLinesWithSpans(source);
  const blocks: MarkdownBlockSpan[] = [];
  let i = 0;

  while (i < lines.length) {
    const lineObj = lines[i]!;
    const line = lineObj.text;
    if (line.trim() === '') {
      i++;
      continue;
    }

    if (allowPlan && MD_PLAN_OPEN.test(line)) {
      const start = lineObj.start;
      const body: string[] = [];
      let end = lineObj.end;
      let innerFence: string | null = null;
      i++;
      while (i < lines.length) {
        const current = lines[i]!;
        if (innerFence) {
          if (current.text.trim().startsWith(innerFence)) innerFence = null;
        } else {
          if (MD_PLAN_CLOSE.test(current.text)) break;
          const fenceMatch = MD_FENCE.exec(current.text);
          if (fenceMatch) innerFence = fenceMatch[1]!;
        }
        body.push(current.text);
        end = current.end;
        i++;
      }
      const closed = i < lines.length && MD_PLAN_CLOSE.test(lines[i]!.text);
      if (closed) {
        end = lines[i]!.end;
        i++;
      }
      blocks.push({ kind: 'plan', text: body.join('\n'), closed, start, end });
      continue;
    }

    const fence = MD_FENCE.exec(line);
    if (fence) {
      const start = lineObj.start;
      const body: string[] = [];
      let end = lineObj.end;
      i++;
      while (i < lines.length && !lines[i]!.text.trim().startsWith(fence[1]!)) {
        body.push(lines[i]!.text);
        end = lines[i]!.end;
        i++;
      }
      const closed = i < lines.length;
      if (closed) {
        end = lines[i]!.end;
        i++;
      }
      blocks.push({ kind: 'code', lang: fence[2] ?? '', text: body.join('\n'), closed, start, end });
      continue;
    }

    const heading = MD_HEADING.exec(line);
    if (heading) {
      blocks.push({
        kind: 'heading',
        level: heading[1]!.length,
        text: heading[2]!,
        start: lineObj.start,
        end: lineObj.end,
      });
      i++;
      continue;
    }

    if (MD_RULE.test(line)) {
      blocks.push({ kind: 'rule', start: lineObj.start, end: lineObj.end });
      i++;
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && MD_TABLE_SEP.test(lines[i + 1]!.text)) {
      const start = lineObj.start;
      const head = parseCells(line);
      const rows: string[][] = [];
      let end = lines[i + 1]!.end;
      i += 2;
      while (i < lines.length && lines[i]!.text.includes('|') && lines[i]!.text.trim() !== '') {
        rows.push(parseCells(lines[i]!.text));
        end = lines[i]!.end;
        i++;
      }
      blocks.push({ kind: 'table', head, rows, start, end });
      continue;
    }

    if (MD_QUOTE.test(line)) {
      const start = lineObj.start;
      const body: string[] = [];
      let end = lineObj.end;
      while (i < lines.length && MD_QUOTE.test(lines[i]!.text)) {
        body.push(MD_QUOTE.exec(lines[i]!.text)![1]!);
        end = lines[i]!.end;
        i++;
      }
      blocks.push({ kind: 'quote', text: body.join('\n'), start, end });
      continue;
    }

    if (MD_LIST_ITEM.test(line)) {
      const start = lineObj.start;
      const items: MarkdownListItemSpan[] = [];
      const base = MD_LIST_ITEM.exec(line)![1]!.length;
      let end = lineObj.end;
      while (i < lines.length) {
        const currentObj = lines[i]!;
        const current = currentObj.text;
        const item = MD_LIST_ITEM.exec(current);
        if (item) {
          const marker = /\d/.test(item[2]!) ? item[2]! : null;
          items.push({
            depth: Math.max(0, Math.floor((item[1]!.length - base) / 2)),
            marker,
            text: item[3]!,
            start: currentObj.start,
            end: currentObj.end,
          });
          end = currentObj.end;
          i++;
          continue;
        }
        // An indented continuation line is appended to the previous item.
        if (current.trim() !== '' && /^\s{2,}/.test(current) && items.length > 0) {
          const prev = items[items.length - 1]!;
          prev.text += `\n${current.trim()}`;
          prev.end = currentObj.end;
          end = currentObj.end;
          i++;
          continue;
        }
        // A single blank line between items doesn't break the list.
        if (current.trim() === '' && i + 1 < lines.length && MD_LIST_ITEM.test(lines[i + 1]!.text)) {
          i++;
          continue;
        }
        break;
      }
      blocks.push({ kind: 'list', items, start, end });
      continue;
    }

    const start = lineObj.start;
    const body = [line];
    let end = lineObj.end;
    i++;
    while (i < lines.length && lines[i]!.text.trim() !== '' && !startsBlock(lines[i]!.text, lines[i + 1]?.text)) {
      body.push(lines[i]!.text);
      end = lines[i]!.end;
      i++;
    }
    blocks.push({ kind: 'paragraph', text: body.join('\n'), start, end });
  }

  return blocks;
}

/**
 * Parses Markdown into rendering blocks matching the web Markdown renderer.
 */
export function parseBlocks(source: string, allowPlan = true): MarkdownBlock[] {
  return parseMarkdownBlocks(source, allowPlan).map((block): MarkdownBlock => {
    switch (block.kind) {
      case 'heading':
        return { kind: 'heading', text: block.text };
      case 'paragraph':
        return { kind: 'paragraph', text: block.text };
      case 'code':
        return { kind: 'code', lang: block.lang, text: block.text };
      case 'quote':
        return { kind: 'quote', text: block.text };
      case 'rule':
        return { kind: 'rule' };
      case 'list':
        return {
          kind: 'list',
          items: block.items.map(({ depth, marker, text }) => ({ depth, marker, text })),
        };
      case 'table':
        return { kind: 'table', head: block.head, rows: block.rows };
      case 'plan':
        return { kind: 'plan', blocks: parseBlocks(block.text, false) };
    }
  });
}
