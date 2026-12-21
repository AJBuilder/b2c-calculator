/*
 * Web Worker that runs city recognition off the main thread.
 * Several of these run in parallel (see recognizer.js); each one loads its own copy of OpenCV.js.
 *
 * Messages in:
 *   {type: 'init', opencvUrl, opencvFallbackUrl, templates}  Load OpenCV.js and keep the decoded templates.
 *   {type: 'orient', id, photo}                 Stage 1 -> {type: 'oriented', id, oriented, box, matches}
 *   {type: 'match', id, oriented, tileName}     Stage 2 -> {type: 'matched', id, tileName, candidates}
 *   {type: 'assemble', id, oriented, candidates}Stage 3 -> {type: 'result', id, grid, layout}
 *   {type: 'release'}                           Free the cached tile matcher.
 * Messages out also include {type: 'ready'}, {type: 'progress', id, ratio, message}
 * and {type: 'error', id, message}.
 */
/* global importScripts, CityRecognition */
importScripts('recognition.js');

let cvPromise = null;
let templates = null;
let matcher = null; // Tile matcher for the city currently being processed.
let matcherCity = null;

async function loadOpenCv(url, fallbackUrl) {
    try {
        importScripts(url);
    } catch (e) {
        // Some hosts' security policies refuse blob: scripts; load the file directly instead.
        if (!fallbackUrl || fallbackUrl === url) throw e;
        importScripts(fallbackUrl);
    }
    let cv = self.cv;
    if (cv instanceof Promise || (cv && typeof cv.then === 'function' && !cv.Mat)) {
        cv = await cv;
    } else if (!cv.Mat) {
        await new Promise(resolve => { cv.onRuntimeInitialized = resolve; });
    }
    return cv;
}

self.onmessage = async (event) => {
    const msg = event.data;
    try {
        if (msg.type === 'init') {
            templates = msg.templates;
            cvPromise = loadOpenCv(msg.opencvUrl, msg.opencvFallbackUrl);
            await cvPromise;
            self.postMessage({ type: 'ready' });
            return;
        }

        const cv = await cvPromise;
        if (msg.type === 'orient') {
            const { oriented, box, matches } = CityRecognition.orientCity(cv, msg.photo, templates, (ratio, message) => {
                self.postMessage({ type: 'progress', id: msg.id, ratio, message });
            });
            self.postMessage({ type: 'oriented', id: msg.id, oriented, box, matches }, [oriented.data.buffer]);
        } else if (msg.type === 'match') {
            if (matcherCity !== msg.id) {
                if (matcher) matcher.delete();
                matcher = CityRecognition.createTileMatcher(cv, msg.oriented);
                matcherCity = msg.id;
            }
            const candidates = matcher.match(msg.tileName, templates[msg.tileName]);
            self.postMessage({ type: 'matched', id: msg.id, tileName: msg.tileName, candidates });
        } else if (msg.type === 'release' || msg.type === 'assemble') {
            if (matcher) {
                matcher.delete();
                matcher = null;
                matcherCity = null;
            }
            if (msg.type === 'release') return;
            const { grid, layout } = CityRecognition.assembleCity(cv, msg.oriented, templates, msg.candidates, (ratio, message) => {
                self.postMessage({ type: 'progress', id: msg.id, ratio, message });
            });
            self.postMessage({ type: 'result', id: msg.id, grid, layout });
        }
    } catch (err) {
        // OpenCV.js can throw raw numbers (C++ exception pointers); give those a readable message.
        const message = typeof err === 'number' ? `OpenCV error ${err}` : ((err && err.message) || String(err));
        self.postMessage({ type: 'error', id: msg.id, message });
    }
};
