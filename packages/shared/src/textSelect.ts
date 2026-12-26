import { parseAssistantDirectives } from './directives.ts';
import {
  MD_INLINE,
  parseMarkdownBlocks,
  type MarkdownBlockSpan,
  type MarkdownListItemSpan,
} from './markdown.ts';

export type CostFn = (text: string) => number;

export interface SelectTextOptions {
  /** Maximum cost allowed for the returned text (including markers and separators). */
  budget: number;
  /** Cost function (e.g., UTF-16 code units or shell-quoted UTF-8 bytes). */
  cost?: CostFn;
  /** 'both' preserves head + tail context (default); 'head' keeps only a safe prefix. */
  mode?: 'both' | 'head';
}

export interface SelectTextResult {
  text: string;
  shortened: boolean;
  omittedBlocks: number;
  omittedChars: number;
}

export const utf16Cost: CostFn = (text: string) => text.length;

/**
 * Shell-quoted UTF-8 byte cost for content inside single quotes (where `'` expands to `'\''`).
 * Matches `Buffer.byteLength(shellQuote(value)) - 2` for quoted strings.
 */
export function shellQuotedContentBytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    if (cp === 0x27) {
      bytes += 4;
    } else if (cp < 0x80) {
      bytes += 1;
    } else if (cp < 0x800) {
      bytes += 2;
    } else if (cp < 0x10000) {
      bytes += 3;
    } else {
      bytes += 4;
    }
    i += cp > 0xffff ? 2 : 1;
  }
  return bytes;
}

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Inline Markdown spans, URLs, and file:line references that must never be split internally. */
// Only try a file reference at the start of a path. Retrying the entire
// suffix at every character makes long identifiers quadratic to scan.
const FILE_REFERENCE = /(?<![\w./-])[\w./-]+\.[A-Za-z0-9]{1,12}:\d+(?::\d+)?/;
const PROTECTED_SPAN = new RegExp(
  `${MD_INLINE.source}|https?:\\/\\/[^\\s<>()]+|${FILE_REFERENCE.source}`,
  'g',
);

function detectNewline(source: string): string {
  const crlf = source.indexOf('\r\n');
  if (crlf !== -1) return '\r\n';
  const lf = source.indexOf('\n');
  if (lf !== -1) return '\n';
  if (source.includes('\r')) return '\r';
  return '\n';
}

interface TextToken {
  text: string;
  start: number;
  end: number;
  whitespace: boolean;
  atomic: boolean;
}

function tokenizeProtected(text: string): TextToken[] {
  const tokens: TextToken[] = [];
  const rawRanges: Array<{ start: number; end: number }> = [];
  PROTECTED_SPAN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PROTECTED_SPAN.exec(text)) !== null) {
    rawRanges.push({ start: match.index, end: match.index + match[0].length });
  }
  for (const directive of parseAssistantDirectives(text)) {
    rawRanges.push({ start: directive.start, end: directive.end });
  }
  rawRanges.sort((a, b) => a.start - b.start || b.end - a.end);
  const protectedRanges: Array<{ start: number; end: number }> = [];
  for (const range of rawRanges) {
    const prev = protectedRanges.at(-1);
    if (!prev || range.start >= prev.end) {
      protectedRanges.push({ ...range });
    } else if (range.end > prev.end) {
      prev.end = range.end;
    }
  }

  const pushPlain = (segment: string, baseOffset: number) => {
    if (!segment) return;
    for (const part of wordSegmenter.segment(segment)) {
      const s = part.segment;
      const start = baseOffset + part.index;
      tokens.push({
        text: s,
        start,
        end: start + s.length,
        whitespace: /^\s+$/.test(s),
        atomic: false,
      });
    }
  };

  let cursor = 0;
  for (const range of protectedRanges) {
    if (range.start > cursor) pushPlain(text.slice(cursor, range.start), cursor);
    tokens.push({
      text: text.slice(range.start, range.end),
      start: range.start,
      end: range.end,
      whitespace: false,
      atomic: true,
    });
    cursor = range.end;
  }
  if (cursor < text.length) pushPlain(text.slice(cursor), cursor);
  return tokens;
}

/**
 * Splits prose into whole sentences (or line-separated clauses) without ever
 * breaking inside an inline Markdown span, URL, or file:line token.
 */
