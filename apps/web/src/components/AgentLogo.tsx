import type { LaunchAgent } from '@agentvan/shared';

export function AgentLogo({ agent, size = 16 }: { agent: LaunchAgent; size?: number }) {
  const name = agent === 'claude-code' ? 'claudecode' : agent;
  return <img src={`/providers/${name}.svg`} alt="" width={size} height={size} className="shrink-0" />;
}
