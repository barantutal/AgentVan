import { EFFORT_CHOICES, MODEL_CHOICES, type AgentModelChoice, type ChatAgent, type ChatSummaryAgent } from '@agentvan/shared';
import { useEffect, useState } from 'react';
import { api } from './api.ts';

export const agents = { 'claude-code': 'Claude Code', codex: 'Codex' };
export const chatAgentLabel = (agent: ChatSummaryAgent) => agent === 'antigravity' ? 'Antigravity' : agents[agent];

const claude: AgentModelChoice[] = MODEL_CHOICES.map(m => ({ ...m, efforts: EFFORT_CHOICES.map(e => e.value) }));

/** Models as the agent reports them: one entry per family, with the effort levels it accepts. */
export function useAgentModels(agent: ChatAgent, enabled: boolean): AgentModelChoice[] {
  const [choices, setChoices] = useState<Partial<Record<ChatAgent, AgentModelChoice[]>>>({});
  useEffect(() => {
    if (!enabled || agent === 'claude-code') return;
    let live = true;
    void api.agentModels(agent).then(list => {
      if (live) setChoices(current => ({ ...current, [agent]: list }));
    }, () => {});
    return () => { live = false; };
  }, [agent, enabled]);
  return agent === 'claude-code' ? claude : choices[agent] ?? [];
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
