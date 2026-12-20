import { useEffect, useState } from 'react';
import type { PhoneTaskOptions } from '@agentvan/shared';
import { agents, api, PhoneError } from './api.ts';

export function NewTask({ offline, started }: { offline: boolean; started: (terminalId: string) => void }) {
  const [options, setOptions] = useState<PhoneTaskOptions>();
  const [project, setProject] = useState('');
  const [agent, setAgent] = useState('');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [stale, setStale] = useState(false);

  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    api<PhoneTaskOptions>('/api/tasks/options')
      .then(
        (result) => {
          if (!active) return;
          setOptions(result);
          setProject((id) =>
            result.projects.some((p) => p.id === id) ? id : result.projects.length === 1 ? result.projects[0]!.id : '',
          );
          setAgent((kind) => result.agents.find((a) => a === kind) ?? result.agents[0] ?? '');
          setStale(false);
        },
        () => {
          if (active) {
            setError('Could not load task options.');
            setStale(true);
          }
        },
      )
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [reload]);

  async function start() {
    if (!options || busy || stale || offline) return;
    setBusy(true);
    setError('');
    try {
      const result = await api<{ terminalId: string }>('/api/tasks', 'POST', {
        ticket: options.ticket,
        project,
        agent,
        prompt,
      });
      started(result.terminalId);
    } catch (e) {
      setStale(!(e instanceof PhoneError && e.status === 400));
      setError(
        e instanceof PhoneError ? e.message : 'Launch unconfirmed. Check Sessions before starting another task.',
      );
      setBusy(false);
    }
  }

  const ready = !!options?.projects.length && !!options.agents.length;
  return (
    <>
      <h1>New task</h1>
      {!options ? (
        busy && <p>Loading projects and agents…</p>
      ) : !options.projects.length ? (
        <p>On desktop, open Settings → Mobile approvals. Under this phone, expand New tasks and allow a project.</p>
      ) : !options.agents.length ? (
        <p>No supported agents found. Install and sign in to an agent on desktop first.</p>
      ) : (
        <div className="task">
          <label htmlFor="project">Project</label>
          <select id="project" disabled={busy || stale} value={project} onChange={(e) => setProject(e.target.value)}>
            {!project && <option value="">Choose a project…</option>}
            {options.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <label htmlFor="agent">Agent</label>
          <select id="agent" disabled={busy || stale} value={agent} onChange={(e) => setAgent(e.target.value)}>
            {options.agents.map((kind) => (
              <option key={kind} value={kind}>
                {agents[kind]}
              </option>
            ))}
          </select>
          <div className="actions">
            <label htmlFor="prompt">Task</label>
            <span>{prompt.length} / 4000</span>
          </div>
          <textarea
            id="prompt"
            disabled={busy}
            rows={5}
            maxLength={4000}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="What should the agent work on?"
          />
          <p>
            {agent === 'codex'
              ? 'Codex can edit files and run commands in the workspace. It requests approval as needed.'
              : 'Opens a new desktop tab with manual permissions.'}
            {!['claude-code', 'codex'].includes(agent) &&
              ' Approvals and follow-ups for this agent require the desktop.'}
          </p>
        </div>
      )}
      {error && <aside role="alert">{error}</aside>}
      {ready && !stale ? (
        <button className="primary" disabled={offline || busy || !project || !agent || !prompt.trim()} onClick={start}>
          {busy ? 'Starting…' : 'Start task'}
        </button>
      ) : (
        (options || error) && (
          <button disabled={busy || offline} onClick={() => setReload((n) => n + 1)}>
            {busy ? 'Refreshing…' : 'Refresh choices'}
          </button>
        )
      )}
    </>
  );
}