function splitSentences(text: string): Array<{ start: number; end: number; text: string }> {
  const protectedRanges: Array<{ start: number; end: number }> = [];
  PROTECTED_SPAN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PROTECTED_SPAN.exec(text)) !== null) {
    protectedRanges.push({ start: m.index, end: m.index + m[0].length });
  }
  // Sentence boundaries and ranges are both visited in increasing order.
  let rangeIndex = 0;
  const insideProtected = (pos: number) => {
    while (rangeIndex < protectedRanges.length && protectedRanges[rangeIndex]!.end <= pos) rangeIndex++;
    const range = protectedRanges[rangeIndex];
    return range !== undefined && pos > range.start;
  };

  const spans: Array<{ start: number; end: number; text: string }> = [];
  let start = 0;
  const boundaryRe = /([.!?…]+["')\]»”’]*)(?=\s+|$)|(\r\n|\r|\n)/g;
  let bm: RegExpExecArray | null;
  while ((bm = boundaryRe.exec(text)) !== null) {
    const cut = bm.index + bm[0].length;
    if (insideProtected(bm.index) || insideProtected(cut)) continue;
    const raw = text.slice(start, cut);
    const trimmed = raw.trim();
    if (trimmed) {
      const leadTrim = raw.indexOf(trimmed);
      spans.push({ start: start + leadTrim, end: start + leadTrim + trimmed.length, text: trimmed });
      start = cut;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) {
    const leadTrim = text.indexOf(tail, start);
    spans.push({ start: leadTrim, end: leadTrim + tail.length, text: tail });
  }
  return spans;
}

function chooseMarker(candidates: string[], budget: number, cost: CostFn): string {
  for (const candidate of candidates) {
    if (cost(candidate) <= budget) return candidate;
  }
  return '';
}

function describeOmittedBlocks(omitted: MarkdownBlockSpan[]): string[] {
  if (omitted.length === 1) {
    const only = omitted[0]!;
    if (only.kind === 'table') return ['[… table omitted …]', '[… omitted …]', '[…]'];
    if (only.kind === 'code') {
      return only.closed
        ? ['[… code block omitted …]', '[… omitted …]', '[…]']
        : ['[… unclosed code block omitted …]', '[… code block omitted …]', '[… omitted …]', '[…]'];
    }
    if (only.kind === 'list') return ['[… list omitted …]', '[… omitted …]', '[…]'];
    if (only.kind === 'plan') return ['[… plan omitted …]', '[… omitted …]', '[…]'];
  }
  if (omitted.length > 0 && omitted.every((b) => b.kind === 'code')) {
    const hasUnclosed = omitted.some((b) => b.kind === 'code' && !b.closed);
    return hasUnclosed
      ? ['[… unclosed code block omitted …]', '[… code omitted …]', '[… omitted …]', '[…]']
      : ['[… code blocks omitted …]', '[… omitted …]', '[…]'];
  }
  if (omitted.length > 0 && omitted.every((b) => b.kind === 'table')) {
    return ['[… tables omitted …]', '[… omitted …]', '[…]'];
  }
  if (omitted.length > 1) {
    return [`[… ${omitted.length} blocks omitted …]`, '[… content omitted …]', '[… omitted …]', '[…]'];
  }
  return ['[… content omitted …]', '[… omitted …]', '[…]'];
}

function selectWordLevel(
  text: string,
  budget: number,
  cost: CostFn,
  mode: 'both' | 'head' | 'tail',
  nl: string,
  withTrailer = true,
): string {
  if (cost(text) <= budget) return text;
  if (budget <= 0) return '';

  const tokens = tokenizeProtected(text);
  const nonWs = tokens.filter((t) => !t.whitespace);
  if (nonWs.length === 0) return '';

  const markerCandidates = ['[… omitted …]', '[…]'];

  if (mode === 'head') {
    const suffixCandidates = withTrailer ? [`${nl}[… omitted …]`, ' […]', '…', ''] : [''];
    for (const suffix of suffixCandidates) {
      const suffixCost = cost(suffix);
      if (suffixCost > budget) continue;
      let endIdx = -1;
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (tok.whitespace) continue;
        const candidate = text.slice(0, tok.end).trimEnd();
        if (cost(candidate + suffix) <= budget) {
          endIdx = tok.end;
        } else {
          break;
        }
      }
      if (endIdx > 0) return text.slice(0, endIdx).trimEnd() + suffix;
    }
    return withTrailer ? chooseMarker(markerCandidates, budget, cost) : '';
  }

  if (mode === 'tail') {
    const prefixCandidates = withTrailer ? [`[… omitted …]${nl}`, '[…] ', ''] : [''];
    for (const prefix of prefixCandidates) {
      const prefixCost = cost(prefix);
      if (prefixCost > budget) continue;
      let startIdx = -1;
      for (let i = tokens.length - 1; i >= 0; i--) {
        const tok = tokens[i]!;
        if (tok.whitespace) continue;
        const candidate = text.slice(tok.start).trimStart();
        if (cost(prefix + candidate) <= budget) {
          startIdx = tok.start;
        } else {
          break;
        }
      }
      if (startIdx >= 0) return prefix + text.slice(startIdx).trimStart();
    }
    return withTrailer ? chooseMarker(markerCandidates, budget, cost) : '';
  }

  // mode === 'both': preserve complete words at head and tail with explicit own-line marker.
  const sepCandidates = [`${nl}[… omitted …]${nl}`, `${nl}[…]${nl}`, ' […] '];
  for (const sep of sepCandidates) {
    const sepCost = cost(sep);
    if (sepCost >= budget) continue;
    const avail = budget - sepCost;
    const tailShare = Math.floor(avail * 0.45);
    const headShare = avail - tailShare;

    // Select tail tokens working backwards from the end.
    let tailStart = text.length;
    let tailCount = 0;
    for (let i = tokens.length - 1; i >= 0; i--) {
      const tok = tokens[i]!;
      if (tok.whitespace) continue;
      const candidate = text.slice(tok.start).trimStart();
      if (cost(candidate) <= tailShare) {
        tailStart = tok.start;
        tailCount++;
      } else {
        break;
      }
    }

    // Select head tokens working forwards, never overlapping tailStart.
    let headEnd = 0;
    let headCount = 0;
    const maxHeadBudget = Math.max(headShare, avail - (tailCount > 0 ? cost(text.slice(tailStart).trimStart()) : 0));
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.end > tailStart) break;
      if (tok.whitespace) continue;
      const candidate = text.slice(0, tok.end).trimEnd();
      if (cost(candidate) <= maxHeadBudget) {
        headEnd = tok.end;
        headCount++;
      } else {
        break;
      }
    }

    // Reclaim any unused head budget for tail.
    if (headEnd < tailStart) {
      const headText = headCount > 0 ? text.slice(0, headEnd).trimEnd() : '';
      for (let i = tokens.length - 1; i >= 0; i--) {
        const tok = tokens[i]!;
        if (tok.start >= tailStart) continue;
        if (tok.start < headEnd) break;
        if (tok.whitespace) continue;
        const candidateTail = text.slice(tok.start).trimStart();
        const combined = headText ? `${headText}${sep}${candidateTail}` : `${sep.trim()}${nl}${candidateTail}`;
        if (cost(combined) <= budget) {
          tailStart = tok.start;
          tailCount++;
        } else {
          break;
        }
      }
    }

    const headText = headCount > 0 ? text.slice(0, headEnd).trimEnd() : '';
    const tailText = tailCount > 0 ? text.slice(tailStart).trimStart() : '';

    if (headText && tailText) {
      const combined = `${headText}${sep}${tailText}`;
      if (cost(combined) <= budget) return combined;
    } else if (headText) {
      const combined = `${headText}${nl}[… omitted …]`;
      if (cost(combined) <= budget) return combined;
      if (cost(headText) <= budget) return headText;
    } else if (tailText) {
      const combined = `[… omitted …]${nl}${tailText}`;
      if (cost(combined) <= budget) return combined;
      if (cost(tailText) <= budget) return tailText;
    }
  }

  // Indivisible oversized token that cannot fit anywhere: omit explicitly rather than slicing mid-token.
  return chooseMarker(markerCandidates, budget, cost);
}

