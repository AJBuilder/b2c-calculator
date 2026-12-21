// Runs the on-device recognizer under Node against the sample photo(s) and checks the result.
// Usage: npm test            (checks images/city1.png against the expected grid)
//        node tests/recognition.test.js path/to/photo.png   (prints the grid and timing)
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');
const { processCityImage, templatePaths } = require('../static/scripts/recognition.js');

const ROOT = path.join(__dirname, '..');

function decode(file) {
    const buf = fs.readFileSync(file);
    if (buf.slice(0, 4).toString('hex') === '89504e47') {
        const png = PNG.sync.read(buf);
        return { width: png.width, height: png.height, data: new Uint8ClampedArray(png.data) };
    }
    const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1024 });
    return { width: img.width, height: img.height, data: new Uint8ClampedArray(img.data) };
}

async function loadCv() {
    let cv = require('@techstark/opencv-js');
    if (cv instanceof Promise) cv = await cv;
    else if (!cv.Mat) await new Promise(resolve => { cv.onRuntimeInitialized = resolve; });
    return cv;
}

const EXPECTED = {
    'images/city1.png': [
        ['shop', 'shop', 'shop', 'shop', 'empty'],
        ['tavern restaurant', 'civic office park factory', 'office', 'bridge vertical', 'empty'],
        ['park', 'park', 'empty', 'civic shop factory house', 'empty'],
        ['park', 'civic office tavern civic', 'office', 'factory', 'factory'],
        ['factory', 'tavern music', 'office', 'factory', 'tavern bar'],
    ],
};

(async () => {
    const cv = await loadCv();
    const templates = {};
    for (const [name, rel] of Object.entries(templatePaths())) templates[name] = decode(path.join(ROOT, rel));

    // The sample photo rotated, to check the grid is found and straightened at an angle.
    const rotate = (image, degrees) => {
        const src = cv.matFromImageData(image), dst = new cv.Mat();
        // Shrunk so the rotated city stays inside the photo.
        const M = cv.getRotationMatrix2D(new cv.Point(src.cols / 2, src.rows / 2), degrees, 0.7);
        cv.warpAffine(src, dst, M, new cv.Size(src.cols, src.rows), cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(60, 60, 60, 255));
        const out = { width: dst.cols, height: dst.rows, data: new Uint8ClampedArray(dst.data) };
        [src, dst, M].forEach(m => m.delete());
        return out;
    };

    const files = process.argv.slice(2);
    const targets = files.length ? files : Object.keys(EXPECTED);
    for (const file of targets) {
        const photo = decode(path.isAbsolute(file) ? file : path.join(ROOT, file));
        const start = Date.now();
        const grid = processCityImage(cv, photo, templates);
        console.log(`${file}: ${Date.now() - start} ms`);
        console.log(JSON.stringify(grid));
        if (EXPECTED[file]) {
            assert.deepStrictEqual(grid, EXPECTED[file]);
            console.log('  matches expected grid');
        }
    }
    if (!files.length) {
        for (const degrees of [20, -30]) {
            const grid = processCityImage(cv, rotate(decode(path.join(ROOT, 'images/city1.png')), degrees), templates);
            assert.deepStrictEqual(grid, EXPECTED['images/city1.png'], `rotated ${degrees}°: ${JSON.stringify(grid)}`);
            console.log(`images/city1.png rotated ${degrees}°: matches expected grid`);
        }
    }
})().catch(err => { console.error(err); process.exit(1); });
