export function ChatDiff({
  text,
  complete,
  highlightLine,
}: {
  text: string;
  complete?: boolean;
  /** Optional 1-based line number within `text` to highlight (e.g. a review finding anchor). */
  highlightLine?: number;
}) {
  // Keep large diffs bounded in the DOM even when the file has thousands of short lines.
  const lines = text.split('\n');
  if (complete && lines.length > 2000) return <pre className="p-2 font-mono text-xs">{text}</pre>;
  return <>
    <pre className="w-max min-w-full font-mono text-[11px] leading-5">{lines.slice(0, 2000).map((line, i) => {
      const highlighted = highlightLine !== undefined && i + 1 === highlightLine;
      const color = highlighted
        ? 'bg-accent/20 text-text ring-1 ring-inset ring-accent/60 font-medium'
        : line.startsWith('+') ? 'bg-done-soft text-done'
        : line.startsWith('-') ? 'bg-error-soft text-error'
        : line.startsWith('@@') ? 'bg-working-soft text-working'
        : 'text-muted';
      return <span key={i} data-highlighted={highlighted ? 'true' : undefined} className={'block px-3 ' + color}>{line || ' '}</span>;
    })}</pre>
    {lines.length > 2000 && <p className="p-3 text-attention">Showing the first 2,000 lines.</p>}
  </>;
}
