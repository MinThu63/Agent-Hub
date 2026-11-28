// Agent Hub phone page, background worker: shows the notifications Agent Hub sends (an agent needs you, the PM replied,
// work finished or failed, the usage limit) and opens the right screen when one is tapped. Nothing else: no caching.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Agent Hub', {
    body: d.body || '', tag: d.tag || undefined, renotify: !!d.tag, icon: '/icon.png', badge: '/icon.png',
    data: { url: '/' + (d.url && d.url.startsWith('#') ? d.url : '') },
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) { try { await w.navigate(url); } catch {} return w.focus(); }
    return self.clients.openWindow(url);
  })());
});