function selectProse(
  text: string,
  budget: number,
  cost: CostFn,
  mode: 'both' | 'head' | 'tail',
  nl: string,
  withTrailer = true,
): string {
  if (cost(text) <= budget) return text;
  if (budget <= 0) return '';

  const sentences = splitSentences(text);
  if (sentences.length >= 2) {
    const sep = `${nl}[… omitted …]${nl}`;
    const sepCost = cost(sep);

    if (mode === 'head') {
      const trailer = withTrailer ? `${nl}[… omitted …]` : '';
      let lastIdx = -1;
      for (let i = 0; i < sentences.length; i++) {
        const candidate = text.slice(sentences[0]!.start, sentences[i]!.end);
        if (cost(candidate + trailer) <= budget) {
          lastIdx = i;
        } else {
          break;
        }
      }
      if (lastIdx >= 0) {
        return text.slice(sentences[0]!.start, sentences[lastIdx]!.end) + trailer;
      }
      return selectWordLevel(sentences[0]!.text, budget, cost, 'head', nl, withTrailer);
    }

    if (mode === 'tail') {
      const leader = withTrailer ? `[… omitted …]${nl}` : '';
      let firstIdx = sentences.length;
      for (let i = sentences.length - 1; i >= 0; i--) {
        const candidate = text.slice(sentences[i]!.start, sentences[sentences.length - 1]!.end);
        if (cost(leader + candidate) <= budget) {
          firstIdx = i;
        } else {
          break;
        }
      }
      if (firstIdx < sentences.length) {
        return leader + text.slice(sentences[firstIdx]!.start, sentences[sentences.length - 1]!.end);
      }
      return selectWordLevel(sentences[sentences.length - 1]!.text, budget, cost, 'tail', nl, withTrailer);
    }

    if (sepCost < budget) {
      const avail = budget - sepCost;
      const tailShare = Math.floor(avail * 0.42);
      let tailFirst = sentences.length;
      for (let i = sentences.length - 1; i >= 0; i--) {
        const cand = text.slice(sentences[i]!.start, sentences[sentences.length - 1]!.end);
        if (cost(cand) <= tailShare) {
          tailFirst = i;
        } else {
          break;
        }
      }

      let headLast = -1;
      const tailTextInitial =
        tailFirst < sentences.length ? text.slice(sentences[tailFirst]!.start, sentences[sentences.length - 1]!.end) : '';
      const maxHead = avail - cost(tailTextInitial);
      for (let i = 0; i < tailFirst; i++) {
        const cand = text.slice(sentences[0]!.start, sentences[i]!.end);
        if (cost(cand) <= maxHead) {
          headLast = i;
        } else {
          break;
        }
      }

      // Grow tail with any unused head budget.
      if (headLast + 1 < tailFirst) {
        const headText = headLast >= 0 ? text.slice(sentences[0]!.start, sentences[headLast]!.end) : '';
        for (let i = tailFirst - 1; i > headLast; i--) {
          const candTail = text.slice(sentences[i]!.start, sentences[sentences.length - 1]!.end);
          const combined = headText ? `${headText}${sep}${candTail}` : `[… omitted …]${nl}${candTail}`;
          if (cost(combined) <= budget) {
            tailFirst = i;
          } else {
            break;
          }
        }
      }

      const headText = headLast >= 0 ? text.slice(sentences[0]!.start, sentences[headLast]!.end) : '';
      const tailText =
        tailFirst < sentences.length ? text.slice(sentences[tailFirst]!.start, sentences[sentences.length - 1]!.end) : '';

      if (headText && tailText) {
        const combined = `${headText}${sep}${tailText}`;
        if (cost(combined) <= budget) return combined;
      } else if (tailText) {
        // First sentence was huge; keep tail sentences + word-level head from first sentence if room.
        const headRoom = budget - cost(`${sep}${tailText}`);
        const headPiece = headRoom > 20 ? selectWordLevel(sentences[0]!.text, headRoom, cost, 'head', nl, false) : '';
        if (headPiece) {
          const combined = `${headPiece}${sep}${tailText}`;
          if (cost(combined) <= budget) return combined;
        }
        const onlyTail = `[… omitted …]${nl}${tailText}`;
        if (cost(onlyTail) <= budget) return onlyTail;
      } else if (headText) {
        // Last sentence was huge; keep head sentences + word-level tail from last sentence if room.
        const tailRoom = budget - cost(`${headText}${sep}`);
        const lastSentence = sentences[sentences.length - 1]!.text;
        const tailPiece = tailRoom > 20 ? selectWordLevel(lastSentence, tailRoom, cost, 'tail', nl, false) : '';
        if (tailPiece) {
          const combined = `${headText}${sep}${tailPiece}`;
          if (cost(combined) <= budget) return combined;
        }
        const onlyHead = `${headText}${nl}[… omitted …]`;
        if (cost(onlyHead) <= budget) return onlyHead;
      }
    }
  }

  return selectWordLevel(text, budget, cost, mode, nl, withTrailer);
}

