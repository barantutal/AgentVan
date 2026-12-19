import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { HEAVY_TOOLS } from './profiles.ts';
import { applyProjectConfig, ConfigError, readProjectConfig } from './project-config.ts';

function fixture(o: { user?: object; local?: object | string; shared?: object; claudeJson?: object } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-cfg-'));
  const cwd = path.join(dir, 'project');
  const claudeDir = path.join(dir, 'claude');
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  const paths = { claudeDir, claudeJson: path.join(dir, 'claude.json'), backupDir: path.join(dir, 'backup') };
  if (o.user) fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify(o.user));
  if (o.shared) fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), JSON.stringify(o.shared));
  if (o.local !== undefined) {
    fs.writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), typeof o.local === 'string' ? o.local : JSON.stringify(o.local));
  }
  if (o.claudeJson) fs.writeFileSync(paths.claudeJson, JSON.stringify(o.claudeJson));
  const file = path.join(cwd, '.claude', 'settings.local.json');
  const local = () => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  const backups = () => {
    try {
      return fs.readdirSync(paths.backupDir).map((name) => path.join(paths.backupDir, name));
    } catch {
      return [];
    }
  };
  return { dir, cwd, paths, file, local, backups };
}

test('empty project: everything on, no file, server and plugin lists come from settings', () => {
  const f = fixture({
    user: { enabledPlugins: { 'postman@official': true } },
    claudeJson: { mcpServers: { grafana: {}, teamcity: {} }, projects: {} },
  });
  const config = readProjectConfig(f.cwd, f.paths);
  assert.equal(config.exists, false);
  assert.deepEqual(config.heavyTools, { names: HEAVY_TOOLS, offHere: false, offElsewhere: false });
  assert.deepEqual(config.connectors, { offHere: false, offElsewhere: false });
  assert.deepEqual(config.servers.map((s) => [s.name, s.source, s.offHere]), [['grafana', 'user', false], ['teamcity', 'user', false]]);
  assert.deepEqual(config.plugins, [{ id: 'postman@official', offHere: false, offElsewhere: false }]);
  assert.deepEqual(config.warnings, []);
});

test('four settings are written; reverting leaves no trace in the file', () => {
  const f = fixture({ user: { enabledPlugins: { 'postman@official': true } }, claudeJson: { mcpServers: { grafana: {} } } });
  applyProjectConfig(f.cwd, { kind: 'heavyTools', off: true }, f.paths);
  applyProjectConfig(f.cwd, { kind: 'connectors', off: true }, f.paths);
  applyProjectConfig(f.cwd, { kind: 'server', name: 'grafana', off: true }, f.paths);
  const config = applyProjectConfig(f.cwd, { kind: 'plugin', id: 'postman@official', off: true }, f.paths);

  assert.deepEqual(f.local(), {
    permissions: { deny: HEAVY_TOOLS },
    env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
    deniedMcpServers: [{ serverName: 'grafana' }],
    enabledPlugins: { 'postman@official': false },
  });
  assert.equal(config.heavyTools.offHere && config.connectors.offHere && config.servers[0]?.offHere && config.plugins[0]?.offHere, true);

  applyProjectConfig(f.cwd, { kind: 'heavyTools', off: false }, f.paths);
  applyProjectConfig(f.cwd, { kind: 'connectors', off: false }, f.paths);
  applyProjectConfig(f.cwd, { kind: 'server', name: 'grafana', off: false }, f.paths);
  applyProjectConfig(f.cwd, { kind: 'plugin', id: 'postman@official', off: false }, f.paths);
  assert.deepEqual(f.local(), {});
});

test("the user's own entries are left untouched; a backup is taken before the first change", () => {
  const original = {
    model: 'opus',
    permissions: { allow: ['Bash(npm test)'], deny: ['WebFetch'], defaultMode: 'auto' },
    env: { DEBUG: '1' },
    enabledPlugins: { 'other@x': true },
    deniedMcpServers: [{ serverName: 'old' }],
  };
  const f = fixture({ local: original });
  applyProjectConfig(f.cwd, { kind: 'heavyTools', off: true }, f.paths);
  applyProjectConfig(f.cwd, { kind: 'connectors', off: true }, f.paths);
  applyProjectConfig(f.cwd, { kind: 'server', name: 'grafana', off: true }, f.paths);

  const written = f.local() as typeof original & { permissions: { deny: string[] } };
  assert.equal(written.model, 'opus');
  assert.deepEqual(written.permissions.allow, ['Bash(npm test)']);
  assert.equal(written.permissions.defaultMode, 'auto');
  assert.deepEqual(written.permissions.deny, ['WebFetch', ...HEAVY_TOOLS]);
  assert.deepEqual(written.env, { DEBUG: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });
  assert.deepEqual(written.deniedMcpServers, [{ serverName: 'old' }, { serverName: 'grafana' }]);
  assert.equal(f.backups().length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.backups()[0] as string, 'utf8')), original);
  assert.equal(readProjectConfig(f.cwd, f.paths).backupPath, f.backups()[0]);
  assert.deepEqual(fs.readdirSync(path.join(f.cwd, '.claude')), ['settings.local.json'], 'no other file is left in the project');

  // Reverting restores the file's original content.
  applyProjectConfig(f.cwd, { kind: 'heavyTools', off: false }, f.paths);
  applyProjectConfig(f.cwd, { kind: 'connectors', off: false }, f.paths);
  applyProjectConfig(f.cwd, { kind: 'server', name: 'grafana', off: false }, f.paths);
  assert.deepEqual(f.local(), original);
});

