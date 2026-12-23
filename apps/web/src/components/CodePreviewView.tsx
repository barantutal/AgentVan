import { searchTerms, type CodeFilePreviewResponse } from '@agentvan/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.ts';
import { newChatPane, useStore } from '../store.ts';
import { HighlightTerms } from './Highlight.tsx';
import { Icon } from './Icon.tsx';

interface Props {
  projectPath: string;
  relPath: string;
  line?: number;
  query?: string;
}

export function CodePreviewView({ projectPath, relPath, line, query }: Props) {
  const closeCodePreview = useStore((s) => s.closeCodePreview);
  const activate = useStore((s) => s.activate);
  const openLauncher = useStore((s) => s.openLauncher);
  const [data, setData] = useState<CodeFilePreviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [openingEditor, setOpeningEditor] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const targetRef = useRef<HTMLDivElement>(null);

  const terms = useMemo(() => (query ? searchTerms(query).filter((t) => t.length >= 2) : []), [query]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setEditorError(null);
    api
      .codeFile({ project: projectPath, path: relPath, line: line ?? 1, context: 140 }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setData(res);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Could not load file preview.');
        setLoading(false);
      });
    return () => controller.abort();
  }, [projectPath, relPath, line]);

  useEffect(() => {
    if (!data || !line) return;
    targetRef.current?.scrollIntoView({ block: 'center' });
  }, [data, line]);

  const reference = line ? `${relPath}:${line}` : relPath;

  const copyReference = async () => {
    try {
      if (window.agentvanDesktop?.copy) await window.agentvanDesktop.copy(reference);
      else await navigator.clipboard.writeText(reference);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable.
    }
  };

  const askInChat = () => {
    const prompt = line ? `@${relPath} (line ${line}) ` : `@${relPath} `;
    activate(newChatPane(projectPath, prompt));
  };

  const openInEditor = async () => {
    const opener = window.agentvanDesktop?.openFile;
    if (!opener || openingEditor) return;
    setOpeningEditor(true);
    setEditorError(null);
    try {
      const result = await opener(projectPath, relPath, line);
      if (!result.ok) setEditorError(result.error ?? 'Could not open file in editor.');
    } catch (err) {
      setEditorError(err instanceof Error ? err.message : 'Could not open file in editor.');
    } finally {
      setOpeningEditor(false);
    }
  };

  return (
    <section className="flex min-h-0 flex-1 flex-col bg-panel">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
        <button
          type="button"
          onClick={closeCodePreview}
          className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-accent hover:bg-hover"
        >
          <Icon name="chevron" size={14} className="rotate-180" />
          Back
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-xs">
            <Icon name="code" size={14} className="text-muted" />
            <span className="shrink-0 font-medium text-muted">{data?.projectName ?? projectPath.split('/').pop()}</span>
            <span className="text-faint">/</span>
            <span className="truncate font-mono font-semibold text-text" title={relPath}>
              {relPath}
            </span>
            {line != null && (
              <span className="shrink-0 rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] text-accent">:{line}</span>
            )}
          </div>
          <p className="truncate font-mono text-[11px] text-faint" title={projectPath}>
            {projectPath}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => void copyReference()}
            className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs text-muted hover:bg-raised hover:text-text"
          >
            <Icon name={copied ? 'check' : 'copy'} size={13} />
            {copied ? 'Copied' : 'Copy path'}
          </button>
          {window.agentvanDesktop?.openFile && (
            <button
              type="button"
              disabled={openingEditor}
              onClick={() => void openInEditor()}
              className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs text-muted hover:bg-raised hover:text-text disabled:opacity-50"
            >
              <Icon name="external" size={13} />
              Open in editor
            </button>
          )}
          <button
            type="button"
            onClick={() => openLauncher({ cwd: projectPath, prompt: line ? `Inspect ${relPath}:${line}` : `Inspect ${relPath}` })}
            className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs text-muted hover:bg-raised hover:text-text"
          >
            <Icon name="terminal" size={13} />
            Terminal
          </button>
          <button
            type="button"
            onClick={askInChat}
            className="flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90"
          >
            <Icon name="chat" size={13} />
            Ask in new chat
          </button>
        </div>
      </header>

      {editorError && (
        <p role="alert" className="border-b border-border bg-error-soft px-4 py-2 text-xs text-error">
          {editorError}
        </p>
      )}
      {data?.notice && (
        <p className="border-b border-border bg-raised px-4 py-2 text-xs text-muted">{data.notice}</p>
      )}
      {data?.truncated && !data.notice && (
        <p className="border-b border-border bg-raised px-4 py-1.5 text-[11.5px] text-muted">
          Showing lines {data.startLine}–{data.startLine + data.lines.length - 1} of {data.totalLines.toLocaleString('en-US')} (read-only preview)
        </p>
      )}

      <div className="min-h-0 flex-1 overflow-auto bg-bg font-mono text-[12.5px] leading-[1.6]">
        {loading && <p className="p-5 font-sans text-xs text-muted">Loading file preview…</p>}
        {error && (
          <p role="alert" className="p-5 font-sans text-xs text-error">
            {error}
          </p>
        )}
        {!loading && !error && data && data.lines.length > 0 && (
          <div className="min-w-max py-3">
            {data.lines.map((text, idx) => {
              const lineNo = data.startLine + idx;
              const isTarget = line === lineNo;
              return (
                <div
                  key={lineNo}
                  ref={isTarget ? targetRef : undefined}
                  className={`flex px-4 ${isTarget ? 'bg-attention/15' : 'hover:bg-raised/60'}`}
                >
                  <span
                    className={`mr-4 w-12 shrink-0 select-none text-right tabular-nums ${
                      isTarget ? 'font-semibold text-attention' : 'text-faint'
                    }`}
                  >
                    {lineNo}
                  </span>
                  <span className="whitespace-pre text-text">
                    {terms.length ? <HighlightTerms text={text} terms={terms} /> : text || ' '}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
