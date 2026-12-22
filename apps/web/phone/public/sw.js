// Never cache sessions or put tool inputs, project names or messages on the lock screen.
const outcomes = {
  done: 'An agent finished a turn.',
  failed: 'An agent encountered an error.',
  stopped: 'An agent stopped before finishing.',
};

self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('push', (event) => {
  const { id, question, watch, result, chat } = event.data?.json() ?? {};
  event.waitUntil(
    self.registration.showNotification('AgentVan', {
      body: watch || (chat && result)
        ? outcomes[result]
        : question
          ? 'An agent has a question.'
          : id || chat
            ? 'An agent is waiting for permission.'
            : 'Test notification received.',
      icon: '/icon-192.png',
      tag: chat || watch || id,
      data: { id, watch, chat },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { id, watch, chat } = event.notification.data;
  const selection = chat ? { chat } : watch ? { watch } : id ? { request: id } : {};
  const target = chat || id || watch ? '/#' + new URLSearchParams(selection) : '/';
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const client = windows[0];
      if (!client) return self.clients.openWindow(target);
      await client.focus();
      client.postMessage(selection);
    })(),
  );
});
