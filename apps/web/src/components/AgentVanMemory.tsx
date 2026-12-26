import { REVIEW, ReviewButton, ReviewPanel } from './MemoryReview.tsx';
import {
  type AgentVanMemoryDTO,
  fold,
  memorySlug,
  MEMORY_TYPES,
  type MemoryAction,
  type MemoryFields,
  type MemoryType,
} from '@agentvan/shared';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { api } from '../api.ts';
import { relativeTime } from '../format.ts';
import { useStore } from '../store.ts';
import { Markdown } from './Markdown.tsx';
import { HighlightTerms } from './Highlight.tsx';
import { TYPE_LABEL, TypeBadge } from './MemoryPanel.tsx';
import { SectionTitle } from './Sidebar.tsx';

// AgentVan's own memory store: the approval queue and approved records.
// Design: docs/02-memory-format.md and docs/05-memory-store.md.

/** ID prefix for AgentVan records in the main-area memory view */
export const AGENTVAN_PREFIX = 'agentvan:';
export const NEW_MEMORY = `${AGENTVAN_PREFIX}new`;

const scopeLabel = (scope: string) => (scope === 'global' ? 'Global' : scope);
const PROPOSER: Record<string, string> = { extractor: 'extracted from a session summary', agent: 'proposed by an agent', user: 'added manually' };
const SOURCE: Record<string, string> = { extracted: 'extracted from summary', agent: 'agent proposal', manual: 'manual', imported: 'imported' };
const STATUS: Record<string, string> = { inbox: 'Awaiting approval', active: 'Active', archive: 'Archived', rejected: 'Rejected', invalid: 'Invalid file' };

const button = 'shrink-0 rounded-md border border-border px-2.5 py-1 text-xs text-muted hover:bg-raised hover:text-text disabled:opacity-50';
const primary = 'shrink-0 rounded-md bg-accent px-3 py-1 text-xs font-semibold text-accent-text hover:opacity-90 disabled:opacity-50';
const field = 'w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-[13px] text-text placeholder:text-faint';
const TYPE_HINT: Record<MemoryType, string> = {
  feedback: 'Rules & coding preferences to follow across sessions.',
  project: 'Project-specific context, architecture decisions, or constraints.',
  user: 'Facts about your role, workflow, or environment.',
  reference: 'Pointers to external docs, boards, or tools.',
};

const label = 'mb-1 block text-xs font-medium text-muted';

function matches(memory: AgentVanMemoryDTO, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const haystack = fold(`${memory.name} ${memory.description} ${memory.body}`);
  return terms.every((t) => haystack.includes(t));
}

function Row({ memory, hint }: { memory: AgentVanMemoryDTO; hint?: string }) {
  const active = useStore((s) => s.active);
  const activate = useStore((s) => s.activate);
  const id = `${AGENTVAN_PREFIX}${memory.id}`;
  const selected = active?.kind === 'memory' && active.id === id;
  return (
    <button
      type="button"
      onClick={() => activate({ kind: 'memory', id })}
      aria-current={selected ? 'true' : undefined}
      className={`mb-1 block w-full rounded-xl border px-3 py-2.5 text-left transition-colors ${
        selected ? 'border-accent/50 bg-raised' : 'border-border hover:bg-raised'
      }`}
    >
      <span className="block truncate text-[13px] font-medium text-text">{memory.name}</span>
      <span className="flex items-center gap-1.5 text-[11.5px] text-muted">
        <TypeBadge type={memory.type} />
        <span className="text-faint">·</span>
        <span className="truncate">{[scopeLabel(memory.scope), hint].filter(Boolean).join(' · ')}</span>
      </span>
      {memory.description && <span className="mt-0.5 line-clamp-2 text-[11.5px] text-muted">{memory.description}</span>}
    </button>
  );
}

/**
 * "Approve all" / "Reject all" for the given proposals. Each asks for an inline confirmation;
 * the daemon applies them as one commit and reports the ones it could not process.
 */
