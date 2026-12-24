import assert from 'node:assert/strict';
import test from 'node:test';
import { composerCommands, searchCommands, typedAppCommand } from '../src/chatCommands.ts';

const names = ['model', 'permissions', 'tools', 'new', 'handoff'];

test('AgentVan commands are available without a provider catalog and keep disabled reasons', () => {
  const commands = composerCommands([], { tools: 'Read only', handoff: 'No chat' });
  assert.deepEqual(commands.map(c => c.name), names);
  assert.ok(commands.every(c => c.source === 'app'));
  assert.equal(commands.find(c => c.name === 'tools').unavailable, 'Read only');
  assert.equal(commands.find(c => c.name === 'handoff').unavailable, 'No chat');
});

test('provider commands cannot replace local actions or claim to be AgentVan', () => {
  const commands = composerCommands([
    { name: 'MODEL', description: 'Override' },
    { name: 'goal', hint: '<objective>', source: 'app' },
    { name: 'new chat' },
    { name: 'Goal' },
  ], {});
  assert.deepEqual(commands.map(c => c.name), [...names, 'goal']);
  assert.equal(commands[0].source, 'app');
  assert.deepEqual(commands.at(-1), { name: 'goal', hint: '<objective>', source: 'provider' });
});

test('command search keeps the full list and prioritizes exact names, prefixes, then descriptions', () => {
  const commands = composerCommands([
    { name: 'load', description: 'Open a plan' }, { name: 'replan' },
    { name: 'planning' }, { name: 'plan' }, { name: 'compact' },
  ], {});
  assert.equal(searchCommands(commands, '').length, 10);
  assert.deepEqual(searchCommands(commands, 'PLAN').map(c => c.name), ['plan', 'planning', 'replan', 'load']);
  assert.equal(searchCommands(commands, 'reasoning')[0].name, 'model');
  assert.deepEqual(searchCommands(commands, 'xyz'), []);
});

test('manual submission recognizes only complete leading AgentVan tokens', () => {
  for (const name of names) {
    assert.deepEqual(typedAppCommand('/' + name), { name, rest: '' });
    assert.deepEqual(typedAppCommand('/' + name.toUpperCase() + ' draft\nmore'), { name, rest: 'draft\nmore' });
  }
  for (const text of ['/', '/mod', '/model.json', '/tools/bin', 'see /model', '/goal', '/compact', '/skill:Docs']) {
    assert.equal(typedAppCommand(text), undefined);
  }
});
