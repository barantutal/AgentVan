import test from 'node:test';
import assert from 'node:assert/strict';
import { PhoneOutbox } from '../phone/outbox.ts';

const chat = { id: 'a', grant: 'one', turnId: 'first', action: 'send' };

test('outbox holds only explicit text and consumes a single send across simultaneous refreshes', async () => {
  const box = new PhoneOutbox();
  assert.equal(box.add(chat, '/command'), false);
  assert.equal(box.add({ ...chat, action: 'decide' }, 'yes'), false);
  assert.equal(box.add({ ...chat, action: 'send-safe' }, 'next'), false);
  assert.ok(box.add(chat, 'one'));
  assert.ok(box.add(chat, 'two'));
  const posted = [];
  const push = async item => posted.push(item.text);
  await Promise.all([box.dispatch([chat], push), box.dispatch([chat], push)]);
  await box.dispatch([{ ...chat, turnId: 'new' }], push);
  assert.deepEqual(posted, ['one']);
  assert.equal(box.snapshot()[0].status, 'review');
  box.reconcile([{ ...chat, grant: 'replacement' }]);
  assert.deepEqual(box.snapshot(), []);
});

test('outbox never retries ambiguous delivery and allows unrelated chats to progress', async () => {
  const box = new PhoneOutbox();
  const other = { ...chat, id: 'b', canQueue: true, action: 'stop' };
  const chats = [chat, other];
  box.add(chat, 'test');
  box.add(other, 'next');
  let attempts = 0;
  await box.dispatch(chats, async () => { attempts++; throw new Error('timeout'); });
  assert.equal(box.snapshot()[0].status, 'unknown');
  await box.dispatch(chats, async item => { attempts++; assert.equal(item.action, 'queue'); });
  await box.dispatch(chats, async () => { attempts++; });
  assert.equal(attempts, 2);
  assert.equal(box.snapshot().length, 1);
  box.reconcile([]);
  assert.equal(box.snapshot().length, 0);
});

test('offline queue respects its capacity, removal, turn restrictions and access loss', async () => {
  const box = new PhoneOutbox();
  const working = { ...chat, action: 'stop', canQueue: true };
  for (let i = 0; i < 10; i++) assert.ok(box.add(working, 'queued ' + i));
  assert.equal(box.add(working, 'eleven'), false);
  box.remove(box.snapshot()[0].id);
  assert.equal(box.snapshot()[0].text, 'queued 1');
  let posts = 0;
  await box.dispatch([{ ...working, canQueue: false }], async () => posts++);
  assert.equal(box.snapshot()[0].status, 'review');
  await box.dispatch([working], async () => posts++);
  assert.equal(posts, 0);
  box.reconcile([]);
  assert.deepEqual(box.snapshot(), []);
});

test('losing access while sending discards the entry even if the network fails later', async () => {
  const box = new PhoneOutbox();
  box.add(chat, 'hello');
  const gate = Promise.withResolvers();
  const sending = box.dispatch([chat], () => gate.promise);
  assert.equal(box.snapshot()[0].status, 'sending');
  box.reconcile([]);
  gate.reject(new Error('offline'));
  await sending;
  assert.deepEqual(box.snapshot(), []);
});
