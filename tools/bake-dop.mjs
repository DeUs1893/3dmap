// Bakes the official Bavarian aerial photo (DOP40, 40 cm per pixel) into one
// ground texture that covers the terrain. The app lays it over the ground and
// the roofs; without the files it falls back to the procedural look.
//
//   npm run bake-dop                      # loads the tiles over WMS
//                                         (behind a proxy: NODE_USE_ENV_PROXY=1)
//   node tools/bake-dop.mjs --cache <dir> # keeps the raw tiles for another run
//   node tools/bake-dop.mjs --out <dir>   # output dir (default public/data)
//
// Output: dop.webp + dop.json (extent in UTM32, north up)
// Data source: Bayerische Vermessungsverwaltung, DOP40 (CC BY 4.0)
// https://geodaten.bayern.de/opengeodata/OpenDataDetail.html?pn=dop40

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import sharp from 'sharp';
import { MAP_BBOX, TERRAIN_MARGIN } from '../src/config.js';
import { lonLatToUtm } from '../src/utm.js';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
};
const OUT = arg('--out', 'public/data');
const CACHE = arg('--cache', null);
const WMS = 'https://geoservices.bayern.de/od/wms/dop/v1/dop40';
const TILE = 2000; // pixels per request
const NATIVE = 0.4; // m per pixel of the source
const CELL = 1; // m per pixel of the result
const TILE_M = TILE * NATIVE;

const margin = TERRAIN_MARGIN + 40;
const corners = [
  [MAP_BBOX.west, MAP_BBOX.south],
  [MAP_BBOX.east, MAP_BBOX.south],
  [MAP_BBOX.west, MAP_BBOX.north],
  [MAP_BBOX.east, MAP_BBOX.north],
].map(([lon, lat]) => lonLatToUtm(lon, lat));
const minE = Math.floor(Math.min(...corners.map((c) => c.easting)) - margin);
const maxE = Math.ceil(Math.max(...corners.map((c) => c.easting)) + margin);
const minN = Math.floor(Math.min(...corners.map((c) => c.northing)) - margin);
const maxN = Math.ceil(Math.max(...corners.map((c) => c.northing)) + margin);

async function load(col, row) {
  const w = minE + col * TILE_M;
  const n = maxN - row * TILE_M;
  const file = CACHE && `${CACHE}/dop40_${w}_${n}.jpg`;
  if (file && existsSync(file)) return readFileSync(file);
  const url =
    `${WMS}?service=WMS&version=1.1.1&request=GetMap&layers=by_dop40c&styles=&srs=EPSG:25832&format=image/jpeg` +
    `&width=${TILE}&height=${TILE}&bbox=${w},${n - TILE_M},${w + TILE_M},${n}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url);
      const type = res.headers.get('content-type') ?? '';
      if (!res.ok || !type.startsWith('image/')) throw new Error(`HTTP ${res.status} ${type}: ${(await res.text()).slice(0, 200)}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (file) writeFileSync(file, buf);
      return buf;
    } catch (err) {
      if (attempt === 4) throw err;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

const cols = Math.ceil((maxE - minE) / TILE_M);
const rows = Math.ceil((maxN - minN) / TILE_M);
const px = Math.round(TILE_M / CELL);
console.log(`DOP40: ${cols * rows} Kacheln zu ${TILE_M} m, Ergebnis ${CELL} m pro Pixel`);
if (CACHE) mkdirSync(CACHE, { recursive: true });
mkdirSync(OUT, { recursive: true });

const parts = [];
for (let row = 0; row < rows; row++) {
  for (let col = 0; col < cols; col++) {
    const input = await sharp(await load(col, row)).resize(px, px, { kernel: 'cubic' }).removeAlpha().png({ compressionLevel: 1 }).toBuffer();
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
