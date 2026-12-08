// Offline cache for the app code only. PDFs are stored separately in IndexedDB by the app.
const CACHE = 'viewer-v3';
const SHELL = [
  './', 'index.html', 'css/app.css', 'js/app.js', 'js/db.js', 'js/categories.js', 'js/config.js', 'js/lookup.js', 'js/viewer.js',
  'vendor/pdfjs/pdf.min.mjs', 'vendor/pdfjs/pdf.worker.min.mjs', 'minimeg.json',
  'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png'
];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
// Network first (so edits to minimeg.json / code show up), fall back to cache when offline.
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    fetch(req, { cache: 'no-cache' }).then(res => {   // revalidate, so a stale browser cache can never mix old and new files
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('index.html')))
  );
});
