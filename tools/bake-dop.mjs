// Bakes the official Bavarian aerial photo (DOP40, 40 cm per pixel) into one
// ground texture that covers the terrain. The app lays it over the ground,
// bake-roofs.mjs reads the roof colors from it; without the files it falls back to the procedural look.
//
//   npm run bake-dop                      # loads the tiles over WMS
//                                         (behind a proxy: NODE_USE_ENV_PROXY=1)
//   node tools/bake-dop.mjs --cache <dir> # keeps the raw tiles for another run
//   node tools/bake-dop.mjs --out <dir>   # output dir (default public/data)
//
// Output: dop.webp + dop.json (extent in UTM32, north up)
// Data source: Bayerische Vermessungsverwaltung, DOP40 (CC BY 4.0)
// https://geodaten.bayern.de/opengeodata/OpenDataDetail.html?pn=dop40

import { mkdirSync, writeFileSync } from 'node:fs';
import sharp from 'sharp';
import { TILE_M, minE, maxE, minN, maxN, cols, rows, loadTile } from './dop-tiles.mjs';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
};
const OUT = arg('--out', 'public/data');
const CACHE = arg('--cache', null);
const CELL = 1; // m per pixel of the result

const px = Math.round(TILE_M / CELL);
console.log(`DOP40: ${cols * rows} Kacheln zu ${TILE_M} m, Ergebnis ${CELL} m pro Pixel`);
mkdirSync(OUT, { recursive: true });

const parts = [];
for (let row = 0; row < rows; row++) {
  for (let col = 0; col < cols; col++) {
    const input = await sharp(await loadTile(col, row, CACHE)).resize(px, px, { kernel: 'cubic' }).removeAlpha().png({ compressionLevel: 1 }).toBuffer();
    parts.push({ input, left: col * px, top: row * px });
  }
  console.log(`Zeile ${row + 1} von ${rows}`);
}
const W = cols * px;
const H = rows * px;
const width = Math.min(W, Math.ceil((maxE - minE) / CELL));
const height = Math.min(H, Math.ceil((maxN - minN) / CELL));
const full = await sharp({ create: { width: W, height: H, channels: 3, background: '#556040' } }).composite(parts).png({ compressionLevel: 1 }).toBuffer();
const info = await sharp(full).extract({ left: 0, top: 0, width, height }).webp({ quality: 72, effort: 5 }).toFile(`${OUT}/dop.webp`);
writeFileSync(
  `${OUT}/dop.json`,
  JSON.stringify({ mode: 'utm32', minE, maxN, cellSize: CELL, width, height, source: 'Bayerische Vermessungsverwaltung DOP40 (CC BY 4.0)' })
);
console.log(`dop.webp: ${width}x${height}, ${(info.size / 1e6).toFixed(1)} MB`);
