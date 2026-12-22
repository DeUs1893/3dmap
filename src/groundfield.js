// The ground as one height field in scene coordinates (2 m grid). Everything
// that stands or lies on the ground reads it through groundY().
//
// The surveyed heights are smoothed within their rounding, the river banks are
// shaped, and every road and path is levelled into the slope the way a real
// street is built: flat across, with an even gradient along, and the ground
// beside it eased back to the survey. Roads therefore need no step.
import { Vector2 } from 'three';
import { sampleElevation, surveyGrid, setGroundField } from './terrain.js';
import { BASE_ELEVATION, TERRAIN_MARGIN } from './config.js';
import { getMapRect, unproject } from './geo.js';
import { lonLatToUtm } from './utm.js';
import { projectRing, densifyPath, clipPathToRect } from './polyutil.js';
import { sidewalkSides } from './sim/network.js';
import { prepareBridges, profileAt, profileRuns, bridgeBodies, decksAt } from './bridges.js';
import { SIDEWALK_WIDTH, hasSidewalk, CURB_H } from './roadlayout.js';

export const CELL = 2; // m between grid nodes
export const ROOT = 512; // m, the field covers whole blocks of this size (terrain tiles)
export const ROAD_RECT_MARGIN = 450; // roads are clipped this far outside the data bbox
const BANK_SLOPE = 1.5; // rise per meter from the waterline
const BED_DEPTH = 2.5;
const NO_ROAD = -127;

// The survey comes in decimeters. Relax it like a stretched skin, but keep every
// node within its rounding interval: terraces vanish, real edges stay.
function dequantize({ grid, width: w, height: h }) {
  let a = new Float32Array(grid.length);
  for (let i = 0; i < a.length; i++) a[i] = grid[i] / 10;
  let b = a.slice();
  const TOL = 0.055;
  for (let pass = 0; pass < 6; pass++) {
    for (let y = 1; y < h - 1; y++) {
      for (let i = y * w + 1, end = i + w - 2; i < end; i++) {
        const q = grid[i] / 10;
        const v = (a[i - 1] + a[i + 1] + a[i - w] + a[i + w]) * 0.25;
        b[i] = v < q - TOL ? q - TOL : v > q + TOL ? q + TOL : v;
      }
    }
    [a, b] = [b, a];
  }
  return a;
}

/** scene coordinates → column/row of the UTM grid, exact on a coarse lattice and linear between */
function gridMapper(meta, x0, z0, nx, nz) {
  const STEP = 64;
  const lw = Math.ceil(nx / STEP) + 1;
  const lh = Math.ceil(nz / STEP) + 1;
  const c = new Float64Array(lw * lh * 2);
  for (let j = 0; j < lh; j++) {
    for (let i = 0; i < lw; i++) {
      const { lon, lat } = unproject(x0 + i * STEP * CELL, z0 + j * STEP * CELL);
      const { easting, northing } = lonLatToUtm(lon, lat);
      c[(j * lw + i) * 2] = (easting - meta.originE) / meta.cellSize;
      c[(j * lw + i) * 2 + 1] = (meta.originN - northing) / meta.cellSize;
    }
  }
  return (i, j, out) => {
    const li = Math.min(lw - 2, Math.floor(i / STEP));
    const lj = Math.min(lh - 2, Math.floor(j / STEP));
    const ax = i / STEP - li;
    const az = j / STEP - lj;
    const k = (lj * lw + li) * 2;
    const m = k + lw * 2;
    out[0] = (c[k] * (1 - ax) + c[k + 2] * ax) * (1 - az) + (c[m] * (1 - ax) + c[m + 2] * ax) * az;
    out[1] = (c[k + 1] * (1 - ax) + c[k + 3] * ax) * (1 - az) + (c[m + 1] * (1 - ax) + c[m + 3] * ax) * az;
  };
}

class GroundField {
  constructor() {
    const rect = getMapRect(TERRAIN_MARGIN);
    const bx = Math.ceil((rect.maxX - rect.minX) / ROOT);
    const bz = Math.ceil((rect.maxZ - rect.minZ) / ROOT);
    this.minX = Math.round((rect.minX + rect.maxX) / 2 - (bx * ROOT) / 2);
    this.minZ = Math.round((rect.minZ + rect.maxZ) / 2 - (bz * ROOT) / 2);
    this.blocksX = bx;
    this.blocksZ = bz;
    this.nx = (bx * ROOT) / CELL + 1;
    this.nz = (bz * ROOT) / CELL + 1;
    this.maxX = this.minX + bx * ROOT;
    this.maxZ = this.minZ + bz * ROOT;
    const n = this.nx * this.nz;
    this.h = new Float32Array(n);
    /** distance to the nearest carriageway edge in decimeters, positive on the road */
    this.road = new Int8Array(n).fill(NO_ROAD);
    /** 1 water, 2 deep enough that the bed is hidden */
    this.wet = new Uint8Array(n);
  }

