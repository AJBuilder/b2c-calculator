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
        paths.tile_frame = 'images/tile_frame.png';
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
    const ORIENTED_TILE = 100;   // Tile size in the straightened city.
    const ORIENTED_MARGIN = 0.25; // Extra tile fractions kept around the grid, so slightly out-of-line tiles aren't clipped.
    const ORIENTED_SIZE = Math.round(ORIENTED_TILE * (5 + 2 * ORIENTED_MARGIN));

    /** Sizes in the straightened city: 5x5 tiles plus a margin all round. */
    function citySizes(oriented) {
        const tileSize = Math.round((oriented.height + oriented.width) / 2 / (5 + 2 * ORIENTED_MARGIN));
        return {
            tileSize,
            tileTemplateSize: Math.trunc(tileSize * 0.85), // The template has no border.
            landscapeSize: tileSize * 3,
        };
    }

    // Tile sizes searched, relative to the measured tile size. The grid search measures the tile size,
    // so a narrow range is enough (the old blob crop only guessed it and needed 0.8-1.2 in 20 steps).
    const PYRAMID_SCALES = linspace(0.9, 1.1, 5).reverse();
    const BLUR_KSIZE = 5;
    const BLUR_SIGMA = 3;
    const FIRST_PASS = [...GENERIC_TILES, ...CIVIC_TILES];
    const TILE_THRESHOLDS = {};
    for (const t of GENERIC_TILES) TILE_THRESHOLDS[t] = 0.8;
    for (const t of CIVIC_TILES) TILE_THRESHOLDS[t] = 0.60;

    // Grid search settings (on the photo shrunk to SEARCH_WIDTH pixels wide).
    const SEARCH_WIDTH = 400;
    const SEARCH_MIN_TILE = 1 / 12;  // Smallest tile searched for, as a fraction of the photo width.
    const SEARCH_MAX_TILE = 1 / 3;   // Largest.
    const SEARCH_SCALE_STEP = 1.07;
    const SEARCH_ANGLES = [0, 15, -15, 30, -30]; // Degrees; tried in order until a strong grid is found.
    const STRAIGHT_ENOUGH = 3;       // Degrees of tilt left before the search is redone straightened.
    const FRAME_BORDER = 0.12;       // Fraction of tile_frame.png, from each edge, that is border.
    const PEAK_THRESHOLD = 0.25;     // Weakest border match kept.
    const MAX_PEAKS = 40;
    const MIN_GRID_TILES = 6;        // Bordered tiles needed to trust a grid.
    const STRONG_GRID_TILES = 15;    // Bordered tiles that make a grid certain enough to stop searching angles.

    /** Strongest non-overlapping matches in a matchTemplate result: [[cx, cy, score]] (centres). */
    function findPeaks(cv, result, size) {
        const r = result.clone();
        const peaks = [];
        try {
            for (let k = 0; k < MAX_PEAKS; k++) {
                const { maxVal, maxLoc } = cv.minMaxLoc(r);
                if (!(maxVal > PEAK_THRESHOLD) || !isFinite(maxVal)) break;
                peaks.push([maxLoc.x + size / 2, maxLoc.y + size / 2, maxVal]);
                const half = size * 0.6;
                cv.rectangle(r, new cv.Point(maxLoc.x - half, maxLoc.y - half), new cv.Point(maxLoc.x + half, maxLoc.y + half),
                    new cv.Scalar(-1), -1);
            }
        } finally {
            r.delete();
        }
        return peaks;
    }

    /** Peaks that have another peak about one tile away, i.e. that sit in a grid. */
    function latticeNeighbours(peaks, size) {
        return peaks.map(p => peaks.filter(q => {
            const d = Math.hypot(p[0] - q[0], p[1] - q[1]);
            return d > 0.8 * size && d < 1.3 * size;
        }));
    }

    /**
     * Fit a 5x5 grid to border matches: its angle and tile pitch from neighbouring matches, then the
     * 5x5 window that holds the most matches. Landscapes have no border, so their squares are filled
     * in by the grid. Returns null if the matches do not form a grid.
     */
    function fitGrid(peaks, size) {
        const neighbours = latticeNeighbours(peaks, size);
        const inliers = peaks.filter((p, i) => neighbours[i].length > 0);
        if (inliers.length < MIN_GRID_TILES) return null;

        // Angle: directions between neighbours, folded to one quarter turn (averaged on a circle at 4x).
        let sx = 0, sy = 0;
        const distances = [];
        peaks.forEach((p, i) => {
            for (const q of neighbours[i]) {
                const a = Math.atan2(q[1] - p[1], q[0] - p[0]) * 4;
                sx += Math.cos(a);
                sy += Math.sin(a);
                distances.push(Math.hypot(q[0] - p[0], q[1] - p[1]));
            }
        });
        const angle = Math.atan2(sy, sx) / 4;
        distances.sort((a, b) => a - b);
        const pitch = distances[Math.floor(distances.length / 2)];

        // Grid coordinates of each match, and the sub-tile offset of the grid (averaged on a circle).
        const cos = Math.cos(angle), sin = Math.sin(angle);
        const uv = inliers.map(([x, y, score]) => [(x * cos + y * sin) / pitch, (-x * sin + y * cos) / pitch, score]);
        const offset = (k) => {
            let cx = 0, cy = 0;
            for (const p of uv) {
                cx += Math.cos(p[k] * 2 * Math.PI) * p[2];
                cy += Math.sin(p[k] * 2 * Math.PI) * p[2];
            }
            return Math.atan2(cy, cx) / (2 * Math.PI);
        };
        const ou = offset(0), ov = offset(1);
        // Grid square of each match, keeping only the strongest match in each square.
        const strongest = new Map();
        inliers.forEach((p, i) => {
            const cell = [Math.round(uv[i][0] - ou), Math.round(uv[i][1] - ov), p[2]];
            const key = `${cell[0]},${cell[1]}`;
            if (!strongest.has(key) || strongest.get(key).cell[2] < p[2]) strongest.set(key, { cell, p });
        });
        const cells = [...strongest.values()].map(e => e.cell);
        const points = [...strongest.values()].map(e => e.p);

        // The 5x5 window with the most (and strongest) matches.
        const best = (k) => {
            const values = cells.map(c => c[k]);
            let bestStart = 0, bestScore = -1;
            for (let start = Math.min(...values) - 4; start <= Math.max(...values); start++) {
                // Squared, so a few strong borders outweigh many weak look-alikes outside the city.
                const score = cells.reduce((sum, c) => sum + (c[k] >= start && c[k] < start + 5 ? c[2] * c[2] : 0), 0);
                if (score > bestScore) { bestScore = score; bestStart = start; }
            }
            return bestStart;
        };
        const i0 = best(0), j0 = best(1);
        const inWindow = cells.map(c => c[0] >= i0 && c[0] < i0 + 5 && c[1] >= j0 && c[1] < j0 + 5);
        const tiles = inWindow.filter(Boolean).length;
        if (tiles < MIN_GRID_TILES) return null;
        const quality = cells.reduce((sum, c, i) => sum + (inWindow[i] ? c[2] : 0), 0);

        // Refine: least-squares fit of match centre = origin + i * colStep + j * rowStep over the
        // matches in the window, which also absorbs slight skew from the camera angle.
        const used = points.filter((p, i) => inWindow[i]);
        const idx = cells.filter((c, i) => inWindow[i]);
        const solve = (values) => {
            // Normal equations for [1, i, j] weighted by match score.
            const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], r = [0, 0, 0];
            idx.forEach(([i, j, w], k) => {
                const row = [1, i, j];
                for (let a = 0; a < 3; a++) {
                    r[a] += w * row[a] * values[k];
                    for (let b = 0; b < 3; b++) A[a][b] += w * row[a] * row[b];
                }
            });
            const det3 = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
                - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
            const d = det3(A);
            if (Math.abs(d) < 1e-9) return null;
            return [0, 1, 2].map(c => det3(A.map((row, k) => row.map((v, m) => (m === c ? r[k] : v)))) / d);
        };
        const fx = solve(used.map(p => p[0])), fy = solve(used.map(p => p[1]));
        let toXY;
        if (fx && fy) {
            // (u, v) in grid units from the window's top-left tile centre.
            toXY = (u, v) => [fx[0] + fx[1] * u + fx[2] * v, fy[0] + fy[1] * u + fy[2] * v];
        } else {
            toXY = (u, v) => [((u + ou) * cos - (v + ov) * sin) * pitch, ((u + ou) * sin + (v + ov) * cos) * pitch];
        }
        const u0 = i0 - 0.5, u1 = i0 + 4.5, v0 = j0 - 0.5, v1 = j0 + 4.5;
        return {
            // Bottom-left, top-left, top-right, bottom-right (the order the warp expects).
            corners: [toXY(u0, v1), toXY(u0, v0), toXY(u1, v0), toXY(u1, v1)],
            matches: used.map(([x, y]) => [x, y]),
            tiles,
            quality,
            angle: angle * 180 / Math.PI,
            pitch,
        };
    }

    /**
     * Find the 5x5 city grid in a grayscale image by searching for the stone border all tiles share,
     * over a range of tile sizes and a few angles.
     */
    function findGrid(cv, h, gray, frameTemplate, progress) {
        const rgba = h.track(cv.matFromImageData(frameTemplate));
        const frameGray = h.mat();
        cv.cvtColor(rgba, frameGray, cv.COLOR_RGBA2GRAY);
        // Compare only the border band; the middle is each tile's own art.
        const frameMask = h.track(new cv.Mat(frameGray.rows, frameGray.cols, cv.CV_8UC1, new cv.Scalar(255)));
        const band = Math.round(frameGray.cols * FRAME_BORDER);
        cv.rectangle(frameMask, new cv.Point(band, band), new cv.Point(frameGray.cols - 1 - band, frameGray.rows - 1 - band),
            new cv.Scalar(0), -1);

        const sizes = [];
        for (let s = gray.cols * SEARCH_MIN_TILE; s <= gray.cols * SEARCH_MAX_TILE; s *= SEARCH_SCALE_STEP) sizes.push(Math.round(s));
        const templates = sizes.map(size => {
            const t = h.mat(), m = h.mat();
            cv.resize(frameGray, t, new cv.Size(size, size), 0, 0, cv.INTER_AREA);
            cv.resize(frameMask, m, new cv.Size(size, size), 0, 0, cv.INTER_NEAREST);
            return [size, t, m];
        });

        const centre = new cv.Point(gray.cols / 2, gray.rows / 2);
        const rotated = h.mat();
        const result = h.mat();
        // Search with the photo rotated by `degrees` (the template stays square) and fit a grid.
        const searchAt = (degrees) => {
            let image = gray;
            const M = h.track(cv.getRotationMatrix2D(centre, degrees, 1));
            if (degrees) {
                cv.warpAffine(gray, rotated, M, new cv.Size(gray.cols, gray.rows), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
                image = rotated;
            }
            // Pick the tile size whose matches best form a grid.
            let best = null;
            for (const [size, t, m] of templates) {
                if (image.rows < size || image.cols < size) continue;
                cv.matchTemplate(image, t, result, cv.TM_CCOEFF_NORMED, m);
                // Flat areas (e.g. blown-out highlights) give NaN or infinity; they are not matches.
                const scores = result.data32F;
                for (let i = 0; i < scores.length; i++) if (!(scores[i] <= 1)) scores[i] = 0;
                const peaks = findPeaks(cv, result, size);
                const support = latticeNeighbours(peaks, size)
                    .reduce((sum, n, i) => sum + peaks[i][2] * Math.min(n.length, 4), 0);
                if (!best || support > best.support) best = { size, peaks, support };
            }
            if (!best) return null;
            // Undo the rotation: M maps original -> rotated, so apply its inverse.
            const a = M.data64F;
            const det = a[0] * a[4] - a[1] * a[3];
            const inv = (x, y) => {
                const dx = x - a[2], dy = y - a[5];
                return [(a[4] * dx - a[1] * dy) / det, (-a[3] * dx + a[0] * dy) / det];
            };
            return fitGrid(best.peaks.map(([x, y, score]) => [...inv(x, y), score]), best.size);
        };
        const better = (a, b) => (!b || (a && a.quality > b.quality) ? a : b);

        // Coarse angles until a strong grid turns up (keeping the best weak one found).
        let grid = null, searched = 0;
        for (const [n, degrees] of SEARCH_ANGLES.entries()) {
            progress(n / (SEARCH_ANGLES.length + 2), degrees ? `Finding the city grid (trying ${degrees}°)...` : 'Finding the city grid...');
            const found = searchAt(degrees);
            if (better(found, grid) === found && found) { grid = found; searched = degrees; }
            if (grid && grid.tiles >= STRONG_GRID_TILES) break;
        }
        // A tilted grid matches the square template less well: search again with the photo
        // straightened by the angle the fit found, until the angle settles.
        for (let k = 0; grid && k < 3 && Math.abs(grid.angle - searched) > STRAIGHT_ENOUGH; k++) {
            progress((SEARCH_ANGLES.length + k / 3) / (SEARCH_ANGLES.length + 2), `Finding the city grid (straightening ${Math.round(grid.angle)}°)...`);
            searched = grid.angle;
            grid = better(searchAt(searched), grid);
        }
        return grid;
    }

    /**
     * Stage 1: find the city's 5x5 grid in the photo and warp it upright.
     * @param templates  Needs templates.tile_frame (see templatePaths()).
     * @returns {oriented, box, matches}: ImageData-like RGBA image of the straightened city
     *          (ORIENTED_SIZE square, the grid plus a margin), the grid's four corners [[x, y], ...] in the photo, and the
     *          centres of the tile borders that were found, in the photo.
     */
    function orientCity(cv, photo, templates, onProgress) {
        const progress = onProgress || (() => {});
        return withMats(cv, (h) => {
            progress(0.1, 'Reading image...');
            const image = h.loadRGB(photo);

            progress(0.2, 'Finding the city grid...');
            const small = h.resizeWidth(image, SEARCH_WIDTH);
            const gray = h.mat();
            cv.cvtColor(small, gray, cv.COLOR_RGB2GRAY);
            const grid = findGrid(cv, h, gray, templates.tile_frame, (r, m) => progress(0.2 + r * 0.7, m));
            if (!grid) throw new Error('Could not find the city in the photo.');

            // Back to photo coordinates, then straighten.
            progress(0.9, 'Straightening the city...');
            const scale = image.cols / small.cols;
            const box = grid.corners.map(([x, y]) => [x * scale, y * scale]);
            const matches = grid.matches.map(([x, y]) => [x * scale, y * scale]);
            const lo = ORIENTED_MARGIN * ORIENTED_TILE, hi = ORIENTED_SIZE - 1 - lo;
            const startPts = h.track(cv.matFromArray(4, 1, cv.CV_32FC2, box.flat()));
            const endPts = h.track(cv.matFromArray(4, 1, cv.CV_32FC2, [lo, hi, lo, lo, hi, lo, hi, hi]));
            const M = h.track(cv.getPerspectiveTransform(startPts, endPts));
            const warped = h.mat();
            cv.warpPerspective(image, warped, M, new cv.Size(ORIENTED_SIZE, ORIENTED_SIZE), cv.INTER_AREA, cv.BORDER_REPLICATE);
            return { oriented: toImageData(cv, warped), box, matches };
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
                            const sx = Math.trunc((originX + ix * tileSize) * scale + scaledHalf);
                            const sy = Math.trunc((originY + iy * tileSize) * scale + scaledHalf);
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
        const { oriented } = orientCity(cv, photo, templates, (r, m) => progress(r * 0.5, m));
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
