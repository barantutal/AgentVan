import assert from 'node:assert/strict';
import test from 'node:test';
import { failure, ToolFailures, toolSignature, warning } from './loop-warning.ts';

test('check thresholds include the boundary, deduplicate and preserve commit evidence', () => {
  const first = failure(undefined, 'check', 'A', '1', 0, 'a');
  const second = failure(first, 'check', 'A', '2', 300000, 'b');
  assert.equal(warning(second, 'check', 'Check'), undefined);
  assert.equal(failure(second, 'check', 'A', '2', 300001), second);
  const third = failure(second, 'check', 'A', '3', 600000, 'c');
  assert.deepEqual(warning(third, 'check', 'Check')?.samples.map(s => s.commit), ['a', 'b', 'c']);
  assert.equal(failure(third, 'check', 'A', '4', 600001).id, third.id);
  assert.equal(failure(second, 'check', 'A', '3', 600001).failures.length, 2);
  assert.equal(failure(second, 'check', 'B', '3', 600000).failures.length, 1);
});

test('tool windows require five distinct matched failures within two minutes and reset on progress', () => {
  assert.deepEqual(toolSignature('other', { value: 'x' }), {});
  assert.deepEqual(toolSignature('read', undefined), {});
  const tracker = new ToolFailures();
  const fail = (n: number, at: number) => {
    tracker.start(String(n), 'call');
    return tracker.finish(String(n), 'Failed', at);
  };
  for (let n = 0; n < 4; n++) assert.equal(fail(n, n * 1000), undefined);
  assert.equal(fail(3, 3500), undefined);
  assert.equal(tracker.finish('unknown', 'Failed', 4000), undefined);
  assert.equal(fail(4, 120001), undefined);
  const alert = fail(5, 120002);
  assert.equal(alert?.samples.length, 5);
  assert.equal(fail(6, 120003)?.id, alert?.id);
  tracker.start('7', 'call');
  assert.equal(tracker.finish('7', 'Completed', 120004), undefined);
  for (let n = 8; n < 12; n++) assert.equal(fail(n, 120004 + n), undefined);
  tracker.reset();
  assert.equal(fail(12, 120020), undefined);
});