/** Groups consecutive list entries into top-level units so nested sub-items stay with their parent. */
function groupListUnits(items: MarkdownListItemSpan[]): Array<{ start: number; end: number }> {
  const units: Array<{ start: number; end: number }> = [];
  for (const item of items) {
    if (item.depth === 0 || units.length === 0) {
      units.push({ start: item.start, end: item.end });
    } else {
      units[units.length - 1]!.end = item.end;
    }
  }
  return units;
}

function selectListBlock(
  source: string,
  block: Extract<MarkdownBlockSpan, { kind: 'list' }>,
  budget: number,
  cost: CostFn,
  mode: 'both' | 'head' | 'tail',
  nl: string,
  withTrailer = true,
): string {
  const full = source.slice(block.start, block.end);
  if (cost(full) <= budget) return full;

  const units = groupListUnits(block.items);
  if (units.length === 0) return '';

  const marker = chooseMarker(['[… list items omitted …]', '[… omitted …]', '[…]'], budget, cost);
  if (!marker && withTrailer) return '';
  const sep = `${nl}${marker}${nl}`;

  if (mode === 'head') {
    const trailer = withTrailer ? `${nl}${marker}` : '';
    let last = -1;
    for (let i = 0; i < units.length; i++) {
      const cand = source.slice(units[0]!.start, units[i]!.end) + trailer;
      if (cost(cand) <= budget) last = i;
      else break;
    }
    if (last >= 0) return source.slice(units[0]!.start, units[last]!.end) + trailer;
    return selectProse(source.slice(units[0]!.start, units[0]!.end), budget, cost, 'head', nl, withTrailer);
  }

  if (mode === 'tail') {
    const leader = withTrailer ? `${marker}${nl}` : '';
    let first = units.length;
    for (let i = units.length - 1; i >= 0; i--) {
      const cand = leader + source.slice(units[i]!.start, units[units.length - 1]!.end);
      if (cost(cand) <= budget) first = i;
      else break;
    }
    if (first < units.length) return leader + source.slice(units[first]!.start, units[units.length - 1]!.end);
    return selectProse(
      source.slice(units[units.length - 1]!.start, units[units.length - 1]!.end),
      budget,
      cost,
      'tail',
      nl,
      withTrailer,
    );
  }

  if (units.length >= 2 && cost(sep) < budget) {
    const avail = budget - cost(sep);
    const tailShare = Math.floor(avail * 0.4);
    let tailFirst = units.length;
    for (let i = units.length - 1; i >= 0; i--) {
      const cand = source.slice(units[i]!.start, units[units.length - 1]!.end);
      if (cost(cand) <= tailShare) tailFirst = i;
      else break;
    }
    const tailTextInit =
      tailFirst < units.length ? source.slice(units[tailFirst]!.start, units[units.length - 1]!.end) : '';
    let headLast = -1;
    const headMax = avail - cost(tailTextInit);
    for (let i = 0; i < tailFirst; i++) {
      const cand = source.slice(units[0]!.start, units[i]!.end);
      if (cost(cand) <= headMax) headLast = i;
      else break;
    }

    const headText = headLast >= 0 ? source.slice(units[0]!.start, units[headLast]!.end) : '';
    const tailText =
      tailFirst < units.length ? source.slice(units[tailFirst]!.start, units[units.length - 1]!.end) : '';
    if (headText && tailText && cost(`${headText}${sep}${tailText}`) <= budget) {
      return `${headText}${sep}${tailText}`;
    }
    if (headText && cost(`${headText}${nl}${marker}`) <= budget) return `${headText}${nl}${marker}`;
    if (tailText && cost(`${marker}${nl}${tailText}`) <= budget) return `${marker}${nl}${tailText}`;
  }

  if (units.length === 1) {
    return selectProse(full, budget, cost, mode, nl, withTrailer);
  }
  return marker;
}

