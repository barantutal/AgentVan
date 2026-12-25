import { Fragment, type ReactNode, useState } from 'react';
import { markdownFileLink, type FileReference } from '../markdownFileLink.ts';
import { segmentTextWithReplyImages } from '../replyImages.ts';
import { HighlightTerms } from './Highlight.tsx';
import { ReplyImageGallery, type ItemReplyImages } from './ReplyImageCard.tsx';

/**
 * Renders a small subset of the Markdown found in agent replies and memory
 * entries: heading, list, quote, code block, table, rule; inline bold, italic,
 * code, link and [[entry]] links. Headings are shown as bold lines rather than
 * at a separate size. HTML is not interpreted; everything is rendered as text.
 * Search terms are highlighted in text fragments.
 */

type Block =
  | { kind: 'heading'; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'quote'; text: string }
  | { kind: 'rule' }
  | { kind: 'list'; items: Array<{ depth: number; marker: string | null; text: string }> }
  | { kind: 'table'; head: string[]; rows: string[][] };

const FENCE = /^\s*(```|~~~)\s*([\w+-]*)/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());

const startsBlock = (line: string, next: string | undefined) =>
  FENCE.test(line) ||
  HEADING.test(line) ||
  RULE.test(line) ||
  LIST_ITEM.test(line) ||
  QUOTE.test(line) ||
  (line.includes('|') && next !== undefined && TABLE_SEP.test(next));

export function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === '') {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(fence[1]!)) body.push(lines[i++]!);
      i++; // closing fence
      blocks.push({ kind: 'code', lang: fence[2] ?? '', text: body.join('\n') });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ kind: 'heading', text: heading[1]! });
      i++;
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ kind: 'rule' });
      i++;
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!)) {
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim() !== '') rows.push(cells(lines[i++]!));
      blocks.push({ kind: 'table', head, rows });
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) body.push(QUOTE.exec(lines[i++]!)![1]!);
      blocks.push({ kind: 'quote', text: body.join('\n') });
      continue;
    }

    if (LIST_ITEM.test(line)) {
      const items: Array<{ depth: number; marker: string | null; text: string }> = [];
      const base = LIST_ITEM.exec(line)![1]!.length;
      while (i < lines.length) {
        const current = lines[i]!;
        const item = LIST_ITEM.exec(current);
        if (item) {
          const marker = /\d/.test(item[2]!) ? item[2]! : null;
          items.push({ depth: Math.max(0, Math.floor((item[1]!.length - base) / 2)), marker, text: item[3]! });
          i++;
          continue;
        }
        // An indented continuation line is appended to the previous item.
        if (current.trim() !== '' && /^\s{2,}/.test(current) && items.length > 0) {
          items[items.length - 1]!.text += `\n${current.trim()}`;
          i++;
          continue;
        }
        // A single blank line between items doesn't break the list.
        if (current.trim() === '' && i + 1 < lines.length && LIST_ITEM.test(lines[i + 1]!)) {
          i++;
          continue;
        }
        break;
      }
      blocks.push({ kind: 'list', items });
      continue;
    }

    const body = [line];
    i++;
    while (i < lines.length && lines[i]!.trim() !== '' && !startsBlock(lines[i]!, lines[i + 1])) body.push(lines[i++]!);
    blocks.push({ kind: 'paragraph', text: body.join('\n') });
  }

  return blocks;
}

const INLINE =
  /(`[^`\n]+`|\*\*[^*\n]+?\*\*|__[^_\n]+?__|\*[^*\s][^*\n]*?\*|\[\[[^\]\n]+\]\]|!?\[[^\]\n]*\]\((?:[^()\s]|\([^()\s]*\))+\))/g;

interface InlineOptions {
  terms: string[];
  wikiLink?: (name: string) => ReactNode;
  openFile?: (file: FileReference) => Promise<boolean>;
  replyImages?: ItemReplyImages;
}

function FileLink({ file, children, open }: {
  file: FileReference;
  children: ReactNode;
  open: (file: FileReference) => Promise<boolean>;
}) {
  const [unavailable, setUnavailable] = useState(false);
  const reference = file.line ? `${file.path}:${file.line}` : file.path;
  return (
    <>
      <button
        type="button"
        title={reference}
        onClick={async () => setUnavailable(!(await open(file)))}
        className="cursor-pointer text-left text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
      >
        {children}
      </button>
      {unavailable && <span role="status" className="text-muted"> (Preview unavailable: <code>{reference}</code>)</span>}
    </>
  );
}

