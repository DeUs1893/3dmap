// What the player's car needs to know about the world: the height of the
// surface under its wheels (terrain, or a bridge deck above it), the nearest
// drivable lane (spawn, reset, street name) and whether a spot is open water.
import { groundY } from '../terrain.js';
import { decksAt, deckOffsets } from '../bridges.js';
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

    // ---- bridge decks: the ways on them, and the whole slab of surveyed bridges ----
    this.decks = new Map();
    for (const road of roads) {
      const p = road.profile;
      if (!p) continue;
      const half = (road.width ?? 6) / 2 + 0.6;
      for (let i = 1; i < p.x.length; i++) {
        if (!p.own[i - 1] || !p.own[i]) continue;
        const seg = { x0: p.x[i - 1], z0: p.z[i - 1], x1: p.x[i], z1: p.z[i], y0: p.y[i - 1] + ROAD_LIFT, y1: p.y[i] + ROAD_LIFT, half };
        gridInsert(this.decks, seg.x0, seg.z0, seg.x1, seg.z1, half, seg);
      }
    }
    this.slabOffset = deckOffsets(roads.filter((r) => r.profile));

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

  /** height of the highest bridge deck under `below` at (x, z), or null */
  deckY(x, z, below = Infinity) {
    let best = null;
    let bestDist = Infinity;
    const slabs = decksAt(x, z).map((d) => d.y + this.slabOffset(d.bi, x, z));
    for (const s of this.decks.get(key(Math.floor(x / CELL), Math.floor(z / CELL))) ?? []) {
      const dx = s.x1 - s.x0;
      const dz = s.z1 - s.z0;
      const l2 = dx * dx + dz * dz || 1;
      const along = ((x - s.x0) * dx + (z - s.z0) * dz) / l2;
      if (Math.abs(along - 0.5) * Math.sqrt(l2) > Math.sqrt(l2) / 2 + 1) continue; // past the end of the deck
      const t = Math.min(1, Math.max(0, along));
      const px = s.x0 + dx * t - x;
      const pz = s.z0 + dz * t - z;
      const dist = Math.hypot(px, pz);
      if (dist > s.half) continue;
      const y = s.y0 + (s.y1 - s.y0) * t;
      // where a way runs on a slab, the way tells the height
      for (let k = 0; k < slabs.length; k++) if (Math.abs(slabs[k] - y) < 1.2) slabs[k] = -Infinity;
      if (y >= below) continue;
      // of overlapping lanes on one deck the nearest counts, of two decks the upper one
      const same = best !== null && Math.abs(y - best) < 1.2;
      if (best === null || (same ? dist < bestDist : y > best)) [best, bestDist] = [y, dist];
    }
    for (const y of slabs) if (y > -Infinity && y < below && (best === null || y > best)) best = y;
    return best;
  }

  /**
   * Height of the drivable surface. `fromY` is where the car currently is: a
   * deck far above it is a bridge we are passing under, not one we are on.
   */
  surfaceY(x, z, fromY = Infinity) {
    const g = groundY(x, z) + ROAD_LIFT;
    const d = this.deckY(x, z, fromY + 2.2);
    if (d !== null && d > g) return d;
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
