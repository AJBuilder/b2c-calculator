/*
 * Service worker: installs the whole app (including the ~13 MB OpenCV.js) on the device, so it runs
 * without internet.
 *
 * tools/build-site.js fills in FILES with the SHA-256 of every file of the site. Any change to the site
 * therefore changes this script, which is how the browser notices an update. The new version is then
 * downloaded in full next to the old one, and takes over when the user accepts it (see pwa.js), so the
 * app never runs a mix of two versions.
 *
 * Files are cached under their path plus hash: an update only downloads the files that changed, and a
 * download that was cut off continues with the files that are still missing.
 *
 * Run from the source tree (npm start), FILES is empty and nothing is cached.
 */
const FILES = {/* Filled in by tools/build-site.js: 'path': 'base64 SHA-256' */};
const CACHE = 'b2c-calculator-files';
const LEGACY_CACHE = 'b2c-calculator-v1';

const cacheKey = (path) => new URL(`${path}?sha256=${encodeURIComponent(FILES[path])}`, self.registration.scope).href;

async function download() {
    const cache = await caches.open(CACHE);
    await Promise.all(Object.entries(FILES).map(async ([path, hash]) => {
        if (await cache.match(cacheKey(path))) return;
        // The integrity check fails the install if the host still serves the previous deployment's file;
        // the browser tries again at the next update check.
        const response = await fetch(new URL(path, self.registration.scope), { cache: 'no-cache', integrity: `sha256-${hash}` });
        if (!response.ok) throw new Error(`Could not download ${path}: ${response.status}`);
        await cache.put(cacheKey(path), response);
    }));
}

async function removeOldFiles() {
    await caches.delete(LEGACY_CACHE);
    const cache = await caches.open(CACHE);
    const current = new Set(Object.keys(FILES).map(cacheKey));
    for (const request of await cache.keys()) {
        if (!current.has(request.url)) await cache.delete(request);
    }
}

self.addEventListener('install', (event) => event.waitUntil((async () => {
    await download();
    // The first release's pages cannot ask the user to update, so replace that one straight away.
    if (await caches.has(LEGACY_CACHE)) self.skipWaiting();
})()));

self.addEventListener('activate', (event) => event.waitUntil(removeOldFiles().then(() => self.clients.claim())));

self.addEventListener('message', (event) => {
    if (event.data === 'activate-update') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);
    if (event.request.method !== 'GET' || !url.href.startsWith(self.registration.scope)) return;
    const path = url.pathname.slice(new URL(self.registration.scope).pathname.length) || 'index.html';
    if (!Object.hasOwn(FILES, path)) return;

    event.respondWith((async () => {
        const cache = await caches.open(CACHE);
        return (await cache.match(cacheKey(path))) || fetch(event.request);
    })());
});
