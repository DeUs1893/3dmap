// Bakes the surroundings of the map: a coarse heightmap and a land cover map
// about 24 km in every direction, so the view ends at real hills, woods and
// villages instead of the edge of the city model.
//
// Sources:
//   AWS Open Data "Terrain Tiles" (terrarium encoding)
//   ESA WorldCover 2021 v200, 10 m (CC BY 4.0) — © ESA WorldCover project /
//   Contains modified Copernicus Sentinel data (2021) processed by ESA
//   WorldCover consortium
//
// Output:
//   public/data/horizon.json       extent and grid size (local scene meters)
//   public/data/horizon.bin        Uint16 grid, elevation in decimeters, north to south
//   public/data/horizon-cover.png  8-bit grayscale, WorldCover class per pixel
//
// Usage: node tools/bake-horizon.mjs

import { writeFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { fromUrl } from 'geotiff';
import { unproject } from '../src/geo.js';

const HALF = 24000; // meters from the map center
const GRID = 400; // height samples per side (120 m)
const COVER = 1024; // land cover pixels per side (47 m)
const ZOOM = 11;
const TILE_URL = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
const COVER_URL =
  'https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/ESA_WorldCover_10m_2021_v200_N48E009_Map.tif';

const tileX = (lon) => ((lon + 180) / 360) * 2 ** ZOOM;
const tileY = (lat) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** ZOOM;
};

const nw = unproject(-HALF, -HALF);
const se = unproject(HALF, HALF);

// ---- heights ----
const tiles = new Map();
const jobs = [];
for (let y = Math.floor(tileY(nw.lat)); y <= Math.floor(tileY(se.lat)); y++) {
  for (let x = Math.floor(tileX(nw.lon)); x <= Math.floor(tileX(se.lon)); x++) {
    jobs.push(
      (async () => {
        const res = await fetch(TILE_URL(ZOOM, x, y));
        if (!res.ok) throw new Error(`${TILE_URL(ZOOM, x, y)}: HTTP ${res.status}`);
        tiles.set(`${x}_${y}`, PNG.sync.read(Buffer.from(await res.arrayBuffer())));
      })()
    );
  }
}
await Promise.all(jobs);

function texel(px, py) {
  const png = tiles.get(`${Math.floor(px / 256)}_${Math.floor(py / 256)}`);
  const i = ((py & 255) * 256 + (px & 255)) * 4;
  return png.data[i] * 256 + png.data[i + 1] + png.data[i + 2] / 256 - 32768;
}
function elevation(lon, lat) {
  const fx = tileX(lon) * 256 - 0.5;
  const fy = tileY(lat) * 256 - 0.5;
  const x = Math.floor(fx);
  const y = Math.floor(fy);
  const ax = fx - x;
  const ay = fy - y;
  return (
    (texel(x, y) * (1 - ax) + texel(x + 1, y) * ax) * (1 - ay) +
    (texel(x, y + 1) * (1 - ax) + texel(x + 1, y + 1) * ax) * ay
  );
}

const heights = new Uint16Array(GRID * GRID);
let min = Infinity;
let max = -Infinity;
for (let j = 0; j < GRID; j++) {
  for (let i = 0; i < GRID; i++) {
    const p = unproject(-HALF + (i / (GRID - 1)) * 2 * HALF, -HALF + (j / (GRID - 1)) * 2 * HALF);
    const e = elevation(p.lon, p.lat);
    if (!(e > 50 && e < 1000)) throw new Error(`implausible elevation ${e} at ${p.lon}, ${p.lat}`);
    min = Math.min(min, e);
    max = Math.max(max, e);
    heights[j * GRID + i] = Math.round(e * 10);
  }
}

// ---- land cover: scene coordinates are linear in lon/lat, so a plain resample fits ----
const tiff = await fromUrl(COVER_URL);
const [cover] = await tiff.readRasters({
  bbox: [nw.lon, se.lat, se.lon, nw.lat],
  width: COVER,
  height: COVER,
  resampleMethod: 'nearest',
});
const png = new PNG({ width: COVER, height: COVER, colorType: 0, inputColorType: 0, bitDepth: 8, inputHasAlpha: false });
png.data = Buffer.from(cover);

writeFileSync('public/data/horizon.bin', Buffer.from(heights.buffer));
writeFileSync(
  'public/data/horizon-cover.png',
  PNG.sync.write(png, { colorType: 0, inputColorType: 0, inputHasAlpha: false, deflateLevel: 9 })
);
writeFileSync('public/data/horizon.json', JSON.stringify({ half: HALF, grid: GRID, cover: COVER, unit: 'decimeter' }, null, 2));

const share = {};
for (const c of cover) share[c] = (share[c] ?? 0) + 1 / cover.length;
console.log(`Elevation ${min.toFixed(0)} … ${max.toFixed(0)} m`);
console.log('Land cover', Object.fromEntries(Object.entries(share).map(([k, v]) => [k, `${(v * 100).toFixed(1)} %`])));
