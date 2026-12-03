const CACHE_NAME = "pocketwise-app-shell-v1";
const APP_SHELL = "/";
const CORE_ASSETS = ["/manifest.webmanifest", "/icon-192.png", "/icon-512.png"];

function referencedAssets(html) {
  const assets = new Set(CORE_ASSETS);
  const references = /(?:src|href)=["']([^"']+)["']/g;
  for (const match of html.matchAll(references)) {
    try {
      const url = new URL(match[1], self.location.origin);
      if (url.origin === self.location.origin && /\.(?:js|css|png|svg|webmanifest|woff2?)$/i.test(url.pathname)) {
        assets.add(url.pathname + url.search);
      }
    } catch {
      // Ignore invalid asset references in the cached document.
    }
  }
  return assets;
}

async function cacheAppShell(response) {
  if (!response.ok) return;
  const html = await response.clone().text();
  const cache = await caches.open(CACHE_NAME);
  const assets = referencedAssets(html);
  await Promise.allSettled([...assets].map(async (asset) => {
    const assetResponse = await fetch(asset, { cache: "reload" });
    if (assetResponse.ok) await cache.put(asset, assetResponse);
  }));
  await cache.put(APP_SHELL, response.clone());
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const response = await fetch(APP_SHELL, { cache: "reload" });
    if (!response.ok) throw new Error("PocketWise app shell could not be cached.");
    await cacheAppShell(response);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((key) => key.startsWith("pocketwise-app-shell-") && key !== CACHE_NAME)
      .map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    const networkUpdate = fetch(request).then(async (response) => {
      if (response.ok) await cacheAppShell(response);
      return response;
    });
    event.waitUntil(networkUpdate.then(() => undefined).catch(() => undefined));
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(APP_SHELL);
      if (cached) return cached;
      try {
        return await networkUpdate;
      } catch {
        return new Response(
          "<!doctype html><html lang=\"en\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>PocketWise offline</title><body style=\"font:16px system-ui;background:#262626;color:#fff;padding:2rem\"><h1>PocketWise is offline</h1><p>Connect once to finish preparing this device for offline use, then reopen the app.</p></body></html>",
          { status: 503, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
    })());
    return;
  }

  if (/\.(?:js|css|png|svg|webmanifest|woff2?)$/i.test(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone());
      return response;
    })());
  }
});
