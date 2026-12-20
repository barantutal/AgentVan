import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createEmptyTask,
  findOverlappingPairs,
  formatCommandArgs,
  parseCommandArgs,
  parseOwnsInput,
  renameTaskId,
  reorderTasks,
  validatePlanDraft,
} from '../src/planEditing.ts';

const task = (over = {}) => ({
  id: 'backend',
  agent: 'claude-code',
  model: '',
  effort: '',
  brief: 'Implement endpoint',
  reason: 'Owns API module',
  owns: ['src/api'],
  dependsOn: [],
  acceptance: 'API tests pass',
  ...over,
});

test('parseCommandArgs & formatCommandArgs round-trip quoted arguments cleanly', () => {
  assert.deepEqual(parseCommandArgs('npm run test -- --grep "auth flow"'), ['npm', 'run', 'test', '--', '--grep', 'auth flow']);
  assert.deepEqual(parseCommandArgs("pytest -k 'edge case' src/my\\ file.py"), ['pytest', '-k', 'edge case', 'src/my file.py']);
  assert.equal(formatCommandArgs(['npm', 'test', '--', 'src/my file.test.ts']), 'npm test -- "src/my file.test.ts"');
  assert.deepEqual(parseCommandArgs(formatCommandArgs(['node', '-e', 'console.log("hi")'])), ['node', '-e', 'console.log("hi")']);
});

test('parseOwnsInput trims trailing slashes and deduplicates paths', () => {
  assert.deepEqual(parseOwnsInput('src/api/, tests/api.test.ts\nsrc/api/'), ['src/api', 'tests/api.test.ts']);
  assert.deepEqual(parseOwnsInput(' . , '), ['.']);
});

test('findOverlappingPairs flags concurrent overlapping tasks but allows sequential dependencies', () => {
  const parallel = [
    task({ id: 'a', owns: ['src/api'] }),
    task({ id: 'b', owns: ['src/api/routes.ts'] }),
    task({ id: 'c', owns: [] }),
  ];
  assert.deepEqual(findOverlappingPairs(parallel), [['a', 'b']]);

  const sequential = [
    task({ id: 'a', owns: ['src/api'] }),
    task({ id: 'b', owns: ['src/api/routes.ts'], dependsOn: ['a'] }),
  ];
  assert.deepEqual(findOverlappingPairs(sequential), []);
});

test('renameTaskId cascades updates into downstream dependsOn lists', () => {
  const list = [
    task({ id: 'api' }),
    task({ id: 'ui', owns: ['web'], dependsOn: ['api'] }),
  ];
  const renamed = renameTaskId(list, 0, 'Billing API!');
  assert.equal(renamed[0].id, 'billing-api-');
  assert.deepEqual(renamed[1].dependsOn, ['billing-api-']);
});

test('reorderTasks prunes forward dependency references that become invalid', () => {
  const list = [
    task({ id: 'first' }),
    task({ id: 'second', owns: ['web'], dependsOn: ['first'] }),
  ];
  const swapped = reorderTasks(list, 1, 0);
  assert.deepEqual(swapped.map((t) => t.id), ['second', 'first']);
  assert.deepEqual(swapped[0].dependsOn, []);
});

test('validatePlanDraft mirrors daemon validation rules and createEmptyTask yields valid unique slugs', () => {
  const t1 = task({ id: 'task-1' });
  const t2 = createEmptyTask([t1], 'codex');
  assert.equal(t2.id, 'task-2');
  assert.equal(t2.agent, 'codex');

  const valid = validatePlanDraft(
    { tasks: [t1, { ...t2, brief: 'Build UI', owns: ['web'] }], checks: [['npm', 'test']] },
    ['claude-code', 'codex'],
  );
  assert.deepEqual(valid, []);

  const invalid = validatePlanDraft(
    {
      tasks: [
        task({ id: 'Bad_ID', owns: ['../escape', '/abs'], brief: '', agent: 'gemini' }),
      ],
      checks: [[]],
    },
    ['claude-code'],
  );
  assert.ok(invalid.some((m) => m.includes('lowercase letter')));
  assert.ok(invalid.some((m) => m.includes('repo-relative')));
  assert.ok(invalid.some((m) => m.includes('Brief is required')));
  assert.ok(invalid.some((m) => m.includes('not enabled')));
  assert.ok(invalid.some((m) => m.includes('non-empty')));
});