function selectSingleBlock(
  source: string,
  block: MarkdownBlockSpan,
  budget: number,
  cost: CostFn,
  mode: 'both' | 'head' | 'tail',
  nl: string,
  withTrailer = true,
): string {
  const raw = source.slice(block.start, block.end);
  if (cost(raw) <= budget) return raw;
  if (budget <= 0) return '';

  switch (block.kind) {
    case 'table':
      return withTrailer ? chooseMarker(['[… table omitted …]', '[… omitted …]', '[…]'], budget, cost) : '';
    case 'code':
      return withTrailer
        ? chooseMarker(
            block.closed
              ? ['[… code block omitted …]', '[… omitted …]', '[…]']
              : ['[… unclosed code block omitted …]', '[… code block omitted …]', '[… omitted …]', '[…]'],
            budget,
            cost,
          )
        : '';
    case 'list':
      return selectListBlock(source, block, budget, cost, mode, nl, withTrailer);
    case 'quote': {
      const inner = selectProse(block.text, Math.max(0, budget - 4), cost, mode, nl, withTrailer);
      if (!inner) return withTrailer ? chooseMarker(['[… quote omitted …]', '[… omitted …]', '[…]'], budget, cost) : '';
      const quoted = inner
        .split(/\r\n|\r|\n/)
        .map((line) => (line.startsWith('[…') ? line : `> ${line}`))
        .join(nl);
      return cost(quoted) <= budget
        ? quoted
        : withTrailer
          ? chooseMarker(['[… quote omitted …]', '[… omitted …]', '[…]'], budget, cost)
          : '';
    }
    case 'heading':
    case 'rule':
      return withTrailer ? chooseMarker(['[… omitted …]', '[…]'], budget, cost) : '';
    case 'plan':
    case 'paragraph':
      return selectProse(raw, budget, cost, mode, nl, withTrailer);
  }
}

/**
 * Groups blocks into logical units so headings stay bound to their following
 * body block and are never emitted as orphan headings.
 */
interface BlockUnit {
  blockIndices: number[];
  start: number;
  end: number;
}

