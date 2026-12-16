/* PIXELATE Studio service worker — offline app shell (stale-while-revalidate). */
const CACHE = "pixelate-studio-3.4.0-1";
const SHELL = [
  "./", "index.html", "studio.css", "app.js", "engine.js", "worker.js", "data.js", "gif.js", "native.js",
  "manifest.webmanifest", "icon-192.png", "icon-512.png",
];

self.addEventListener("install", (event) => {
  // cache: "reload" bypasses the HTTP cache so a new deploy never pins stale files.
  const fresh = SHELL.map((url) => new Request(url, { cache: "reload" }));
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(fresh)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const nav = req.mode === "navigate";
      const cached = await cache.match(req, { ignoreSearch: nav });
      // Revalidate against the server (ETag / Last-Modified) for the next visit.
      // Navigation requests can't be re-initialised, so refetch those by URL.
      const fresh = nav ? new Request(req.url, { cache: "no-cache", credentials: "same-origin" }) : new Request(req, { cache: "no-cache" });
      const network = fetch(fresh)
        .then((res) => {
          if (res && (res.ok || res.type === "opaque")) cache.put(req, res.clone());
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
