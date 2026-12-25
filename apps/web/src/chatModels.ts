import { EFFORT_CHOICES, MODEL_CHOICES, type AgentModelChoice, type ChatAgent, type ChatSummaryAgent } from '@agentvan/shared';
import { useEffect, useState } from 'react';
import { api } from './api.ts';

export const agents: Record<ChatAgent, string> = { 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', gemini: 'Gemini' };
export const chatAgentLabel = (agent: ChatSummaryAgent) => agents[agent];

export const CLAUDE_FALLBACK_MODELS: AgentModelChoice[] = MODEL_CHOICES.map(m => ({
  ...m,
  efforts: EFFORT_CHOICES.map(e => e.value),
}));

const CLAUDE_ALIASES = new Set(MODEL_CHOICES.map(m => m.value));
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

/** Models as the agent reports them, with the effort levels each model accepts. */
export function useAgentModels(agent: ChatAgent, enabled: boolean): AgentModelChoice[] {
  const [choices, setChoices] = useState<Partial<Record<ChatAgent, AgentModelChoice[]>>>(() => ({
    'claude-code': modelCache.get('claude-code'),
    codex: modelCache.get('codex'),
    antigravity: modelCache.get('antigravity'),
    gemini: modelCache.get('gemini'),
  }));
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    // Prefetch dynamic agent models once the picker is active so switching providers is instant.
    const targets: ChatAgent[] = agent === 'claude-code' ? ['claude-code', 'codex', 'antigravity', 'gemini'] : [agent];
    for (const target of targets) {
      void fetchAgentModels(target).then(list => {
        if (live && list.length) setChoices(current => ({ ...current, [target]: list }));
      });
    }
    return () => { live = false; };
  }, [agent, enabled]);
  const resolved = choices[agent] ?? modelCache.get(agent);
  if (resolved?.length) return resolved;
  return agent === 'claude-code' ? CLAUDE_FALLBACK_MODELS : [];
}

/** Finds a model entry by exact value, falling back to family alias matching (e.g. `fable` -> `claude-fable-5-2`). */
export function findModelChoice(models: readonly AgentModelChoice[], model: string): AgentModelChoice | undefined {
  if (!model) return undefined;
  const exact = models.find(m => m.value === model);
  if (exact) return exact;
  if (CLAUDE_ALIASES.has(model)) {
    const prefix = `claude-${model}-`;
    return models.find(m => !m.legacy && (m.value.startsWith(prefix) || m.resolvedModel?.startsWith(prefix)));
  }
  return undefined;
}

export function defaultModelChoice(models: readonly AgentModelChoice[]): AgentModelChoice | undefined {
  return models.find(m => m.isDefault);
}

export function splitModelChoices(models: readonly AgentModelChoice[]): {
  primary: AgentModelChoice[];
  legacy: AgentModelChoice[];
} {
  const primary: AgentModelChoice[] = [];
  const legacy: AgentModelChoice[] = [];
  for (const m of models) {
    if (m.legacy) legacy.push(m);
    else primary.push(m);
  }
  return { primary, legacy };
}

export function modelMatchesQuery(model: AgentModelChoice, query: string): boolean {
  if (!query) return true;
  return (
    model.label.toLowerCase().includes(query) ||
    model.value.toLowerCase().includes(query) ||
    (model.resolvedModel?.toLowerCase().includes(query) ?? false)
  );
}

export const effortLabel = (value: string) =>
  EFFORT_CHOICES.find(e => e.value === value)?.label ?? value.charAt(0).toUpperCase() + value.slice(1);

/** Effort levels offered for a model. The default model of another CLI is unknown, so it offers none. */
export function effortChoices(agent: ChatAgent, models: readonly AgentModelChoice[], model: string): string[] {
  if (agent === 'gemini') return [];
  if (!model) {
    const def = defaultModelChoice(models);
    if (def) return def.efforts;
    return agent === 'claude-code' ? EFFORT_CHOICES.map(e => e.value) : [];
  }
  return findModelChoice(models, model)?.efforts ?? [];
}

/** Keeps a supported effort. */
export function chatEffort(efforts: readonly string[], current: string): string {
  return efforts.includes(current) ? current : '';
}
