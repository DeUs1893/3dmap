// What the player's car needs to know about the world: the height of the
// surface under its wheels (terrain, or a bridge deck above it), the nearest
// drivable lane (spawn, reset, street name) and whether a spot is open water.
import { getMapRect } from '../geo.js';
import { groundY } from '../terrain.js';
import { projectRing, densifyPath, clipPathToRect } from '../polyutil.js';
import { pathHeights } from '../roads.js';
import { ROAD_RECT_MARGIN } from '../groundfield.js';
import { ROAD_LIFT } from '../roadlayout.js';
import { samplePose } from '../sim/geom.js';

const CELL = 60;
const key = (cx, cz) => cx * 4096 + cz;

function gridInsert(cells, x0, z0, x1, z1, pad, item) {
  const ax = Math.floor((Math.min(x0, x1) - pad) / CELL);
  const bx = Math.floor((Math.max(x0, x1) + pad) / CELL);
  const az = Math.floor((Math.min(z0, z1) - pad) / CELL);
  const bz = Math.floor((Math.max(z0, z1) + pad) / CELL);
  for (let cx = ax; cx <= bx; cx++) {
    for (let cz = az; cz <= bz; cz++) {
      const k = key(cx, cz);
      let list = cells.get(k);
      if (!list) cells.set(k, (list = []));
      list.push(item);
    }
  }
}

export class DriveWorld {
  /**
   * @param roads     parsed OSM roads (all classes — footbridges carry cars too, GTA style)
   * @param net       the simulation's road network (lanes to spawn on, street names)
   * @param waterMask (x, z) → water level | null
   */
  constructor(roads, net, waterMask) {
    this.net = net;
    this.waterMask = waterMask;

    // ---- bridge decks: the same pieces and arch roads.js draws ----
    this.decks = new Map();
    const rect = getMapRect(ROAD_RECT_MARGIN);
    for (const road of roads) {
      if (!road.bridge || road.tunnel) continue;
      for (const piece of clipPathToRect(projectRing(road.path), rect)) {
        const pts = densifyPath(piece, 9);
        if (pts.length < 2) continue;
        const ys = pathHeights(pts, road);
        const half = (road.width ?? 6) / 2 + 0.6;
        for (let i = 0; i < pts.length - 1; i++) {
          const seg = { x0: pts[i].x, z0: pts[i].y, x1: pts[i + 1].x, z1: pts[i + 1].y, y0: ys[i], y1: ys[i + 1], half };
          gridInsert(this.decks, seg.x0, seg.z0, seg.x1, seg.z1, half, seg);
        }
      }
    }

    // ---- lane centre lines of the car network ----
    this.lanes = new Map();
    // streets through buildings (gateways, underpasses) stay passable
    this.passages = new Map();
    net.dirlinks.forEach((d, di) => {
      const pl = d.pl;
      if (d.tunnel) {
        const half = (net.links[d.link].width ?? 6) / 2 + 0.8;
        for (let i = 0; i < pl.x.length - 1; i++) {
          const seg = { x0: pl.x[i], z0: pl.z[i], x1: pl.x[i + 1], z1: pl.z[i + 1], half };
          gridInsert(this.passages, seg.x0, seg.z0, seg.x1, seg.z1, half, seg);
        }
        return;
      }
      for (let i = 0; i < pl.x.length - 1; i++) {
        gridInsert(this.lanes, pl.x[i], pl.z[i], pl.x[i + 1], pl.z[i + 1], 0, { di, i });
      }
    });
    this.tmp = {};
  }

  /** on a street that runs through a building */
  inPassage(x, z) {
    const list = this.passages.get(key(Math.floor(x / CELL), Math.floor(z / CELL)));
    if (!list) return false;
    for (const s of list) {
      const dx = s.x1 - s.x0;
      const dz = s.z1 - s.z0;
      const l2 = dx * dx + dz * dz || 1;
      const t = Math.min(1, Math.max(0, ((x - s.x0) * dx + (z - s.z0) * dz) / l2));
      const px = s.x0 + dx * t - x;
      const pz = s.z0 + dz * t - z;
      if (px * px + pz * pz < s.half * s.half) return true;
    }
    return false;
  }

