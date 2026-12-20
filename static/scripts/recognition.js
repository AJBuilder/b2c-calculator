/*
 * City recognition for Between Two Cities, running entirely on-device with OpenCV.js.
 *
 * This is a port of the original Python/OpenCV implementation (city_identification.py).
 * The algorithm, thresholds and quirks are kept the same so results match the old server:
 *   1. Find the city as the biggest contour and warp it upright.
 *   2. Template-match every tile type over a 20-level image pyramid.
 *   3. Template-match the 3x3 landscapes (with an alpha mask) and add their tiles.
 *   4. Cluster the candidate matches (DBSCAN, min_samples=1) and keep the best per cluster.
 *   5. Snap the clusters onto a grid and work out the specific tavern type.
 *
 * The module is environment-agnostic: it is used by the Web Worker in the browser and by
 * the Node test in tests/. Images are passed in as ImageData-like objects
 * ({width, height, data: RGBA Uint8(Clamped)Array}).
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.CityRecognition = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const GENERIC_TILES = ['tavern', 'factory', 'office', 'shop', 'park', 'house'];
    const CIVIC_TILES = [
        'civic_armory', 'civic_bank', 'civic_carriagehouse', 'civic_cemetary', 'civic_cityhall',
        'civic_college', 'civic_courthouse', 'civic_elementaryschool', 'civic_firestation',
        'civic_highschool', 'civic_hospital', 'civic_library', 'civic_marketsquare',
        'civic_middleschool', 'civic_monument', 'civic_museum', 'civic_policestation',
        'civic_postoffice', 'civic_sportsfield', 'civic_treasury', 'civic_watertower',
    ];
    const TAVERN_TILES = ['tavern_bed', 'tavern_food', 'tavern_drink', 'tavern_music'];

    // Relative position (x, y) of each "tile" of a 3x3 landscape from its top-left origin.
    const LANDSCAPES = {
        canyon: { landscape: [[1, 0], [1, 2], [0, 2], [2, 2]], horizontalbridge: [[1, 1]] },
        flowers: { landscape: [[1, 0], [2, 0], [1, 2], [2, 2]], horizontalbridge: [[1, 1]] },
        island: { landscape: [[1, 0], [1, 1]], horizontalbridge: [[1, 2]], verticalbridge: [[0, 1], [2, 1]] },
        lake: { landscape: [[2, 0], [1, 1], [2, 1]], horizontalbridge: [[1, 2]], verticalbridge: [[0, 1]] },
        marsh: { landscape: [[1, 0], [2, 0], [0, 2], [1, 2]], horizontalbridge: [[1, 1]] },
        mountains: { landscape: [[2, 0], [2, 1], [0, 2], [2, 2]], verticalbridge: [[1, 1]] },
        waterfall: { landscape: [[0, 0], [1, 0], [0, 1], [1, 1]], verticalbridge: [[2, 1]] },
    };

    // Convert recognised tile names to what score.js expects.
    const TILE_LOOKUP = {
        factory: 'factory',
        tavern: 'tavern',
        shop: 'shop',
        office: 'office',
        park: 'park',
        house: 'house',
        civic: 'civic',
        landscape: 'empty',
        horizontalbridge: 'bridge horizontal',
        verticalbridge: 'bridge vertical',

        civic_armory: 'civic factory civic park',
        civic_bank: 'civic office factory tavern',
        civic_carriagehouse: 'civic tavern shop office',
        civic_cemetary: 'civic park civic shop',
        civic_cityhall: 'civic tavern civic factory',
        civic_college: 'civic office tavern civic',
        civic_courthouse: 'civic office civic house',
        civic_elementaryschool: 'civic house park tavern',
        civic_firestation: 'civic house office civic',
        civic_highschool: 'civic shop park civic',
        civic_hospital: 'civic tavern factory shop',
        civic_library: 'civic office house shop',
        civic_marketsquare: 'civic shop civic tavern',
        civic_middleschool: 'civic shop house factory',
        civic_monument: 'civic tavern park house',
        civic_museum: 'civic office park factory',
        civic_policestation: 'civic shop factory house',
        civic_postoffice: 'civic house civic office',
        civic_sportsfield: 'civic factory park office',
        civic_treasury: 'civic office shop park',
        civic_watertower: 'civic tavern house park',

        tavern_bed: 'tavern inn',
        tavern_music: 'tavern music',
        tavern_drink: 'tavern bar',
        tavern_food: 'tavern restaurant',
    };

    /** Every template image the recognizer needs, as name -> path relative to the site root. */
    function templatePaths() {
        const paths = {};
        for (const name of GENERIC_TILES) paths[name] = `images/tile_images/${name}.png`;
        for (const name of CIVIC_TILES) paths[name] = `images/tile_images/civics/${name}.png`;
        for (const name of TAVERN_TILES) paths[name] = `images/tile_images/taverns/${name}.png`;
        for (const name of Object.keys(LANDSCAPES)) paths[`landscape_${name}`] = `images/landscapes/${name}.png`;
        return paths;
    }

    /** numpy.linspace(start, stop, num) */
    function linspace(start, stop, num) {
        const step = (stop - start) / (num - 1);
        const out = [];
        for (let i = 0; i < num; i++) out.push(i * step + start);
        out[num - 1] = stop;
        return out;
    }

    /**
     * DBSCAN with min_samples=1 (as used by the Python version): every point is a core point,
     * so clusters are the connected components of the "distance <= eps" graph.
     * Labels are numbered in order of first appearance.
     */
    function dbscanMinSamples1(points, eps) {
        const n = points.length;
        const labels = new Int32Array(n).fill(-1);
        const eps2 = eps * eps;
        let next = 0;
        const stack = [];
        for (let i = 0; i < n; i++) {
            if (labels[i] !== -1) continue;
            labels[i] = next;
            stack.push(i);
            while (stack.length) {
                const p = stack.pop();
                const [px, py] = points[p];
                for (let q = 0; q < n; q++) {
                    if (labels[q] !== -1) continue;
                    const dx = points[q][0] - px, dy = points[q][1] - py;
                    if (dx * dx + dy * dy <= eps2) {
                        labels[q] = next;
                        stack.push(q);
                    }
                }
            }
            next++;
        }
        return labels;
    }

    /**
     * Run fn with a tracker for OpenCV objects. Everything tracked is freed when fn returns
     * (WASM memory is not garbage collected).
     */
    function withMats(cv, fn) {
        const mats = [];
        const track = (m) => { mats.push(m); return m; };
        const h = {
            track,
            mat: () => track(new cv.Mat()),
            // imutils.resize(image, width) with its default INTER_AREA interpolation.
            resizeWidth(src, width) {
                const dst = h.mat();
                cv.resize(src, dst, new cv.Size(width, Math.trunc(src.rows * (width / src.cols))), 0, 0, cv.INTER_AREA);
                return dst;
            },
            // Equivalent of cv2.imread (drops the alpha channel).
            loadRGB(imageData) {
                if (!imageData) throw new Error('Missing image');
                const rgba = track(cv.matFromImageData(imageData));
                const rgb = h.mat();
                cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
                return rgb;
            },
        };
        try {
            return fn(h);
        } finally {
            for (const m of mats) {
                try { m.delete(); } catch (e) { /* already freed */ }
            }
        }
    }

    function toImageData(cv, rgb) {
        const rgba = new cv.Mat();
        try {
            cv.cvtColor(rgb, rgba, cv.COLOR_RGB2RGBA);
            return { width: rgba.cols, height: rgba.rows, data: new Uint8ClampedArray(rgba.data) };
        } finally {
            rgba.delete();
        }
    }

    /** Sizes derived from the oriented city (500 px wide). */
    function citySizes(oriented) {
        // A tile is about 1/5 of the width/height of the city.
        const tileSize = Math.trunc((oriented.height + oriented.width) / 2 / 5);
        return {
            tileSize,
            tileTemplateSize: Math.trunc(tileSize * 0.85), // The template has no border.
            landscapeSize: Math.trunc((oriented.height + oriented.width) / 2 * 3 / 5),
        };
    }

    const PYRAMID_SCALES = linspace(0.8, 1.2, 20).reverse();
    const BLUR_KSIZE = 5;
    const BLUR_SIGMA = 3;
    const FIRST_PASS = [...GENERIC_TILES, ...CIVIC_TILES];
    const TILE_THRESHOLDS = {};
    for (const t of GENERIC_TILES) TILE_THRESHOLDS[t] = 0.8;
    for (const t of CIVIC_TILES) TILE_THRESHOLDS[t] = 0.60;

    /**
     * Stage 1: find the city in the photo and warp it upright, 500 px wide.
     * @returns {oriented, box}: ImageData-like RGBA image of the oriented city, and the city's
     *          four corners [[x, y], ...] in the photo.
     */
    function orientCity(cv, photo, onProgress) {
        const progress = onProgress || (() => {});
        return withMats(cv, (h) => {
            progress(0.1, 'Reading image...');
            const image = h.loadRGB(photo);

            progress(0.2, 'Formatting input image...');
            const smallImage = h.resizeWidth(image, 500);

            // Find the entire city grid as the biggest contoured area.
            const gray = h.mat();
            cv.cvtColor(smallImage, gray, cv.COLOR_RGB2GRAY);
            const blur = h.mat();
            cv.GaussianBlur(gray, blur, new cv.Size(51, 51), 3);
            const thresh = h.mat();
            cv.adaptiveThreshold(blur, thresh, 255, cv.ADAPTIVE_THRESH_MEAN_C, cv.THRESH_BINARY, 23, 0);

            progress(0.3, 'Finding entire city...');
            const contours = h.track(new cv.MatVector());
            const hierarchy = h.mat();
            cv.findContours(thresh, contours, hierarchy, cv.RETR_TREE, cv.CHAIN_APPROX_SIMPLE);

            let maxArea = 0;
            let cityContourIdx = -1;
            for (let i = 0; i < contours.size(); i++) {
                const cont = contours.get(i);
                const area = cv.contourArea(cont);
                cont.delete();
                if (area > 1000 && area > maxArea) {
                    maxArea = area;
                    cityContourIdx = i;
                }
            }
            if (cityContourIdx === -1) throw new Error('Could not find the city in the photo.');

            const cityContour = contours.get(cityContourIdx);
            const rect = cv.minAreaRect(cityContour);
            cityContour.delete();
            // Note: (rows, cols) scale applied to (x, y) exactly as the Python version did.
            const scalar = [image.rows / smallImage.rows, image.cols / smallImage.cols];
            rect.center = { x: rect.center.x * scalar[0], y: rect.center.y * scalar[1] };
            rect.size = { width: rect.size.width * scalar[0], height: rect.size.height * scalar[1] };
            let box = cv.RotatedRect.points(rect).map(p => [Math.trunc(p.x), Math.trunc(p.y)]);

            // Warp the city upright so up/down is Y and left/right is X.
            progress(0.4, 'Reorienting city...');
            if (rect.angle > 45) {
                box = [box[3], box[0], box[1], box[2]]; // np.roll(box, 1, 0)
            }
            const width = Math.trunc(rect.size.width);
            const height = Math.trunc(rect.size.height);
            if (width < 5 || height < 5) throw new Error('Could not find the city in the photo.');

            const startPts = h.track(cv.matFromArray(4, 1, cv.CV_32FC2, box.flat()));
            const endPts = h.track(cv.matFromArray(4, 1, cv.CV_32FC2, [
                0, height - 1,
                0, 0,
                width - 1, 0,
                width - 1, height - 1,
            ]));
            const M = h.track(cv.getPerspectiveTransform(startPts, endPts));
            const warped = h.mat();
            cv.warpPerspective(image, warped, M, new cv.Size(width, height));
            return { oriented: toImageData(cv, h.resizeWidth(warped, 500)), box };
        });
    }

    /**
     * Stage 2 setup: the blurred image pyramid of the oriented city that tile templates are
     * matched against. Reuse it for every tile; call .delete() when done.
     */
    function createTileMatcher(cv, oriented) {
        const mats = [];
        const sizes = citySizes(oriented);
        const city = withMats(cv, (h) => h.loadRGB(oriented).clone());
        mats.push(city);
        const levels = [];
        for (const scale of PYRAMID_SCALES) {
            const level = new cv.Mat();
            cv.resize(city, level, new cv.Size(Math.trunc(city.rows * scale),
                Math.trunc(city.rows * (Math.trunc(city.rows * scale) / city.cols))), 0, 0, cv.INTER_AREA);
            const blurred = new cv.Mat();
            cv.GaussianBlur(level, blurred, new cv.Size(BLUR_KSIZE, BLUR_KSIZE), BLUR_SIGMA);
            level.delete();
            mats.push(blurred);
            levels.push([scale, blurred]);
        }

        return {
            /** Template-match one tile type. @returns [[x, y], score, name][] */
            match(tileName, templateImage) {
                return withMats(cv, (h) => {
                    const blurredTemplate = h.mat();
                    cv.GaussianBlur(h.loadRGB(templateImage), blurredTemplate,
                        new cv.Size(BLUR_KSIZE, BLUR_KSIZE), BLUR_SIGMA);
                    const template = h.resizeWidth(blurredTemplate, sizes.tileTemplateSize);
                    const threshold = TILE_THRESHOLDS[tileName];
                    const res = h.mat();
                    const candidates = [];

                    for (const [scale, level] of levels) {
                        if (level.rows < template.rows || level.cols < template.cols) continue;
                        cv.matchTemplate(level, template, res, cv.TM_CCOEFF_NORMED);
                        const data = res.data32F;
                        const rows = res.rows, cols = res.cols;
                        for (let y = 0; y < rows; y++) {
                            const rowOffset = y * cols;
                            for (let x = 0; x < cols; x++) {
                                if (!(data[rowOffset + x] >= threshold)) continue;
                                // The Python version looked up the score as res[x, y] (clipped),
                                // i.e. with the axes swapped. Kept for identical results.
                                const value = data[Math.min(x, rows - 1) * cols + Math.min(y, cols - 1)];
                                // Back to 1.0 scale, then shift to the tile centre.
                                const lx = Math.min(Math.max(Math.trunc(x / scale + sizes.tileTemplateSize / 2), 0), oriented.height - 1);
                                const ly = Math.min(Math.max(Math.trunc(y / scale + sizes.tileTemplateSize / 2), 0), oriented.width - 1);
                                candidates.push([[lx, ly], value, tileName]);
                            }
                        }
                    }
                    return candidates;
                });
            },
            delete() {
                for (const m of mats) m.delete();
            },
        };
    }

    /**
     * Stage 3: match the landscape, cluster all candidates onto a grid and identify the
     * specific taverns.
     * @param tileCandidates  Output of match() for each of FIRST_PASS, concatenated in order.
     * @returns {grid, layout}: the 5x5 array (rows of columns) of tile strings as score.js expects,
     *          and where the grid lies in the oriented image: {originX, originY, tileSize, tiles: [{x, y, name}]}
     *          (tile centres and their final names).
     */
    function assembleCity(cv, oriented, templates, tileCandidates, onProgress) {
        const progress = onProgress || (() => {});
        return withMats(cv, (h) => {
            const { tileSize, tileTemplateSize, landscapeSize } = citySizes(oriented);
            const foundTiles = h.loadRGB(oriented);
            const candidates = tileCandidates.slice();

            ///// Match landscape /////
            // The landscapes are 3x3, so they are 3/5 the size of the city.
            progress(0.1, 'Identifying landscape...');
            for (const [landName, landTiles] of Object.entries(LANDSCAPES)) {
                const rgba = h.track(cv.matFromImageData(templates[`landscape_${landName}`]));
                const resized = h.resizeWidth(rgba, landscapeSize);
                const channels = h.track(new cv.MatVector());
                cv.split(resized, channels);
                const alpha = h.track(channels.get(3));
                const template = h.mat();
                cv.cvtColor(resized, template, cv.COLOR_RGBA2RGB);
                const mask = h.mat();
                cv.threshold(alpha, mask, 1, 255, cv.THRESH_BINARY);

                if (foundTiles.rows < template.rows || foundTiles.cols < template.cols) continue;
                const result = h.mat();
                cv.matchTemplate(foundTiles, template, result, cv.TM_CCOEFF_NORMED, mask);
                const { maxVal, maxLoc } = cv.minMaxLoc(result);

                if (maxVal > 0.4) {
                    for (const [name, locations] of Object.entries(landTiles)) {
                        for (const [rx, ry] of locations) {
                            candidates.push([[
                                Math.trunc(rx * tileSize + tileSize / 2) + maxLoc.x,
                                Math.trunc(ry * tileSize + tileSize / 2) + maxLoc.y,
                            ], maxVal, name]);
                        }
                    }
                    break;
                }
            }

            if (candidates.length === 0) throw new Error('Could not recognise any tiles in the photo.');

            ///// Cluster /////
            progress(0.5, 'Assembling grid...');
            const labels = dbscanMinSamples1(candidates.map(c => c[0]), tileSize / 3);
            const bestInCluster = new Map(); // Insertion order = first appearance, like the Python dict.
            candidates.forEach((c, i) => {
                const best = bestInCluster.get(labels[i]);
                if (best === undefined || best[1] < c[1]) bestInCluster.set(labels[i], c);
            });
            const identified = [...bestInCluster.values()].map(([loc, , name]) => [loc, name]);

            ///// Assemble grid /////
            const half = Math.trunc(tileSize / 2);
            const originX = Math.min(...identified.map(([loc]) => loc[0])) - half;
            const originY = Math.min(...identified.map(([loc]) => loc[1])) - half;
            const grid = new Map(); // "x,y" -> name
            for (const [[x, y], name] of identified) {
                grid.set(`${Math.floor((x - originX) / tileSize)},${Math.floor((y - originY) / tileSize)}`, name);
            }

            ///// Identify specific taverns /////
            progress(0.7, 'Identifying specific taverns...');
            const taverns = [...grid].filter(([, name]) => name === 'tavern');
            if (taverns.length) {
                const pyramid = PYRAMID_SCALES.map(scale => [scale, h.resizeWidth(foundTiles, Math.trunc(foundTiles.rows * scale))]);
                const cropStart = Math.trunc(tileTemplateSize * 0.09);
                const cropEnd = Math.trunc(cropStart + tileTemplateSize * 0.25);
                const tavernTemplates = TAVERN_TILES.map(type => {
                    const resized = h.resizeWidth(h.loadRGB(templates[type]), tileTemplateSize);
                    const crop = h.track(resized.roi(new cv.Rect(cropStart, cropStart,
                        Math.min(cropEnd, resized.cols) - cropStart, Math.min(cropEnd, resized.rows) - cropStart)));
                    return [type, crop];
                });
                const res = h.mat();

                for (const [key] of taverns) {
                    const [ix, iy] = key.split(',').map(Number);
                    const typeResults = {};
                    for (const [type, template] of tavernTemplates) {
                        let best = 0;
                        for (const [scale, level] of pyramid) {
                            const scaledTileSize = Math.trunc(tileSize * scale);
                            const scaledHalf = Math.trunc(scaledTileSize / 2);
                            const sx = Math.trunc(ix * scaledTileSize + scaledHalf);
                            const sy = Math.trunc(iy * scaledTileSize + scaledHalf);
                            // Same bounds as the Python slicing (including its rows/cols mix-up).
                            const y0 = Math.max(0, sy - scaledHalf);
                            const y1 = Math.min(level.rows, level.cols, sy + scaledHalf);
                            const x0 = Math.max(0, sx - scaledHalf);
                            const x1 = Math.min(level.cols, level.rows, sx + scaledHalf);
                            if (x1 - x0 < template.cols || y1 - y0 < template.rows) continue;
                            const tile = level.roi(new cv.Rect(x0, y0, x1 - x0, y1 - y0));
                            cv.matchTemplate(tile, template, res, cv.TM_CCOEFF_NORMED);
                            tile.delete();
                            const { maxVal } = cv.minMaxLoc(res);
                            if (maxVal > best) best = maxVal;
                        }
                        typeResults[type] = best;
                    }
                    let bestType = TAVERN_TILES[0];
                    for (const type of TAVERN_TILES) if (typeResults[type] > typeResults[bestType]) bestType = type;
                    grid.set(key, bestType);
                }
            }

            ///// Output /////
            const cityTiles = emptyCity();
            for (const [key, name] of grid) {
                const [x, y] = key.split(',').map(Number);
                if (x < 5 && y < 5) cityTiles[y][x] = TILE_LOOKUP[name] || 'error';
            }
            const tiles = [];
            for (const [key, name] of grid) {
                const [x, y] = key.split(',').map(Number);
                tiles.push({ x: originX + (x + 0.5) * tileSize, y: originY + (y + 0.5) * tileSize, name: TILE_LOOKUP[name] || name });
            }
            progress(1, 'Done!');
            return { grid: cityTiles, layout: { originX, originY, tileSize, tiles } };
        });
    }

    /**
     * Recognise a photo of a city in one go (all three stages on this thread).
     *
     * @param cv          The initialised OpenCV.js module.
     * @param photo       ImageData-like RGBA image of the city.
     * @param templates   name -> ImageData-like RGBA image, for every key of templatePaths().
     * @param onProgress  Optional callback(ratio, message).
     * @returns 5x5 array (rows of columns) of tile strings as score.js expects.
     */
    function processCityImage(cv, photo, templates, onProgress) {
        const progress = onProgress || (() => {});
        const { oriented } = orientCity(cv, photo, (r, m) => progress(r * 0.5, m));
        const matcher = createTileMatcher(cv, oriented);
        const candidates = [];
        try {
            FIRST_PASS.forEach((name, i) => {
                progress(0.5 + 0.3 * (i / FIRST_PASS.length), `Identifying tiles (${i + 1}/${FIRST_PASS.length})...`);
                candidates.push(...matcher.match(name, templates[name]));
            });
        } finally {
            matcher.delete();
        }
        return assembleCity(cv, oriented, templates, candidates, (r, m) => progress(0.8 + r * 0.2, m)).grid;
    }

    function emptyCity() {
        return Array.from({ length: 5 }, () => Array(5).fill('empty'));
    }

    return {
        citySizes, processCityImage, orientCity, createTileMatcher, assembleCity,
        templatePaths, emptyCity, dbscanMinSamples1,
        FIRST_PASS, TILE_LOOKUP,
    };
}));
