// Reads roof colors and roof edges for the baked LoD2 buildings:
//
//   npm run bake-roofs                       # after bake-lod2
//   node tools/bake-roofs.mjs --cache <dir>  # reuses the raw photo tiles
//
// One clean color per building for its pitched and one for its flat roofs, the
// median of the aerial photo. Laying the photo itself over the roofs looks
// blurry, and it carries shadows, dormers and leaning walls that are not there
// in the model.
//
// Output: public/data/roofs.bin, in the order of lod2.json/lod2.bin
//   6 bytes per building   sRGB of the pitched roof, sRGB of the flat roof
//   1 byte per triangle    2 bits per edge (v0v1, v1v2, v2v0):
//                          0 inside a face, 1 ridge or hip, 2 valley, 3 free edge
// Data source: Bayerische Vermessungsverwaltung, DOP40 and LoD2 (CC BY 4.0)

import { readFileSync, writeFileSync } from 'node:fs';
import sharp from 'sharp';
import { TILE, NATIVE, minE, maxN, cols, rows, loadTile } from './dop-tiles.mjs';
import { dopTransform } from '../src/dop.js';

const cacheAt = process.argv.indexOf('--cache');
const CACHE = cacheAt === -1 ? null : process.argv[cacheAt + 1];
const DIR = 'public/data';

const { buildings } = JSON.parse(readFileSync(`${DIR}/lod2.json`, 'utf8'));
const bin = readFileSync(`${DIR}/lod2.bin`);
const n = bin.length / 11;
const pos = new Int16Array(bin.buffer.slice(bin.byteOffset, bin.byteOffset + n * 6));
const wall = bin.subarray(n * 10, n * 11);

// the whole photo as one RGB raster
const W = cols * TILE;
const H = rows * TILE;
const photo = Buffer.alloc(W * H * 3);
for (let row = 0; row < rows; row++) {
  for (let col = 0; col < cols; col++) {
    const px = await sharp(await loadTile(col, row, CACHE)).removeAlpha().raw().toBuffer();
    for (let y = 0; y < TILE; y++) px.copy(photo, ((row * TILE + y) * W + col * TILE) * 3, y * TILE * 3, (y + 1) * TILE * 3);
  }
  console.log(`Luftbild: Zeile ${row + 1} von ${rows}`);
}
const T = dopTransform({ width: W, height: H, cellSize: NATIVE, minE, maxN });

const median = (a) => a.sort((x, y) => x - y)[a.length >> 1];
function medianColor(s) {
  return [0, 1, 2].map((k) => median(s.map((i) => photo[i + k])));
}
const luma = (c) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];

const colors = new Uint8Array(buildings.length * 6);
const edges = new Uint8Array(n / 3);
const count = [0, 0, 0, 0];

buildings.forEach((b, bi) => {
  // unit normals (upwards) of the roof triangles
  const tris = [];
  for (let t = b.s; t < b.s + b.n; t += 3) {
    if (wall[t]) continue;
    const p = [0, 1, 2].map((k) => [pos[(t + k) * 3] / 10, pos[(t + k) * 3 + 1] / 10, pos[(t + k) * 3 + 2] / 10]);
    const u = p[1].map((v, k) => v - p[0][k]);
    const v = p[2].map((w, k) => w - p[0][k]);
    let N = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const len = Math.hypot(...N);
    if (len < 1e-3) continue;
    N = N.map((c) => (N[1] < 0 ? -c : c) / len);
    tris.push({ t, p, N, area: len / 2 });
  }

  // ---- colors: photo samples per compass direction the face looks to ----
  const flat = [];
  const sectors = Array.from({ length: 8 }, () => []);
  for (const { p, N, area } of tris) {
    if (N[1] < 0.35) continue;
    const list = N[1] > 0.97 ? flat : sectors[Math.floor((Math.atan2(N[2], N[0]) / (2 * Math.PI) + 1) * 8 + 0.5) % 8];
    const m = Math.min(4000, Math.ceil(area * N[1] * 5));
    for (let i = 0; i < m; i++) {
      // low-discrepancy points in the triangle, pulled in a little from its edges
      let r = ((i + 0.5) * 0.7548776662) % 1;
      let s = ((i + 0.5) * 0.569840291) % 1;
      if (r + s > 1) [r, s] = [1 - r, 1 - s];
      r = 0.05 + r * 0.85;
      s = 0.05 + s * 0.85;
      const x = p[0][0] + r * (p[1][0] - p[0][0]) + s * (p[2][0] - p[0][0]);
      const z = p[0][2] + r * (p[1][2] - p[0][2]) + s * (p[2][2] - p[0][2]);
      const c = Math.floor((T.u.x * x + T.u.y * z + T.u.z) * W);
      const q = Math.floor((T.v.x * x + T.v.y * z + T.v.z) * H);
      if (c >= 0 && q >= 0 && c < W && q < H) list.push((q * W + c) * 3);
    }
  }
  // the sunlit side shows the material, the others lie in the photo's shade
  const total = sectors.reduce((a, s) => a + s.length, 0);
  let pitched = null;
  for (const s of sectors) {
    if (s.length < 20 || s.length < total * 0.12) continue;
    const c = medianColor(s);
    if (!pitched || luma(c) > luma(pitched)) pitched = c;
  }
  const flatC = flat.length > 8 ? medianColor(flat) : null;
  const all = !pitched && !flatC ? sectors.flat() : [];
  const fallback = all.length ? medianColor(all) : [150, 120, 105];
  colors.set([...(pitched ?? flatC ?? fallback), ...(flatC ?? pitched ?? fallback)], bi * 6);

  // ---- edges ----
  const ids = new Map();
  const shared = new Map();
  for (const tri of tris) {
    const v = tri.p.map((q) => {
      const key = q.join();
      if (!ids.has(key)) ids.set(key, ids.size);
      return ids.get(key);
    });
    tri.keys = [0, 1, 2].map((k) => {
      const a = v[k];
      const c = v[(k + 1) % 3];
      return a < c ? `${a}_${c}` : `${c}_${a}`;
    });
    for (const key of tri.keys) {
      if (!shared.has(key)) shared.set(key, []);
      shared.get(key).push(tri);
    }
  }
  for (const tri of tris) {
    let bits = 0;
    tri.keys.forEach((key, k) => {
      const other = shared.get(key).find((o) => o !== tri);
      let kind = 3;
      if (other) {
        const dot = tri.N[0] * other.N[0] + tri.N[1] * other.N[1] + tri.N[2] * other.N[2];
        if (dot > 0.985) kind = 0;
        else {
          // does the neighbor fall away from this face's plane (ridge) or rise above it (valley)?
          const mid = (q) => [0, 1, 2].map((c) => (q.p[0][c] + q.p[1][c] + q.p[2][c]) / 3);
          const m = mid(other);
          const h = [0, 1, 2].reduce((a, c) => a + (m[c] - tri.p[k][c]) * tri.N[c], 0);
          kind = h < 0 ? 1 : 2;
        }
      }
      count[kind]++;
      bits |= kind << (k * 2);
    });
    edges[tri.t / 3] = bits;
  }
});

writeFileSync(`${DIR}/roofs.bin`, Buffer.concat([colors, edges]));
console.log(`roofs.bin: ${buildings.length} Gebäude, Kanten innen/First/Kehle/frei: ${count.join(' / ')}`);
