// Landuse (lawn, forest, vineyard, square …) as a raster the ground shader
// looks up, so no polygon has to lie on top of the terrain.
import * as THREE from 'three';
import { getMapRect, hash01 } from './geo.js';
import { groundY } from './terrain.js';
import { ROAD_RECT_MARGIN } from './groundfield.js';
import { projectRing, ringArea, clipRingToRect } from './polyutil.js';
import { GROUND_KIND } from './groundsurface.js';

// later ones cover earlier ones
const ORDER = { urban: 0, green: 1, forest: 1, vineyard: 1, cemetery: 1, parking: 2, plaza: 3 };

// vineyard rows run downhill: angle of the axis across the slope, constant per
// parcel so the rows stay straight
function rowAngle(ring) {
  let gx = 0;
  let gz = 0;
  for (const v of ring) {
    gx += groundY(v.x + 4, v.y) - groundY(v.x - 4, v.y);
    gz += groundY(v.x, v.y + 4) - groundY(v.x, v.y - 4);
  }
  if (Math.hypot(gx, gz) < 0.05 * ring.length) {
    // flat parcel: rows along its longest edge
    let best = 0;
    ring.forEach((a, i) => {
      const b = ring[(i + 1) % ring.length];
      const l = Math.hypot(b.x - a.x, b.y - a.y);
      if (l > best) [best, gx, gz] = [l, b.x - a.x, b.y - a.y];
    });
  }
  return Math.atan2(gx, -gz); // of the vector (-gz, gx)
}

/** even-odd scanline fill of a ring in raster coordinates */
function fillRing(data, w, h, ring, value) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of ring) {
    lo = Math.min(lo, p.y);
    hi = Math.max(hi, p.y);
  }
  const xs = [];
  for (let y = Math.max(0, Math.ceil(lo - 0.5)); y <= Math.min(h - 1, Math.floor(hi - 0.5)); y++) {
    xs.length = 0;
    const c = y + 0.5;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[j];
      const b = ring[i];
      if (a.y <= c === b.y <= c) continue;
      xs.push(a.x + ((c - a.y) / (b.y - a.y)) * (b.x - a.x));
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x0 = Math.max(0, Math.ceil(xs[k] - 0.5));
      const x1 = Math.min(w, Math.floor(xs[k + 1] - 0.5) + 1);
      if (x1 > x0) data.fill(value, y * w + x0, y * w + x1);
    }
  }
}

/**
 * One byte per cell: low 3 bits the kind (GROUND_KIND), high 5 bits a detail —
 * vineyard: row axis in steps of π/32, plaza: 1 = setts.
 * @param field ground field (extent)
 * @param cell  meters per cell
 */
export function buildLanduse(greens, field, cell = 1) {
  const w = Math.round((field.maxX - field.minX) / cell);
  const h = Math.round((field.maxZ - field.minZ) / cell);
  const data = new Uint8Array(w * h);
  const rect = getMapRect(ROAD_RECT_MARGIN);
  const shapes = [];
  for (const g of greens) {
    const ring = clipRingToRect(projectRing(g.outer), rect);
    if (ring.length < 3) continue;
    const area = Math.abs(ringArea(ring));
    if (area < 40) continue;
    shapes.push({ kind: g.kind in ORDER ? g.kind : 'green', id: g.id, ring, area });
  }
  shapes.sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || b.area - a.area);
  for (const s of shapes) {
    let detail = 0;
    if (s.kind === 'vineyard') detail = Math.round(((rowAngle(s.ring) + 2 * Math.PI) % Math.PI) / (Math.PI / 32)) % 32;
    else if (s.kind === 'plaza') detail = hash01(s.id ?? Math.round(s.area)) < 0.7 ? 1 : 0;
    fillRing(
      data, w, h,
      s.ring.map((v) => ({ x: (v.x - field.minX) / cell, y: (v.y - field.minZ) / cell })),
      GROUND_KIND[s.kind] | (detail << 3)
    );
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RedFormat, THREE.UnsignedByteType);
  tex.minFilter = tex.magFilter = THREE.NearestFilter;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  const kindAt = (x, z) => {
    const c = Math.floor((x - field.minX) / cell);
    const r = Math.floor((z - field.minZ) / cell);
    return c < 0 || r < 0 || c >= w || r >= h ? 0 : data[r * w + c] & 7;
  };
  return { tex, data, kindAt, rect: new THREE.Vector4(field.minX, field.minZ, field.maxX - field.minX, field.maxZ - field.minZ) };
}
