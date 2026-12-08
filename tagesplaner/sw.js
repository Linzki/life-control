/* Offline-Speicher und Mitteilungen für den Tagesplaner */
var CACHE = 'tagesplaner-v3';
var FILES = ['./', 'index.html', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-180.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(FILES); }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
/* Erst das Netz (damit Neues ankommt), sonst der gespeicherte Stand */
self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET') return;
  var url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  e.respondWith(fetch(e.request).then(function (r) {
    var copy = r.clone();
    caches.open(CACHE).then(function (c) { c.put(e.request, copy); });
    return r;
  }).catch(function () { return caches.match(e.request).then(function (m) { return m || caches.match('index.html'); }); }));
});
/* Push vom Cloudflare-Worker: immer eine sichtbare Mitteilung zeigen (iOS verlangt das) */
self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { title: 'Tagesplaner', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Tagesplaner', {
    body: d.body || '',
    tag: d.tag || 'tp',
    renotify: true,
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    data: { url: './?jetzt=1' }
  }));
});
/* Antippen: App öffnen und zum aktuellen Block (Seite "Jetzt") springen */
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    if (list.length) {
      list[0].postMessage({ type: 'jetzt' });
      return list[0].focus();
    }
    return self.clients.openWindow('./?jetzt=1');
  }));
});
