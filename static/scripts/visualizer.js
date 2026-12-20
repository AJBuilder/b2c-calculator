/*
 * Draws the recognizer's work as it happens: the photo, the city it found, every template match
 * as it comes in, and finally the tiles it settled on. Also crops the straightened city for the
 * score screen so the detected tiles can be shown over the real photo.
 */
(function () {
    'use strict';

    // Colours for each kind of tile, from the game's own tile colours.
    const COLORS = {
        shop: '#f5b800',
        factory: '#8a8a8a',
        park: '#2e9e44',
        office: '#2f6fc4',
        tavern: '#d0312d',
        house: '#a0522d',
        civic: '#7b3fb0',
        bridge: '#18b6c9',
        empty: '#ffffff',
        landscape: '#ffffff',
    };
    const colorOf = (name) => COLORS[String(name).split(/[ _]/)[0]] || '#ffffff';
    const LABELS = { empty: 'landscape' };
    const labelOf = (name) => {
        const parts = String(name).split(' ');
        if (parts[0] === 'civic') return 'civic';
        return LABELS[parts[0]] || parts.join(' ');
    };

    const reducedMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const CITY_OUTLINE_MS = 900; // How long the found city outline stays up before switching to the straightened city.

    function imageDataToCanvas(image) {
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(image.data), image.width, image.height), 0, 0);
        return canvas;
    }

    class RecognitionView {
        constructor(canvas) {
            this.canvas = canvas;
            this.ctx = canvas.getContext('2d');
            this.reset();
        }

        reset() {
            cancelAnimationFrame(this.frame);
            clearTimeout(this.cityTimer);
            this.stage = 'idle';
            this.photo = null;
            this.photoScale = 1;
            this.box = null;
            this.city = null;
            this.sizes = null;
            this.candidates = [];
            this.latest = null;
            this.layout = null;
            this.canvas.width = 1;
            this.canvas.height = 1;
            this.canvas.hidden = true;
        }

        step(event) {
            if (event.type === 'photo') {
                // Keep a small copy: the drawing only needs to fill a phone screen.
                const full = imageDataToCanvas(event.photo);
                this.photoScale = Math.min(1, 600 / Math.max(full.width, full.height));
                this.photo = document.createElement('canvas');
                this.photo.width = Math.round(full.width * this.photoScale);
                this.photo.height = Math.round(full.height * this.photoScale);
                this.photo.getContext('2d').drawImage(full, 0, 0, this.photo.width, this.photo.height);
                this.stage = 'photo';
                this.canvas.hidden = false;
            } else if (event.type === 'city') {
                this.box = event.box;
                this.matches = event.matches || [];
                this.city = imageDataToCanvas(event.oriented);
                this.sizes = window.CityRecognition.citySizes(event.oriented);
                this.stage = 'city';
                // Show the outline for a moment, then the straightened city that the tiles are searched in.
                this.cityTimer = setTimeout(() => {
                    if (this.stage === 'city') this.stage = 'searching';
                    this.draw();
                }, CITY_OUTLINE_MS);
            } else if (event.type === 'matches') {
                const kind = event.tileName.split('_')[0];
                const batch = event.candidates.map(([[x, y]]) => [x, y, kind]);
                this.candidates.push(...batch);
                this.latest = batch;
            } else if (event.type === 'done') {
                this.layout = event.layout;
                this.stage = 'done';
                clearTimeout(this.cityTimer);
            }
            this.draw();
            this.animate();
        }

        // A scan line sweeps the city while tiles are being searched for.
        animate() {
            cancelAnimationFrame(this.frame);
            if (this.stage !== 'searching' && this.stage !== 'city' || reducedMotion()) return;
            this.frame = requestAnimationFrame(() => {
                this.draw();
                this.animate();
            });
        }

        draw() {
            const { ctx, canvas } = this;
            if (this.stage === 'photo' || this.stage === 'city') {
                if (!this.photo) return;
                canvas.width = this.photo.width;
                canvas.height = this.photo.height;
                ctx.drawImage(this.photo, 0, 0);
                if (this.stage === 'city' && this.box) {
                    const s = this.photoScale;
                    const pulse = reducedMotion() ? 1 : 0.6 + 0.4 * Math.abs(Math.sin(performance.now() / 250));
                    ctx.save();
                    ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
                    ctx.beginPath();
                    ctx.rect(0, 0, canvas.width, canvas.height);
                    this.box.forEach(([x, y], i) => (i ? ctx.lineTo(x * s, y * s) : ctx.moveTo(x * s, y * s)));
                    ctx.closePath();
                    ctx.fill('evenodd');
                    ctx.strokeStyle = `rgba(52, 152, 219, ${pulse})`;
                    ctx.lineWidth = Math.max(3, canvas.width / 120);
                    ctx.beginPath();
                    this.box.forEach(([x, y], i) => (i ? ctx.lineTo(x * s, y * s) : ctx.moveTo(x * s, y * s)));
                    ctx.closePath();
                    ctx.stroke();
                    // The tile borders the grid was fitted to.
                    ctx.fillStyle = '#f5b800';
                    const r = Math.max(4, canvas.width / 80);
                    for (const [x, y] of this.matches) {
                        ctx.beginPath();
                        ctx.arc(x * s, y * s, r, 0, 2 * Math.PI);
                        ctx.fill();
                    }
                    ctx.restore();
                }
                return;
            }
            if (!this.city) return;
            canvas.width = this.city.width;
            canvas.height = this.city.height;
            ctx.drawImage(this.city, 0, 0);
            const half = this.sizes.tileTemplateSize / 2;

            if (this.stage === 'searching') {
                // Every match so far, faintly; the newest batch brighter.
                ctx.lineWidth = 1;
                ctx.globalAlpha = 0.25;
                for (const [x, y, kind] of this.candidates) {
                    ctx.strokeStyle = colorOf(kind);
                    ctx.strokeRect(x - half, y - half, half * 2, half * 2);
                }
                ctx.globalAlpha = 0.9;
                ctx.lineWidth = 2;
                for (const [x, y, kind] of this.latest || []) {
                    ctx.strokeStyle = colorOf(kind);
                    ctx.strokeRect(x - half, y - half, half * 2, half * 2);
                }
                ctx.globalAlpha = 1;
                if (!reducedMotion()) {
                    const t = (performance.now() / 1400) % 1;
                    const y = t * canvas.height;
                    const gradient = ctx.createLinearGradient(0, y - 40, 0, y);
                    gradient.addColorStop(0, 'rgba(52, 152, 219, 0)');
                    gradient.addColorStop(1, 'rgba(52, 152, 219, 0.45)');
                    ctx.fillStyle = gradient;
                    ctx.fillRect(0, y - 40, canvas.width, 40);
                }
            } else if (this.stage === 'done' && this.layout) {
                drawTiles(ctx, this.layout, 0, 0);
            }
        }
    }

    /** Outline each detected tile in its colour and label it. (ox, oy) shifts the layout's coordinates. */
    function drawTiles(ctx, layout, ox, oy) {
        const { tileSize, tiles } = layout;
        const inset = tileSize * 0.06;
        const fontSize = Math.max(10, Math.round(tileSize * 0.14));
        ctx.save();
        ctx.font = `bold ${fontSize}px sans-serif`;
        ctx.textBaseline = 'top';
        for (const { x, y, name } of tiles) {
            const left = x - tileSize / 2 + ox + inset;
            const top = y - tileSize / 2 + oy + inset;
            const size = tileSize - inset * 2;
            const color = colorOf(name);
            ctx.lineWidth = Math.max(2, tileSize / 30);
            ctx.strokeStyle = color;
            ctx.strokeRect(left, top, size, size);
            const label = labelOf(name);
            const width = ctx.measureText(label).width + fontSize * 0.6;
            ctx.fillStyle = color;
            ctx.fillRect(left, top, Math.min(width, size), fontSize * 1.4);
            ctx.fillStyle = color === '#ffffff' || color === '#f5b800' ? '#000' : '#fff';
            ctx.fillText(label, left + fontSize * 0.3, top + fontSize * 0.2, size - fontSize * 0.6);
        }
        ctx.restore();
    }

    /**
     * The straightened city cropped to its 5x5 grid, as an image URL for the score screen's background.
     * The score screen draws its own tile icons on top, so the tiles are not outlined here.
     */
    function cityGridImage(oriented, layout) {
        const city = imageDataToCanvas(oriented);
        const size = layout.tileSize * 5;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = Math.round(size);
        canvas.getContext('2d').drawImage(city, -layout.originX, -layout.originY);
        return canvas.toDataURL('image/jpeg', 0.85);
    }

    window.RecognitionView = RecognitionView;
    window.cityGridImage = cityGridImage;
}());
