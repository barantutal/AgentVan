import { matchRanges } from '@agentvan/shared';
import { Fragment } from 'react';

const MARK = 'rounded-[2px] bg-attention/30 text-inherit';

/** Renders text with the given ranges highlighted. */
export function Highlight({ text, ranges }: { text: string; ranges: Array<[number, number]> }) {
  if (ranges.length === 0) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  ranges.forEach(([start, end], i) => {
    if (start > cursor) parts.push(<Fragment key={`t${i}`}>{text.slice(cursor, start)}</Fragment>);
    parts.push(
      <mark key={`m${i}`} data-find-match="" className={MARK}>
        {text.slice(start, end)}
      </mark>,
    );
    cursor = end;
  });
  if (cursor < text.length) parts.push(<Fragment key="tail">{text.slice(cursor)}</Fragment>);
  return <>{parts}</>;
}

/** Finds and highlights search terms in the text. With no terms, renders the text as is. */
export function HighlightTerms({ text, terms }: { text: string; terms: string[] }) {
  if (terms.length === 0) return <>{text}</>;
  return <Highlight text={text} ranges={matchRanges(text, terms)} />;
}
