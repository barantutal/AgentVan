import type { ContextCall, ContextReport, ContextSection, LoadItem, SessionDTO } from '@agentvan/shared';
import { type KeyboardEvent, type PointerEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.ts';
import { clockTime, formatCost, sessionTitle, shortModel } from '../format.ts';
import { useStore } from '../store.ts';

// Context inspector: shows what fills a session's context.
// Design: docs/08-context-inspector.md.

const num = (n: number) => n.toLocaleString('en-US');

/** Short number for axes and tiles: 12,400 → 12K, 1,250,000 → 1.3M */
function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toLocaleString('en-US', { maximumFractionDigits: 1 })}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}K`;
  return num(n);
}

/** Shows the estimated tokens if available, otherwise the character count. */
const amount = (item: { tokens: number | null; chars: number }) =>
  item.tokens !== null ? `≈ ${num(item.tokens)}` : `${num(item.chars)} ch`;

const COLD_REASON: Record<string, string> = {
  idle: 'after more than an hour idle',
  compaction: 'after compaction',
  other: 'cache invalidated',
};

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-lg border border-border bg-panel px-3.5 py-3">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-faint">{label}</div>
      <div className="mt-1 text-xl font-semibold tabular-nums leading-tight">{value}</div>
      {sub && <div className="mt-0.5 text-xs text-muted">{sub}</div>}
    </div>
  );
}

// --- growth chart ---

const CHART = { height: 196, left: 46, right: 58, top: 14, bottom: 24 };

/** Ends the axis on a round number: 1, 2 or 5 times ten to the k. */
function niceMax(value: number): number {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 5, 10]) if (step * power >= value) return step * power;
  return 10 * power;
}

function GrowthChart({ report }: { report: ContextReport }) {
  const calls = report.calls;
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [hover, setHover] = useState<number | null>(null);
  const [showTable, setShowTable] = useState(false);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => setWidth(Math.max(320, el.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const geometry = useMemo(() => {
    const plotW = width - CHART.left - CHART.right;
    const plotH = CHART.height - CHART.top - CHART.bottom;
    const max = niceMax(Math.max(...calls.map((c) => c.input), 1));
    const x = (i: number) => CHART.left + (calls.length <= 1 ? plotW / 2 : (i / (calls.length - 1)) * plotW);
    const y = (v: number) => CHART.top + plotH - (v / max) * plotH;
    const line = calls.map((c, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(c.input).toFixed(1)}`).join(' ');
    const base = CHART.top + plotH;
    const area = calls.length > 1 ? `${line} L${x(calls.length - 1).toFixed(1)},${base} L${x(0).toFixed(1)},${base} Z` : '';
    // The compaction line is placed at the first call after it.
    const compactions = report.compactions
      .map((c) => {
        const at = c.at ? Date.parse(c.at) : Number.NaN;
        const index = calls.findIndex((call) => call.at !== null && Date.parse(call.at) >= at);
        return index === -1 ? null : x(index);
      })
      .filter((v): v is number => v !== null);
    return { plotW, plotH, max, x, y, line, area, base, compactions };
  }, [calls, width, report.compactions]);

  if (calls.length === 0) return <p className="text-sm text-muted">No model calls in this session.</p>;

  const { max, x, y, line, area, base, compactions } = geometry;
  const last = calls.length - 1;
  const lastCall = calls[last] as ContextCall;
  const firstCall = calls[0] as ContextCall;
  const active = hover !== null ? (calls[hover] ?? null) : null;

  const onMove = (event: PointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = (event.clientX - rect.left - CHART.left) / Math.max(1, geometry.plotW);
    setHover(Math.min(last, Math.max(0, Math.round(ratio * last))));
  };
  const onKey = (event: KeyboardEvent<SVGSVGElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    setHover((h) => Math.min(last, Math.max(0, (h ?? last) + (event.key === 'ArrowRight' ? 1 : -1))));
  };

  const tooltipLeft = active && hover !== null ? Math.min(Math.max(x(hover) - 110, 4), width - 224) : 0;
  const cold = calls.filter((c) => c.cold).length;

  return (
    <div>
      <div ref={wrapRef} className="relative">
        <svg
          width={width}
          height={CHART.height}
          role="img"
          tabIndex={0}
          aria-label={`Context size: ${num(firstCall.input)} tokens on the first call, ${num(lastCall.input)} on the last. Cache rewritten from scratch on ${cold} ${cold === 1 ? 'call' : 'calls'}.`}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
          onKeyDown={onKey}
          onBlur={() => setHover(null)}
          className="block touch-none outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {/* grid: one shade lighter than the surface, thin and flat */}
          {[0, 0.5, 1].map((t) => (
            <g key={t}>
              <line x1={CHART.left} x2={width - CHART.right} y1={y(max * t)} y2={y(max * t)} stroke="var(--border)" strokeWidth={1} />
              <text x={CHART.left - 8} y={y(max * t) + 3.5} textAnchor="end" fontSize={10.5} fill="var(--faint)" className="tabular-nums">
                {compact(max * t)}
              </text>
            </g>
          ))}
          <text x={CHART.left} y={CHART.height - 6} fontSize={10.5} fill="var(--faint)">
            Call 1
          </text>
          <text x={width - CHART.right} y={CHART.height - 6} textAnchor="end" fontSize={10.5} fill="var(--faint)">
            Call {num(report.totalCalls)}
          </text>

          {compactions.map((cx, i) => (
            <g key={`c${i}`}>
              <line x1={cx} x2={cx} y1={CHART.top} y2={base} stroke="var(--faint)" strokeWidth={1} />
              <text x={cx + 4} y={CHART.top + 9} fontSize={10} fill="var(--muted)">
                compaction
              </text>
            </g>
          ))}

          {area && <path d={area} fill="var(--chart)" opacity={0.1} />}
          <path d={line} fill="none" stroke="var(--chart)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />

          {/* cold calls: status color with a surface ring; the legend below the chart explains them */}
          {calls.map((c, i) =>
            c.cold ? <circle key={`k${i}`} cx={x(i)} cy={y(c.input)} r={4} fill="var(--attention)" stroke="var(--panel)" strokeWidth={2} /> : null,
          )}

          {/* last value: end point and direct label */}
          <circle cx={x(last)} cy={y(lastCall.input)} r={4} fill="var(--chart)" stroke="var(--panel)" strokeWidth={2} />
          <text x={x(last) + 8} y={y(lastCall.input) + 4} fontSize={11.5} fontWeight={600} fill="var(--text)" className="tabular-nums">
            {compact(lastCall.input)}
          </text>

          {active && hover !== null && (
            <g pointerEvents="none">
              <line x1={x(hover)} x2={x(hover)} y1={CHART.top} y2={base} stroke="var(--muted)" strokeWidth={1} />
              <circle cx={x(hover)} cy={y(active.input)} r={4} fill="var(--chart)" stroke="var(--panel)" strokeWidth={2} />
            </g>
          )}
        </svg>

        {active && hover !== null && (
          <div
            className="pointer-events-none absolute top-1 w-[220px] rounded-md border border-border bg-raised px-2.5 py-2 text-xs shadow-lg"
            style={{ left: tooltipLeft }}
          >
            <div className="flex items-center gap-1.5">
              <span className="h-0.5 w-3 rounded bg-[var(--chart)]" />
              <span className="font-semibold tabular-nums text-text">{num(active.input)}</span>
              <span className="text-muted">input tokens</span>
            </div>
            <div className="mt-1 tabular-nums text-muted">
              cache read {num(active.cacheRead)} · written {num(active.cacheWrite)}
            </div>
            <div className="tabular-nums text-muted">output {num(active.output)} tokens</div>
            {active.cold && (
              <div className="mt-1 text-text">Cache rewritten from scratch: {COLD_REASON[active.coldReason ?? 'other']}.</div>
            )}
            <div className="mt-1 text-faint">
              {report.totalCalls === calls.length ? `Call ${num(hover + 1)}` : 'Sampled call'}
              {active.at ? ` · ${clockTime(active.at)}` : ''}
            </div>
          </div>
        )}
      </div>

      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
        {cold > 0 && (
          <span className="inline-flex items-center gap-1.5">
            <svg width={10} height={10} aria-hidden="true">
              <circle cx={5} cy={5} r={4} fill="var(--attention)" />
            </svg>
            cache rewritten from scratch ({num(cold)} {cold === 1 ? 'call' : 'calls'})
          </span>
        )}
        {report.totalCalls > calls.length && <span>{num(calls.length)} of {num(report.totalCalls)} calls plotted.</span>}
        <button type="button" onClick={() => setShowTable((v) => !v)} aria-expanded={showTable} className="text-accent hover:underline">
          {showTable ? 'Hide table' : 'Show as table'}
        </button>
      </div>

      {showTable && (
        <div className="mt-2 max-h-64 overflow-auto rounded-md border border-border">
          <table className="w-full text-left text-xs tabular-nums">
            <thead className="sticky top-0 bg-raised text-muted">
              <tr>
                <th className="px-2 py-1 font-medium">Call</th>
                <th className="px-2 py-1 font-medium">Time</th>
                <th className="px-2 py-1 text-right font-medium">Input</th>
                <th className="px-2 py-1 text-right font-medium">Cache read</th>
                <th className="px-2 py-1 text-right font-medium">Written</th>
                <th className="px-2 py-1 text-right font-medium">Output</th>
                <th className="px-2 py-1 font-medium">Note</th>
              </tr>
            </thead>
            <tbody>
              {calls.map((c, i) => (
                <tr key={i} className="border-t border-border">
                  <td className="px-2 py-1">{i + 1}</td>
                  <td className="px-2 py-1">{clockTime(c.at)}</td>
                  <td className="px-2 py-1 text-right">{num(c.input)}</td>
                  <td className="px-2 py-1 text-right">{num(c.cacheRead)}</td>
                  <td className="px-2 py-1 text-right">{num(c.cacheWrite)}</td>
                  <td className="px-2 py-1 text-right">{num(c.output)}</td>
                  <td className="px-2 py-1 text-muted">{c.cold ? `cache rewritten: ${COLD_REASON[c.coldReason ?? 'other']}` : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// --- composition list ---

function Bar({ share, dim }: { share: number; dim?: boolean }) {
  // Single color: size is read from length. Rounded end, flat base.
  return (
    <span className="block h-2 w-full" aria-hidden="true">
      <span
        className="block h-full rounded-r bg-[var(--chart)]"
        style={{ width: `${Math.max(share > 0 ? 0.6 : 0, share * 100)}%`, opacity: dim ? 0.55 : 1 }}
      />
    </span>
  );
}

function CompositionRow({ item, max, total }: { item: LoadItem; max: number; total: number }) {
  const [open, setOpen] = useState(false);
  const hasDetail = (item.detail?.length ?? 0) > 0;

  if (item.key === 'images') {
    return (
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)_9.5rem] items-center gap-3 py-1 text-[13px]">
        <span className="truncate pl-4">Images</span>
        <span className="text-xs text-faint">use tokens, can't be measured here</span>
        <span className="text-right tabular-nums text-muted">{num(item.chars)}</span>
      </div>
    );
  }

  const share = total > 0 ? item.chars / total : 0;
  return (
    <div>
      <button
        type="button"
        onClick={() => hasDetail && setOpen((v) => !v)}
        aria-expanded={hasDetail ? open : undefined}
        className={`grid w-full grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)_6.5rem_3rem] items-center gap-3 rounded py-1 text-left text-[13px] ${
          hasDetail ? 'hover:bg-raised' : 'cursor-default'
        }`}
        title={`${num(item.chars)} characters`}
      >
        <span className="flex min-w-0 items-center gap-1">
          <span className="w-3 shrink-0 text-[10px] text-faint">{hasDetail ? (open ? '▾' : '▸') : ''}</span>
          <span className="truncate">{item.label}</span>
        </span>
        <Bar share={max > 0 ? item.chars / max : 0} />
        <span className="text-right tabular-nums">{amount(item)}</span>
        <span className="text-right text-xs tabular-nums text-muted">{`${Math.round(share * 100)}%`}</span>
      </button>
      {open &&
        item.detail?.map((d) => (
          <div
            key={d.label}
            className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)_6.5rem_3rem] items-center gap-3 py-0.5 text-xs text-muted"
            title={`${num(d.chars)} characters`}
          >
            <span className="truncate pl-7 font-mono text-[11.5px]">{d.label}</span>
            <Bar share={max > 0 ? d.chars / max : 0} dim />
            <span className="text-right tabular-nums">{amount(d)}</span>
            <span />
          </div>
        ))}
    </div>
  );
}

function Composition({ title, lead, section }: { title: string; lead: string; section: ContextSection }) {
  const measurable = section.items.filter((i) => i.key !== 'images');
  const max = Math.max(...measurable.map((i) => i.chars), 1);
  const total = measurable.reduce((sum, i) => sum + i.chars, 0);
  return (
    <section className="rounded-lg border border-border bg-panel p-4">
      <div className="flex items-baseline gap-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        <span className="ml-auto text-xs tabular-nums text-muted">
          {section.tokens !== null ? `${num(section.tokens)} tokens` : `${num(section.chars)} characters`}
        </span>
      </div>
      <p className="mt-0.5 text-xs text-muted">{lead}</p>
      <div className="mt-2">
        {section.items.length === 0 && <p className="text-xs text-muted">No data.</p>}
        {section.items.map((item) => (
          <CompositionRow key={item.key} item={item} max={max} total={total} />
        ))}
      </div>
    </section>
  );
}

// --- screen ---

export function ContextInspector({ session }: { session: SessionDTO }) {
  const activate = useStore((s) => s.activate);
  const openConfig = useStore((s) => s.openConfig);
  const liveTerminal = useStore((s) => (session.terminalId ? s.terminals[session.terminalId] : undefined));
  const linkedChat = useStore((s) => Object.values(s.chats).find((c) => c.sessionId === session.id));
  const stashedChat = useStore((s) => (s.stash?.kind === 'chat' ? s.stash : undefined));
  const [report, setReport] = useState<ContextReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The report goes stale while the session runs; refetch when the context count changes.
  useEffect(() => {
    let cancelled = false;
    setError(null);
    api.context(session.id).then(
      (r) => {
        if (!cancelled) setReport(r);
      },
      (err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load the context breakdown.');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [session.id, session.contextTokens]);

  const estimated = report ? report.current.items.some((i) => i.tokens !== null) : false;
  const costUsd = report ? (report.totalCostUsd ?? linkedChat?.costUsd ?? null) : null;

  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-start gap-3 border-b border-border bg-panel px-4 py-2.5">
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-semibold">Context: {sessionTitle(session)}</h1>
          <p className="truncate text-xs text-muted">
            {[session.cwd, shortModel(report?.model ?? session.model), report ? `${num(report.totalCalls)} model ${report.totalCalls === 1 ? 'call' : 'calls'}` : '']
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
        {session.cwd && (
          <button
            type="button"
            onClick={() => openConfig(session.cwd as string)}
            title="Choose what this project should stop loading"
            className="shrink-0 rounded-md border border-border px-3 py-1.5 text-xs text-muted hover:bg-raised hover:text-text"
          >
            Project settings
          </button>
        )}
        {liveTerminal ? (
          <button
            type="button"
            onClick={() => activate({ kind: 'terminal', id: liveTerminal.id })}
            className="shrink-0 rounded-md border border-border px-3 py-1.5 text-xs text-muted hover:bg-raised hover:text-text"
          >
            Back to terminal
          </button>
        ) : (
          <button
            type="button"
            onClick={() => activate({ kind: 'session', id: session.id })}
            className="shrink-0 rounded-md border border-border px-3 py-1.5 text-xs text-muted hover:bg-raised hover:text-text"
          >
            {stashedChat ? 'View transcript' : 'Back to transcript'}
          </button>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-4xl flex-col gap-4 px-4 py-4">
          {error && <p className="text-sm text-error">{error}</p>}
          {!report && !error && <p className="text-sm text-muted">Reading transcript…</p>}

          {report && (
            <>
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <Tile
                  label="Current context"
                  value={report.current.tokens !== null ? num(report.current.tokens) : '—'}
                  sub={report.compacted ? 'tokens · since last compaction' : 'tokens'}
                />
                <Tile
                  label="Startup load"
                  value={report.startup.tokens !== null ? num(report.startup.tokens) : '—'}
                  sub="tokens · first model call"
                />
                <Tile
                  label="Cache rewrites"
                  value={`${num(report.cache.coldCalls)}×`}
                  sub={report.cache.coldCalls ? `${num(report.cache.coldTokens)} tokens rewritten` : 'every call read from cache'}
                />
                <Tile
                  label="Cost"
                  value={costUsd !== null ? formatCost(costUsd) : '—'}
                  sub="At API prices, Claude Code's estimate"
                />
              </div>

              {report.notes.length > 0 && (
                <section className="rounded-lg border border-border bg-panel p-4">
                  <h2 className="text-sm font-semibold">Observations</h2>
                  <ul className="mt-1.5 flex list-disc flex-col gap-1 pl-4 text-[13px] leading-snug marker:text-faint">
                    {report.notes.map((note) => (
                      <li key={note}>{note}</li>
                    ))}
                  </ul>
                </section>
              )}

              <section className="rounded-lg border border-border bg-panel p-4">
                <h2 className="text-sm font-semibold">Context growth</h2>
                <p className="mb-2 mt-0.5 text-xs text-muted">Total input sent on each model call (tokens).</p>
                <GrowthChart report={report} />
              </section>

              <Composition
                title="What's in context now"
                lead={
                  report.compacted
                    ? 'What has built up since the last compaction, plus the fixed load sent on every call.'
                    : 'What has built up since the session started, plus the fixed load sent on every call.'
                }
                section={report.current}
              />
              <Composition
                title="Startup load"
                lead="Loaded before you type a single word. Resent on every model call."
                section={report.startup}
              />

              {report.largest.length > 0 && (
                <section className="rounded-lg border border-border bg-panel p-4">
                  <h2 className="text-sm font-semibold">Largest single items</h2>
                  <p className="mt-0.5 text-xs text-muted">The items taking up the most space in the current context.</p>
                  <table className="mt-2 w-full text-left text-[13px]">
                    <tbody>
                      {report.largest.map((item, i) => (
                        <tr key={`${item.label}-${i}`} className="border-t border-border first:border-t-0">
                          <td className="max-w-0 truncate py-1 pr-3" title={item.label}>
                            {item.label}
                          </td>
                          <td className="w-16 py-1 pr-3 text-xs text-faint">{clockTime(item.at)}</td>
                          <td className="w-28 py-1 text-right tabular-nums">{amount(item)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              )}

              {report.usage.length > 0 && (
                <section className="rounded-lg border border-border bg-panel p-4">
                  <h2 className="text-sm font-semibold">Usage by model</h2>
                  <p className="mt-0.5 text-xs text-muted">Whole session, including subagent calls.</p>
                  <table className="mt-2 w-full text-left text-xs tabular-nums">
                    <thead className="text-muted">
                      <tr>
                        <th className="py-1 font-medium">Model</th>
                        <th className="py-1 text-right font-medium">Cache read</th>
                        <th className="py-1 text-right font-medium">Cache write</th>
                        <th className="py-1 text-right font-medium">Uncached input</th>
                        <th className="py-1 text-right font-medium">Output</th>
                        <th className="py-1 text-right font-medium">Cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.usage.map((u) => (
                        <tr key={u.model} className="border-t border-border">
                          <td className="py-1">{shortModel(u.model)}</td>
                          <td className="py-1 text-right">{num(u.cacheRead)}</td>
                          <td className="py-1 text-right">{num(u.cacheWrite)}</td>
                          <td className="py-1 text-right">{num(u.input)}</td>
                          <td className="py-1 text-right">{num(u.output)}</td>
                          <td className="py-1 text-right">{u.costUsd !== null ? formatCost(u.costUsd) : '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              )}

              <p className="text-xs leading-snug text-faint">
                Character counts are exact.{' '}
                {estimated
                  ? 'Token counts are estimates: each section\'s characters are scaled to the actual input tokens of the matching model call.'
                  : 'No reliable character-to-token ratio could be derived for this session; showing characters only.'}{' '}
                Thinking blocks are encrypted in the transcript, so their sizes are approximate.
              </p>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