function buildBlockUnits(blocks: MarkdownBlockSpan[]): BlockUnit[] {
  const units: BlockUnit[] = [];
  let i = 0;
  while (i < blocks.length) {
    if (blocks[i]!.kind === 'heading') {
      const indices: number[] = [i];
      let j = i + 1;
      while (j < blocks.length && blocks[j]!.kind === 'heading') {
        indices.push(j);
        j++;
      }
      if (j < blocks.length) {
        indices.push(j);
        units.push({ blockIndices: indices, start: blocks[i]!.start, end: blocks[j]!.end });
        i = j + 1;
        continue;
      }
      units.push({ blockIndices: indices, start: blocks[i]!.start, end: blocks[blocks.length - 1]!.end });
      break;
    }
    units.push({ blockIndices: [i], start: blocks[i]!.start, end: blocks[i]!.end });
    i += 1;
  }
  return units;
}

function assembleMultiBlock(
  source: string,
  blocks: MarkdownBlockSpan[],
  headBlockEnd: number, // exclusive index of head blocks (0..headBlockEnd-1)
  tailBlockStart: number, // inclusive index of tail blocks (tailBlockStart..blocks.length-1)
  nl: string,
  budget: number,
  cost: CostFn,
): string | null {
  const hasHead = headBlockEnd > 0;
  const hasTail = tailBlockStart < blocks.length;
  const omitted = blocks.slice(headBlockEnd, tailBlockStart);
  if (omitted.length === 0 && hasHead && hasTail) {
    const full = source.slice(blocks[0]!.start, blocks[blocks.length - 1]!.end);
    return cost(full) <= budget ? full : null;
  }

  const headText = hasHead ? source.slice(blocks[0]!.start, blocks[headBlockEnd - 1]!.end) : '';
  const tailText = hasTail ? source.slice(blocks[tailBlockStart]!.start, blocks[blocks.length - 1]!.end) : '';
  const markers = describeOmittedBlocks(omitted);

  for (const marker of markers) {
    let candidate: string;
    if (headText && tailText) {
      candidate = `${headText}${nl}${nl}${marker}${nl}${nl}${tailText}`;
    } else if (headText) {
      candidate = `${headText}${nl}${nl}${marker}`;
    } else if (tailText) {
      candidate = `${marker}${nl}${nl}${tailText}`;
    } else {
      candidate = marker;
    }
    if (cost(candidate) <= budget) return candidate;
  }
  return null;
}

/**
 * Pure structure-preserving text selector.
 *
 * Hierarchy:
 * 1. Whole text (untouched, preserving exact source spans and whitespace)
 * 2. Complete Markdown blocks with heading+body binding (never orphan headings,
 *    never cut through tables, code fences, unclosed fences, or inline Markdown)
 * 3. Complete list items with indented continuations
 * 4. Whole sentences in plain prose
 * 5. Complete words at both ends with explicit own-line omission markers,
 *    preserving Unicode graphemes and omitting indivisible oversized tokens.
 */
