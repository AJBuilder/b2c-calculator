/*
 * Main-thread side of city recognition: decodes images and spreads the work over a small
 * pool of Web Workers (recognition-worker.js), reporting progress as it goes.
 *
 *   const recognizer = new Recognizer();
 *   recognizer.start();                       // Loads OpenCV.js in the background (uses hundreds of MB).
 *   const { grid, oriented, layout } = await recognizer.recognize(file, onProgress, onStep);
 *   recognizer.stop();                        // Frees all of that; start() or recognize() loads it again.
 */
/* global CityRecognition */
(function () {
    'use strict';

    const OPENCV_URL = 'static/vendor/opencv.js';
    const WORKER_URL = 'static/scripts/recognition-worker.js';
    const MAX_PHOTO_SIDE = 2000; // The city is shrunk to 500 px wide anyway; this just saves memory.

    /** Decode an image Blob/File into ImageData, optionally shrinking it so its longest side is maxSide. */
    async function decodeImage(blob, maxSide) {
        let source;
        if (typeof createImageBitmap === 'function') {
            try {
                source = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
            } catch (e) {
                source = await createImageBitmap(blob);
            }
        } else {
            source = await new Promise((resolve, reject) => {
                const img = new Image();
                img.onload = () => resolve(img);
                img.onerror = () => reject(new Error('Could not read the image.'));
                img.src = URL.createObjectURL(blob);
            });
        }
        const srcWidth = source.naturalWidth || source.width;
        const srcHeight = source.naturalHeight || source.height;
        const scale = maxSide ? Math.min(1, maxSide / Math.max(srcWidth, srcHeight)) : 1;
        const width = Math.round(srcWidth * scale);
        const height = Math.round(srcHeight * scale);

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(source, 0, 0, width, height);
        if (source.close) source.close();
        if (source.src) URL.revokeObjectURL(source.src);
        const data = ctx.getImageData(0, 0, width, height);
        return { width: data.width, height: data.height, data: data.data };
    }

    async function loadTemplates() {
        const entries = await Promise.all(Object.entries(CityRecognition.templatePaths()).map(async ([name, path]) => {
            const response = await fetch(path);
            if (!response.ok) throw new Error(`Could not load ${path}`);
            return [name, await decodeImage(await response.blob())];
        }));
        return Object.fromEntries(entries);
    }

    /** Fetch OpenCV.js once and hand it to every worker as a blob URL, so it is downloaded only once. */
    async function openCvUrl() {
        const absolute = new URL(OPENCV_URL, document.baseURI).href;
        try {
            const response = await fetch(absolute);
            if (!response.ok) throw new Error(response.statusText);
            return URL.createObjectURL(await response.blob());
        } catch (e) {
            return absolute;
        }
    }

    class Recognizer {
        constructor(workerCount) {
            const cores = navigator.hardwareConcurrency || 2;
            this.workerCount = workerCount || Math.max(1, Math.min(4, cores - 1));
            this.ready = null;
            this.workers = [];
            this.nextId = 1;
        }

        /** Start loading OpenCV.js and the templates. Safe to call more than once. */
        start() {
            if (!this.ready) {
                const abort = this.abort = new AbortController();
                this.ready = this._init(abort.signal);
                this.ready.catch(() => { if (this.abort === abort) this.stop(); }); // Allow a retry.
            }
            return this.ready;
        }

        /** Free the workers and their copies of OpenCV.js. Don't call while recognize() is running. */
        stop() {
            if (this.abort) this.abort.abort();
            this.abort = null;
            this.ready = null;
            for (const worker of this.workers) worker.terminate();
            this.workers = [];
        }

        async _init(signal) {
            if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') {
                throw new Error('This browser cannot run the photo recognizer. Try entering the city manually.');
            }
            const [url, templates] = await Promise.all([openCvUrl(), loadTemplates()]);
            const freeUrl = () => URL.revokeObjectURL(url);
            if (signal.aborted) {
                freeUrl();
                throw new Error('The recognizer was stopped.');
            }
            signal.addEventListener('abort', freeUrl);
            await Promise.all(Array.from({ length: this.workerCount }, () => new Promise((resolve, reject) => {
                const worker = new Worker(WORKER_URL);
                this.workers.push(worker);
                signal.addEventListener('abort', () => reject(new Error('The recognizer was stopped.')));
                worker.onmessage = (event) => {
                    if (event.data.type === 'ready') resolve(worker);
                    else if (event.data.type === 'error') reject(new Error(event.data.message));
                };
                worker.onerror = (event) => reject(new Error(event.message || 'Could not start the recognizer.'));
                worker.postMessage({ type: 'init', opencvUrl: url, opencvFallbackUrl: new URL(OPENCV_URL, document.baseURI).href, templates });
            })));
            freeUrl(); // Every worker has loaded it.
        }

        /** Send one message to a worker and wait for the reply of the given type. */
        _call(worker, message, replyType, onProgress) {
            return new Promise((resolve, reject) => {
                worker.onmessage = (event) => {
                    const data = event.data;
                    if (data.id !== message.id) return;
                    if (data.type === 'progress') {
                        if (onProgress) onProgress(data.ratio, data.message);
                    } else if (data.type === 'error') {
                        reject(new Error(data.message));
                    } else if (data.type === replyType) {
                        resolve(data);
                    }
                };
                worker.onerror = (event) => reject(new Error(event.message || 'The recognizer stopped unexpectedly.'));
                worker.postMessage(message);
            });
        }

        /**
         * Recognise a photo of a city.
         * @param file        Image File/Blob.
         * @param onProgress  callback(ratio 0..1, message)
         * @param onStep      Optional callback(step) for showing the work as it happens; step is one of
         *                    {type: 'photo', photo}, {type: 'city', box, matches, oriented},
         *                    {type: 'matches', tileName, candidates}, {type: 'done', layout}.
         * @returns {grid, oriented, layout}: the 5x5 grid of tile strings for score.js, the straightened
         *          city image, and where the grid lies in it (see CityRecognition.assembleCity).
         */
        async recognize(file, onProgress, onStep) {
            const progress = onProgress || (() => {});
            const step = (data) => { try { if (onStep) onStep(data); } catch (e) { console.error(e); } };
            progress(0, 'Loading recognizer...');
            await this.start();
            const id = this.nextId++;

            progress(0.02, 'Reading image...');
            const photo = await decodeImage(file, MAX_PHOTO_SIDE);
            step({ type: 'photo', photo });

            // Stage 1: find and straighten the city.
            const [first] = this.workers;
            const { oriented, box, matches } = await this._call(first, { type: 'orient', id, photo }, 'oriented',
                (ratio, message) => progress(0.02 + ratio * 0.13, message));
            step({ type: 'city', box, matches, oriented });

            // Stage 2: match every tile type, spread over the worker pool.
            const names = CityRecognition.FIRST_PASS;
            const results = new Array(names.length);
            let next = 0;
            let done = 0;
            progress(0.15, 'Identifying tiles...');
            await Promise.all(this.workers.map(async (worker) => {
                while (next < names.length) {
                    const index = next++;
                    const reply = await this._call(worker, { type: 'match', id, oriented, tileName: names[index] }, 'matched');
                    results[index] = reply.candidates;
                    step({ type: 'matches', tileName: names[index], candidates: reply.candidates });
                    done++;
                    progress(0.15 + 0.7 * (done / names.length), `Identifying tiles (${done}/${names.length})...`);
                }
            }));
            for (const worker of this.workers) worker.postMessage({ type: 'release' });

            // Stage 3: landscape, grid and taverns.
            const { grid, layout } = await this._call(first, { type: 'assemble', id, oriented, candidates: results.flat() }, 'result',
                (ratio, message) => progress(0.85 + ratio * 0.15, message));
            step({ type: 'done', layout });
            return { grid, oriented, layout };
        }
    }

    window.Recognizer = Recognizer;
}());
