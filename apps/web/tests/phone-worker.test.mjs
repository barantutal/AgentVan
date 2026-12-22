import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../phone/public/sw.js', import.meta.url), 'utf8');

test('phone push preserves approvals and opens the followed session in a new or running app', async () => {
  const handlers = {};
  let notification;
  let target;
  let focused = false;
  let windows = [];
  const self = {
    addEventListener: (name, handler) => {
      handlers[name] = handler;
    },
    registration: {
      showNotification: (_, options) => {
        notification = options;
      },
    },
    clients: {
      matchAll: () => windows,
      openWindow: (url) => {
        target = url;
      },
    },
  };
  vm.runInNewContext(source, { self, URLSearchParams });
  const dispatch = async (name, event) => {
    let work;
    handlers[name]({
      ...event,
      waitUntil: (promise) => {
        work = promise;
      },
    });
    await work;
  };
  for (const [payload, expected, body] of [
    [{ chat: 'x' }, 'chat=x', /permission/],
    [{ chat: 'x', result: 'done' }, 'chat=x', /finished/],
    [{ chat: 'x', result: 'failed' }, 'chat=x', /error/],
    [{ chat: 'x', result: 'stopped' }, 'chat=x', /stopped/],
    [{ chat: 'y', question: true }, 'chat=y', /question/],
    [{ id: 'a' }, 'request=a', /permission/],
    [{ id: 'b', question: true }, 'request=b', /question/],
    [{ watch: 'c', result: 'done' }, 'watch=c', /finished/],
    [{ watch: 'd', result: 'failed' }, 'watch=d', /error/],
    [{ watch: 'e', result: 'stopped' }, 'watch=e', /stopped/],
  ]) {
    await dispatch('push', { data: { json: () => ({ ...payload, message: 'private' }) } });
    assert.match(notification.body, body);
    assert.ok(!JSON.stringify(notification).includes('private'));
    const click = () => dispatch('notificationclick', { notification: { ...notification, close() {} } });
    windows = [];
    await click();
    assert.equal(target, '/#' + expected);
    focused = false;
    windows = [
      {
        focus() {
          focused = true;
        },
        postMessage(data) {
          target = new URLSearchParams(data).toString();
        },
      },
    ];
    await click();
    assert.ok(focused);
    assert.equal(target, expected);
  }
});
