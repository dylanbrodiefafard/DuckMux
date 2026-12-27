// Service worker: keeps the page's own files on the phone, so opening the app doesn't
// wait for a dozen requests through the login. The server fills in VERSION and FILES
// (see service_worker in server.py). Only app code is stored: /api and /ws always go
// to the server, which checks the login itself.
const VERSION = "__VERSION__";
const FILES = __FILES__;
const CACHE = `duckmux-${VERSION}`;

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(FILES.map(async (path) => {
      const r = await fetch(path, { cache: "reload", credentials: "same-origin" });
      // Logged out, a request ends at the login page: never store that as the app.
      if (!r.ok || r.redirected) throw new Error(`${path}: ${r.status}`);
      await cache.put(path, r);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  // /?login=1 has to reach the server: that's how the page gets you to the Google login.
  const page = url.pathname === "/" && !url.searchParams.has("login");
  if (!page && !url.pathname.startsWith("/static/")) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    return await cache.match(page ? "/" : url.pathname) || fetch(e.request);
  })());
});

// Notifications (push.py on the server sends them). One per window: a new one takes the place
// of the last. A browser that gets a push has to show something.
self.addEventListener("push", (e) => {
  let m = {};
  try { m = e.data.json(); } catch { /* show it without details */ }
  e.waitUntil(self.registration.showNotification(m.title || "An agent is waiting for you", {
    body: m.body || "", tag: m.tag || "wait", renotify: true, icon: "/static/icon-192.png", badge: "/static/badge.png",
    data: { host: m.host, win: m.win },
  }));
});

// To that window: in the app if it's open, else by opening it.
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const { host, win } = e.notification.data || {};
  e.waitUntil((async () => {
    const [open] = await self.clients.matchAll({ type: "window" });
    if (open) {
      if (host) open.postMessage({ go: { host, win } });
      try { await open.focus(); return; } catch { /* not allowed: open a new one */ }
    }
    await self.clients.openWindow(host ? `/?${new URLSearchParams({ host, win })}` : "/");
  })());
});
