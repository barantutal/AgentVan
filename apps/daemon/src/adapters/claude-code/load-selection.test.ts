import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { type LaunchOptionsDTO, matchProfile, profileSelection } from '@agentvan/shared';
import { parseMcpList } from './launch-options.ts';
import { CORE_TOOLS, HEAVY_TOOLS, type KnownServer, loadArgs, TOOL_SEARCH } from './profiles.ts';
import { readLoadBlocks } from './project-config.ts';

const MCP = '/tmp/mcp.json';
const known: KnownServer[] = [
  { name: 'grafana', kind: 'local' },
  { name: 'teamcity', kind: 'local' },
  { name: 'claude.ai Gmail', kind: 'connector' },
  { name: 'claude.ai Atlassian Rovo', kind: 'connector' },
  { name: 'plugin:postman:postman', kind: 'plugin' },
];
const arg = (args: string[], flag: string) => {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
};

test('ToolSearch is in the core list and stays on in every selection', () => {
  assert.ok(CORE_TOOLS.includes(TOOL_SEARCH));
  for (const p of ['full', 'lean', 'core'] as const) {
    const args = loadArgs(profileSelection(p, null), known, MCP);
    assert.ok(!(arg(args, '--disallowedTools') ?? '').split(',').includes(TOOL_SEARCH));
    const tools = arg(args, '--tools');
    if (tools) assert.ok(tools.split(',').includes(TOOL_SEARCH));
  }
});

test('with no server selected, only the memory server is passed', () => {
  const args = loadArgs(profileSelection('lean', null), known, MCP);
  assert.equal(arg(args, '--mcp-config'), MCP);
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(arg(args, '--settings'), undefined);
  assert.deepEqual(arg(args, '--disallowedTools')?.split(',').sort(), [...HEAVY_TOOLS].sort());
});

test('core + Jira: other servers are turned off, tools are passed as an allow list', () => {
  const sel = { ...profileSelection('core', null), servers: ['claude.ai Atlassian Rovo'] };
  const args = loadArgs(sel, known, MCP);
  assert.ok(!args.includes('--strict-mcp-config'));
  const settings = JSON.parse(arg(args, '--settings') ?? '{}');
  assert.deepEqual(
    settings.deniedMcpServers.map((d: { serverName: string }) => d.serverName),
    ['grafana', 'teamcity', 'claude.ai Gmail', 'plugin:postman:postman'],
  );
  assert.equal(settings.env, undefined, 'a connector is selected, so connectors are not turned off wholesale');
  assert.deepEqual(arg(args, '--tools')?.split(','), CORE_TOOLS);
  assert.ok(args.includes('--no-chrome'));
});

test('if only a local server is selected, claude.ai connectors are turned off wholesale', () => {
  const sel = { ...profileSelection('lean', null), servers: ['grafana'] };
  const settings = JSON.parse(arg(loadArgs(sel, known, MCP), '--settings') ?? '{}');
  assert.deepEqual(settings.env, { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });
});

test('full + Artifact off: only Artifact is denied, plugin opt-out is written to settings', () => {
  const full = profileSelection('full', null);
  const sel = { ...full, servers: ['grafana'], tools: full.tools.filter((t) => t !== 'Artifact'), offPlugins: ['postman@x'] };
  const args = loadArgs(sel, known, MCP);
  assert.equal(arg(args, '--disallowedTools'), 'Artifact');
  assert.deepEqual(JSON.parse(arg(args, '--settings') ?? '{}').enabledPlugins, { 'postman@x': false });
  assert.ok(!args.includes('--no-chrome'));
});

test('a selection matching a profile is that profile, otherwise custom', () => {
  const options: LaunchOptionsDTO = {
    cwd: '/p',
    servers: [
      { name: 'grafana', kind: 'local', status: 'connected', locked: null },
      { name: 'claude.ai Gmail', kind: 'connector', status: 'connected', locked: 'Off in project settings' },
    ],
    plugins: [],
    error: null,
  };
  assert.deepEqual(profileSelection('full', options).servers, ['grafana'], 'a locked server is not selected even in the full profile');
  for (const p of ['full', 'lean', 'core'] as const) assert.equal(matchProfile(profileSelection(p, options), options), p);
  assert.equal(matchProfile({ ...profileSelection('core', options), servers: ['grafana'] }, options), 'custom');
});

test('claude mcp list output is parsed; the AgentVan server is not listed', () => {
  const out = [
    'Checking MCP server health…',
    '',
    'claude.ai Gmail: https://gmailmcp.googleapis.com/mcp/v1 - ✔ Connected',
    'claude.ai monday.com: https://mcp.monday.com/mcp - ! Needs authentication',
    'grafana: /usr/bin/uvx mcp-grafana - ✔ Connected',
    'plugin:postman:postman: https://mcp.postman.com/mcp (HTTP) - ✘ Failed to connect',
    'plugin:agentvan:memory: http://127.0.0.1:4777/mcp (HTTP) - ✔ Connected',
  ].join('\n');
  assert.deepEqual(parseMcpList(out), [
    { name: 'claude.ai Gmail', kind: 'connector', status: 'connected' },
    { name: 'claude.ai monday.com', kind: 'connector', status: 'needs-auth' },
    { name: 'grafana', kind: 'local', status: 'connected' },
    { name: 'plugin:postman:postman', kind: 'plugin', status: 'failed' },
  ]);
});

test('servers and connectors turned off in another layer are locked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-load-'));
  const cwd = path.join(dir, 'project');
  const claudeDir = path.join(dir, 'claude');
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }, deniedMcpServers: [{ serverName: 'grafana' }] }));
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ deniedMcpServers: [{ serverName: 'teamcity' }] }));
  const claudeJson = path.join(dir, 'claude.json');
  fs.writeFileSync(claudeJson, JSON.stringify({ projects: { [cwd]: { disabledMcpServers: ['claude.ai Figma'] } } }));
  const blocks = readLoadBlocks(cwd, { claudeDir, claudeJson, backupDir: path.join(dir, 'backup') });
  assert.equal(blocks.connectors, 'Off in project settings');
  assert.equal(blocks.servers.get('grafana'), 'Off in project settings');
  assert.equal(blocks.servers.get('teamcity'), 'Off in user settings');
  assert.equal(blocks.servers.get('claude.ai Figma'), 'Turned off for this project via /mcp');
});
