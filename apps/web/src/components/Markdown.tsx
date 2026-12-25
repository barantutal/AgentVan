import { Fragment, type ReactNode, useState } from 'react';
import { MD_INLINE, parseBlocks } from '@agentvan/shared';
import { markdownFileLink, type FileReference } from '../markdownFileLink.ts';
import { HighlightTerms } from './Highlight.tsx';

/**
 * Renders a small subset of the Markdown found in agent replies and memory
 * entries: heading, list, quote, code block, table, rule; inline bold, italic,
 * code, link and [[entry]] links. Headings are shown as bold lines rather than
 * at a separate size. HTML is not interpreted; everything is rendered as text.
 * Search terms are highlighted in text fragments.
 */

export { parseBlocks };

const INLINE = MD_INLINE;

interface InlineOptions {
  terms: string[];
  wikiLink?: (name: string) => ReactNode;
  openFile?: (file: FileReference) => Promise<boolean>;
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
    if (part.startsWith('[')) {
      const close = part.indexOf('](');
      const label = part.slice(1, close);
      const href = part.slice(close + 2, -1);
      if (!/^https?:\/\//i.test(href)) {
        const file = options.openFile && markdownFileLink(href);
        if (!file || !options.openFile) return <Inline key={i} text={label} options={options} />;
        return (
          <FileLink key={`${i}:${href}`} file={file} open={options.openFile}>
            <Inline text={label} options={options} />
          </FileLink>
        );
      }
      return (
        <a
          key={i}
          href={href}
          target="_blank"
          rel="noreferrer"
          className="text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
        >
          <Inline text={label} options={options} />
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

export function Markdown({
  text,
  terms = [],
  wikiLink,
  openFile,
}: { text: string } & Partial<InlineOptions>) {
  const options: InlineOptions = { terms, wikiLink, openFile };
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
            return (
              <p key={i} className="whitespace-pre-wrap">
                <Inline text={block.text} options={options} />
              </p>
            );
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
              <blockquote key={i} className="whitespace-pre-wrap border-l-2 border-border pl-3 text-muted">
                <Inline text={block.text} options={options} />
              </blockquote>
            );
          case 'rule':
            return <hr key={i} className="my-1 border-border" />;
          case 'list':
            return (
              <div key={i} className="flex flex-col gap-1">
                {block.items.map((item, j) => (
                  <div key={j} className="flex gap-2" style={{ paddingLeft: `${item.depth * 1.25}rem` }}>
                    <span className="shrink-0 select-none text-faint tabular-nums">{item.marker ?? '•'}</span>
                    <span className="min-w-0 flex-1 whitespace-pre-wrap">
                      <Inline text={item.text} options={options} />
                    </span>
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
