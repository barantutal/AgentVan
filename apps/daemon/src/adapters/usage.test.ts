import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { profileSelection } from '@agentvan/shared';
import { createClaudeCodeAdapter } from './claude-code/index.ts';
import { claudeUsage } from './claude-code/usage.ts';
import { usageWindow } from './usage.ts';

test('rejects invalid percentages, reset timestamps and durations', () => {
  for (const used of [-1, '50', undefined, null, 101, NaN]) assert.deepEqual(usageWindow(300, used, 1800000000), []);
  for (const reset of [null, -1, Infinity, 'never', 0]) assert.deepEqual(usageWindow(300, 0, reset), []);
  for (const minutes of [0, null, 1.5, Infinity]) assert.deepEqual(usageWindow(minutes, 100, 1800000000), []);
  assert.equal(claudeUsage({}, Date.now()), undefined);
  assert.equal(claudeUsage({ five_hour: { used_percentage: 10 } }, Date.now()), undefined);
});

test('Claude limits are launch-scoped, preserve custom profiles and skip existing status lines', (t) => {
  if (!existsSync('/usr/bin/jq') || !existsSync('/usr/bin/curl')) return t.skip('Status line tools unavailable');
  const cwd = mkdtempSync(join(tmpdir(), 'agentvan-usage-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const config = join(cwd, 'config');
  mkdirSync(config);
  mkdirSync(join(cwd, '.claude'));
  let port: number | undefined;
  const adapter = createClaudeCodeAdapter({
    projectsDir: join(config, 'projects'),
    backupDir: cwd,
    mcpConfigPath: join(cwd, 'mcp.json'),
    pluginDir: cwd,
    usagePort: () => port,
  });
  const options = { cwd, sessionId: 'session', initialPrompt: '--settings' };
  const launch = () => adapter.buildLaunch(options).args;
  const original = launch();
  assert.deepEqual(original.slice(-2), ['--', '--settings']);
  port = 4777;
  assert.ok(launch().length > original.length);
  const { args } = adapter.buildLaunch({
    ...options,
    profile: 'custom',
    load: { ...profileSelection('full', null), offPlugins: ['example@local'] },
  });
  const flags = args.slice(0, args.indexOf('--'));
  assert.equal(flags.filter((flag) => flag === '--settings').length, 1);
  const { enabledPlugins, statusLine } = JSON.parse(flags[flags.indexOf('--settings') + 1]!);
  assert.deepEqual(enabledPlugins, { 'example@local': false });
  assert.match(statusLine.command, /127\.0\.0\.1:4777\/hooks\/claude-usage/);
  const input = JSON.stringify({
    workspace: 'private',
    rate_limits: {
      five_hour: { used_percentage: 17, resets_at: 1800000000, identity: 'private' },
      spend_limit: { amount: 40 },
    },
  });
  const filter = statusLine.command.match(/jq -c '([^']+)'/)[1];
  const body = execFileSync('/usr/bin/jq', ['-c', filter], { input, encoding: 'utf8' });
  assert.ok(!body.includes('private') && !body.includes('spend_limit'));
  assert.deepEqual(claudeUsage(JSON.parse(body), 5)?.windows, [{ minutes: 300, used: 17, resetsAt: 1800000000000 }]);
  for (const file of [
    join(config, 'settings.json'),
    join(cwd, '.claude/settings.local.json'),
    join(cwd, '.claude/settings.json'),
  ]) {
    writeFileSync(file, '{"statusLine":{"command":"custom"}}');
    assert.deepEqual(launch(), original);
    writeFileSync(file, '{');
    assert.deepEqual(launch(), original);
    writeFileSync(file, '{}');
  }
});
