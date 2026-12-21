import type { ChatAgent, SettingsDTO } from '@agentvan/shared';

type Defaults = Pick<SettingsDTO, 'launchSurface' | 'launchAgent' | 'launchModel'>;

/** Only generic new sessions follow the default. Never substitute another provider. */
export function newChatAgent(settings?: Defaults | null, available?: readonly ChatAgent[]): ChatAgent | undefined {
  if (settings?.launchSurface !== 'chat') return;
  const agent = settings.launchAgent;
  if (agent !== 'gemini' && available?.includes(agent)) return agent;
}

/** The explicit Chat action remains available with a terminal default. */
export function chatDefaults(settings?: Defaults | null, available?: readonly ChatAgent[]) {
  const preferred = settings?.launchAgent;
  const agent = preferred && preferred !== 'gemini' && available?.includes(preferred)
    ? preferred : available?.[0] ?? 'claude-code';
  return { agent, model: agent === 'claude-code' ? settings?.launchModel ?? '' : '' };
}
