// Never cache sessions or put tool inputs, project names or messages on the lock screen.
self.addEventListener('push', (event) => {
  const { id, question } = event.data?.json() ?? {};
  event.waitUntil(
    self.registration.showNotification('AgentVan', {
      body: question
        ? 'An agent has a question.'
        : id
          ? 'An agent is waiting for permission.'
          : 'Test notification received.',
      icon: '/icon-192.png',
      tag: id,
      data: { id },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = event.notification.data.id ? '/#request=' + encodeURIComponent(event.notification.data.id) : '/';
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const client = windows[0];
      if (!client) return self.clients.openWindow(target);
      await client.focus();
      client.postMessage({ request: event.notification.data.id });
    })(),
  );
});
