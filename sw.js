// Service Worker «MiniNews». Версия кэша поднимается вручную при каждом релизе.
"use strict";

var CACHE = "mininews-v29";
var RUNTIME = "mininews-runtime-v1";

var PRECACHE = [
  "./",
  "./index.html",
  "./css/style.css",
  "./js/feeds.js",
  "./js/firebase-config.js",
  "./js/app.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png"
];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) { return cache.addAll(PRECACHE); }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        if (key !== CACHE && key !== RUNTIME) return caches.delete(key);
        return null;
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") return;

  // Навигация: сеть первой, откат на index.html (офлайн-оболочка)
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req).catch(function () {
        return caches.open(CACHE).then(function (cache) { return cache.match("./index.html"); });
      })
    );
    return;
  }

  var url = new URL(req.url);

  // Своя статика: кэш первой с фоновым обновлением
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.open(CACHE).then(function (cache) {
        return cache.match(req).then(function (cached) {
          var net = fetch(req).then(function (resp) {
            if (resp && resp.ok) cache.put(req, resp.clone());
            return resp;
          }).catch(function () { return cached; });
          return cached || net;
        });
      })
    );
    return;
  }

  // Кросс-доменные запросы (RSS-прокси): сеть первой, откат в runtime-кэш
  event.respondWith(
    caches.open(RUNTIME).then(function (cache) {
      return fetch(req).then(function (resp) {
        if (resp && (resp.ok || resp.type === "opaque")) cache.put(req, resp.clone());
        return resp;
      }).catch(function () { return cache.match(req); });
    })
  );
});
