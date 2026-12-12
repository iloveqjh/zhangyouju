const CACHE = 'ledger-shell-v22';
const ASSETS = ['/', '/app.mjs', '/style.css', '/import-layout.css', '/manifest.webmanifest',
  '/assistant-view.mjs', '/assistant-demo.mjs', '/brief-grants.mjs', '/assistant.css', '/src/assistant.mjs',
  '/src/agent.mjs', '/src/memory.mjs', '/src/watch.mjs', '/src/receipts.mjs',
  '/src/batch.mjs', '/batch-view.mjs',
  '/watch-view.mjs', '/receipt-view.mjs', '/watch.css', '/receipt.css',
  '/company.css', '/company-view.mjs', '/company-demo.mjs', '/file-export.mjs', '/src/company.mjs', '/src/company-device.mjs',
  '/src/company-tax.mjs', '/src/company-assist.mjs', '/src/company-reports.mjs', '/src/company-bank-suggestions.mjs', '/src/company-bank-import.mjs',
  '/src/company-cash-movement.mjs',
  '/src/company-period-review.mjs',
  '/icon-192.png', '/icon-512.png', '/src/core.mjs', '/src/imports.mjs', '/src/reconciliation.mjs',
  '/src/xlsx.mjs', '/src/local.mjs'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(ASSETS)));
});

self.addEventListener('message', event => {
  if (event.data?.type === 'activate-ledger-update') event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith('ledger-shell-') && key !== CACHE).map(key => caches.delete(key))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  if (event.request.mode === 'navigate' && ['/', '/index.html'].includes(url.pathname)) {
    event.respondWith(caches.match('/', { cacheName: CACHE }).then(cached => cached ?? fetch(event.request)));
  } else if (ASSETS.includes(url.pathname)) {
    event.respondWith(caches.match(url.pathname, { cacheName: CACHE }).then(cached => cached ?? fetch(event.request)));
  }
});
