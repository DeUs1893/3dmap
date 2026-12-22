// Draws the ground field in square tiles of 64×64 cells: 2 m cells around the
// camera, 4 m further out, 8 m for the rest of the map. Only the 8 m tiles exist
// from the start, finer ones are built when the camera comes near.
import * as THREE from 'three';
import { noise2D } from './geo.js';
import { applyGroundDetail } from './terrain.js';
import { CELL, ROOT } from './groundfield.js';
import { weatherize } from './weather.js';
import { applyGroundSurface, GROUND_KIND, pavedShare } from './groundsurface.js';

const N = 64; // cells per tile edge
const V = N + 1;
const LEVELS = [
  // nodes per cell, tile size, camera distance at which it splits further,
  // how far the ground dips below the roads (coarse cells would cut through them)
  { step: 4, size: ROOT, split: 1000, sink: 0.5, reach: 90 },
  { step: 2, size: ROOT / 2, split: 270, sink: 0.25, reach: 55 },
  { step: 1, size: ROOT / 4, split: 0, sink: 0.35, reach: -16 },
];
const KEEP = 220; // finer tiles kept in memory
const BUDGET = 5; // ms per frame for new tiles

const C_VALLEY = new THREE.Color(0x2e3527);
const C_HILL = new THREE.Color(0x3e4633);
const C_FIELD = new THREE.Color(0x4d4a33); // dry meadow
const C_ROCK = new THREE.Color(0x49443c);
const C_BED = new THREE.Color(0x141d22);
const C_KIND = {
  [GROUND_KIND.green]: new THREE.Color(0x32432d),
  [GROUND_KIND.forest]: new THREE.Color(0x27351f),
  [GROUND_KIND.vineyard]: new THREE.Color(0x3d4a2a),
  [GROUND_KIND.cemetery]: new THREE.Color(0x2e3a2c),
  [GROUND_KIND.plaza]: new THREE.Color(0x5e574a),
  [GROUND_KIND.parking]: new THREE.Color(0x46484c),
  [GROUND_KIND.urban]: new THREE.Color(0x4f4a3f),
};

// grid plus a skirt that hides the cracks between tiles of different fineness
function tileIndex() {
  const idx = [];
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const a = j * V + i;
      idx.push(a, a + V, a + 1, a + 1, a + V, a + V + 1);
    }
  }
  const edge = (from, stride, base, flip) => {
    for (let i = 0; i < N; i++) {
      const a = from + i * stride;
      const b = a + stride;
      const c = base + i;
      if (flip) idx.push(a, b, c, b, c + 1, c);
      else idx.push(a, c, b, b, c, c + 1);
    }
  };
  const s = V * V;
  edge(0, 1, s, true); // north
  edge(N * V, 1, s + V, false); // south
  edge(0, V, s + 2 * V, false); // west
  edge(N, V, s + 3 * V, true); // east
  return new THREE.BufferAttribute(new Uint16Array(idx), 1);
}

