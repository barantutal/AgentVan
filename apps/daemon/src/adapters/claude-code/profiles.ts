// Tool lists for the load profiles, and translation of a per-session selection into flags.
// Measurements and rationale: docs/06-lean-profile.md, docs/10-session-load-selection.md.

import { type LoadSelection, OPTIONAL_TOOL_GROUPS } from '@agentvan/shared';

/**
 * Tool never turned off in any profile or selection. Without it MCP tools can't be deferred
 * and all load upfront (measured: 191,274 tokens instead of 18,043).
 */
export const TOOL_SEARCH = 'ToolSearch';

/**
 * Built-in tools kept in the core profile: files, shell, web search, asking the user
 * and plan mode. Subagents, skills, workflows and scheduling tools are not loaded.
 * Names missing in this version are ignored.
 */
export const CORE_TOOLS = [
  'Bash',
  'Read',
  'Edit',
  'Write',
  'Glob',
  'Grep',
  'NotebookEdit',
  'WebSearch',
  'WebFetch',
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'TodoWrite',
  TOOL_SEARCH,
];

const OPTIONAL_TOOLS = OPTIONAL_TOOL_GROUPS.flatMap((g) => g.tools);

/**
 * Built-in tools not loaded in the lean profile: helpers with large definitions that a
 * coding session rarely needs. The Artifact definition alone is 38,645 characters.
 * Subagents, skills, plan mode and web tools stay in the lean profile.
 */
export const HEAVY_TOOLS = OPTIONAL_TOOLS.filter((t) => t !== 'Agent');

/** Claude Code env var that turns off all claude.ai connectors */
export const CONNECTORS_ENV = 'ENABLE_CLAUDEAI_MCP_SERVERS';

/** Servers of AgentVan's own plugin; not shown in the selection and never turned off. */
export const isAgentVanServer = (name: string) => name.startsWith('plugin:agentvan:') || name === 'agentvan-memory' || name.startsWith('plugin:agentvan:') || name === 'agentvan-memory';

export interface KnownServer {
  name: string;
  kind: 'connector' | 'local' | 'plugin';
}

/**
 * Translates a custom selection into Claude Code flags.
 *
 * - If no server is selected, only the memory server is passed with `--strict-mcp-config`,
 *   as in the lean profile; plugin servers aren't loaded either.
 * - If servers are selected, the other known servers are turned off via `deniedMcpServers`. If no
 *   connector is selected, all claude.ai connectors are turned off, including unlisted ones.
 * - If other built-in tools are off, tools are passed as an allow list (`--tools`); if on,
 *   unselected optional tools are denied. `ToolSearch` stays in both cases.
 */
export function loadArgs(sel: LoadSelection, known: KnownServer[], mcpConfigPath: string): string[] {
  const args: string[] = [];
  const settings: Record<string, unknown> = {};
  const on = new Set(sel.servers);

  if (on.size === 0) {
    args.push('--strict-mcp-config', '--mcp-config', mcpConfigPath);
  } else {
    const denied = known.filter((s) => !on.has(s.name) && !isAgentVanServer(s.name)).map((s) => ({ serverName: s.name }));
    if (denied.length) settings.deniedMcpServers = denied;
    const anyConnector = known.some((s) => s.kind === 'connector' && on.has(s.name));
    if (!anyConnector) settings.env = { [CONNECTORS_ENV]: 'false' };
  }

  const offPlugins = sel.offPlugins.filter((id) => !id.startsWith('agentvan@') && !id.startsWith('kervan@'));
  if (offPlugins.length) settings.enabledPlugins = Object.fromEntries(offPlugins.map((id) => [id, false]));
  if (Object.keys(settings).length) args.push('--settings', JSON.stringify(settings));

  const tools = OPTIONAL_TOOLS.filter((t) => sel.tools.includes(t));
  if (sel.otherTools) {
    const off = OPTIONAL_TOOLS.filter((t) => !tools.includes(t));
    if (off.length) args.push('--disallowedTools', off.join(','));
  } else {
    args.push('--tools', [...CORE_TOOLS, ...tools].join(','));
  }
  if (!sel.chrome) args.push('--no-chrome');
  return args;
}
