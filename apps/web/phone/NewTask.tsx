import { useEffect, useLayoutEffect, useState } from 'react';
import { registerUnsavedForm } from '../src/chatDrafts.ts';
import { phoneChatText, type PhoneChatOptions, type PhoneTaskOptions } from '@agentvan/shared';
import { FileInput, payload, type DraftFile } from '../src/components/AnswerFiles.tsx';
import { PromptTemplates } from '../src/components/PromptTemplates.tsx';
import { Dictation } from './Dictation.tsx';
import { agents, api, isDemo, PhoneError } from './api.ts';

export function NewTask({
  offline,
  started,
  chat = false,
}: {
  offline: boolean;
  started: (id: string) => void | Promise<void>;
  chat?: boolean;
}) {
  const base = chat ? '/api/chats' : '/api/tasks';
  const [options, setOptions] = useState<{
    ticket: string;
    projects: PhoneTaskOptions['projects'];
    agents: { agent: string; models: { label: string; value: string }[] }[];
  }>();
  const [model, setModel] = useState('');
  const [project, setProject] = useState('');
  const [agent, setAgent] = useState('');
  const [prompt, setPrompt] = useState('');
  const [files, setFiles] = useState<DraftFile[]>([]);
  const [reading, setReading] = useState(false);
  const dirty = !!prompt.trim() || files.length > 0 || reading;
  useLayoutEffect(() => dirty ? registerUnsavedForm() : undefined, [dirty]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [stale, setStale] = useState(false);

  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    const load = chat
      ? api<PhoneChatOptions>(base + '/options')
      : api<PhoneTaskOptions>(base + '/options').then((result) => ({
          ...result,
          agents: result.agents.map((agent) => ({ agent, models: [] })),
        }));
    load
      .then(
        (result) => {
          if (!active) return;
          setOptions(result);
          setProject((id) =>
            result.projects.some((p) => p.id === id) ? id : result.projects.length === 1 ? result.projects[0]!.id : '',
          );
          setAgent((kind) => result.agents.find((a) => a.agent === kind)?.agent ?? result.agents[0]?.agent ?? '');
          setModel('');
          setStale(false);
        },
        () => {
          if (active) {
            setError('Could not load projects and agents.');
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
  }, [reload, chat, base]);

  const canStart = !offline && !busy && !stale && !reading && !!project && !!agent;
  async function start(text: string) {
    if (!options || !canStart || (!text.trim() && !files.length) || (chat && phoneChatText(text) === undefined)) return;
    setBusy(true);
    setError('');
    try {
      const body = { ticket: options.ticket, project, agent, prompt: text };
      const id = chat
        ? (await api<{ id: string }>(base, 'POST', { ...body, model, attachments: payload(files) })).id
        : (await api<{ terminalId: string }>(base, 'POST', body)).terminalId;
      await started(id);
    } catch (e) {
      setStale(!(e instanceof PhoneError && e.status === 400));
      setError(
        e instanceof PhoneError
          ? e.message
          : 'Launch unconfirmed. Check ' + (chat ? 'Chats' : 'Sessions') + ' before retrying.',
      );
      setBusy(false);
    }
  }

  const ready = !!options?.projects.length && !!options.agents.length;
  return (
    <>
      <h1>{chat ? 'New chat' : 'New task'}</h1>
      {!options ? (
        busy && <p className="loading" role="status">Loading projects and agents…</p>
      ) : !options.projects.length ? (
        <p>
          On desktop, open Settings → Mobile approvals. Under this phone,{' '}
          {chat
            ? 'enable Allow Continue, open Chats, share a project and select Allow new chats for that folder.'
            : 'expand New tasks and allow a project.'}
        </p>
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
          <select
            id="agent"
            disabled={busy || stale}
            value={agent}
            onChange={(e) => {
              setAgent(e.target.value);
              setModel('');
            }}
          >
            {options.agents.map(({ agent: kind }) => (
              <option key={kind} value={kind}>
                {agents[kind]}
              </option>
            ))}
          </select>
          {chat && (
            <label>
              Model
              <select value={model} disabled={busy || stale} onChange={(e) => setModel(e.target.value)}>
                <option value="">Agent default</option>
                {options.agents
                  .find((a) => a.agent === agent)
                  ?.models.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))}
              </select>
            </label>
          )}
          <PromptTemplates draft={prompt} attached={!!files.length} locked={busy || reading}
            ready={canStart} insert={setPrompt} start={start} />
          <div className="actions">
            <label htmlFor="prompt">{chat ? 'Message' : 'Task'}</label>
            <span>{prompt.length} / 4000</span>
          </div>
          {chat ? <FileInput message id="prompt" value={prompt} edit={setPrompt} files={files} all={files}
            change={setFiles} reading={reading} busy={setReading} disabled={busy || reading}>
            <Dictation value={prompt} edit={setPrompt} disabled={busy || reading} />
          </FileInput> : <textarea
            id="prompt"
            disabled={busy}
            rows={5}
            maxLength={4000}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="What should the agent work on?"
          />}
          {chat && phoneChatText(prompt) === undefined && <p>Use plain text without CLI commands.</p>}
          {isDemo ? <p>Simulated locally. No files are sent and no commands run.</p> : <p>
            {chat
              ? 'Starts a conversation on your computer. Review proposed edits here or on desktop.'
              : agent === 'codex'
                ? 'Codex can edit files and run commands in the workspace. It requests approval as needed.'
                : 'Opens a new desktop tab with manual permissions.'}
            {!['claude-code', 'codex'].includes(agent) && ' Some approvals may require the desktop.'}
          </p>}
        </div>
      )}
      {error && <aside role="alert">{error}</aside>}
      {ready && !stale ? (
        <button className="primary" disabled={!canStart ||
          (!prompt.trim() && !files.length) || (chat && phoneChatText(prompt) === undefined)} onClick={() => start(prompt)}>
          {busy ? 'Starting…' : chat ? 'Start chat' : 'Start task'}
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
