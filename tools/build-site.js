/*
 * Assembles the static site for deployment, and lists every file with its hash in the service worker
 * so the app can be installed for offline use and can tell when there is an update.
 *
 *   node tools/build-site.js [output folder, default _site]
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, '_site'));
const SITE = ['index.html', 'manifest.webmanifest', 'static', 'images'];
const EXCLUDE = ['images/city1.png', 'static/icons/app/icon.svg']; // Test photo and icon source.
const PLACEHOLDER = /const FILES = \{.*\};/;

function listFiles(dir, prefix = '') {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory()
        ? listFiles(path.join(dir, entry.name), `${prefix}${entry.name}/`)
        : [prefix + entry.name])).sort();
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
for (const name of SITE) fs.cpSync(path.join(ROOT, name), path.join(OUT, name), { recursive: true });
for (const name of EXCLUDE) fs.rmSync(path.join(OUT, name));

const files = {};
for (const name of listFiles(OUT)) {
    files[name] = crypto.createHash('sha256').update(fs.readFileSync(path.join(OUT, name))).digest('base64');
}
if (!files['static/vendor/opencv.js']) throw new Error('static/vendor/opencv.js is missing; run npm install first.');

const worker = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
if (!PLACEHOLDER.test(worker)) throw new Error('Could not find the FILES list in sw.js.');
fs.writeFileSync(path.join(OUT, 'sw.js'), worker.replace(PLACEHOLDER, () => `const FILES = ${JSON.stringify(files, null, 4)};`));

console.log(`Built ${Object.keys(files).length} files in ${OUT}`);
