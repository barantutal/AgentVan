import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { PHONE_PAGE_SIZE, type PhoneMessage, type PhoneSession } from '@agentvan/shared';
import { api } from './api.ts';

type History = { rows: PhoneMessage[]; more: boolean };

export function Conversation({ session, expanded }: { session: PhoneSession; expanded: boolean }) {
  const [history, setHistory] = useState<History>();
  const [show, setShow] = useState(expanded);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const pane = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const previous = useRef<{ first?: number; height: number } | undefined>(undefined);
  const url = '/api/messages/' + encodeURIComponent(session.id);

  useEffect(() => {
    if (!show) return;
    let active = true;
    api<PhoneMessage[]>(url).then(
      (page) => {
        if (!active) return;
        setError(false);
        setHistory((old) => {
          // Replace the overlapping tail. If the transcript was rebuilt or a whole page
          // passed while away, restart from the latest page so there is never a gap.
          const overlap = old?.rows.findIndex((row) => row.id === page[0]?.id) ?? -1;
          if (!old || overlap < 0) return { rows: page, more: page.length === PHONE_PAGE_SIZE };
          return { rows: [...old.rows.slice(0, overlap), ...page], more: old.more };
        });
      },
      () => {
        if (active) setError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [url, session.messageVersion, session.status, show, retry]);

  async function older() {
    const before = history?.rows[0]?.id;
    if (!before || !history?.more || loading) return;
    setLoading(true);
    try {
      const page = await api<PhoneMessage[]>(url + '?before=' + before);
      setHistory((old) =>
        old?.rows[0]?.id === before ? { rows: [...page, ...old.rows], more: page.length === PHONE_PAGE_SIZE } : old,
      );
      setError(false);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }

  useLayoutEffect(() => {
    const el = pane.current;
    if (!el || !show) return;
    const first = history?.rows[0]?.id;
    const prev = previous.current;
    if (prev?.first && first && first < prev.first) el.scrollTop += el.scrollHeight - prev.height;
    else if (pinned.current || !prev) el.scrollTop = el.scrollHeight;
    previous.current = { first, height: el.scrollHeight };
  }, [history, show]);

  return (
    <details open={show} onToggle={(e) => setShow(e.currentTarget.open)}>
      <summary>Conversation</summary>
      {error && <button onClick={() => setRetry((n) => n + 1)}>Messages unavailable · Retry</button>}
      {!history ? (
        !error && <p className="loading" role="status">Loading…</p>
      ) : !history.rows.length ? (
        <p className="no-messages">No messages indexed yet.</p>
      ) : (
        <div
          className="conversation"
          ref={pane}
          tabIndex={0}
          role="region"
          aria-label="Conversation"
          onScroll={(e) => {
            const el = e.currentTarget;
            pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            if (el.scrollTop < 36 && !pinned.current && !error) void older();
          }}
        >
          {history.more && (
            <button aria-busy={loading} disabled={loading} onClick={older}>
              {loading ? 'Loading…' : 'Load earlier messages'}
            </button>
          )}
          {history.rows.map((m) => (
            <article className={m.kind} key={m.id}>
              <small>{m.kind === 'user' ? 'You' : 'Agent'}</small>
              <div>{m.text}</div>
              {m.truncated && <p>Message shortened. Read the full text on desktop.</p>}
            </article>
          ))}
        </div>
      )}
    </details>
  );
}
