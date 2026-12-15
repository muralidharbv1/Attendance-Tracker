/* Attendance Tracker — offline shell + last-known-data service worker.
 * Bump VERSION only when the caching strategy itself changes, not for app edits:
 * the app shell is network-first and hashed assets are content-addressed. */
const VERSION = "viit-v1";
const SHELL = VERSION + "-shell";
const ASSETS = VERSION + "-assets";
const DATA = VERSION + "-api";
const KEEP = [SHELL, ASSETS, DATA];
const API_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // never show data older than 30 days

const OFFLINE_CORE = [
  "/",
  "/index.html",
  "/logo.png",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
];

function timedFetch(request, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return fetch(request, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL).then((cache) =>
      Promise.all(
        OFFLINE_CORE.map((url) =>
          cache.add(new Request(url, { cache: "reload" })).catch(() => null)
        )
      )
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(names.filter((n) => n.startsWith("viit-") && !KEEP.includes(n)).map((n) => caches.delete(n)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});

async function networkFirstNavigation(request) {
  try {
    const res = await timedFetch(request, 10000);
    if (res && res.ok) {
      const cache = await caches.open(SHELL);
      cache.put("/index.html", res.clone());
    }
    return res;
  } catch (err) {
    const cached = (await caches.match("/index.html")) || (await caches.match("/"));
    if (cached) return cached;
    return new Response(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<body style="background:#000;color:#EDEAE1;font:16px system-ui;padding:28px;text-align:center">' +
        "<h1 style=\"font-size:20px\">You are offline</h1><p>Open the app once while online — after that it works offline.</p>" +
        '<button onclick="location.reload()" style="margin-top:16px;padding:10px 18px;border-radius:10px;border:1px solid #2B2A23;background:#EDEAE1;color:#0B0B0B;font-weight:700">Retry</button>',
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
    );
  }
}

async function networkFirstApi(request) {
  const cache = await caches.open(DATA);
  try {
    const res = await fetch(request);
    if (res && res.ok) {
      const copy = res.clone();
      const headers = new Headers(copy.headers);
      headers.set("x-viit-cached-at", String(Date.now()));
      headers.delete("cache-control");
      headers.set("cache-control", "private, max-age=" + Math.floor(API_MAX_AGE_MS / 1000));
      cache.put(request, new Response(copy.body, { status: 200, headers }));
    }
    return res;
  } catch (err) {
    const hit = await cache.match(request);
    if (hit) {
      const age = Date.now() - Number(hit.headers.get("x-viit-cached-at") || 0);
      if (!age || age < API_MAX_AGE_MS) {
        const headers = new Headers(hit.headers);
        headers.set("x-viit-offline", "1");
        headers.set("x-viit-cached-at", String(Date.now() - (age || 0)));
        return new Response(hit.body, { status: 200, headers });
      }
    }
    return new Response(JSON.stringify({ error: "offline", message: "No connection and no saved data yet." }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  }
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res && res.ok) cache.put(request, res.clone());
  return res;
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(ASSETS);
  const hit = await cache.match(request);
  const update = fetch(request)
    .then((res) => {
      if (res && res.ok) cache.put(request, res.clone());
      return res;
    })
    .catch(() => null);
  return hit || update || Response.error();
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/__viit")) return;

  if (request.mode === "navigate") {
    event.respondWith(networkFirstNavigation(request));
    return;
  }
  if (url.pathname.startsWith("/api/")) {
    event.respondWith(networkFirstApi(request));
    return;
  }
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(cacheFirst(request, ASSETS));
    return;
  }
  if (url.pathname === "/sw.js" || url.pathname === "/manifest.webmanifest") {
    return;
  }
  event.respondWith(staleWhileRevalidate(request));
});
