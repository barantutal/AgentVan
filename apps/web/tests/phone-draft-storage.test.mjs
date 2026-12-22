import test from 'node:test';
import assert from 'node:assert/strict';
import { PhoneDraftStorage } from '../src/phoneDraftStorage.ts';

const id = 'folder:chat';
const grants = new Map([[id, btoa('a'.repeat(32))]]);
function setup() {
  const files = new Map();
  const storage = {
    get length() { return files.size; },
    key: i => [...files.keys()][i],
    getItem: k => files.get(k),
    setItem: (k, v) => files.set(k, v),
    removeItem: k => files.delete(k),
  };
  const restored = [], failures = [];
  const open = () => new PhoneDraftStorage(() => storage, () => failures.push(true));
  const sync = (store, allowed = grants) => store.sync(allowed, () => undefined, (_, text) => restored.push(text));
  return { open, sync, files, restored, failures };
}

test('only authorized drafts survive a reload and clearing cancels pending writes', async () => {
  const { open, sync, files, restored, failures } = setup();
  const first = open();
  await first.write(id, 'ignored');
  assert.equal(files.size, 0);
  await sync(first);
  await first.write(id, 'bir taslak ✨');
  assert.equal(files.size, 1);
  assert.ok(![...files.values()][0].includes('taslak'));
  const next = open();
  await sync(next);
  assert.deepEqual(restored, ['bir taslak ✨']);
  const pending = next.write(id, 'later');
  await next.write(id, '');
  await pending;
  assert.equal(files.size, 0);
  assert.deepEqual(failures, []);
});

test('edited text wins over a late restore and revocation cancels saves', async () => {
  const { open, sync, files, restored } = setup();
  const first = open();
  await sync(first);
  await first.write(id, 'older');
  const next = open();
  await Promise.all([sync(next), next.write(id, 'edited')]);
  assert.deepEqual(restored, []);
  await sync(open());
  assert.deepEqual(restored, ['edited']);
  await Promise.all([next.write(id, 'waiting'), sync(next, new Map())]);
  assert.equal(files.size, 0);
});

test('rotated keys cannot restore saved text and unrelated storage survives', async () => {
  const { open, sync, files, restored, failures } = setup();
  files.set('agentvan.chatPins', '[]');
  const first = open();
  await sync(first);
  await first.write(id, 'older');
  await sync(open(), new Map([[id, btoa('b'.repeat(32))]]));
  assert.deepEqual(restored, []);
  assert.equal(failures.length, 1);
  assert.deepEqual([...files], [['agentvan.chatPins', '[]']]);
});
