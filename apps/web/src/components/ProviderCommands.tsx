import { useEffect, useState } from 'react';
import type { ChatAgent, ChatSlashCommand, ChatToolProfile, UsageWindow } from '@agentvan/shared';
import { api } from '../api.ts';
import { agents } from '../chatModels.ts';
import { Icon } from './Icon.tsx';

export function useProviderCommands(agent: ChatAgent, cwd: string, profile: ChatToolProfile, open: boolean,
  existing: boolean, live?: ChatSlashCommand[]) {
  const key = JSON.stringify([agent, cwd, profile]);
  const [catalog, setCatalog] = useState<{ key: string; commands: ChatSlashCommand[]; failed?: boolean }>();
  const lookup = open && !live?.length && agent !== 'gemini' && (!!cwd || agent === 'antigravity');
  useEffect(() => {
    if (!lookup) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const commands = agent === 'antigravity' ? await api.chatCommands(agent) :
          (await api.providerCommands(agent, cwd, profile === 'full')).commands;
        if (active) setCatalog({ key, commands });
      } catch {
        if (active) setCatalog({ key, commands: [], failed: true });
      }
    }, 100);
    return () => { active = false; clearTimeout(timer); };
  }, [lookup, key, agent, cwd, profile]);
  const current = catalog?.key === key ? catalog : undefined;
  const hint = lookup && !current ? 'Loading provider commands…' :
    lookup && current?.failed ? 'Provider commands unavailable' : undefined;
  const list = live?.length ? live : current?.commands;
  if (agent === 'gemini') return { commands: [], hint: undefined };
  if (agent === 'antigravity') return { commands: list ?? [], hint };
  const native: ChatSlashCommand[] = [
    { name: 'goal', description: agent === 'codex' ? 'Set a goal, check it, pause, resume or clear it' : 'Set or check a goal',
      hint: '<objective>' },
    { name: 'compact', description: 'Summarize the current conversation to free context' },
  ];
  const commands = native.filter(cmd => (cmd.name !== 'compact' || existing) &&
    (agent === 'codex' || !list || current?.failed || list.some(c => c.name === cmd.name)));
  commands.push({ name: 'usage-limits', description: 'Show usage and reset times for ' + agents[agent] });
  commands.push(...(list?.filter(cmd => cmd.name.startsWith('skill:')) ?? []));
  return { commands, hint };
}

export function UsageLimits({ agent, close }: { agent: ChatAgent; close: () => void }) {
  const [report, setReport] = useState<UsageWindow[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void api.providerLimits(agent).then(data => { if (active) setReport(data.windows); },
      () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [agent]);
  return <section role="status" className="mb-2 rounded-xl border border-border bg-panel p-3 text-xs">
    <div className="flex items-center justify-between font-medium">
      {agents[agent]} usage limits
      <button type="button" aria-label="Close usage limits" className="rounded p-1 hover:bg-hover" onClick={close}><Icon name="close" size={14} /></button>
    </div>
    {failed ? 'Could not read limits. Check your CLI version and sign-in.' : !report ? 'Checking limits…' :
      !report.length ? 'The provider did not report current limits.' :
      report.map(({ minutes, used, resetsAt, label }, index) => <div key={index} className="mt-2">
        <div className="flex flex-wrap justify-between gap-1">
          <span>{label ? label + ' · ' : ''}{minutes % 1440 === 0 ? minutes / 1440 + 'd' : minutes % 60 === 0 ? minutes / 60 + 'h' : minutes + 'm'} · {used}% used</span>
          <span className="text-muted">Resets {new Date(resetsAt).toLocaleString()}</span>
        </div>
        <progress className="mt-1 h-1.5 w-full accent-accent" value={used} max={100} aria-label={(label ? label + ' ' : '') + minutes + ' minute usage'} />
      </div>)}
  </section>;
}
