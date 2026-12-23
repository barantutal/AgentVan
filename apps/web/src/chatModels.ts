import { EFFORT_CHOICES, MODEL_CHOICES, type AgentModelChoice, type ChatAgent, type ChatSummaryAgent } from '@agentvan/shared';
import { useEffect, useState } from 'react';
import { api } from './api.ts';

export const agents: Record<ChatAgent, string> = { 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
export const chatAgentLabel = (agent: ChatSummaryAgent) => agents[agent];

const claude: AgentModelChoice[] = MODEL_CHOICES.map(m => ({ ...m, efforts: EFFORT_CHOICES.map(e => e.value) }));
const modelCache = new Map<string, AgentModelChoice[]>();
const pendingModels = new Map<string, Promise<AgentModelChoice[]>>();

export function cachedAgentModels(agent: string): AgentModelChoice[] {
  return modelCache.get(agent) ?? [];
}

export function fetchAgentModels(agent: string): Promise<AgentModelChoice[]> {
  const inflight = pendingModels.get(agent);
  if (inflight) return inflight;
  const req = api.agentModels(agent).then(
    list => {
      if (list.length) modelCache.set(agent, list);
      return list.length ? list : modelCache.get(agent) ?? [];
    },
    () => modelCache.get(agent) ?? [],
  ).finally(() => { pendingModels.delete(agent); });
  pendingModels.set(agent, req);
  return req;
}

/** Models as the agent reports them: one entry per family, with the effort levels it accepts. */
export function useAgentModels(agent: ChatAgent, enabled: boolean): AgentModelChoice[] {
  const [choices, setChoices] = useState<Partial<Record<ChatAgent, AgentModelChoice[]>>>(() => ({
    codex: modelCache.get('codex'),
    antigravity: modelCache.get('antigravity'),
  }));
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    // Prefetch dynamic agent models once the picker is active so switching providers is instant.
    const targets: ChatAgent[] = agent === 'claude-code' ? ['codex', 'antigravity'] : [agent];
    for (const target of targets) {
      void fetchAgentModels(target).then(list => {
        if (live && list.length) setChoices(current => ({ ...current, [target]: list }));
      });
    }
    return () => { live = false; };
  }, [agent, enabled]);
  return agent === 'claude-code' ? claude : choices[agent] ?? modelCache.get(agent) ?? [];
}

export const effortLabel = (value: string) =>
  EFFORT_CHOICES.find(e => e.value === value)?.label ?? value.charAt(0).toUpperCase() + value.slice(1);

/** Effort levels offered for a model. The default model of another CLI is unknown, so it offers none. */
export function effortChoices(agent: ChatAgent, models: readonly AgentModelChoice[], model: string): string[] {
  if (!model) return agent === 'claude-code' ? EFFORT_CHOICES.map(e => e.value) : [];
  return models.find(m => m.value === model)?.efforts ?? [];
}

/** Keeps a supported effort. */
export function chatEffort(efforts: readonly string[], current: string): string {
  return efforts.includes(current) ? current : '';
}
