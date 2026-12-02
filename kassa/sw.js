// Zorgt dat de kassa ook opent zonder verbinding.
// Eigen bestanden: eerst netwerk (zodat updates meteen binnenkomen), anders uit de cache.
// Bibliotheken van het CDN: uit de cache (versies liggen vast).
const CACHE = "kassa-v1";
const EIGEN = ["./", "index.html", "app.js", "style.css", "config.js", "manifest.json"];
const CDN = [
  "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/dist/umd/supabase.js",
  "https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js",
  "https://cdn.jsdelivr.net/npm/qrcode-generator@2.0.4/dist/qrcode.js"
];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll([...EIGEN, ...CDN])).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  if (url.origin === "https://cdn.jsdelivr.net") {
    e.respondWith(caches.match(req).then(r => r || fetch(req).then(res => {
      const kopie = res.clone(); caches.open(CACHE).then(c => c.put(req, kopie)); return res;
    })));
    return;
  }

  // Alleen eigen bestanden; database-verkeer en de NFC-stream niet aanraken
  if (url.origin !== self.location.origin || url.pathname.startsWith("/nfc/")) return;
  e.respondWith(fetch(req).then(res => {
    if (res.ok) { const kopie = res.clone(); caches.open(CACHE).then(c => c.put(req, kopie)); }
    return res;
  }).catch(() => caches.match(req, { ignoreSearch: true })));
});
