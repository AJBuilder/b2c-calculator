// Builds images/tile_frame.png: the stone border that every city tile shares, used to find the grid.
// It averages every non-landscape tile of a correctly recognised photo, which blurs the tile art away
// and leaves the border. The recognizer only compares the outer band of it (FRAME_BORDER in
// recognition.js). The image is fully opaque: browsers blacken transparent pixels when decoding.
// Usage: node tools/make-frame-template.js [photo.png]   (default: images/city1.png)
const fs = require('fs');
const path = require('path');
const { PNG } = require('pngjs');
const R = require('../static/scripts/recognition.js');

const ROOT = path.join(__dirname, '..');
const SIZE = 120;          // Output size in pixels.

const decode = (file) => {
    const png = PNG.sync.read(fs.readFileSync(file));
    return { width: png.width, height: png.height, data: new Uint8ClampedArray(png.data) };
};

(async () => {
    let cv = require('@techstark/opencv-js');
    if (cv instanceof Promise) cv = await cv;
    const templates = {};
    for (const [name, rel] of Object.entries(R.templatePaths())) {
        if (fs.existsSync(path.join(ROOT, rel))) templates[name] = decode(path.join(ROOT, rel));
    }
    const photo = decode(process.argv[2] || path.join(ROOT, 'images/city1.png'));

    // Recognise the photo with the full pipeline, then average its tiles.
    // Uses the current images/tile_frame.png to find the grid (the first one was made from a known crop).
    const { oriented } = R.orientCity(cv, photo, templates);
    const matcher = R.createTileMatcher(cv, oriented);
    const candidates = R.FIRST_PASS.flatMap(name => matcher.match(name, templates[name]));
    matcher.delete();
    const { layout } = R.assembleCity(cv, oriented, templates, candidates);

    const city = cv.matFromImageData(oriented);
    const sum = new Float64Array(SIZE * SIZE * 3);
    let count = 0;
    for (const { x, y, name } of layout.tiles) {
        if (name === 'empty' || name.startsWith('bridge')) continue; // Landscapes have no border.
        const half = layout.tileSize / 2;
        const rect = new cv.Rect(Math.round(x - half), Math.round(y - half), Math.round(layout.tileSize), Math.round(layout.tileSize));
        if (rect.x < 0 || rect.y < 0 || rect.x + rect.width > city.cols || rect.y + rect.height > city.rows) continue;
        const tile = city.roi(rect);
        const resized = new cv.Mat();
        cv.resize(tile, resized, new cv.Size(SIZE, SIZE), 0, 0, cv.INTER_AREA);
        for (let i = 0; i < SIZE * SIZE; i++) for (let c = 0; c < 3; c++) sum[i * 3 + c] += resized.data[i * 4 + c];
        tile.delete();
        resized.delete();
        count++;
    }
    city.delete();

    const out = new PNG({ width: SIZE, height: SIZE });
    for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) {
            const i = y * SIZE + x;
            for (let c = 0; c < 3; c++) out.data[i * 4 + c] = Math.round(sum[i * 3 + c] / count);
            out.data[i * 4 + 3] = 255;
        }
    }
    fs.writeFileSync(path.join(ROOT, 'images/tile_frame.png'), PNG.sync.write(out));
    console.log(`Averaged ${count} tiles into images/tile_frame.png`);
})();