  survey() {
    const { nx, nz, h } = this;
    const src = surveyGrid();
    if (!src.meta || src.meta.mode !== 'utm32') {
      for (let j = 0, i = 0; j < nz; j++) {
        for (let k = 0; k < nx; k++, i++) {
          const { lon, lat } = unproject(this.minX + k * CELL, this.minZ + j * CELL);
          h[i] = sampleElevation(lon, lat) - BASE_ELEVATION;
        }
      }
      return;
    }
    const w = src.meta.width;
    const a = dequantize({ grid: src.grid, width: w, height: src.meta.height });
    const map = gridMapper(src.meta, this.minX, this.minZ, nx, nz);
    const p = [0, 0];
    for (let j = 0, i = 0; j < nz; j++) {
      for (let k = 0; k < nx; k++, i++) {
        map(k, j, p);
        const x = Math.max(0, Math.min(w - 2, Math.floor(p[0])));
        const y = Math.max(0, Math.min(src.meta.height - 2, Math.floor(p[1])));
        const ax = Math.max(0, Math.min(1, p[0] - x));
        const ay = Math.max(0, Math.min(1, p[1] - y));
        const q = y * w + x;
        h[i] = (a[q] * (1 - ax) + a[q + 1] * ax) * (1 - ay) + (a[q + w] * (1 - ax) + a[q + w + 1] * ax) * ay - BASE_ELEVATION;
      }
    }
  }

  /**
   * The ground crosses the water level exactly at the waterline. On the water
   * the field holds the surface; bedY() is what lies below.
   */
  shapeBanks(shore) {
    this.shore = shore;
    const { nx, nz, h, wet } = this;
    for (let j = 0, i = 0; j < nz; j++) {
      for (let k = 0; k < nx; k++, i++) {
        const s = shore(this.minX + k * CELL, this.minZ + j * CELL);
        if (!s) continue;
        const y = h[i];
        if (s.d < 0) h[i] = s.level;
        else h[i] = Math.min(Math.max(y, s.level + Math.min(0.3, s.d * 0.12)), s.level + s.d * BANK_SLOPE);
        // the surface is interpolated between nodes, so call it riverbed only
        // where the water hides the transition
        wet[i] = s.d < -6 ? 2 : s.d < 0 ? 1 : 0;
      }
    }
  }

  /** ground under the water at a wet node */
  bedY(x, z, y) {
    const s = this.shore(x, z);
    return s && s.d < 0 ? Math.min(y, Math.max(s.level - BED_DEPTH, s.level + s.d * BANK_SLOPE)) : y;
  }

  /** levels roads and tracks into the field */
  gradeRoads(roads, rails) {
    const n = this.h.length;
    const sumW = new Float32Array(n);
    const sumH = new Float32Array(n);
    const sumC = new Float32Array(n);
    const top = new Float32Array(n);
    const rect = getMapRect(ROAD_RECT_MARGIN);
    const add = (way, half, opts) => {
      if (!way.profile) {
        for (const piece of clipPathToRect(projectRing(way.path), rect)) {
          if (piece.length > 1) this.#stamp(densifyPath(piece, 4), half, opts, sumW, sumH, sumC, top);
        }
        return;
      }
      // next to a bridge: the height is given, and the ground stays away from the deck
      const p = way.profile;
      for (const { deck, from, to } of profileRuns(p)) {
        if (deck) continue;
        const run = [];
        for (let i = from; i <= to; i++) run.push(new Vector2(p.x[i], p.z[i]));
        for (const piece of clipPathToRect(run, rect)) {
          if (piece.length < 2) continue;
          const y = Float32Array.from(piece, (q) => profileAt(way, q.x, q.y).y);
          this.#stamp(piece, half, { ...opts, y, cut0: from > 0, cut1: to < p.x.length - 1 }, sumW, sumH, sumC, top);
        }
      }
    };
    for (const r of roads) {
      if ((r.bridge && !r.profile) || r.tunnel) continue;
      const walk = hasSidewalk(r.tags);
      const sides = walk ? sidewalkSides(r.tags) : null;
      const sw = walk && (sides.left || sides.right) ? SIDEWALK_WIDTH(r.rank) : 0;
      const path = r.rank >= 5 || r.width < 3.2;
      add(r, r.width / 2, {
        shoulder: sw ? sw + 0.4 : 0.6,
        ease: path ? 2.6 : 4,
        curbL: sides?.left ? CURB_H : 0,
        curbR: sides?.right ? CURB_H : 0,
        smooth: r.highway === 'steps' ? 0 : path ? 1 : 3,
        weight: 1 + Math.max(0, 7 - r.rank) * 0.5,
      });
    }
    for (const r of rails) {
      if ((r.bridge && !r.profile) || r.tunnel) continue;
      add(r, r.tram ? 1.2 : 1.8, { shoulder: 0.6, ease: r.tram ? 2.6 : 4, curbL: 0, curbR: 0, smooth: 4, weight: r.tram ? 1 : 3 });
    }
    const { h, road } = this;
    for (let i = 0; i < n; i++) {
      if (!top[i]) continue;
      // behind the curb, and on no other carriageway, the ground lies as high as the sidewalk
      const curb = (sumC[i] * Math.max(0, Math.min(1, -road[i] / 15))) / sumW[i];
      h[i] += (sumH[i] / sumW[i] + curb - h[i]) * top[i];
    }
  }

