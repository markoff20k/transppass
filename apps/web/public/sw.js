/* global self, URL */
/*
 * Aviso no celular com o sistema fechado (Web Push). Com o sistema aberto e na
 * frente, o toast da própria tela já avisa: aqui não repete.
 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Transppass PCM', body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (windows.some((w) => w.visibilityState === 'visible' && w.focused)) return;
      const critical = data.severity === 'critical';
      await self.registration.showNotification(data.title || 'Transppass PCM', {
        body: data.body || '',
        tag: data.tag,
        renotify: Boolean(data.tag) && critical,
        requireInteraction: critical,
        icon: '/icon-192.png',
        badge: '/icon-badge.png',
        data: { href: data.href || '/' },
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const href = (event.notification.data && event.notification.data.href) || '/';
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const w of windows) {
        if (new URL(w.url).origin === self.location.origin) {
          await w.focus();
          if ('navigate' in w) await w.navigate(href).catch(() => undefined);
          return;
        }
      }
      await self.clients.openWindow(href);
    })(),
  );
});
