import { Fragment, type ReactNode, useState } from 'react';
import {
  formatDirectiveLocation,
  formatDirectivePath,
  MD_INLINE,
  parseAssistantDirectives,
  parseBlocks,
  type AssistantDirective,
  type MarkdownBlock,
} from '@agentvan/shared';
import { extractMarkdownLinkHref, localFileReference, markdownFileLink, type FileReference } from '../markdownFileLink.ts';
import { segmentTextWithReplyImages } from '../replyImages.ts';
import { HighlightTerms } from './Highlight.tsx';
import { ReplyImageGallery, type ItemReplyImages } from './ReplyImageCard.tsx';

/**
 * Renders a small subset of the Markdown found in agent replies and memory
 * entries: heading, list, quote, code block, table, rule, proposed plan; inline
 * bold, italic, code, link, [[entry]] links and coding-agent directives.
 * Headings are shown as bold lines rather than at a separate size. HTML is not
 * interpreted; everything is rendered as text. Search terms are highlighted in
 * text fragments.
 */

export { parseBlocks };

const INLINE = MD_INLINE;

interface InlineOptions {
  terms: string[];
  projectPath?: string | null;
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

function DirectiveFileRef({
  rawPath,
  label,
  line,
  endLine,
  options,
}: {
  rawPath: string;
  label?: string;
  line?: number;
  endLine?: number;
  options: InlineOptions;
}) {
  const displayPath = formatDirectivePath(rawPath, options.projectPath);
  const displayText = label || formatDirectiveLocation(displayPath, line, endLine);
  const file = options.openFile ? localFileReference(rawPath, line) : null;
  const chip = (
    <code className="rounded bg-raised px-1.5 py-px font-mono text-[12px]">
      <HighlightTerms text={displayText} terms={options.terms} />
    </code>
  );
  if (!file || !options.openFile) return chip;
  return (
    <FileLink file={file} open={options.openFile}>
      {chip}
    </FileLink>
  );
}

function DirectiveView({ directive, options }: { directive: AssistantDirective; options: InlineOptions }): ReactNode {
  switch (directive.kind) {
    case 'file-citation':
      return (
        <DirectiveFileRef
          rawPath={directive.path}
          label={directive.label}
          line={directive.line}
          endLine={directive.endLine}
          options={options}
        />
      );
    case 'code-comment': {
      const showPriority = Boolean(
        directive.priority && (!directive.title || !directive.title.toUpperCase().includes(directive.priority.toUpperCase())),
      );
      const heading = directive.title || directive.label || 'Code comment';
      return (
        <span className="my-1 block rounded-lg border border-border bg-panel px-3 py-2 text-[12.5px]">
          <span className="flex flex-wrap items-center gap-2">
            {showPriority && (
              <span className="rounded bg-attention-soft px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-attention">
                {directive.priority}
              </span>
            )}
            <strong className="font-semibold text-text">
              <Inline text={heading} options={options} />
            </strong>
            {directive.path && (
              <DirectiveFileRef
                rawPath={directive.path}
                line={directive.line}
                endLine={directive.endLine}
                options={options}
              />
            )}
          </span>
          {directive.body && (
            <span className="mt-1 block whitespace-pre-wrap text-text">
              <Inline text={directive.body} options={options} />
            </span>
          )}
        </span>
      );
    }
    case 'followup':
      return (
        <span
          title={directive.prompt && directive.prompt !== directive.label ? directive.prompt : undefined}
          className="inline-flex items-center rounded-md border border-border bg-raised px-2 py-0.5 text-[12px] font-medium text-text"
        >
          <HighlightTerms text={directive.label} terms={options.terms} />
        </span>
      );
    case 'terminal-citation': {
      const suffix =
        directive.exitCode !== undefined && directive.exitCode !== 0 ? ` · exit ${directive.exitCode}` : '';
      return (
        <code className="rounded bg-raised px-1.5 py-px font-mono text-[12px] text-muted">
          <HighlightTerms text={`${directive.label}${suffix}`} terms={options.terms} />
        </code>
      );
    }
    case 'web-citation':
      return (
        <a
          href={directive.url}
          target="_blank"
          rel="noreferrer"
          className="text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
        >
          <HighlightTerms text={directive.label} terms={options.terms} />
        </a>
      );
    case 'action':
      return (
        <span className="inline-flex flex-wrap items-center gap-1.5 rounded-md border border-border bg-raised px-2 py-0.5 text-[12px] text-text">
          <span className="font-medium">
            <HighlightTerms text={directive.label} terms={options.terms} />
          </span>
          {directive.detail && (
            <span className="text-muted">
              · <HighlightTerms text={directive.detail} terms={options.terms} />
            </span>
          )}
          {directive.path && <DirectiveFileRef rawPath={directive.path} options={options} />}
        </span>
      );
  }
}

function InlinePlain({ text, options }: { text: string; options: InlineOptions }): ReactNode {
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
      const href = extractMarkdownLinkHref(part.slice(close + 2, -1));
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

function Inline({ text, options }: { text: string; options: InlineOptions }): ReactNode {
  const directives = parseAssistantDirectives(text);
  if (!directives.length) return <InlinePlain text={text} options={options} />;

  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (let idx = 0; idx < directives.length; idx++) {
    const directive = directives[idx]!;
    if (directive.start > cursor) {
      nodes.push(
        <Fragment key={`t:${idx}`}>
          <InlinePlain text={text.slice(cursor, directive.start)} options={options} />
        </Fragment>,
      );
    }
    nodes.push(<DirectiveView key={`d:${idx}:${directive.start}`} directive={directive} options={options} />);
    cursor = directive.end;
  }
  if (cursor < text.length) {
    nodes.push(
      <Fragment key="t:tail">
        <InlinePlain text={text.slice(cursor)} options={options} />
      </Fragment>,
    );
  }
  return nodes;
}

function BlockInline({
  text,
  options,
  as = 'p',
  className,
}: {
  text: string;
  options: InlineOptions;
  as?: 'p' | 'span' | 'div' | 'blockquote';
  className?: string;
}) {
  const replyImages = options.replyImages;
  const segments = replyImages ? segmentTextWithReplyImages(text, replyImages.refs, replyImages.loading) : null;
  if (!segments) {
    if (as === 'span') return <span className={className}><Inline text={text} options={options} /></span>;
    if (as === 'div') return <div className={className}><Inline text={text} options={options} /></div>;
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
  if (as === 'span' || as === 'div') return <div className={className}>{inner}</div>;
  return inner;
}

function MarkdownBlocks({ blocks, options }: { blocks: MarkdownBlock[]; options: InlineOptions }) {
  return blocks.map((block, i) => {
    switch (block.kind) {
      case 'heading':
        return (
          <BlockInline
            key={i}
            as={options.replyImages ? 'div' : 'p'}
            text={block.text}
            options={options}
            className={`font-semibold text-text ${i > 0 ? 'mt-1.5' : ''}`}
          />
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
              <HighlightTerms text={block.text} terms={options.terms} />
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
                      <BlockInline as="span" text={cell} options={options} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map((cell, j) => (
                      <td key={j} className="border-b border-border/60 px-2 py-1 align-top">
                        <BlockInline as="span" text={cell} options={options} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'plan':
        return (
          <section
            key={i}
            aria-label="Proposed plan"
            className="flex flex-col gap-2 rounded-lg border border-border bg-panel/60 px-3.5 py-2.5"
          >
            <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">Proposed plan</p>
            <MarkdownBlocks blocks={block.blocks} options={options} />
          </section>
        );
    }
  });
}

export function Markdown({
  text,
  terms = [],
  projectPath,
  wikiLink,
  openFile,
  replyImages,
}: { text: string } & Partial<InlineOptions>) {
  const options: InlineOptions = { terms, projectPath, wikiLink, openFile, replyImages };
  const blocks = parseBlocks(text);

  return (
    <div className="flex flex-col gap-2 break-words">
      <MarkdownBlocks blocks={blocks} options={options} />
    </div>
  );
}
