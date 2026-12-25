# b2c-calculator
A calculator for the board game, Between Two Cities.

Take a photo of your city and the calculator recognises the tiles and scores it. Everything runs
on the device in the browser (OpenCV.js in Web Workers), so the site is fully static and needs no server.

## Development
```sh
npm install   # installs OpenCV.js and copies it to static/vendor/
npm start     # serves the site at http://localhost:8000
npm run preview  # builds the site as deployed (with offline support) and serves it at the same address
npm test      # runs the recognizer under Node on images/city1.png
```
`node tests/recognition.test.js path/to/photo.jpg` prints the grid recognised from any photo.

The tile template images are stored in Git LFS (`git lfs pull`).

## How it works
- `static/scripts/recognition.js` finds the city grid by searching for the stone border all tiles share
  (`images/tile_frame.png`, rebuilt with `node tools/make-frame-template.js`) and fitting a 5x5 lattice to
  the matches, straightens it, then template-matches every tile type and the landscape, clusters the
  matches and assembles the grid (the tile matching is a port of the original Python/OpenCV code).
- `static/scripts/recognizer.js` decodes the images and splits the work over a pool of
  `recognition-worker.js` Web Workers, reporting progress.
- `static/scripts/score.js` scores the grid; tiles can be corrected by hand.
- `sw.js` saves the whole app (including the ~13 MB OpenCV.js) on the device on the first visit, so it can be
  installed and works offline. `tools/build-site.js` writes the hash of every file into it, so each deployment
  that changes the site is picked up as an update.
- `static/scripts/pwa.js` offers to install the app, checks for updates when the app is opened or returned to,
  and switches to a new version when the user taps Update.

## Deployment
`.github/workflows/pages.yml` publishes the site to GitHub Pages on every push to `main`.
In the repository settings, set Pages > Source to "GitHub Actions".

ISSUES:
- Tuning Civic and Tavern identification
- Style civic selection to look a bit nicer