export class Terrain {
  /**
   * @param field   ground field (groundfield.js)
   * @param landuse raster (landuse.js)
   * @param tex     Blender surface textures or null
   * @param builtUp (x, z) → 0..1, share of built-up ground
   */
  constructor(field, landuse, tex = null, builtUp = null) {
    this.field = field;
    this.landuse = landuse;
    this.textured = !!tex;
    this.builtUp = builtUp;
    this.index = tileIndex();
    this.material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 });
    if (tex) applyGroundSurface(this.material, tex, landuse);
    else applyGroundDetail(this.material);
    weatherize(this.material, { snow: 'ground', wet: true });
    this.group = new THREE.Group();
    this.group.name = 'terrain';
    this.frame = 0;
    this.fine = new Set(); // tiles that may be dropped again
    this.roots = [];
    for (let j = 0; j < field.blocksZ; j++) for (let i = 0; i < field.blocksX; i++) this.roots.push(this.#node(0, i * N * 4, j * N * 4));
    for (const r of this.roots) this.#build(r);
  }

  #node(level, k, j) {
    const { size } = LEVELS[level];
    const x = this.field.minX + k * CELL;
    const z = this.field.minZ + j * CELL;
    return { level, k, j, x, z, size, mesh: null, kids: null, used: 0 };
  }

  #build(t) {
    const f = this.field;
    const { step, sink, reach } = LEVELS[t.level];
    const { nx, nz, h, road, wet } = f;
    const count = V * V + 4 * V;
    const pos = new Float32Array(count * 3);
    const nor = new Int16Array(count * 4);
    const col = new Uint16Array(count * 4).fill(65535); // linear, dark: 8 bits would band
    const gnd = new Uint8Array(count * 4);
    const c = new THREE.Color();
    const byte = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));
    const height = (k, j) => h[Math.max(0, Math.min(nz - 1, j)) * nx + Math.max(0, Math.min(nx - 1, k))];
    let lo = Infinity;
    let hi = -Infinity;
    for (let j = 0, v = 0; j < V; j++) {
      for (let i = 0; i < V; i++, v++) {
        const k = t.k + i * step;
        const r = t.j + j * step;
        const q = r * nx + k;
        const x = f.minX + k * CELL;
        const z = f.minZ + r * CELL;
        const y = wet[q] && road[q] < 0 ? f.bedY(x, z, h[q]) : h[q];
        // under a road the ground makes room: gradually on the fine tiles,
        // where the road edge has to meet it exactly, wholesale on the coarse ones
        const inside = road[q];
        const dip = t.level === 2 ? Math.max(0, Math.min(1, (inside + reach) / 15)) : inside > -reach ? 1 : 0;
        pos[v * 3] = x;
        pos[v * 3 + 1] = y - dip * sink;
        pos[v * 3 + 2] = z;
        if (y < lo) lo = y;
        if (y > hi) hi = y;
        const gx = (height(k - step, r) - height(k + step, r)) / (2 * step * CELL);
        const gz = (height(k, r - step) - height(k, r + step)) / (2 * step * CELL);
        const l = 32767 / Math.hypot(gx, 1, gz);
        nor[v * 4] = gx * l;
        nor[v * 4 + 1] = l;
        nor[v * 4 + 2] = gz * l;

        const bed = wet[q] === 2 && road[q] < 0;
        const kind = this.landuse.data ? this.landuse.kindAt(x, z) : 0;
        const patch = noise2D(x / 150, z / 150);
        const rocky = Math.max(0, Math.min(1, (Math.abs(height(k + 7, r) - y) + Math.abs(height(k, r + 7) - y) - 3) / 12));
        if (bed) c.copy(C_BED);
        else {
          c.copy(C_VALLEY).lerp(C_HILL, Math.max(0, Math.min(1, y / 170)));
          c.lerp(C_FIELD, patch * patch * 0.45);
          c.multiplyScalar(0.92 + noise2D(x / 16, z / 16) * 0.16);
          c.lerp(C_ROCK, rocky * 0.55).multiplyScalar(1 - rocky * 0.18);
          if (kind && !this.textured) c.copy(C_KIND[kind]);
        }
        col[v * 4] = c.r * 65535;
        col[v * 4 + 1] = c.g * 65535;
        col[v * 4 + 2] = c.b * 65535;
        gnd[v * 4] = bed ? 255 : 0;
        gnd[v * 4 + 1] = byte(patch * patch * 1.6);
        gnd[v * 4 + 2] = byte(rocky);
        gnd[v * 4 + 3] = this.builtUp && !bed ? byte(pavedShare(x, z, this.builtUp(x, z))) : 0;
      }
    }
    const drop = 1 + step * 0.6;
    let s = V * V;
    for (const [from, stride] of [[0, 1], [N * V, 1], [0, V], [N, V]]) {
      for (let i = 0; i < V; i++, s++) {
        const a = from + i * stride;
        for (let m = 0; m < 3; m++) pos[s * 3 + m] = pos[a * 3 + m];
        pos[s * 3 + 1] -= drop;
        for (let m = 0; m < 4; m++) {
          nor[s * 4 + m] = nor[a * 4 + m];
          col[s * 4 + m] = col[a * 4 + m];
          gnd[s * 4 + m] = gnd[a * 4 + m];
        }
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 4, true));
    g.setAttribute('color', new THREE.BufferAttribute(col, 4, true));
    g.setAttribute('aGround', new THREE.BufferAttribute(gnd, 4, true));
    g.setIndex(this.index);
    g.boundingBox = new THREE.Box3(
      new THREE.Vector3(t.x, lo - drop - sink, t.z),
      new THREE.Vector3(t.x + t.size, hi, t.z + t.size)
    );
    g.boundingSphere = g.boundingBox.getBoundingSphere(new THREE.Sphere());
    const mesh = new THREE.Mesh(g, this.material);
    mesh.name = 'terrain';
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.visible = t.level === 0;
    t.mesh = mesh;
    t.lo = lo;
    t.hi = hi;
    this.group.add(mesh);
    if (t.level > 0) this.fine.add(t);
  }

  #distance(t, p) {
    return Math.hypot(
      Math.max(t.x - p.x, 0, p.x - t.x - t.size),
      Math.max(t.lo - p.y, 0, p.y - t.hi),
      Math.max(t.z - p.z, 0, p.z - t.z - t.size)
    );
  }

  /** picks the tiles for this camera position; `all` builds missing ones without a time limit */
  update(p, all = false) {
    this.frame++;
    const missing = [];
    const show = (t, on) => (t.mesh.visible = on);
    const hide = (t) => {
      if (t.mesh) show(t, false);
      t.kids?.forEach(hide);
    };
    const pick = (t) => {
      t.used = this.frame;
      const L = LEVELS[t.level];
      const d = this.#distance(t, p);
      if (d < L.split) {
        if (!t.kids) {
          const n = (N * L.step) / 2;
          t.kids = [[0, 0], [n, 0], [0, n], [n, n]].map(([a, b]) => this.#node(t.level + 1, t.k + a, t.j + b));
        }
        const open = t.kids.filter((k) => !k.mesh);
        for (const k of t.kids) k.used = this.frame;
        if (!open.length) {
          show(t, false);
          t.kids.forEach(pick);
          return;
        }
        missing.push({ d, open });
      }
      show(t, true);
      t.kids?.forEach(hide);
    };
    this.roots.forEach(pick);
    if (missing.length) {
      missing.sort((a, b) => a.d - b.d);
      const end = performance.now() + (all ? Infinity : BUDGET);
      build: for (const m of missing) {
        for (const t of m.open) {
          this.#build(t);
          if (performance.now() > end) break build;
        }
      }
      if (all) this.update(p, true);
    }
    if (this.fine.size > KEEP) this.#trim();
  }

  #trim() {
    const old = [...this.fine].filter((t) => t.used < this.frame - 60 && !t.mesh.visible).sort((a, b) => a.used - b.used);
    for (const t of old.slice(0, this.fine.size - KEEP)) {
      this.group.remove(t.mesh);
      t.mesh.geometry.dispose();
      t.mesh = null;
      this.fine.delete(t);
    }
  }
}
