// Tile grid and download of the Bavarian aerial photo (DOP40), shared by
// bake-dop.mjs and bake-roofs.mjs.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { MAP_BBOX, TERRAIN_MARGIN } from '../src/config.js';
import { lonLatToUtm } from '../src/utm.js';

const WMS = 'https://geoservices.bayern.de/od/wms/dop/v1/dop40';
export const TILE = 2000; // pixels per request
export const NATIVE = 0.4; // m per pixel of the source
export const TILE_M = TILE * NATIVE;

const margin = TERRAIN_MARGIN + 40;
const corners = [
  [MAP_BBOX.west, MAP_BBOX.south],
  [MAP_BBOX.east, MAP_BBOX.south],
  [MAP_BBOX.west, MAP_BBOX.north],
  [MAP_BBOX.east, MAP_BBOX.north],
].map(([lon, lat]) => lonLatToUtm(lon, lat));
export const minE = Math.floor(Math.min(...corners.map((c) => c.easting)) - margin);
export const maxE = Math.ceil(Math.max(...corners.map((c) => c.easting)) + margin);
export const minN = Math.floor(Math.min(...corners.map((c) => c.northing)) - margin);
export const maxN = Math.ceil(Math.max(...corners.map((c) => c.northing)) + margin);
export const cols = Math.ceil((maxE - minE) / TILE_M);
export const rows = Math.ceil((maxN - minN) / TILE_M);

/** JPEG of one tile, from the cache directory if there is one */
export async function loadTile(col, row, cache = null) {
  const w = minE + col * TILE_M;
  const n = maxN - row * TILE_M;
  const file = cache && `${cache}/dop40_${w}_${n}.jpg`;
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
      if (file) {
        mkdirSync(cache, { recursive: true });
        writeFileSync(file, buf);
      }
      return buf;
    } catch (err) {
      if (attempt === 4) throw err;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}