function BulkActions({ records, className = '' }: { records: AgentVanMemoryDTO[]; className?: string }) {
  const [confirm, setConfirm] = useState<'approve' | 'reject' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  records = records.filter(r => !r.proposal?.quarantine);
  const count = records.length;
  if (!count) return null;

  const run = async (action: 'approve' | 'reject') => {
    setBusy(true);
    setError(null);
    const ids = records.map((m) => m.id);
    try {
      const result = await api.memoryBulk({ ids, action });
      await useStore.getState().loadAgentVan();
      // Leave a detail view whose record has just moved.
      const { active, activate } = useStore.getState();
      if (active?.kind === 'memory' && ids.some((id) => active.id === `${AGENTVAN_PREFIX}${id}`)) {
        activate({ kind: 'memory', id: '' });
      }
      if (result.failed.length) {
        setError(`${result.failed.length} of ${ids.length} could not be processed: ${result.failed[0]?.error ?? ''}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed.');
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };

  if (count === 0) return null;
  return (
    <div className={className}>
      {confirm ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="mr-auto text-text">
            {confirm === 'approve' ? 'Approve' : 'Reject'} {count} {count === 1 ? 'proposal' : 'proposals'}?
          </span>
          <button type="button" disabled={busy} onClick={() => setConfirm(null)} className={button}>
            Cancel
          </button>
          <button type="button" disabled={busy} onClick={() => void run(confirm)} className={primary}>
            {busy ? 'Working…' : confirm === 'approve' ? 'Approve all' : 'Reject all'}
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-1.5">
          <button type="button" onClick={() => setConfirm('reject')} className={button}>
            Reject all ({count})
          </button>
          <button type="button" onClick={() => setConfirm('approve')} className={button}>
            Approve all ({count})
          </button>
        </div>
      )}
      {error && <p className="mt-1 text-xs text-error">{error}</p>}
    </div>
  );
}

/** Number of proposals awaiting approval; shown on the sidebar tab. */
export function usePendingCount(): number {
  return useStore((s) => s.agentvan?.memories.filter((m) => m.status === 'inbox').length ?? 0);
}

/** AgentVan sections in the sidebar: queue, due for review, approved records. */
export function AgentVanMemorySections({ terms }: { terms: string[] }) {
  const agentvan = useStore((s) => s.agentvan);
  const [showOld, setShowOld] = useState(false);

  const groups = useMemo(() => {
    const all = (agentvan?.memories ?? []).filter((m) => matches(m, terms));
    const by = (status: string) =>
      all.filter((m) => m.status === status).sort((a, b) => (b.modifiedAt ?? '').localeCompare(a.modifiedAt ?? ''));
    const activeRecords = by('active');
    return {
      inbox: by('inbox'),
      review: activeRecords.filter((m) => m.reviewDue),
      active: activeRecords,
      old: [...by('archive'), ...by('rejected')],
      invalid: by('invalid'),
    };
  }, [agentvan, terms]);

  if (!agentvan) return null;

  return (
    <>
      <div className="flex items-center px-2 pb-1.5 pt-4">
        <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-faint">Awaiting approval</span>
        {groups.inbox.length > 0 && (
          <span className="ml-2 rounded-full bg-lime px-1.5 text-[10.5px] font-bold tabular-nums text-ink">
            {groups.inbox.length}
          </span>
        )}
      </div>
      <div className="px-1 pb-2"><ReviewButton records={groups.inbox} /></div>
      {groups.inbox.length === 0 && (
        <p className="px-3 py-1 text-xs text-muted">
          {terms.length ? 'No matching proposals.' : 'No pending proposals.'}
        </p>
      )}
      {groups.inbox.length > 1 && <BulkActions records={groups.inbox} className="px-1 pb-2" />}
      {groups.inbox.map((m) => (
        <Row
          key={m.id}
          memory={m}
          hint={`${m.proposal?.quarantine ? 'Quarantine · ' : ''}${m.proposal?.action === 'update' ? 'update' : m.proposal?.action === 'archive' ? 'archive proposal' : 'new'} · ${relativeTime(m.proposal?.proposedAt ?? m.modifiedAt)}`}
        />
      ))}

      {groups.review.length > 0 && (
        <>
          <SectionTitle count={groups.review.length}>Due for review</SectionTitle>
          {groups.review.map((m) => (
            <Row key={`r-${m.id}`} memory={m} hint="overdue" />
          ))}
        </>
      )}

      <SectionTitle count={groups.active.length}>AgentVan memory</SectionTitle>
      {groups.active.length === 0 && (
        <p className="px-3 py-1 text-xs text-muted">{terms.length ? 'No matching records.' : 'No approved records yet.'}</p>
      )}
      {groups.active.map((m) => (
        <Row key={m.id} memory={m} hint={relativeTime(m.modifiedAt)} />
      ))}

      {groups.invalid.length > 0 && (
        <>
          <SectionTitle count={groups.invalid.length}>Invalid files</SectionTitle>
          {groups.invalid.map((m) => (
            <Row key={m.id} memory={m} hint="unreadable" />
          ))}
        </>
      )}

      {groups.old.length > 0 && (
        <>
          <button
            type="button"
            onClick={() => setShowOld((v) => !v)}
            aria-expanded={showOld}
            className="mx-3 mt-2 text-left text-[11px] font-semibold uppercase tracking-wide text-faint hover:text-muted"
          >
            {showOld ? '▾' : '▸'} Archived and rejected <span className="tabular-nums text-muted">{groups.old.length}</span>
          </button>
          {showOld && groups.old.map((m) => <Row key={m.id} memory={m} hint={STATUS[m.status]?.toLocaleLowerCase('en')} />)}
        </>
      )}
    </>
  );
}

// --- edit form ---

interface FormState {
  scope: string;
  name: string;
  type: MemoryType;
  description: string;
  body: string;
}

function Form({
  initial,
  scopes,
  nameEditable,
  submitLabel,
  secondary,
  onSubmit,
  onCancel,
}: {
  initial: FormState;
  /** If given, the scope can be chosen (new record) */
  scopes?: string[];
  nameEditable: boolean;
  submitLabel: string;
  secondary?: { label: string; run(state: FormState): Promise<void> };
  onSubmit(state: FormState): Promise<void>;
  onCancel(): void;
}) {
  const [state, setState] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setState((s) => ({ ...s, [key]: value }));

  const run = (task: (s: FormState) => Promise<void>) => {
    if (busy) return;
    const normalizedName = nameEditable ? memorySlug(state.name) : state.name;
    if (!normalizedName) {
      setError('Enter a name with at least one letter or digit.');
      return;
    }
    const nextState = normalizedName === state.name ? state : { ...state, name: normalizedName };
    if (nextState !== state) setState(nextState);
    setBusy(true);
    setError(null);
    task(nextState).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : 'Action failed.');
      setBusy(false);
    });
  };

  const needsWhy = state.type === 'feedback' || state.type === 'project';
  const slugPreview = nameEditable ? memorySlug(state.name) : state.name;

  return (
    <form
      className="flex flex-col gap-3.5"
      onSubmit={(e) => {
        e.preventDefault();
        run(onSubmit);
      }}
    >
      <div className="grid grid-cols-[1fr_auto_auto] gap-3">
        <div>
          <label htmlFor="mem-name" className={label}>
            Name
          </label>
          <input
            id="mem-name"
            value={state.name}
            onChange={(e) => set('name', e.target.value)}
            onBlur={() => {
              if (nameEditable && slugPreview) set('name', slugPreview);
            }}
            disabled={!nameEditable}
            required
            placeholder="e.g. Prefer Vitest over Jest"
            spellCheck={false}
            className={`${field} text-xs disabled:opacity-60`}
          />
          {nameEditable && state.name.trim() && slugPreview && slugPreview !== state.name && (
            <p className="mt-1 font-mono text-[11px] text-faint">Saved as: {slugPreview}</p>
          )}
        </div>
        <div>
          <label htmlFor="mem-type" className={label}>
            Type
          </label>
          <select id="mem-type" value={state.type} onChange={(e) => set('type', e.target.value as MemoryType)} className={field}>
            {MEMORY_TYPES.map((t) => (
              <option key={t} value={t}>
                {TYPE_LABEL[t] ?? t}
              </option>
            ))}
          </select>
        </div>
        {scopes && (
          <div>
            <label htmlFor="mem-scope" className={label}>
              Scope
            </label>
            <select id="mem-scope" value={state.scope} onChange={(e) => set('scope', e.target.value)} className={field}>
              {scopes.map((s) => (
                <option key={s} value={s}>
                  {scopeLabel(s)}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
      <p className="-mt-2 text-[11.5px] text-faint">{TYPE_HINT[state.type]}</p>

      <div>
        <label htmlFor="mem-description" className={label}>
          Description <span className="font-normal text-faint">(one line; says when the record is relevant)</span>
        </label>
        <input
          id="mem-description"
          value={state.description}
          onChange={(e) => set('description', e.target.value)}
          required
          maxLength={300}
          className={field}
        />
      </div>

      <div>
        <label htmlFor="mem-body" className={label}>
          Body
        </label>
        <textarea
          id="mem-body"
          value={state.body}
          onChange={(e) => set('body', e.target.value)}
          required
          rows={10}
          className={`${field} resize-y font-mono text-xs leading-relaxed`}
          placeholder={needsWhy ? 'The rule or fact.\n\n**Why:** The reason.\n\n**How to apply:** When and how it applies.' : 'The fact.'}
        />
        <p className="mt-1 text-[11px] text-faint">
          {state.body.length.toLocaleString('en-US')} {state.body.length === 1 ? 'character' : 'characters'}
          {needsWhy && ' · This type expects a reason (**Why:**) and an application (**How to apply:**) line.'}
        </p>
      </div>

      {error && (
        <p role="alert" className="text-xs text-error">
          {error}
        </p>
      )}

      <div className="flex items-center justify-end gap-2">
        <button type="button" onClick={onCancel} className={button}>
          Cancel
        </button>
        {secondary && (
          <button type="button" disabled={busy} onClick={() => run(secondary.run)} className={button}>
            {secondary.label}
          </button>
        )}
        <button type="submit" disabled={busy} className={primary}>
          {busy ? 'Saving…' : submitLabel}
        </button>
      </div>
    </form>
  );
}

function Shell({ header, children }: { header: ReactNode; children: ReactNode }) {
  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <header className="shrink-0 border-b border-border bg-panel px-4 py-2.5">{header}</header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-4 py-4">{children}</div>
      </div>
    </section>
  );
}

function NewMemory() {
  const agentvan = useStore((s) => s.agentvan);
  const activate = useStore((s) => s.activate);
  const scopes = agentvan?.scopes.map((s) => s.name) ?? ['global'];

  return (
    <Shell
      header={
        <>
          <h1 className="text-sm font-semibold">New memory record</h1>
          <p className="mt-0.5 text-xs text-muted">Records you write yourself become active without approval.</p>
        </>
      }
    >
      <Form
        initial={{ scope: scopes[0] ?? 'global', name: '', type: 'feedback', description: '', body: '' }}
        scopes={scopes}
        nameEditable
        submitLabel="Save"
        onCancel={() => activate({ kind: 'memory', id: '' })}
        onSubmit={async (s) => {
          const created = await api.createMemory(s);
          await useStore.getState().loadAgentVan();
          activate({ kind: 'memory', id: `${AGENTVAN_PREFIX}${created.id}` });
        }}
      />
    </Shell>
  );
}

function Detail({ memory, terms = [] }: { memory: AgentVanMemoryDTO; terms?: string[] }) {
  const agentvan = useStore((s) => s.agentvan);
  const activate = useStore((s) => s.activate);
  const origin = useStore((s) => (memory.originSessionId ? s.sessions[memory.originSessionId] : undefined));
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setEditing(false);
    setError(null);
    setBusy(false);
  }, [memory.id, memory.proposal?.quarantine]);

  const all = agentvan?.memories ?? [];
  // Links are resolved in the same scope first, then in the global scope.
  const linkTarget = (name: string) =>
    all.find((m) => m.status === 'active' && m.name === name && m.scope === memory.scope) ??
    all.find((m) => m.status === 'active' && m.name === name && m.scope === 'global');
  const current =
    memory.status === 'inbox' && memory.proposal?.action !== 'create'
      ? all.find((m) => m.status === 'active' && m.scope === memory.scope && m.name === memory.name)
      : undefined;

  const go = (next: AgentVanMemoryDTO | null) => {
    if (next) {
      activate({ kind: 'memory', id: `${AGENTVAN_PREFIX}${next.id}` });
      return;
    }
    // Move to the next proposal in the queue; otherwise return to the overview.
    const pending = useStore.getState().agentvan?.memories.find((m) => m.status === 'inbox');
    activate({ kind: 'memory', id: pending ? `${AGENTVAN_PREFIX}${pending.id}` : '' });
  };

  const act = (action: MemoryAction, edits?: Partial<MemoryFields>, stay = true) => {
    if (busy) return Promise.resolve();
    setBusy(true);
    setError(null);
    return api.memoryAction({ id: memory.id, action, edits, quarantine: memory.proposal?.quarantine }).then(
      async (result) => {
        await useStore.getState().loadAgentVan();
        go(stay ? result : null);
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof Error ? err.message : 'Action failed.');
        throw err;
      },
    );
  };

  const wikiLink = (name: string) => {
    const target = linkTarget(name);
    return target ? (
      <button
        type="button"
        onClick={() => activate({ kind: 'memory', id: `${AGENTVAN_PREFIX}${target.id}` })}
        className="text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
      >
        {name}
      </button>
    ) : (
      <span className="text-faint" title="No approved record with this name">
        {name}
      </span>
    );
  };

  const proposal = memory.proposal;
  const isInbox = memory.status === 'inbox';
  const editable = (isInbox && proposal?.action !== 'archive') || memory.status === 'active';

  return (
    <Shell
      header={
        <>
          <div className="flex items-center gap-2.5">
            <h1 className="min-w-0 truncate font-mono text-sm font-semibold">
              <HighlightTerms text={memory.name} terms={terms} />
            </h1>
            <TypeBadge type={memory.type} />
            <span
              className={`shrink-0 rounded-full border px-2 py-px text-[11px] ${
                isInbox ? 'border-attention text-attention' : memory.status === 'invalid' ? 'border-error text-error' : 'border-border text-muted'
              }`}
            >
              {STATUS[memory.status] ?? memory.status}
            </span>
            {!editing && (
              <span className="ml-auto flex shrink-0 items-center gap-2">
                {origin && (
                  <button type="button" onClick={() => activate({ kind: 'session', id: origin.id })} className={button}>
                    Source session
                  </button>
                )}
                {isInbox && (
                  <>
                    <button type="button" disabled={busy} onClick={() => void act('reject', undefined, false).catch(() => {})} className={button}>
                      Reject
                    </button>
                    {editable && (
                      <button type="button" disabled={busy} onClick={() => setEditing(true)} className={button}>
                        Edit
                      </button>
                    )}
                    <button type="button" disabled={busy} onClick={() => void act('approve', undefined, false).catch(() => {})} className={primary}>
                      Approve
                    </button>
                  </>
                )}
                {memory.status === 'active' && (
                  <>
                    {memory.reviewDue && (
                      <button type="button" disabled={busy} onClick={() => void act('keep').catch(() => {})} className={button}>
                        Still accurate
                      </button>
                    )}
                    <button type="button" disabled={busy} onClick={() => setEditing(true)} className={button}>
                      Edit
                    </button>
                    <button type="button" disabled={busy} onClick={() => void act('archive').catch(() => {})} className={button}>
                      Archive
                    </button>
                  </>
                )}
                {(memory.status === 'archive' || memory.status === 'rejected') && (
                  <button type="button" disabled={busy} onClick={() => void act('restore').catch(() => {})} className={button}>
                    {memory.status === 'archive' ? 'Restore' : 'Back to queue'}
                  </button>
                )}
              </span>
            )}
          </div>
          <p className="mt-0.5 truncate text-xs text-muted">
            {[
              scopeLabel(memory.scope),
              memory.source ? SOURCE[memory.source] : '',
              relativeTime(memory.modifiedAt),
              memory.reviewAfter ? `review ${memory.reviewAfter}` : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </>
      }
    >
      {error && (
        <p role="alert" className="mb-3 text-xs text-error">
          {error}
        </p>
      )}

      {memory.warnings.length > 0 && (
        <ul className="mb-4 flex flex-col gap-1 rounded-lg border border-attention/50 bg-raised px-3.5 py-2 text-xs text-attention">
          {memory.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}

      {memory.reviewDue && !editing && (
        <p className="mb-4 rounded-lg border border-border bg-raised px-3.5 py-2 text-xs text-muted">
          This project fact is past its review date. If it's still accurate, push the date back; otherwise update or archive it.
        </p>
      )}

      {proposal && isInbox && !editing && (
        <div className="mb-4 rounded-lg border border-border bg-panel px-3.5 py-3 text-[13px]">
          <p className="text-xs text-muted">
            {proposal.action === 'update' ? 'Proposed update to an existing record' : proposal.action === 'archive' ? 'Proposed archive' : 'Proposed new record'}
            {' · '}
            {PROPOSER[proposal.proposedBy] ?? proposal.proposedBy}
            {proposal.proposedAt ? ` · ${relativeTime(proposal.proposedAt)}` : ''}
          </p>
          {proposal.quarantine && <p className="my-2 text-attention">
            Quarantine · {SOURCE[memory.source ?? ''] ?? 'unknown source'} · Unverified source or access change.
            Review this entry individually. Approval changes memory only.
          </p>}
          {proposal.reason && <p className="mt-1.5">{proposal.reason}</p>}
          {proposal.evidence.map((e, i) => (
            <blockquote key={i} className="mt-2 border-l-2 border-accent pl-3 text-muted">
              “{e.quote}”
            </blockquote>
          ))}
          {proposal.evidence.length === 0 && proposal.proposedBy === 'extractor' && (
            <p className="mt-1.5 text-xs text-faint">No quote in the session directly supports this.</p>
          )}
        </div>
      )}

      {editing ? (
        <Form
          initial={{ scope: memory.scope, name: memory.name, type: memory.type as MemoryType, description: memory.description, body: memory.body }}
          nameEditable={isInbox && proposal?.action === 'create'}
          submitLabel={isInbox ? 'Save and approve' : 'Save'}
          secondary={
            isInbox
              ? {
                  label: 'Save only',
                  run: async (s) => {
                    await api.editMemory(memory.id, { type: s.type, description: s.description, body: s.body });
                    await useStore.getState().loadAgentVan();
                    setEditing(false);
                  },
                }
              : undefined
          }
          onCancel={() => setEditing(false)}
          onSubmit={async (s) => {
            if (isInbox) {
              await api
                .memoryAction({ id: memory.id, action: 'approve', quarantine: memory.proposal?.quarantine, edits: { name: s.name, type: s.type, description: s.description, body: s.body } })
                .then(async () => {
                  await useStore.getState().loadAgentVan();
                  go(null);
                });
              return;
            }
            await api.editMemory(memory.id, { type: s.type, description: s.description, body: s.body });
            await useStore.getState().loadAgentVan();
            setEditing(false);
          }}
        />
      ) : (
        <>
          {memory.description && (
            <p className="mb-4 border-l-2 border-accent pl-3 text-[13px] text-muted">
              <HighlightTerms text={memory.description} terms={terms} />
            </p>
          )}
          <div className="text-[13px] leading-relaxed">
            <Markdown text={memory.body || '_Empty body._'} wikiLink={wikiLink} terms={terms} />
          </div>

          {current && proposal?.action !== 'archive' && (
            <details open={!!proposal?.quarantine} className="mt-5 rounded-lg border border-border bg-panel px-3.5 py-2.5">
              <summary className="cursor-pointer text-xs font-medium text-muted">Current record (replaced by this proposal if approved)</summary>
              <p className="mt-2 border-l-2 border-border pl-3 text-[13px] text-muted">{current.description}</p>
              <div className="mt-2 text-[13px] leading-relaxed text-muted">
                <Markdown text={current.body} wikiLink={wikiLink} />
              </div>
            </details>
          )}

          <p className="mt-6 break-all border-t border-border pt-3 font-mono text-[11px] text-faint">{memory.path}</p>
        </>
      )}
    </Shell>
  );
}

/** AgentVan summary at the top of the overview screen. */
export function AgentVanOverview() {
  const agentvan = useStore((s) => s.agentvan);
  const activate = useStore((s) => s.activate);
  if (!agentvan) return null;

  const count = (status: string) => agentvan.memories.filter((m) => m.status === status).length;
  const pending = agentvan.memories.filter((m) => m.status === 'inbox');
  const review = agentvan.memories.filter((m) => m.reviewDue).length;
  const first = pending[0];

  return (
    <div className="mb-6 rounded-lg border border-border bg-panel p-4">
      <div className="flex items-baseline gap-2">
        <h2 className="text-sm font-semibold">AgentVan memory</h2>
        <span className="text-xs text-muted">
          {count('active')} approved {count('active') === 1 ? 'record' : 'records'} · {agentvan.scopes.length - 1}{' '}
          {agentvan.scopes.length - 1 === 1 ? 'project' : 'projects'}
        </span>
        <button type="button" onClick={() => activate({ kind: 'memory', id: NEW_MEMORY })} className="ml-auto text-xs text-accent hover:underline">
          New record
        </button>
      </div>
      <p className="mt-1 text-xs text-muted">
        Agent proposals wait here for your approval. Agents can only search the ones you
        approve.
      </p>
      <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
        <dt className="text-muted">Awaiting approval</dt>
        <dd className={pending.length ? 'font-medium text-attention' : ''}>
          {pending.length}
          {first && (
            <button
              type="button"
              onClick={() => activate({ kind: 'memory', id: `${AGENTVAN_PREFIX}${first.id}` })}
              className="ml-2 font-normal text-accent hover:underline"
            >
              Review
            </button>
          )}
        </dd>
        <dt /><dd><ReviewButton records={pending} /></dd>
        {pending.length > 1 && (
          <>
            <dt />
            <dd>
              <BulkActions records={pending} />
            </dd>
          </>
        )}
        <dt className="text-muted">Due for review</dt>
        <dd>{review}</dd>
        <dt className="text-muted">Archived · rejected</dt>
        <dd>
          {count('archive')} · {count('rejected')}
        </dd>
      </dl>
      <p className="mt-3 break-all border-t border-border pt-2 font-mono text-[11px] text-faint">{agentvan.root}</p>
    </div>
  );
}

/** An AgentVan record or the new-record form in the main area. `id` is the panel ID, prefix included. */
export function AgentVanMemoryView({ id, terms = [] }: { id: string; terms?: string[] }) {
  const agentvan = useStore((s) => s.agentvan);
  if (id === REVIEW && agentvan) return <ReviewPanel />;
  if (id === NEW_MEMORY) return <NewMemory />;
  if (!agentvan) return <div className="flex flex-1 items-center justify-center text-sm text-muted">Reading memory…</div>;

  const memory = agentvan.memories.find((m) => m.id === id.slice(AGENTVAN_PREFIX.length));
  if (!memory) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-muted">
        This record is no longer here; it may have been approved, rejected or moved.
      </div>
    );
  }
  return <Detail memory={memory} terms={terms} />;
}