function Inline({ text, options }: { text: string; options: InlineOptions }): ReactNode {
  const parts = text.split(INLINE);
  return parts.map((part, i) => {
    if (i % 2 === 0) return part ? <HighlightTerms key={i} text={part} terms={options.terms} /> : null;
    if (part.startsWith('`')) {
      return (
        <code key={i} className="rounded bg-raised px-1 py-px font-mono text-[12px]">
          <HighlightTerms text={part.slice(1, -1)} terms={options.terms} />
        </code>
      );
    }
    if (part.startsWith('**') || part.startsWith('__')) {
      return (
        <strong key={i} className="font-semibold">
          <Inline text={part.slice(2, -2)} options={options} />
        </strong>
      );
    }
    if (part.startsWith('[[')) {
      const name = part.slice(2, -2).trim();
      return <Fragment key={i}>{options.wikiLink ? options.wikiLink(name) : name}</Fragment>;
    }
    if (part.startsWith('[') || part.startsWith('![')) {
      const isImage = part.startsWith('![');
      const close = part.indexOf('](');
      const label = part.slice(isImage ? 2 : 1, close);
      const href = part.slice(close + 2, -1);
      if (!isImage && !label) return <Fragment key={i}>{part}</Fragment>;
      if (!/^https?:\/\//i.test(href)) {
        const file = options.openFile && markdownFileLink(href);
        if (!file || !options.openFile) return label ? <Inline key={i} text={label} options={options} /> : null;
        return (
          <FileLink key={`${i}:${href}`} file={file} open={options.openFile}>
            <Inline text={label || file.path} options={options} />
          </FileLink>
        );
      }
      // Never auto-fetch remote HTTP(S) images; keep them as ordinary external links.
      return (
        <a
          key={i}
          href={href}
          target="_blank"
          rel="noreferrer"
          className="text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
        >
          <Inline text={label || href} options={options} />
        </a>
      );
    }
    return (
      <em key={i}>
        <Inline text={part.slice(1, -1)} options={options} />
      </em>
    );
  });
}

function BlockInline({
  text,
  options,
  as = 'p',
  className,
}: {
  text: string;
  options: InlineOptions;
  as?: 'p' | 'span' | 'blockquote';
  className?: string;
}) {
  const replyImages = options.replyImages;
  const segments = replyImages ? segmentTextWithReplyImages(text, replyImages.refs, replyImages.loading) : null;
  if (!segments) {
    if (as === 'span') return <span className={className}><Inline text={text} options={options} /></span>;
    if (as === 'blockquote') return <blockquote className={className}><Inline text={text} options={options} /></blockquote>;
    return <p className={className}><Inline text={text} options={options} /></p>;
  }

  const allMessageRefs = replyImages!.refs ? [...replyImages!.refs] : [];
  const inner = (
    <div className="flex flex-col gap-2">
      {segments.map((seg, idx) =>
        seg.kind === 'text' ? (
          <p key={idx} className="whitespace-pre-wrap">
            <Inline text={seg.text} options={options} />
          </p>
        ) : (
          <ReplyImageGallery
            key={idx}
            images={seg.images}
            itemId={replyImages!.itemId}
            allMessageRefs={allMessageRefs}
            terms={options.terms}
            adapter={replyImages!.adapter}
          />
        ),
      )}
    </div>
  );

  if (as === 'blockquote') return <blockquote className={className}>{inner}</blockquote>;
  if (as === 'span') return <div className={className}>{inner}</div>;
  return inner;
}

export function Markdown({
  text,
  terms = [],
  wikiLink,
  openFile,
  replyImages,
}: { text: string } & Partial<InlineOptions>) {
  const options: InlineOptions = { terms, wikiLink, openFile, replyImages };
  const blocks = parseBlocks(text);

  return (
    <div className="flex flex-col gap-2 break-words">
      {blocks.map((block, i) => {
        switch (block.kind) {
          case 'heading':
            return (
              <p key={i} className={`font-semibold text-text ${i > 0 ? 'mt-1.5' : ''}`}>
                <Inline text={block.text} options={options} />
              </p>
            );
          case 'paragraph':
            return <BlockInline key={i} text={block.text} options={options} className="whitespace-pre-wrap" />;
          case 'code':
            return (
              <pre
                key={i}
                className="overflow-x-auto rounded-md border border-border bg-raised px-3 py-2 font-mono text-[12px] leading-relaxed"
              >
                <code>
                  <HighlightTerms text={block.text} terms={terms} />
                </code>
              </pre>
            );
          case 'quote':
            return (
              <BlockInline
                key={i}
                as="blockquote"
                text={block.text}
                options={options}
                className="whitespace-pre-wrap border-l-2 border-border pl-3 text-muted"
              />
            );
          case 'rule':
            return <hr key={i} className="my-1 border-border" />;
          case 'list':
            return (
              <div key={i} className="flex flex-col gap-1">
                {block.items.map((item, j) => (
                  <div key={j} className="flex gap-2" style={{ paddingLeft: `${item.depth * 1.25}rem` }}>
                    <span className="shrink-0 select-none text-faint tabular-nums">{item.marker ?? '•'}</span>
                    <BlockInline
                      as="span"
                      text={item.text}
                      options={options}
                      className="min-w-0 flex-1 whitespace-pre-wrap"
                    />
                  </div>
                ))}
              </div>
            );
          case 'table':
            return (
              <div key={i} className="overflow-x-auto">
                <table className="w-full border-collapse text-[12.5px]">
                  <thead>
                    <tr>
                      {block.head.map((cell, j) => (
                        <th key={j} className="border-b border-border px-2 py-1 text-left font-semibold">
                          <Inline text={cell} options={options} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, r) => (
                      <tr key={r}>
                        {row.map((cell, j) => (
                          <td key={j} className="border-b border-border/60 px-2 py-1 align-top">
                            <Inline text={cell} options={options} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
        }
      })}
    </div>
  );
}
