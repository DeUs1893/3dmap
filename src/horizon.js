// The country around the map: real hills, woods, fields and villages out to
// about 24 km, from a coarse height grid and the ESA WorldCover land cover
// (tools/bake-horizon.mjs). Low detail on purpose, haze covers the rest.
import * as THREE from 'three';
import { BASE_ELEVATION } from './config.js';
import { groundY } from './terrain.js';
import { noise2D, hash01 } from './geo.js';
import { weatherize } from './weather.js';

// sRGB, tuned to match the textured ground of the city model
const COVER_COLORS = {
  10: [47, 62, 36], // woods
  20: [84, 92, 56],
  30: [94, 108, 60], // grassland
  40: [128, 122, 78], // arable land
  50: [134, 124, 114], // villages
  60: [134, 126, 108],
  80: [52, 68, 78], // water
  90: [80, 92, 62],
};
const FIELDS = [
  [142, 132, 82],
  [104, 116, 60],
  [120, 104, 74],
  [156, 146, 94],
  [84, 104, 52],
];

async function loadCover(url, size) {
  const img = await createImageBitmap(await (await fetch(url)).blob(), { colorSpaceConversion: 'none' });
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const px = ctx.getImageData(0, 0, size, size);
  const d = px.data;
  const cell = 9; // pixels per field block
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const code = Math.round(d[i] / 10) * 10;
      let c = COVER_COLORS[code] ?? COVER_COLORS[30];
      let shade = 0.9 + 0.2 * noise2D(x / 7, y / 7);
      if (code === 40) {
        // strips of different crops, turned from block to block
        const bx = Math.floor((x + 5 * noise2D(x / 23, y / 23)) / cell);
        const by = Math.floor((y + 5 * noise2D(y / 23 + 9, x / 23)) / cell);
        const h = hash01(bx * 7919 + by * 104729);
        const strip = Math.floor((h < 0.5 ? x : y) / 3);
        c = FIELDS[Math.floor(hash01(strip * 31 + bx * 977 + by * 6151) * FIELDS.length)];
      } else if (code === 50) {
        shade = 0.72 + 0.5 * hash01(x * 7919 + y * 104729); // roofs and gardens
      }
      d[i] = c[0] * shade;
      d[i + 1] = c[1] * shade;
      d[i + 2] = c[2] * shade;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(px, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.flipY = false; // row 0 is the northern edge (min z)
  tex.anisotropy = 8;
  return tex;
}

/** grid lines from the map edge outwards, spacing grows with the distance */
export function gridLines(lo, hi, half) {
  const inner = [];
  const n = Math.round((hi - lo) / 160);
  for (let i = 0; i <= n; i++) inner.push(lo + ((hi - lo) * i) / n);
  const outward = (start, dir) => {
    const out = [];
    let step = 90;
    let v = start;
    while (Math.abs(v) + step < half) {
      v += dir * step;
      out.push(v);
      step = Math.min(420, step * 1.045);
    }
    out.push(dir * half);
    return out;
  };
  return [...outward(lo, -1).reverse(), ...inner, ...outward(hi, 1)];
}

/**
 * @param bounds extent of the detailed terrain; the horizon mesh starts there
 * @returns the mesh, or null if the data is missing
 */
export async function loadHorizon(baseUrl, bounds) {
  try {
    const metaRes = await fetch(`${baseUrl}data/horizon.json`);
    if (!metaRes.ok) return null;
    const { half, grid, cover } = await metaRes.json();
    const [heights, map] = await Promise.all([
      fetch(`${baseUrl}data/horizon.bin`).then(async (r) => new Uint16Array(await r.arrayBuffer())),
      loadCover(`${baseUrl}data/horizon-cover.png`, cover),
    ]);
    if (heights.length !== grid * grid) return null;

    const sample = (x, z) => {
      const fx = Math.min(grid - 1.001, Math.max(0, ((x + half) / (2 * half)) * (grid - 1)));
      const fz = Math.min(grid - 1.001, Math.max(0, ((z + half) / (2 * half)) * (grid - 1)));
      const ix = Math.floor(fx);
      const iz = Math.floor(fz);
      const ax = fx - ix;
      const az = fz - iz;
      const i = iz * grid + ix;
      return (
        ((heights[i] * (1 - ax) + heights[i + 1] * ax) * (1 - az) +
          (heights[i + grid] * (1 - ax) + heights[i + grid + 1] * ax) * az) /
          10 -
        BASE_ELEVATION
      );
    };

    const xs = gridLines(bounds.minX, bounds.maxX, half);
    const zs = gridLines(bounds.minZ, bounds.maxZ, half);
    const W = xs.length;
    const pos = new Float32Array(W * zs.length * 3);
    const uv = new Float32Array(W * zs.length * 2);
    const index = [];
    zs.forEach((z, j) => {
      xs.forEach((x, i) => {
        const k = j * W + i;
        const outside = Math.hypot(
          Math.max(bounds.minX - x, 0, x - bounds.maxX),
          Math.max(bounds.minZ - z, 0, z - bounds.maxZ)
        );
        // meet the detailed terrain at its edge, then ease over to the coarse grid
        const t = Math.min(1, outside / 500);
        const y = t < 1 ? (groundY(x, z) - 0.6) * (1 - t) + sample(x, z) * t : sample(x, z);
        pos[k * 3] = x;
        pos[k * 3 + 1] = y;
        pos[k * 3 + 2] = z;
        uv[k * 2] = (x + half) / (2 * half);
        uv[k * 2 + 1] = (z + half) / (2 * half);
      });
    });
    for (let j = 0; j < zs.length - 1; j++) {
      for (let i = 0; i < W - 1; i++) {
        const cx = (xs[i] + xs[i + 1]) / 2;
        const cz = (zs[j] + zs[j + 1]) / 2;
        if (cx > bounds.minX && cx < bounds.maxX && cz > bounds.minZ && cz < bounds.maxZ) continue;
        const a = j * W + i;
        index.push(a, a + W, a + 1, a + 1, a + W, a + W + 1);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(index);
    geo.computeVertexNormals();
    const mat = weatherize(new THREE.MeshStandardMaterial({ map, roughness: 1, metalness: 0 }), { snow: 'ground', wet: true });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'horizon';
    return mesh;
  } catch (err) {
    console.warn('[horizon] Umland nicht geladen', err);
    return null;
  }
}