  /** bridge deck height at (x, z), or null when there is no deck */
  deckY(x, z) {
    const list = this.decks.get(key(Math.floor(x / CELL), Math.floor(z / CELL)));
    if (!list) return null;
    let best = null;
    for (const s of list) {
      const dx = s.x1 - s.x0;
      const dz = s.z1 - s.z0;
      const l2 = dx * dx + dz * dz || 1;
      const t = Math.min(1, Math.max(0, ((x - s.x0) * dx + (z - s.z0) * dz) / l2));
      const px = s.x0 + dx * t - x;
      const pz = s.z0 + dz * t - z;
      if (px * px + pz * pz > s.half * s.half) continue;
      const y = s.y0 + (s.y1 - s.y0) * t;
      if (best === null || y > best) best = y;
    }
    return best;
  }

  /**
   * Height of the drivable surface. `fromY` is where the car currently is: a
   * deck far above it is a bridge we are passing under, not one we are on.
   */
  surfaceY(x, z, fromY = Infinity) {
    const g = groundY(x, z) + ROAD_LIFT;
    const d = this.deckY(x, z);
    if (d !== null && d > g && d < fromY + 2.2) return d;
    return g;
  }

  /** open water (not under a bridge deck we are driving on) */
  isWater(x, z, y) {
    const level = this.waterMask(x, z);
    if (level === null || level === undefined) return false;
    const d = this.deckY(x, z);
    return !(d !== null && y > d - 1.5);
  }

  /**
   * Nearest lane within `radius`: { di, s, dist, x, y, z, yaw, name, speed } | null.
   * The pose sits on the centre of the rightmost lane, heading along it.
   */
  nearestLane(x, z, radius = 120) {
    let best = null;
    let bestD = radius * radius;
    const r = Math.ceil(radius / CELL);
    const cx0 = Math.floor(x / CELL);
    const cz0 = Math.floor(z / CELL);
    const seen = new Set();
    for (let cx = cx0 - r; cx <= cx0 + r; cx++) {
      for (let cz = cz0 - r; cz <= cz0 + r; cz++) {
        const list = this.lanes.get(key(cx, cz));
        if (!list) continue;
        for (const it of list) {
          const id = it.di * 65536 + it.i;
          if (seen.has(id)) continue;
          seen.add(id);
          const d = this.net.dirlinks[it.di];
          const pl = d.pl;
          const dx = pl.x[it.i + 1] - pl.x[it.i];
          const dz = pl.z[it.i + 1] - pl.z[it.i];
          const l2 = dx * dx + dz * dz || 1;
          const t = Math.min(1, Math.max(0, ((x - pl.x[it.i]) * dx + (z - pl.z[it.i]) * dz) / l2));
          const s = pl.cum[it.i] + (pl.cum[it.i + 1] - pl.cum[it.i]) * t;
          if (s < d.sStart || s > d.sEnd) continue; // not inside junction boxes
          const px = pl.x[it.i] + dx * t - x;
          const pz = pl.z[it.i] + dz * t - z;
          const dd = px * px + pz * pz;
          if (dd < bestD) {
            bestD = dd;
            best = { di: it.di, s, cx: pl.x[it.i] + dx * t, cz: pl.z[it.i] + dz * t };
          }
        }
      }
    }
    if (!best) return null;
    const d = this.net.dirlinks[best.di];
    const p = samplePose(d.pl, best.s, d.offs[0] ?? 0, this.tmp);
    return {
      di: best.di,
      s: best.s,
      dist: Math.sqrt(bestD),
      // closest point on the street's centre line and the travel direction there
      cx: best.cx,
      cz: best.cz,
      hx: p.hx,
      hz: p.hz,
      x: p.x,
      y: p.y,
      z: p.z,
      yaw: Math.atan2(p.hx, p.hz),
      name: d.name ?? null,
      speed: d.speed,
      halfWidth: (this.net.links[d.link].width ?? 6) / 2,
    };
  }
}
