import test from 'node:test';
import assert from 'node:assert/strict';
import { mobileSnapshot } from '../phone/native.ts';

test('native switcher exposes only active chat labels and aggregate workload', () => {
  const chats = [
    { id: '1', title: 'Fix', project: 'private', grant: 'private', status: 'approval', action: 'decide' },
    { id: '2', project: 'App', model: 'private', status: 'working' },
    { id: '3', title: 'private', archived: true, status: 'ready' },
  ];
  assert.deepEqual(mobileSnapshot(chats, 100), {
    updated: 100, waiting: 1, working: 1,
    rows: [{ id: '1', title: 'Fix', status: 'Needs you' }, { id: '2', title: 'App', status: 'working' }],
  });
});
