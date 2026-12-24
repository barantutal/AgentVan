import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openDb } from './db.ts';
import { ExternalHooksError, ExternalHooksManager } from './external-hooks.ts';

function makeFixture(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'agentvan-ext-hooks-'));
  const db = openDb(':memory:');
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const home = path.join(root, 'agentvan-home');
  const claudeSettingsPath = path.join(root, 'claude', 'settings.json');
  const geminiSettingsPath = path.join(root, 'gemini', 'settings.json');
  const codexConfigPath = path.join(root, 'codex', 'config.toml');
  const antigravityPluginDir = path.join(root, 'agy-plugin');

  const manager = new ExternalHooksManager({
    home,
    port: 4777,
    db,
    enabled: () => true,
    isCliInstalled: () => true,
    claudeSettingsPath,
    geminiSettingsPath,
    codexConfigPath,
    antigravityPluginDir,
  });
  return { root, home, claudeSettingsPath, geminiSettingsPath, codexConfigPath, antigravityPluginDir, manager };
}

test('Claude Code external hooks install with backup, preserve user hooks, and uninstall cleanly', (t) => {
  const { claudeSettingsPath, manager } = makeFixture(t);
  fs.mkdirSync(path.dirname(claudeSettingsPath), { recursive: true });
  const initial = {
    theme: 'dark',
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: 'echo user-stop-hook' }] }],
    },
  };
  fs.writeFileSync(claudeSettingsPath, JSON.stringify(initial, null, 2));

  assert.equal(manager.status().agents.find((a) => a.agent === 'claude-code')?.installed, false);

  const afterInstall = manager.apply('claude-code', 'install');
  const claude = afterInstall.agents.find((a) => a.agent === 'claude-code')!;
  assert.equal(claude.installed, true);
  assert.ok(claude.backupPath && fs.existsSync(claude.backupPath));
  assert.deepEqual(JSON.parse(fs.readFileSync(claude.backupPath, 'utf8')), initial);

  const written = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
  assert.equal(written.theme, 'dark');
  assert.equal(written.hooks.Stop.length, 2);
  assert.equal(written.hooks.Stop[0].hooks[0].command, 'echo user-stop-hook');
  assert.match(written.hooks.Stop[1].hooks[0].command, /external-hook\.sh.*claude-code/);

  // Re-installing is idempotent (no duplicate entries).
  manager.apply('claude-code', 'install');
  const writtenAgain = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
  assert.equal(writtenAgain.hooks.Stop.length, 2);

  // Uninstalling removes only AgentVan entries and preserves the user's hook.
  const afterUninstall = manager.apply('claude-code', 'uninstall');
  assert.equal(afterUninstall.agents.find((a) => a.agent === 'claude-code')?.installed, false);
  const cleaned = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
  assert.equal(cleaned.theme, 'dark');
  assert.deepEqual(cleaned.hooks, initial.hooks);
});

test('malformed user settings file is reported as warning and never overwritten', (t) => {
  const { claudeSettingsPath, manager } = makeFixture(t);
  fs.mkdirSync(path.dirname(claudeSettingsPath), { recursive: true });
  fs.writeFileSync(claudeSettingsPath, '{ not valid json');

  const claude = manager.status().agents.find((a) => a.agent === 'claude-code')!;
  assert.equal(claude.installed, false);
  assert.match(claude.warning ?? '', /Could not parse/);
  assert.throws(() => manager.apply('claude-code', 'install'), ExternalHooksError);
  assert.equal(fs.readFileSync(claudeSettingsPath, 'utf8'), '{ not valid json');
});

test('Gemini and Antigravity external hooks install/uninstall and Codex provides a snippet', (t) => {
  const { geminiSettingsPath, codexConfigPath, antigravityPluginDir, manager } = makeFixture(t);

  // Gemini
  const gemInstalled = manager.apply('gemini', 'install');
  assert.equal(gemInstalled.agents.find((a) => a.agent === 'gemini')?.installed, true);
  const gemJson = JSON.parse(fs.readFileSync(geminiSettingsPath, 'utf8'));
  assert.equal(gemJson.hooksConfig.enabled, true);
  assert.match(gemJson.hooks.AfterAgent[0].hooks[0].command, /external-hook\.sh.*gemini/);
  const gemUninstalled = manager.apply('gemini', 'uninstall');
  assert.equal(gemUninstalled.agents.find((a) => a.agent === 'gemini')?.installed, false);

  // Antigravity
  const agyInstalled = manager.apply('antigravity', 'install');
  assert.equal(agyInstalled.agents.find((a) => a.agent === 'antigravity')?.installed, true);
  assert.equal(manager.isAntigravityExternalEnabled(), true);
  const agyHooks = fs.readFileSync(path.join(antigravityPluginDir, 'hooks.json'), 'utf8');
  assert.match(agyHooks, /external-hook\.sh/);
  // PreToolUse review hook stays strictly guarded by AGENTVAN_TERMINAL_ID.
  assert.match(agyHooks, /AGENTVAN_TERMINAL_ID/);
  const agyUninstalled = manager.apply('antigravity', 'uninstall');
  assert.equal(agyUninstalled.agents.find((a) => a.agent === 'antigravity')?.installed, false);
  assert.equal(manager.isAntigravityExternalEnabled(), false);

  // Codex snippet mode
  const codex = manager.status().agents.find((a) => a.agent === 'codex')!;
  assert.equal(codex.mode, 'snippet');
  assert.equal(codex.installed, false);
  assert.match(codex.snippet ?? '', /hooks\.PermissionRequest/);
  assert.throws(() => manager.apply('codex', 'install'), ExternalHooksError);

  fs.mkdirSync(path.dirname(codexConfigPath), { recursive: true });
  fs.writeFileSync(codexConfigPath, codex.snippet!);
  assert.equal(manager.status().agents.find((a) => a.agent === 'codex')?.installed, true);
});

test('external-hook.sh skips AgentVan-managed environments and clears port file cleanly', (t) => {
  const { manager } = makeFixture(t);
  manager.ensureRuntimeFiles();
  assert.equal(fs.readFileSync(manager.portFilePath, 'utf8').trim(), '4777');

  // Managed Chat/Orchestrator process must exit 0 without output for Claude Code, or {} for Gemini.
  const claudeOut = execFileSync(manager.wrapperPath, ['claude-code'], {
    env: { ...process.env, AGENTVAN_MANAGED: '1' },
    encoding: 'utf8',
  });
  assert.equal(claudeOut, '');

  const geminiOut = execFileSync(manager.wrapperPath, ['gemini'], {
    env: { ...process.env, AGENTVAN_TERMINAL_ID: 't12345678' },
    encoding: 'utf8',
  });
  assert.equal(geminiOut, '{}');

  manager.clearPortFile();
  assert.equal(fs.existsSync(manager.portFilePath), false);
});
