import { EFFORT_CHOICES, MODEL_CHOICES, type AgentModelChoice, type ChatAgent } from '@agentvan/shared';
import { useEffect, useState } from 'react';
import { api } from './api.ts';

export const agents = { 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };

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

/** One entry per value a chat can be created with. */
export function useChatModels(agent: ChatAgent, enabled: boolean) {
  const models = useAgentModels(agent, enabled);
  // ACP expects a concrete model ID including its effort suffix.
  return agent === 'antigravity' ? models.flatMap(m => m.efforts.length
    ? m.efforts.map(level => ({ value: chatModelId(agent, m.value, level), label: m.label + ' · ' + level, efforts: [] })) : [m]) : models;
}

export const effortLabel = (value: string) =>
  EFFORT_CHOICES.find(e => e.value === value)?.label ?? value.charAt(0).toUpperCase() + value.slice(1);

/** Effort levels offered for a model. The default model of another CLI is unknown, so it offers none. */
export function effortChoices(agent: ChatAgent, models: readonly AgentModelChoice[], model: string): string[] {
  if (!model) return agent === 'claude-code' ? EFFORT_CHOICES.map(e => e.value) : [];
  return models.find(m => m.value === model)?.efforts ?? [];
}

/** Keeps a supported effort. Antigravity families need one, so they fall back to a sensible level. */
export function chatEffort(agent: ChatAgent, efforts: readonly string[], current: string): string {
  if (efforts.includes(current)) return current;
  if (agent !== 'antigravity') return '';
  return ['high', 'medium'].find(level => efforts.includes(level)) ?? efforts[0] ?? '';
}

export const chatModelId = (agent: ChatAgent, model: string, effort: string) =>
  agent === 'antigravity' && model && effort ? model + '-' + effort : model;