export function selectText(source: string, options: SelectTextOptions): SelectTextResult {
  const cost = options.cost ?? utf16Cost;
  const mode = options.mode ?? 'both';
  const budget = Math.max(0, Math.floor(options.budget));

  if (!source || cost(source) <= budget) {
    return { text: source, shortened: false, omittedBlocks: 0, omittedChars: 0 };
  }
  if (budget <= 0) {
    return { text: '', shortened: true, omittedBlocks: 1, omittedChars: source.length };
  }

  const nl = detectNewline(source);
  const blocks = parseMarkdownBlocks(source);
  if (blocks.length === 0) {
    return { text: '', shortened: true, omittedBlocks: 0, omittedChars: source.length };
  }

  if (blocks.length === 1) {
    const selected = selectSingleBlock(source, blocks[0]!, budget, cost, mode, nl);
    return {
      text: selected,
      shortened: true,
      omittedBlocks: selected.startsWith('[…') ? 1 : 0,
      omittedChars: Math.max(0, source.length - selected.length),
    };
  }

  const units = buildBlockUnits(blocks);

  if (mode === 'head') {
    let headUnits = 0;
    for (let u = 0; u < units.length; u++) {
      const nextHeadEnd = units[u]!.blockIndices[units[u]!.blockIndices.length - 1]! + 1;
      const assembled = assembleMultiBlock(source, blocks, nextHeadEnd, blocks.length, nl, budget, cost);
      if (assembled !== null) {
        headUnits = u + 1;
      } else {
        break;
      }
    }
    if (headUnits > 0) {
      const headEnd = units[headUnits - 1]!.blockIndices[units[headUnits - 1]!.blockIndices.length - 1]! + 1;
      const assembled = assembleMultiBlock(source, blocks, headEnd, blocks.length, nl, budget, cost)!;
      return {
        text: assembled,
        shortened: true,
        omittedBlocks: blocks.length - headEnd,
        omittedChars: Math.max(0, source.length - assembled.length),
      };
    }
    // Even the first unit doesn't fit whole: safely shorten the first block.
    const first = blocks[0]!;
    const firstText = selectSingleBlock(source, first, budget, cost, 'head', nl);
    return {
      text: firstText,
      shortened: true,
      omittedBlocks: blocks.length - 1,
      omittedChars: Math.max(0, source.length - firstText.length),
    };
  }

  // mode === 'both': select coherent complete block units from head and tail.
  const markerReserve = cost(`${nl}${nl}[… ${blocks.length} blocks omitted …]${nl}${nl}`);
  const tailBudget = Math.floor(Math.max(0, budget - markerReserve) * 0.4);

  // 1. Anchor tail units within tailBudget (always trying to keep the final unit if it fits at all).
  let tailUnitStart = units.length;
  for (let u = units.length - 1; u >= 0; u--) {
    const startBlockIdx = units[u]!.blockIndices[0]!;
    const tailSlice = source.slice(blocks[startBlockIdx]!.start, blocks[blocks.length - 1]!.end);
    const limit = tailUnitStart === units.length ? Math.floor(Math.max(0, budget - markerReserve) * 0.55) : tailBudget;
    if (cost(tailSlice) <= limit) {
      tailUnitStart = u;
    } else {
      break;
    }
  }

  // 2. Fill head units up to tailUnitStart using remaining budget.
  const tailBlockStartInitial = tailUnitStart < units.length ? units[tailUnitStart]!.blockIndices[0]! : blocks.length;
  let headUnitCount = 0;
  for (let u = 0; u < tailUnitStart; u++) {
    const candidateHeadEnd = units[u]!.blockIndices[units[u]!.blockIndices.length - 1]! + 1;
    // Skip leading standalone headings that have no following body block.
    if (
      units[u]!.blockIndices.length === 1 &&
      blocks[units[u]!.blockIndices[0]!]!.kind === 'heading'
    ) {
      continue;
    }
    if (assembleMultiBlock(source, blocks, candidateHeadEnd, tailBlockStartInitial, nl, budget, cost) !== null) {
      headUnitCount = u + 1;
    } else {
      break;
    }
  }

  // 3. Reclaim any remaining budget to grow tail units further towards head.
  const headBlockEnd =
    headUnitCount > 0 ? units[headUnitCount - 1]!.blockIndices[units[headUnitCount - 1]!.blockIndices.length - 1]! + 1 : 0;
  for (let u = tailUnitStart - 1; u >= headUnitCount; u--) {
    const candidateTailStart = units[u]!.blockIndices[0]!;
    if (
      units[u]!.blockIndices.length === 1 &&
      blocks[candidateTailStart]!.kind === 'heading'
    ) {
      continue;
    }
    if (assembleMultiBlock(source, blocks, headBlockEnd, candidateTailStart, nl, budget, cost) !== null) {
      tailUnitStart = u;
    } else {
      break;
    }
  }

  const tailBlockStart = tailUnitStart < units.length ? units[tailUnitStart]!.blockIndices[0]! : blocks.length;

  // Drop a trailing orphan heading in head or leading orphan heading in tail.
  let cleanHeadEnd = headBlockEnd;
  while (cleanHeadEnd > 0 && blocks[cleanHeadEnd - 1]!.kind === 'heading') cleanHeadEnd--;
  let cleanTailStart = tailBlockStart;
  while (cleanTailStart < blocks.length && blocks[cleanTailStart]!.kind === 'heading') cleanTailStart++;

  // If we kept at least one complete head block or tail block:
  if (cleanHeadEnd > 0 && cleanTailStart < blocks.length) {
    const assembled = assembleMultiBlock(source, blocks, cleanHeadEnd, cleanTailStart, nl, budget, cost);
    if (assembled !== null) {
      return {
        text: assembled,
        shortened: true,
        omittedBlocks: Math.max(0, cleanTailStart - cleanHeadEnd),
        omittedChars: Math.max(0, source.length - assembled.length),
      };
    }
  }

  // Fallback when head or tail block alone was larger than its share (e.g. a huge first or last paragraph/list).
  const firstBlock = blocks[0]!;
  const lastBlock = blocks[blocks.length - 1]!;
  const sep = `${nl}${nl}[… omitted …]${nl}${nl}`;
  const sepCost = cost(sep);

  if (cleanHeadEnd > 0 && cleanTailStart === blocks.length) {
    const headText = source.slice(blocks[0]!.start, blocks[cleanHeadEnd - 1]!.end);
    const tailRoom = budget - cost(headText) - sepCost;
    if (tailRoom > 24 && (lastBlock.kind === 'paragraph' || lastBlock.kind === 'list' || lastBlock.kind === 'quote')) {
      const tailSnippet = selectSingleBlock(source, lastBlock, tailRoom, cost, 'tail', nl, false);
      if (tailSnippet) {
        const combined = `${headText}${sep}${tailSnippet}`;
        if (cost(combined) <= budget) {
          return {
            text: combined,
            shortened: true,
            omittedBlocks: Math.max(0, blocks.length - cleanHeadEnd - 1),
            omittedChars: Math.max(0, source.length - combined.length),
          };
        }
      }
    }
    const assembled = assembleMultiBlock(source, blocks, cleanHeadEnd, blocks.length, nl, budget, cost);
    if (assembled !== null) {
      return {
        text: assembled,
        shortened: true,
        omittedBlocks: blocks.length - cleanHeadEnd,
        omittedChars: Math.max(0, source.length - assembled.length),
      };
    }
  }

  if (cleanHeadEnd === 0 && cleanTailStart < blocks.length) {
    const tailText = source.slice(blocks[cleanTailStart]!.start, blocks[blocks.length - 1]!.end);
    const headRoom = budget - cost(tailText) - sepCost;
    if (headRoom > 24 && (firstBlock.kind === 'paragraph' || firstBlock.kind === 'list' || firstBlock.kind === 'quote')) {
      const headSnippet = selectSingleBlock(source, firstBlock, headRoom, cost, 'head', nl, false);
      if (headSnippet) {
        const combined = `${headSnippet}${sep}${tailText}`;
        if (cost(combined) <= budget) {
          return {
            text: combined,
            shortened: true,
            omittedBlocks: Math.max(0, cleanTailStart - 1),
            omittedChars: Math.max(0, source.length - combined.length),
          };
        }
      }
    }
    const assembled = assembleMultiBlock(source, blocks, 0, cleanTailStart, nl, budget, cost);
    if (assembled !== null) {
      return {
        text: assembled,
        shortened: true,
        omittedBlocks: cleanTailStart,
        omittedChars: Math.max(0, source.length - assembled.length),
      };
    }
  }

  // Neither first nor last block fit whole: shorten both safely if possible, otherwise omit explicitly.
  if (sepCost < budget) {
    const halfHead = Math.floor((budget - sepCost) * 0.55);
    const halfTail = budget - sepCost - halfHead;
    const headPiece = selectSingleBlock(source, firstBlock, halfHead, cost, 'head', nl, false);
    const tailPiece = selectSingleBlock(source, lastBlock, halfTail, cost, 'tail', nl, false);
    if (headPiece && tailPiece) {
      const combined = `${headPiece}${sep}${tailPiece}`;
      if (cost(combined) <= budget) {
        return {
          text: combined,
          shortened: true,
          omittedBlocks: Math.max(0, blocks.length - 2),
          omittedChars: Math.max(0, source.length - combined.length),
        };
      }
    }
    if (tailPiece && cost(`[… omitted …]${nl}${nl}${tailPiece}`) <= budget) {
      const combined = `[… omitted …]${nl}${nl}${tailPiece}`;
      return {
        text: combined,
        shortened: true,
        omittedBlocks: blocks.length - 1,
        omittedChars: Math.max(0, source.length - combined.length),
      };
    }
    if (headPiece && cost(`${headPiece}${nl}${nl}[… omitted …]`) <= budget) {
      const combined = `${headPiece}${nl}${nl}[… omitted …]`;
      return {
        text: combined,
        shortened: true,
        omittedBlocks: blocks.length - 1,
        omittedChars: Math.max(0, source.length - combined.length),
      };
    }
  }

  const marker = chooseMarker(describeOmittedBlocks(blocks), budget, cost);
  return {
    text: marker,
    shortened: true,
    omittedBlocks: blocks.length,
    omittedChars: Math.max(0, source.length - marker.length),
  };
}

