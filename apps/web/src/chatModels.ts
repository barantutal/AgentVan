import { MODEL_CHOICES, type AgentModelChoice, type ChatAgent } from '@agentvan/shared';
import { useEffect, useState } from 'react';
import { api } from './api.ts';

export const agents = { 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };

export function useChatModels(agent: ChatAgent, enabled: boolean) {
  const [choices, setChoices] = useState<Partial<Record<ChatAgent, AgentModelChoice[]>>>({});
  useEffect(() => {
    if (!enabled || agent === 'claude-code') return;
    let live = true;
    void api.agentModels(agent).then(list => {
      if (!live) return;
      // ACP expects a concrete model ID including its effort suffix.
      const models = agent === 'antigravity' ? list.flatMap(m => m.efforts.length
        ? m.efforts.map(level => ({ value: m.value + '-' + level, label: m.label + ' · ' + level, efforts: [] })) : [m]) : list;
      setChoices(current => ({ ...current, [agent]: models }));
    }, () => {});
    return () => { live = false; };
  }, [agent, enabled]);
  return agent === 'claude-code' ? MODEL_CHOICES : choices[agent] ?? [];
}
