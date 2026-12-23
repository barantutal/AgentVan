import { useEffect, useState } from 'react';
import type { PhoneChanges, PhoneDiff, PhoneRun, PhoneRunSummary, PhoneState } from '@agentvan/shared';
import { agents, api, PhoneError } from './api.ts';

function Diff({ diff }: { diff: PhoneDiff }) {
  const { files, truncated } = diff;
  return (
    <>
      {truncated && <aside>Partial preview. Check the full diff on desktop.</aside>}
      {!files.length && !truncated && <p>No tracked changes.</p>}
      {files.map(({ name, added, removed, lines }, i) => (
        <details className="patch" key={name + i} open={i === 0}>
          <summary>
            <span>{name}</span>
            <span className="waiting">+{added}</span>
            <span className="error">−{removed}</span>
          </summary>
          <pre dir="ltr">
            {lines.map((line, index) => (
              <span
                key={index}
                className={
                  line.startsWith('+')
                    ? 'addition'
                    : line.startsWith('-')
                      ? 'deletion'
                      : line.startsWith('@@')
                        ? 'hunk'
                        : ''
                }
              >
                {line}
              </span>
            ))}
          </pre>
        </details>
      ))}
    </>
  );
}

function Changes({ value }: { value: PhoneChanges }) {
  return (
    <>
      <small>Working tree · Compared with HEAD</small>
      <p>
        Staged and unstaged changes across this folder.
        {value.untracked > 0 && ` ${value.untracked} untracked ${value.untracked === 1 ? 'file' : 'files'} hidden.`}
      </p>
      <Diff diff={value.diff} />
    </>
  );
}

function Runs({ runs, open }: { runs: PhoneRunSummary[]; open: (id: string) => void }) {
  return (
    <>
      <small>Recent orchestration runs</small>
      {!runs.length && <p>No runs for this project.</p>}
      {runs.map((run) => (
        <button className="row run" key={run.id} onClick={() => open(run.id)}>
          <span className="name">
            <strong>{run.goal}</strong>
            <span>{run.decision || new Date(run.updatedAt).toLocaleString()}</span>
          </span>
          <span className={run.decision ? 'review' : run.phase === 'done' ? 'waiting' : 'working'}>{run.phase}</span>
          <span aria-hidden>›</span>
        </button>
      ))}
    </>
  );
}

function Run({ run }: { run: PhoneRun }) {
  return (
    <>
      <small>
        {run.phase} · {agents[run.leader] ?? run.leader} · {run.branch}
      </small>
      <h2>{run.goal}</h2>
      {run.decision && <aside>{run.decision}. Respond on desktop.</aside>}
      {run.truncated && <p>Some details are shortened. See the full plan on desktop.</p>}
      {!!run.tasks.length && (
        <section>
          <small>
            Tasks · {run.tasks.filter((t) => t.status === 'done').length} of {run.tasks.length} done
          </small>
          {run.tasks.map((task) => (
            <article key={task.id}>
              <div className="actions">
                <b>
                  {agents[task.agent] ?? task.agent} · {task.id}
                </b>
                <span className={task.status}>{task.status}</span>
              </div>
              {task.brief}
            </article>
          ))}
        </section>
      )}
      {!!run.checks.length && (
        <section>
          <small>Acceptance checks</small>
          {run.checks.map(({ command, status }, i) => (
            <div className="actions check" key={i}>
              <code>{command}</code>
              <span className={status}>{status}</span>
            </div>
          ))}
        </section>
      )}
      {run.diff && (
        <section>
          <small>Candidate changes</small>
          <Diff diff={run.diff} />
        </section>
      )}
    </>
  );
}

type View = 'changes' | 'runs' | { run: string };
type Result = { changes: PhoneChanges } | { runs: PhoneRunSummary[] } | { run: PhoneRun };

function ReviewContent({ project, view, open }: { project: string; view: View; open: (id: string) => void }) {
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const base = '/api/review/' + encodeURIComponent(project);
    async function read() {
      try {
        const next: Result =
          view === 'changes'
            ? { changes: await api(base + '/changes') }
            : view === 'runs'
              ? { runs: await api(base + '/runs') }
              : { run: await api(base + '/runs/' + encodeURIComponent(view.run)) };
        if (!active) return;
        setResult(next);
        setError('');
        if ('run' in next && !['done', 'cancelled'].includes(next.run.phase)) {
          timer = setTimeout(poll, 8000);
        }
      } catch (e) {
        if (!active) return;
        setResult(undefined);
        setError(e instanceof PhoneError ? e.message : 'Could not load review. Check your connection.');
      } finally {
        if (active) setLoading(false);
      }
    }
    function poll() {
      if (document.hidden) timer = setTimeout(poll, 8000);
      else void read();
    }
    void read();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [project, view, refresh]);

  return (
    <>
      <div className="actions review-toolbar">
        <span className={loading ? 'loading' : undefined}>
          {loading
            ? 'Loading…'
            : result && 'run' in result
              ? 'Updated ' + new Date(result.run.updatedAt).toLocaleTimeString()
              : 'Read only'}
        </span>
        <button
          disabled={loading}
          onClick={() => {
            setLoading(true);
            setRefresh((n) => n + 1);
          }}
        >
          Refresh
        </button>
      </div>
      {error && <aside role="alert">{error}</aside>}
      {result &&
        ('changes' in result ? (
          <Changes value={result.changes} />
        ) : 'runs' in result ? (
          <Runs runs={result.runs} open={open} />
        ) : (
          <Run run={result.run} />
        ))}
    </>
  );
}

export function ProjectReview({ projects, initial }: { projects: PhoneState['reviews']; initial?: string }) {
  const [id, select] = useState(initial ?? projects[0]?.id);
  const [view, show] = useState<View>('changes');
  const project = projects.find((p) => p.id === id);
  return (
    <div className="task project-review">
      <h1>Review</h1>
      {!projects.length ? (
        <p>On desktop, open Settings → Mobile approvals. Under this phone, expand Review and allow a project.</p>
      ) : (
        <>
          <select
            aria-label="Project"
            value={project?.id ?? ''}
            onChange={(e) => {
              select(e.target.value);
              show('changes');
            }}
          >
            {!project && <option value="">Choose a project…</option>}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {project && (
            <>
              <div className="actions review-tabs">
                <button aria-pressed={view === 'changes'} onClick={() => show('changes')}>
                  Changes
                </button>
                <button aria-pressed={view !== 'changes'} onClick={() => show('runs')}>
                  {typeof view === 'object' ? '‹ All runs' : 'Runs'}
                </button>
              </div>
              <ReviewContent
                key={project.id + (typeof view === 'object' ? view.run : view)}
                project={project.id}
                view={view}
                open={(run) => {
                  show({ run });
                  window.scrollTo(0, 0);
                }}
              />
            </>
          )}
        </>
      )}
    </div>
  );
}