/**
 * Selects a safe single-line title or checklist snippet within `budget` without
 * splitting mid-word, mid-grapheme, or mid-inline-Markdown.
 */
export function selectSingleLine(source: string, budget: number, cost: CostFn = utf16Cost): string {
  const flat = source.replace(/\s+/g, ' ').trim();
  if (!flat || budget <= 0) return '';
  if (cost(flat) <= budget) return flat;

  const ellipsis = '…';
  const ellipsisCost = cost(ellipsis);
  if (ellipsisCost >= budget) return '';

  const tokens = tokenizeProtected(flat);
  let bestEnd = 0;
  for (const tok of tokens) {
    if (tok.whitespace) continue;
    const candidate = flat.slice(0, tok.end).trimEnd();
    if (cost(candidate + ellipsis) <= budget) {
      bestEnd = tok.end;
    } else {
      break;
    }
  }
  if (bestEnd > 0) return flat.slice(0, bestEnd).trimEnd() + ellipsis;

  // Single oversized token (e.g., long path or identifier): clip by grapheme cluster so Unicode stays valid.
  let out = '';
  for (const g of graphemeSegmenter.segment(flat)) {
    const next = out + g.segment;
    if (cost(next + ellipsis) > budget) break;
    out = next;
  }
  return out ? out + ellipsis : '';
}