test('turning the same setting off twice does not duplicate the entry', () => {
  const f = fixture();
  applyProjectConfig(f.cwd, { kind: 'heavyTools', off: true }, f.paths);
  applyProjectConfig(f.cwd, { kind: 'heavyTools', off: true }, f.paths);
  applyProjectConfig(f.cwd, { kind: 'server', name: 'grafana', off: true }, f.paths);
  applyProjectConfig(f.cwd, { kind: 'server', name: 'grafana', off: true }, f.paths);
  const written = f.local() as { permissions: { deny: string[] }; deniedMcpServers: unknown[] };
  assert.equal(written.permissions.deny.length, HEAVY_TOOLS.length);
  assert.equal(written.deniedMcpServers.length, 1);
});

test('a setting turned off in another layer is shown as such', () => {
  const f = fixture({
    user: { permissions: { deny: HEAVY_TOOLS }, env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }, enabledPlugins: { 'postman@official': true } },
    shared: { enabledPlugins: { 'postman@official': false }, deniedMcpServers: [{ serverName: 'grafana' }] },
    claudeJson: { mcpServers: { grafana: {} } },
  });
  const config = readProjectConfig(f.cwd, f.paths);
  assert.deepEqual([config.heavyTools.offHere, config.heavyTools.offElsewhere], [false, true]);
  assert.equal(config.connectors.offElsewhere, true);
  assert.equal(config.servers[0]?.offElsewhere, true);
  assert.equal(config.plugins[0]?.offElsewhere, true, 'shared project settings take precedence over user settings');
});

test('a malformed settings file is not written to and its content is preserved', () => {
  const f = fixture({ local: '{ "model": "opus", broken' });
  assert.match(readProjectConfig(f.cwd, f.paths).warnings[0] ?? '', /Could not read .* \(not valid JSON\)/);
  assert.throws(() => applyProjectConfig(f.cwd, { kind: 'heavyTools', off: true }, f.paths), ConfigError);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{ "model": "opus", broken');
  assert.deepEqual(f.backups(), []);
});

test('invalid names and missing directories are rejected', () => {
  const f = fixture();
  assert.throws(() => applyProjectConfig(f.cwd, { kind: 'server', name: 'a/../b', off: true }, f.paths), /Invalid server name/);
  assert.throws(() => applyProjectConfig(f.cwd, { kind: 'plugin', id: 'x y', off: true }, f.paths), /Invalid plugin/);
  assert.throws(() => applyProjectConfig(path.join(f.dir, 'missing'), { kind: 'connectors', off: true }, f.paths), /not found/);
  assert.equal(fs.existsSync(f.file), false);
});

test('instruction and memory files are listed with their sizes; project-specific servers are shown', () => {
  const f = fixture({ claudeJson: { mcpServers: { grafana: {} }, projects: {} } });
  fs.writeFileSync(path.join(f.cwd, 'CLAUDE.md'), 'x'.repeat(1200));
  fs.mkdirSync(path.join(f.cwd, '.claude', 'rules'));
  fs.writeFileSync(path.join(f.cwd, '.claude', 'rules', 'test.md'), 'rules');
  fs.writeFileSync(path.join(f.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { local: {} } }));
  const memory = path.join(f.paths.claudeDir, 'projects', f.cwd.replace(/[^A-Za-z0-9]/g, '-'), 'memory');
  fs.mkdirSync(memory, { recursive: true });
  fs.writeFileSync(path.join(memory, 'MEMORY.md'), 'y'.repeat(300));

  const config = readProjectConfig(f.cwd, f.paths);
  assert.deepEqual(config.instructions.map((i) => [i.label, i.chars]), [
    ['Project instructions (CLAUDE.md)', 1200],
    ['Built-in memory index (MEMORY.md)', 300],
    ['Rule: test.md', 5],
  ]);
  assert.deepEqual(config.servers.map((s) => [s.name, s.source]), [['grafana', 'user'], ['local', 'project']]);
});

test("if the file didn't exist, the backup is an empty object; AgentVan's content doesn't go into the backup", () => {
  const f = fixture();
  assert.equal(readProjectConfig(f.cwd, f.paths).backupPath, null);
  applyProjectConfig(f.cwd, { kind: 'heavyTools', off: true }, f.paths);
  applyProjectConfig(f.cwd, { kind: 'connectors', off: true }, f.paths);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.backups()[0] as string, 'utf8')), {});
});