  #stamp(pts, half, { shoulder, ease, curbL, curbR, smooth, weight, y: given = null, cut0, cut1 }, sumW, sumH, sumC, top) {
    const { nx, nz, minX, minZ, road, wet } = this;
    const m = pts.length;
    // height along the middle, from the survey across the carriageway
    let y = new Float32Array(m);
    for (let i = 0; !given && i < m; i++) {
      const a = pts[Math.max(0, i - 1)];
      const b = pts[Math.min(m - 1, i + 1)];
      const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const ox = (-(b.y - a.y) / l) * half * 0.6;
      const oz = ((b.x - a.x) / l) * half * 0.6;
      y[i] = (this.at(pts[i].x, pts[i].y) * 2 + this.at(pts[i].x + ox, pts[i].y + oz) + this.at(pts[i].x - ox, pts[i].y - oz)) / 4;
    }
    if (given) y = given;
    for (let k = 0; !given && k < smooth; k++) {
      const s = y.slice();
      for (let i = 1; i < m - 1; i++) s[i] = (y[i - 1] + 2 * y[i] + y[i + 1]) / 4;
      y = s;
    }
    const flat = half + shoulder;
    const R = flat + ease;
    for (let i = 0; i < m - 1; i++) {
      const ax = pts[i].x;
      const az = pts[i].y;
      const dx = pts[i + 1].x - ax;
      const dz = pts[i + 1].y - az;
      const l2 = dx * dx + dz * dz;
      if (l2 < 1e-6) continue;
      const k0 = Math.max(0, Math.ceil((Math.min(ax, ax + dx) - R - minX) / CELL));
      const k1 = Math.min(nx - 1, Math.floor((Math.max(ax, ax + dx) + R - minX) / CELL));
      const j0 = Math.max(0, Math.ceil((Math.min(az, az + dz) - R - minZ) / CELL));
      const j1 = Math.min(nz - 1, Math.floor((Math.max(az, az + dz) + R - minZ) / CELL));
      for (let j = j0; j <= j1; j++) {
        for (let k = k0; k <= k1; k++) {
          const px = minX + k * CELL - ax;
          const pz = minZ + j * CELL - az;
          const along = (px * dx + pz * dz) / l2;
          if ((cut0 && i === 0 && along < 0) || (cut1 && i === m - 2 && along > 1)) continue; // the deck begins here
          const t = Math.max(0, Math.min(1, along));
          const d = Math.hypot(px - dx * t, pz - dz * t);
          if (d >= R) continue;
          const q = j * nx + k;
          const inside = Math.max(-126, Math.min(127, Math.round((half - d) * 10)));
          if (inside > road[q]) road[q] = inside;
          if (wet[q] && d > half) continue; // no embankment into the river
          const e = Math.max(0, (d - flat) / ease);
          const w = 1 - e * e * (3 - 2 * e);
          const r = (d * d) / (flat * flat);
          const g = weight / ((0.04 + r) * (0.04 + r));
          sumW[q] += g;
          sumH[q] += g * (y[i] + (y[i + 1] - y[i]) * t);
          sumC[q] += g * (dx * pz - dz * px > 0 ? curbR : curbL);
          if (w > top[q]) top[q] = w;
        }
      }
    }
  }

  /** no ground above or just below a deck: abutments end where the deck begins */
  clearDecks(ways) {
    const { nx, nz, minX, minZ, h, road } = this;
    const under = (x0, z0, x1, z1, over, fn) => {
      for (let j = Math.max(0, Math.ceil((z0 - minZ) / CELL)); j <= Math.min(nz - 1, Math.floor((z1 - minZ) / CELL)); j++) {
        for (let k = Math.max(0, Math.ceil((x0 - minX) / CELL)); k <= Math.min(nx - 1, Math.floor((x1 - minX) / CELL)); k++) {
          const y = fn(minX + k * CELL, minZ + j * CELL);
          const q = j * nx + k;
          if (y === null || h[q] <= y - 0.8) continue;
          // roads coming in level with the deck keep their bed
          if (road[q] > -5 && h[q] < y + over) continue;
          h[q] = y - 0.8;
        }
      }
    };
    for (const w of ways) {
      const p = w.profile;
      if (!p) continue;
      const R = (w.highway ? w.width / 2 : 1.8) + 1;
      for (let i = 1; i < p.x.length; i++) {
        const onDeck = p.deck[i] || p.deck[i - 1];
        if (!onDeck && !(p.own[i] && p.own[i - 1] && w.rank <= 3)) continue;
        const [ax, az] = [p.x[i - 1], p.z[i - 1]];
        const [dx, dz] = [p.x[i] - ax, p.z[i] - az];
        const l2 = dx * dx + dz * dz || 1;
        if (!onDeck) {
          // the approach: ground level with the road, nowhere above it
          for (let j = Math.max(0, Math.ceil((Math.min(az, p.z[i]) - R - minZ) / CELL)); j <= Math.min(nz - 1, Math.floor((Math.max(az, p.z[i]) + R - minZ) / CELL)); j++) {
            for (let k = Math.max(0, Math.ceil((Math.min(ax, p.x[i]) - R - minX) / CELL)); k <= Math.min(nx - 1, Math.floor((Math.max(ax, p.x[i]) + R - minX) / CELL)); k++) {
              const [x, z] = [minX + k * CELL, minZ + j * CELL];
              const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2));
              if (Math.hypot(ax + dx * t - x, az + dz * t - z) > R) continue;
              const y = p.y[i - 1] + (p.y[i] - p.y[i - 1]) * t;
              if (h[j * nx + k] > y && h[j * nx + k] < y + 1) h[j * nx + k] = y;
            }
          }
          continue;
        }
        under(Math.min(ax, p.x[i]) - R, Math.min(az, p.z[i]) - R, Math.max(ax, p.x[i]) + R, Math.max(az, p.z[i]) + R, 0.1, (x, z) => {
          const t = ((x - ax) * dx + (z - az) * dz) / l2;
          if (t < 0 || t > 1 || Math.hypot(ax + dx * t - x, az + dz * t - z) > R) return null;
          return p.y[i - 1] + (p.y[i] - p.y[i - 1]) * t;
        });
      }
    }
    for (const b of bridgeBodies()) {
      let [x0, z0, x1, z1] = [Infinity, Infinity, -Infinity, -Infinity];
      for (let i = 0; i < b.t.length; i += 3) {
        x0 = Math.min(x0, b.t[i]);
        x1 = Math.max(x1, b.t[i]);
        z0 = Math.min(z0, b.t[i + 2]);
        z1 = Math.max(z1, b.t[i + 2]);
      }
      // some models slope down below the road at their very end
      under(x0, z0, x1, z1, 2, (x, z) => {
        const d = decksAt(x, z);
        return d.length ? Math.min(...d.map((e) => e.y)) : null;
      });
    }
  }

  contains(x, z) {
    return x >= this.minX && x <= this.maxX && z >= this.minZ && z <= this.maxZ;
  }

  /** height at x/z, on exactly the triangles the finest terrain tiles draw */
  at(x, z) {
    const { nx, h } = this;
    const fx = (x - this.minX) / CELL;
    const fz = (z - this.minZ) / CELL;
    const k = Math.max(0, Math.min(nx - 2, Math.floor(fx)));
    const j = Math.max(0, Math.min(this.nz - 2, Math.floor(fz)));
    const ax = fx - k;
    const az = fz - j;
    const i = j * nx + k;
    const b = h[i + 1];
    const c = h[i + nx];
    if (ax + az <= 1) return h[i] + (b - h[i]) * ax + (c - h[i]) * az;
    const d = h[i + nx + 1];
    return d + (c - d) * (1 - ax) + (b - d) * (1 - az);
  }
}

/** builds the field and makes groundY() read it from now on */
export function prepareGround({ shore = null, roads = [], rails = [] } = {}) {
  const t0 = performance.now();
  const field = new GroundField();
  field.survey();
  if (shore) field.shapeBanks(shore);
  const t1 = performance.now();
  const b = prepareBridges(roads, rails, (x, z) => field.at(x, z));
  if (b.bridges) console.info(`[terrain] ${b.bridges} Brückenabschnitte, ${b.bodies} amtliche Brückenmodelle (${Math.round(performance.now() - t1)} ms)`);
  field.gradeRoads(roads, rails);
  field.clearDecks([...roads, ...rails]);
  setGroundField(field);
  console.info(`[terrain] Straßen ins Gelände gelegt (${field.nx}×${field.nz} Punkte, ${Math.round(performance.now() - t0)} ms)`);
  return field;
}
