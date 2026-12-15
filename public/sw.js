/* Service worker: caches only the static app shell. API responses, SSE and mutations are never cached. */
'use strict';

var CACHE_NAME = 'cnc-downtime-shell-v1';
var SHELL = [
  '/',
  '/index.html',
  '/css/app.css',
  '/js/app.js',
  '/js/idb.js',
  '/js/taxonomy.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png'
];
var STATIC_PREFIXES = ['/css/', '/js/', '/icons/'];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll(SHELL);
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (key) { return key !== CACHE_NAME; }).map(function (key) {
        return caches.delete(key);
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return; // never cache mutations
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // API endpoints (/health, /auth/*, /tags, /sync, /stops*, /reports/*, /events, ...) are never cached.
  var isStatic = STATIC_PREFIXES.some(function (prefix) { return url.pathname.indexOf(prefix) === 0; }) ||
    url.pathname === '/manifest.webmanifest';
  if (isStatic) {
    event.respondWith(cacheFirst(req));
    return;
  }

  // App shell navigation: try the network, fall back to the cached page when offline.
  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
    event.respondWith(
      fetch(req).then(function (res) {
        return res;
      }).catch(function () {
        return caches.match('/index.html');
      })
    );
  }
  // Everything else (API, SSE) falls through to the network untouched.
});

function cacheFirst(req) {
  return caches.match(req).then(function (hit) {
    if (hit) return hit;
    return fetch(req).then(function (res) {
      if (res && res.ok) {
        var copy = res.clone();
        caches.open(CACHE_NAME).then(function (cache) { cache.put(req, copy); });
      }
      return res;
    });
  });
}
