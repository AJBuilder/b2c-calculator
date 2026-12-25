/*
 * Installing the app, keeping it on the device for offline use, and updating it.
 * The service worker (sw.js) does the downloading; this is the part the user sees.
 */
(function () {
    'use strict';

    const byId = (id) => document.getElementById(id);
    const setStatus = (text) => { byId('app-status').textContent = text; };

    const isInstalled = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

    /* ----- Install button ----- */
    let installPrompt = null;

    // Chrome and Edge: offer the browser's own install dialog from a button.
    window.addEventListener('beforeinstallprompt', (event) => {
        event.preventDefault();
        installPrompt = event;
        byId('install-app').hidden = false;
    });
    window.addEventListener('appinstalled', () => { byId('install-app').hidden = true; });

    byId('install-app').addEventListener('click', () => {
        if (!installPrompt) return;
        installPrompt.prompt(); // Can be used only once; the browser sends a new event if it is dismissed.
        installPrompt = null;
        byId('install-app').hidden = true;
    });

    // iPhones and iPads have no install dialog, so explain where the option is.
    const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent)
        || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); // iPadOS poses as a Mac.
    byId('install-hint-ios').hidden = !isIos || isInstalled;

    if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;

    /* ----- Offline use and updates ----- */
    // Ask the browser not to clear the app's files when the device runs low on space.
    if (isInstalled && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

    let registration = null;
    let updating = false;

    function showState() {
        const hasUpdate = Boolean(registration.waiting && registration.active);
        byId('update-banner').hidden = !hasUpdate;
        byId('check-updates').hidden = !registration.active;
        if (hasUpdate) setStatus('Update ready.');
        else if (registration.installing) setStatus(registration.active ? 'Downloading update...' : 'Saving for offline use...');
        else if (registration.active) setStatus('Ready to use offline.');
        else setStatus('');
    }

    function followInstall() {
        const worker = registration.installing;
        showState();
        if (!worker) return;
        worker.addEventListener('statechange', () => {
            showState();
            // "redundant" before it was ever installed means that a download failed.
            if (worker.state === 'redundant' && !registration.waiting && !updating) {
                setStatus(registration.active ? 'Could not download the update.' : 'Could not save the app for offline use.');
            }
        });
    }

    async function checkForUpdates(byUser) {
        if (!registration) return;
        if (byUser) setStatus('Checking for updates...');
        try {
            await registration.update();
            showState();
            if (byUser && !registration.installing && !registration.waiting) setStatus('You have the latest version.');
        } catch (e) {
            if (byUser) setStatus('Could not check for updates. Are you offline?');
        }
    }

    byId('check-updates').addEventListener('click', () => checkForUpdates(true));

    byId('apply-update').addEventListener('click', () => {
        if (!registration.waiting) return;
        updating = true;
        registration.waiting.postMessage('activate-update');
    });
    // Reload into the new version, but only where the user asked for it: another tab may be mid-game.
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (updating) location.reload(); });

    window.addEventListener('load', async () => {
        try {
            registration = await navigator.serviceWorker.register('sw.js'); // Also checks for an update.
        } catch (err) {
            console.warn('Service worker not registered:', err);
            return;
        }
        registration.addEventListener('updatefound', followInstall);
        followInstall();
        // An installed app can stay open in the background for days, so check when it comes back too.
        document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdates(false); });
        window.addEventListener('online', () => checkForUpdates(false));
    });
}());
