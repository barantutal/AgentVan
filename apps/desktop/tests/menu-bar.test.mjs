import assert from 'node:assert/strict';
import test from 'node:test';
import { activityMenu } from '../src/menu-bar.js';

test('quick launch only offers installed agents, sends opaque project IDs and disappears offline', () => {
  const details = { installed: ['codex'], today: 'Today · 20 tokens · Cost unavailable',
    projects: [{ id: 'chat:c', label: 'App', cwd: '/private/path', role: 'quit' }] };
  const actions = [];
  const { template } = activityMenu([], () => {}, action => actions.push(action), details);
  assert.equal(template.find(item => item.label === details.today).enabled, false);
  const launch = template.find(item => item.label === 'Start Agent');
  assert.deepEqual(launch.submenu.map(item => item.label), ['Codex']);
  const projects = launch.submenu[0].submenu;
  projects[0].click();
  projects.at(-1).click();
  assert.deepEqual(actions, [
    { kind: 'launch', agent: 'codex', project: 'chat:c' },
    { kind: 'launch', agent: 'codex' },
  ]);
  assert.ok(!activityMenu(null, assert.fail, assert.fail, details).template.some(item => item.submenu));
});

test('waiting rows come first, keep their targets and never accept native actions from the renderer', () => {
  const opened = [];
  const { title, tooltip, template } = activityMenu([
    { kind: 'terminal', id: 'one', waiting: false, label: 'Codex · API' },
    { kind: 'session', id: 'ext', waiting: false, label: 'Claude Code · API · iTerm2' },
    { kind: 'chat', id: 'two', waiting: true, label: 'Claude\n\u202eCode', role: 'quit' },
    { kind: 'orchestration', id: 'three', waiting: false, label: 'a'.repeat(90) + ' · 8m' },
    { kind: 'quit', id: 'bad', waiting: true, label: 'Exit' }, null,
  ], () => opened.push('home'), target => opened.push(target));
  assert.equal(title, '▶ 3  ! 1');
  assert.equal(tooltip, 'AgentVan · 3 running · 1 waiting for you');
  assert.equal(template[0].label, 'Waiting for you (1)');
  assert.equal(template[1].label, 'Claude Code');
  assert.equal(template[1].role, undefined);
  assert.equal(template[3].label, 'Running (3)');
  assert.equal(template[6].label, 'a'.repeat(39) + '…' + 'a'.repeat(19) + ' · 8m');
  template[1].click();
  template[4].click();
  template[5].click();
  template.at(-2).click();
  assert.deepEqual(opened, [
    { kind: 'chat', id: 'two' },
    { kind: 'terminal', id: 'one' },
    { kind: 'session', id: 'ext' },
    'home',
  ]);
  assert.equal(template.at(-1).role, 'quit');
});

test('idle and disconnected are distinct and neither has stale navigation targets', () => {
  for (const [rows, title, message] of [[[], '', 'No active agents'], [null, '–', 'Disconnected']]) {
    const menu = activityMenu(rows, () => {}, assert.fail);
    assert.equal(menu.title, title);
    assert.deepEqual(menu.template[0], { label: message, enabled: false });
    assert.deepEqual(menu.template.filter(item => item.click).map(item => item.label), ['Open AgentVan']);
  }
});
