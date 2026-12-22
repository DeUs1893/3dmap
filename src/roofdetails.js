// Eaves and chimneys for the surveyed buildings. The LoD2 roofs end flush with
// the walls; here they get their overhang with gutter, fascia and soffit, whose
// shadow separates roof and wall, and the pitched ones get a chimney or two.
import * as THREE from 'three';
import { hash01 } from './geo.js';

const FASCIA = new THREE.Color(0x4a4640);
const SOFFIT = new THREE.Color(0xa79a86);
const BRICK = [0x9c6650, 0x8f5c4a, 0xa89d8f, 0x9d9286].map((c) => new THREE.Color(c));
const CROWN = new THREE.Color(0xb3aca0); // mortar bed on top of a chimney

export class RoofDetails {
  constructor() {
    this.pos = [];
    this.col = [];
    this.win = [];
    this.extra = [];
    this.idx = [];
    this.eaves = 0;
    this.chimneys = 0;
  }

  #vert(x, y, z, c, wall, seed, v = 6) {
    this.pos.push(x, y, z);
    this.col.push(c.r, c.g, c.b);
    this.win.push(0, v);
    this.extra.push(seed, wall, 0, 0);
    return this.pos.length / 3 - 1;
  }

  /**
   * Overhang along one eaves edge a→b of a roof face whose third corner is o.
   * Corners are [x, y, z]; roofC is the color of the face.
   */
  addEaves(a, b, o, roofC, seed, depth) {
    const dx = b[0] - a[0];
    const dz = b[2] - a[2];
    const len = Math.hypot(dx, dz);
    // outwards: away from the third corner
    let nx = -dz / len;
    let nz = dx / len;
    let run = (o[0] - a[0]) * nx + (o[2] - a[2]) * nz;
    if (run > 0) {
      nx = -nx;
      nz = -nz;
    }
    run = Math.abs(run);
    const drop = Math.min(0.75, (o[1] - (a[1] + b[1]) / 2) / run) * depth;
    const base = this.pos.length / 3;
    // four corners per end: roof plane at the wall, its outer edge, below the edge, back at the wall
    for (const p of [a, b]) {
      const x = p[0] + nx * depth;
      const z = p[2] + nz * depth;
      this.#vert(p[0] - nx * 0.05, p[1] + 0.03, p[2] - nz * 0.05, roofC, 0, seed);
      this.#vert(x, p[1] + 0.03 - drop, z, roofC, 0, seed);
      this.#vert(x, p[1] - 0.13 - drop, z, FASCIA, 0, seed);
      this.#vert(p[0] - nx * 0.05, p[1] - 0.13 - drop, p[2] - nz * 0.05, SOFFIT, 0, seed);
    }
    for (const [i, j] of [[0, 1], [1, 2], [2, 3]]) {
      const [p, q, r, s] = [base + i, base + j, base + 4 + i, base + 4 + j];
      this.idx.push(p, q, r, r, q, s);
    }
    for (const e of [base, base + 4]) this.idx.push(e, e + 1, e + 2, e, e + 2, e + 3);
    this.eaves++;
  }

  /** @param ridge the longest ridge edge { a, b, len } of a building */
  addChimneys(ridge, seed) {
    const { a, b, len } = ridge;
    const dx = (b[0] - a[0]) / len;
    const dz = (b[2] - a[2]) / len;
    const n = len > 14 ? 2 : 1;
    for (let k = 0; k < n; k++) {
      const h = hash01(Math.round(seed * 1e6) + k * 977);
      const t = n === 1 ? 0.2 + 0.6 * h : k === 0 ? 0.1 + 0.25 * h : 0.65 + 0.25 * h;
      const off = (hash01(Math.round(seed * 1e6) + k * 977 + 5) - 0.5) * 1.6; // beside the ridge
      const cx = a[0] + (b[0] - a[0]) * t - dz * off;
      const cz = a[2] + (b[2] - a[2]) * t + dx * off;
      const top = a[1] + (b[1] - a[1]) * t + 0.75 + 0.4 * h;
      const l = 0.35 + 0.35 * h; // half length along the ridge
      const w = 0.28;
      const c = BRICK[Math.floor(h * 17) % BRICK.length];
      const corner = ([p, q], y, color) => this.#vert(cx + dx * p - dz * q, y, cz + dz * p + dx * q, color, 1, seed);
      const plan = [[-l, -w], [l, -w], [l, w], [-l, w]];
      // own corners per face: shared ones get slanted normals, which GTAO turns dark
      for (let i = 0; i < 4; i++) {
        const [p, q] = [plan[i], plan[(i + 1) % 4]];
        const v = corner(p, top - 2.6, c);
        corner(p, top, c);
        corner(q, top - 2.6, c);
        corner(q, top, c);
        this.idx.push(v, v + 1, v + 2, v + 2, v + 1, v + 3);
      }
      const v = plan.map((p) => corner(p, top, CROWN))[0];
      this.idx.push(v, v + 3, v + 1, v + 1, v + 3, v + 2);
      this.chimneys++;
    }
  }

  build(material) {
    const n = this.pos.length / 3;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geo.setAttribute('aWin', new THREE.Float32BufferAttribute(this.win, 2));
    geo.setAttribute('aExtra', new THREE.Float32BufferAttribute(this.extra, 4));
    geo.setAttribute('aStyle', new THREE.BufferAttribute(new Uint8Array(n), 1));
    geo.setAttribute('aEdge', new THREE.Float16BufferAttribute(new Uint16Array(n * 4), 4));
    geo.setAttribute('aGnd', new THREE.BufferAttribute(new Float32Array(n).fill(-1000), 1));
    geo.setIndex(this.idx);
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.name = 'roof-details';
    return mesh;
  }
}
