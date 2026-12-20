/*
 * Service worker: keeps the app (including the ~13 MB OpenCV.js) cached on the device so later
 * visits load instantly and work offline. Stale-while-revalidate: serve from the cache, then
 * refresh the cache in the background, so a new deployment shows up on the following visit.
 */
const CACHE = 'b2c-calculator-v1';

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        for (const key of await caches.keys()) {
            if (key !== CACHE) await caches.delete(key);
        }
        await self.clients.claim();
    })());
});

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;

    event.respondWith((async () => {
        const cache = await caches.open(CACHE);
        const cached = await cache.match(request, { ignoreSearch: true });
        const network = fetch(request).then((response) => {
            if (response.ok) cache.put(request, response.clone());
            return response;
        });
        if (cached) {
            event.waitUntil(network.catch(() => {}));
            return cached;
        }
        return network;
    })());
});
