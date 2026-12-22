// The structure of the bridges: slab, edge beam, railing or stone parapet,
// piers and arches. The carriageways on top are ordinary ribbons (roads.js).
// Surveyed bridges are one slab across all their ways, so tracks, lanes and
// sidewalks share a deck; the others get a slab under each way.
import * as THREE from 'three';
import { bridgeBodies, decksAt, deckOffsets } from './bridges.js';
import { subdivideTriangles, projectRing, densifyPath } from './polyutil.js';
import { groundY } from './terrain.js';

const col = (hex) => new THREE.Color(hex);
const CONCRETE = col(0x9b978e);
const CAP = col(0xb0aca3);
const SOFFIT = col(0x6d6a64);
const PIER = col(0x8d8981);
const RAILING = col(0x4a5054);
const STONE = col(0x9d8a70);
const STONE_DARK = col(0x6e604d);
const BALLAST = col(0x6a6158);
const WALK = col(0xa8a49b);

const NONE = -1; // surface codes of the road shader
const SLABS = 2;
const PIER_EVERY = 28;
// the two old bridges with arches: clear spans in meters
const ARCHES = [[/^Alte Mainbr/i, 21, 2.4], [/^Ludwigsbr/i, 36, 2]];

class Quads {
  constructor(arrays) {
    this.a = arrays;
  }
  vert(x, y, z, c, code = NONE) {
    const { pos, col: cs, road, lane, surf } = this.a;
    pos.push(x, y, z);
    cs.push(c.r, c.g, c.b);
    road.push(x, z, 7);
    lane.push(0, 0, 0);
    surf.push(code, 1);
    return pos.length / 3 - 1;
  }
  /** corners counterclockwise as seen from outside */
  quad(p, q, r, s, c, c2 = c, code = NONE) {
    const i = this.vert(...p, c, code);
    this.vert(...q, c, code);
    this.vert(...r, c2, code);
    this.vert(...s, c2, code);
    this.a.idx.push(i, i + 1, i + 2, i, i + 2, i + 3);
  }
}

/** all ways as short segments in a hash grid, to see what lies beside or below a deck */
class WayIndex {
  constructor(ways) {
    this.cell = 16;
    this.map = new Map();
    ways.forEach((w) => {
      const half = w.highway ? w.width / 2 : w.tram ? 1.2 : 1.8;
      const p = w.profile;
      const pts = p ? null : densifyPath(projectRing(w.path), 8);
      const n = p ? p.x.length : pts.length;
      for (let i = 1; i < n; i++) {
        const s = p
          ? { ax: p.x[i - 1], az: p.z[i - 1], ay: p.y[i - 1], bx: p.x[i], bz: p.z[i], by: p.y[i], half, w }
          : { ax: pts[i - 1].x, az: pts[i - 1].y, ay: null, bx: pts[i].x, bz: pts[i].y, by: 0, half, w };
        for (let cx = Math.floor((Math.min(s.ax, s.bx) - 8) / this.cell); cx <= Math.floor((Math.max(s.ax, s.bx) + 8) / this.cell); cx++) {
          for (let cz = Math.floor((Math.min(s.az, s.bz) - 8) / this.cell); cz <= Math.floor((Math.max(s.az, s.bz) + 8) / this.cell); cz++) {
            const k = (cx + 4096) * 8192 + cz + 4096;
            if (!this.map.has(k)) this.map.set(k, []);
            this.map.get(k).push(s);
          }
        }
      }
    });
  }
  /** calls fn(height, way, dx, dz, meters beyond its edge) for every way whose surface, widened by pad, covers x/z; stops at true */
  some(x, z, pad, fn) {
    const list = this.map.get((Math.floor(x / this.cell) + 4096) * 8192 + Math.floor(z / this.cell) + 4096);
    if (!list) return false;
    for (const s of list) {
      const dx = s.bx - s.ax;
      const dz = s.bz - s.az;
      const t = Math.max(0, Math.min(1, ((x - s.ax) * dx + (z - s.az) * dz) / (dx * dx + dz * dz || 1)));
      const e = Math.hypot(s.ax + dx * t - x, s.az + dz * t - z) - s.half;
      if (e > pad) continue;
      if (s.ay === null) {
        s.ay = groundY(s.ax, s.az);
        s.by = groundY(s.bx, s.bz);
      }
      if (fn(s.ay + (s.by - s.ay) * t, s.w, dx, dz, e)) return true;
    }
    return false;
  }
}

/** appends the structures of all bridges to the vertex arrays of the road mesh */
export function appendBridgeDecks(arrays, roads, rails) {
  const ways = [...roads, ...rails].filter((w) => !w.tunnel && w.path.length > 1);
  const decked = ways.filter((w) => w.profile?.deck.includes(1));
  if (!decked.length) return;
  const q = new Quads(arrays);
  const index = new WayIndex(ways);
  const offset = deckOffsets(decked);
  const bodies = bridgeBodies();
  const waysOn = bodies.map(() => new Set());
  for (const w of decked) for (const b of w.profile.body) if (b >= 0) waysOn[b].add(w);

  const levelWith = (x, z, y, pad, tol) => index.some(x, z, pad, (h) => Math.abs(h - y) < tol);
  // a way that runs across the edge with normal n, not along it
  const crossing = (x, z, y, pad, nx, nz) =>
    index.some(x, z, pad, (h, w, dx, dz) => Math.abs(h - y) < 1 && Math.abs(dx * nx + dz * nz) > 0.5 * Math.hypot(dx, dz));
  const bodyAt = (x, z, y, tol) => decksAt(x, z).some((d) => Math.abs(d.y + offset(d.bi, x, z) - y) < tol);

  // Sidewalks often run a little beside the surveyed deck they belong to: they
  // get a slab of their own that reaches over to it.
  const besideDeck = new Map();
  for (const w of decked) {
    const p = w.profile;
    besideDeck.set(w, Array.from(p.x, (x, i) => (p.deck[i] && p.body[i] >= 0 && !decksAt(x, p.z[i], 0.15).length && !bodyAt(x, p.z[i], p.y[i], 0.8) ? 1 : 0)));
  }
  const annexes = new WayIndex(decked.filter((w) => besideDeck.get(w).includes(1)));
  const annexAt = (x, z, y) =>
    annexes.some(x, z, 0.3, (h, w) => {
      if (Math.abs(h - y) > 0.8) return false;
      const p = w.profile;
      let k = 0;
      for (let i = 1; i < p.x.length; i++) if (Math.hypot(p.x[i] - x, p.z[i] - z) < Math.hypot(p.x[k] - x, p.z[k] - z)) k = i;
      return besideDeck.get(w)[k] === 1;
    });

  /**
   * Edge a→b of a deck with the outward normal n: beam below, railing above.
   * under(x, z, y) gives the lower rim, for arches.
   */
  function edge(a, b, nx, nz, style, under) {
    const mx = (a[0] + b[0]) / 2;
    const my = (a[1] + b[1]) / 2;
    const mz = (a[2] + b[2]) / 2;
    const len = Math.hypot(b[0] - a[0], b[2] - a[2]);
    if (len < 0.05) return;
    // seen from outside the edge must run left to right
    if ((b[0] - a[0]) * nz - (b[2] - a[2]) * nx < 0) [a, b] = [b, a];
    const stone = style === 'stone';
    const beam = stone ? STONE : CONCRETE;
    const parts = under && under.arch ? Math.max(1, Math.ceil(len / 0.8)) : 1;
    const at = (p, r, t, dy, out = 0) => [p[0] + (r[0] - p[0]) * t + nx * out, p[1] + (r[1] - p[1]) * t + dy, p[2] + (r[2] - p[2]) * t + nz * out];
    for (let k = 0; k < parts; k++) {
      const p = at(a, b, k / parts, 0);
      const r = at(a, b, (k + 1) / parts, 0);
      const pb = [p[0], under(p[0], p[2], p[1]), p[2]];
      const rb = [r[0], under(r[0], r[2], r[1]), r[2]];
      q.quad(pb, rb, r, p, beam, beam);
    }
    // open where a road leaves the bridge, and where the ground reaches the deck
    if (crossing(mx + nx, mz + nz, my, 0.4, nx, nz) || levelWith(mx + nx * 2.2, mz + nz * 2.2, my, 0, 1) || groundY(mx + nx, mz + nz) > my - 0.5) return;
    if (style === 'none') return;
    const wall = (from, to, inner, outer, c, top = c) => {
      q.quad(at(a, b, 0, from, outer), at(a, b, 1, from, outer), at(a, b, 1, to, outer), at(a, b, 0, to, outer), c);
      q.quad(at(a, b, 1, from, inner), at(a, b, 0, from, inner), at(a, b, 0, to, inner), at(a, b, 1, to, inner), c);
      q.quad(at(a, b, 0, to, outer), at(a, b, 1, to, outer), at(a, b, 1, to, inner), at(a, b, 0, to, inner), top);
    };
    if (stone) {
      wall(-0.1, 1.0, -0.4, 0.02, STONE, CAP);
      return;
    }
    wall(-0.35, 0.22, -0.3, 0.06, CAP);
    wall(1.02, 1.1, -0.15, -0.07, RAILING);
    wall(0.6, 0.64, -0.13, -0.09, RAILING);
    const posts = Math.max(1, Math.round(len / 2));
    for (let k = 0; k < posts; k++) {
      const t0 = k / posts;
      const t1 = t0 + Math.min(0.06 / len, 0.5);
      q.quad(at(a, b, t0, 0.2, -0.07), at(a, b, t1, 0.2, -0.07), at(a, b, t1, 1.04, -0.07), at(a, b, t0, 1.04, -0.07), RAILING);
      q.quad(at(a, b, t1, 0.2, -0.15), at(a, b, t0, 0.2, -0.15), at(a, b, t0, 1.04, -0.15), at(a, b, t1, 1.04, -0.15), RAILING);
    }
  }

  // ---- surveyed bridges: one slab each ----
  const arched = new Set();
  bodies.forEach((body, bi) => {
    const on = [...waysOn[bi]];
    const railOnly = on.length > 0 && on.every((w) => !w.highway);
    const thick = railOnly ? 1.4 : 1.1;
    const ids = new Map();
    const verts = [];
    let tris = [];
    for (let k = 0; k < body.t.length; k += 9) {
      const tri = [0, 3, 6].map((m) => {
        const x = body.t[k + m];
        const z = body.t[k + m + 2];
        const id = `${Math.round(x * 10)}_${Math.round(z * 10)}`;
        if (!ids.has(id)) ids.set(id, verts.push(new THREE.Vector2(x, z)) - 1);
        return ids.get(id);
      });
      if (new Set(tri).size === 3) tris.push(tri);
    }
    const height = (v) => {
      const d = decksAt(v.x, v.y, 0.5).find((e) => e.bi === bi);
      let y = (d ? d.y : 0) + offset(bi, v.x, v.y);
      // below every carriageway around, or it shows through where they tilt;
      // from 2 m beside them it may rise again, gently
      const y0 = y;
      index.some(v.x, v.y, 6, (h, w, dx, dz, e) => {
        // the survey has steps where the real deck slopes: its own ways know better
        if (h - y0 < 1.2 && y0 - h < (waysOn[bi].has(w) ? 2.2 : 1.2)) y = Math.min(y, h - 0.03 + Math.max(0, e - 2) * 0.3);
        return false;
      });
      return y;
    };
    const arch = archOf(on, bi);
    const under = arch ?? ((x, z, y) => y - thick);
    if (arch) arched.add(bi);

    const top = subdivideTriangles(verts, tris, 3);
    const ys = top.verts.map(height);
    const signed = (vs, [a, b, c]) => (vs[b].x - vs[a].x) * (vs[c].y - vs[a].y) - (vs[c].x - vs[a].x) * (vs[b].y - vs[a].y);
    const surface = (vs, ts, yOf, up, c, code) => {
      const base = vs.map((v, i) => q.vert(v.x, yOf(v, i), v.y, c, code));
      for (const t of ts) {
        const [a, b, d] = signed(vs, t) < 0 === up ? t : [t[0], t[2], t[1]];
        arrays.idx.push(base[a], base[b], base[d]);
      }
    };
    surface(top.verts, top.tris, (v, i) => ys[i], true, railOnly ? BALLAST : WALK, railOnly ? NONE : SLABS);
    const low = arch ? subdivideTriangles(verts, tris, 1.6) : top;
    surface(low.verts, low.tris, (v, i) => (arch ? under(v.x, v.y, height(v)) : ys[i] - thick), false, arch ? STONE_DARK : SOFFIT, NONE);

    // outline: edges with a triangle on one side only
    const edges = new Map();
    for (const t of top.tris) {
      for (let m = 0; m < 3; m++) {
        const [a, b, o] = [t[m], t[(m + 1) % 3], t[(m + 2) % 3]];
        const id = a < b ? `${a}_${b}` : `${b}_${a}`;
        edges.set(id, edges.has(id) ? null : [a, b, o]);
      }
    }
    const style = arch ? 'stone' : railOnly ? 'rail' : 'modern';
    for (const e of edges.values()) {
      if (!e) continue;
      const [a, b, o] = e.map((i) => top.verts[i]);
      const len = a.distanceTo(b) || 1;
      let nx = (b.y - a.y) / len;
      let nz = -(b.x - a.x) / len;
      if ((o.x - a.x) * nx + (o.y - a.y) * nz > 0) [nx, nz] = [-nx, -nz];
      const [x, z, y] = [(a.x + b.x) / 2, (a.y + b.y) / 2, (ys[e[0]] + ys[e[1]]) / 2];
      if ([0.4, 1.3, 2.4].some((d) => bodyAt(x + nx * d, z + nz * d, y, 0.8))) continue; // the next part of the same deck
      if ([0.6, 1.2, 1.8, 2.4].some((d) => annexAt(x + nx * d, z + nz * d, y))) {
        edge([a.x, ys[e[0]], a.y], [b.x, ys[e[1]], b.y], nx, nz, 'none', under); // a sidewalk goes on beside it
        continue;
      }
      // lanes wider than the surveyed deck: the railing stands beside them
      let out = 0;
      while (!arch && out < 1.2 && levelWith(x + nx * (out + 0.1), z + nz * (out + 0.1), y, 0, 0.5) && !crossing(x + nx, z + nz, y, 0.4, nx, nz)) out += 0.3;
      edge([a.x + nx * out, ys[e[0]], a.y + nz * out], [b.x + nx * out, ys[e[1]], b.y + nz * out], nx, nz, style, under);
    }
  });

  // ---- decks without a survey: a slab below the ribbon ----
  for (const w of decked) {
    const p = w.profile;
    const half = w.highway ? w.width / 2 : w.tram ? 1.4 : 2.2;
    const thick = w.highway ? (w.width > 3.6 ? 1.1 : 0.45) : 1.3;
    const under = (x, z, y) => y - thick;
    const n = p.x.length;
    const side = (i) => {
      const a = Math.max(0, i - 1);
      const b = Math.min(n - 1, i + 1);
      const l = Math.hypot(p.x[b] - p.x[a], p.z[b] - p.z[a]) || 1;
      return [-(p.z[b] - p.z[a]) / l, (p.x[b] - p.x[a]) / l];
    };
    const beside = besideDeck.get(w);
    const REACH = 3;
    // meters from the axis to the surveyed deck on that side, or half the width
    const toDeck = (i, s, sgn) => {
      if (!beside[i]) return half;
      for (let t = half; t < half + REACH; t += 0.1) if (bodyAt(p.x[i] + s[0] * sgn * t, p.z[i] + s[1] * sgn * t, p.y[i], 0.8)) return t + 0.1;
      return half;
    };
    for (let i = 1; i < n; i++) {
      if (!(p.deck[i] || p.deck[i - 1]) || (p.body[i] >= 0 && p.body[i - 1] >= 0 && !(beside[i] && beside[i - 1]))) continue;
      const [s0, s1] = [side(i - 1), side(i)];
      const at = (k, s, sgn, dy = 0) => [p.x[k] + s[0] * half * sgn, p.y[k] + dy, p.z[k] + s[1] * half * sgn];
      q.quad(at(i - 1, s0, -1, -thick), at(i, s1, -1, -thick), at(i, s1, 1, -thick), at(i - 1, s0, 1, -thick), SOFFIT);
      for (const sgn of [1, -1]) {
        const [r0, r1] = [toDeck(i - 1, s0, sgn), toDeck(i, s1, sgn)];
        if (r0 > half || r1 > half) {
          const to = (k, s, t, dy) => [p.x[k] + s[0] * t * sgn, p.y[k] + dy, p.z[k] + s[1] * t * sgn];
          const f = [to(i - 1, s0, half - 0.1, -0.03), to(i, s1, half - 0.1, -0.03), to(i, s1, r1, -0.03), to(i - 1, s0, r0, -0.03)];
          const g = [to(i - 1, s0, half - 0.1, -thick), to(i, s1, half - 0.1, -thick), to(i, s1, r1, -thick), to(i - 1, s0, r0, -thick)];
          if (sgn > 0) {
            f.reverse();
          } else {
            g.reverse();
          }
          q.quad(...f, WALK, WALK, SLABS);
          q.quad(...g, SOFFIT);
          if (r0 > half && r1 > half) continue;
        }
        const a = at(i - 1, s0, sgn);
        const b = at(i, s1, sgn);
        const y = (a[1] + b[1]) / 2;
        const joined = [0.1, 0.6, 1.5].some((d) => {
          const x = (a[0] + b[0]) / 2 + s1[0] * sgn * d;
          const z = (a[2] + b[2]) / 2 + s1[1] * sgn * d;
          return bodyAt(x, z, y, 0.8) || index.some(x, z, 0, (h, o) => o !== w && Math.abs(h - y) < 0.8);
        });
        if (joined) continue;
        edge(a, b, s1[0] * sgn, s1[1] * sgn, w.highway === 'steps' ? 'none' : 'modern', under);
      }
    }
  }

  // ---- piers ----
  const placed = [];
  const order = decked.slice().sort((a, b) => (b.width ?? 3) - (a.width ?? 3));
  for (const w of order) {
    const p = w.profile;
    const n = p.x.length;
    let last = null;
    for (let i = 1; i < n - 1; i++) {
      if (!p.deck[i] || (p.body[i] >= 0 && arched.has(p.body[i]))) {
        last = null;
        continue;
      }
      if (last === null) last = p.s[i] - PIER_EVERY / 2;
      if (p.s[i] - last < PIER_EVERY) continue;
      const g = groundY(p.x[i], p.z[i]);
      if (p.y[i] - g < 3.2) continue;
      const l = Math.hypot(p.x[i + 1] - p.x[i - 1], p.z[i + 1] - p.z[i - 1]) || 1;
      const [dx, dz] = [(p.x[i + 1] - p.x[i - 1]) / l, (p.z[i + 1] - p.z[i - 1]) / l];
      // across the whole slab
      const half = w.highway ? w.width / 2 : 1.6;
      let [from, to] = [-half * 0.8, half * 0.8];
      if (p.body[i] >= 0) {
        const reach = (sgn) => {
          let t = 0;
          while (t < 25 && decksAt(p.x[i] - dz * sgn * (t + 1), p.z[i] + dx * sgn * (t + 1)).some((d) => d.bi === p.body[i])) t++;
          return t;
        };
        from = Math.min(-0.8, 0.9 - reach(-1));
        to = Math.max(0.8, reach(1) - 0.9);
      }
      const mid = (from + to) / 2;
      const cx = p.x[i] - dz * mid;
      const cz = p.z[i] + dx * mid;
      if (placed.some((o) => Math.hypot(o[0] - cx, o[1] - cz) < 14)) {
        last = p.s[i];
        continue;
      }
      // not onto a road or track below
      let free = true;
      for (let t = from - 0.5; free && t <= to + 0.5; t += 1) {
        free = !index.some(p.x[i] - dz * t, p.z[i] + dx * t, 1.6, (h, o) => o !== w && h < p.y[i] - 2.5);
      }
      if (!free) continue;
      placed.push([cx, cz]);
      last = p.s[i];
      const a = to - from > 8 ? 0.8 : 0.55; // half thickness
      const thick = w.highway ? (w.width > 3.6 ? 1.1 : 0.45) : 1.3;
      const yT = p.y[i] - thick + 0.1;
      const yB = g - 4;
      const c = [[-a, from], [a, from], [a, to], [-a, to]].map(([u, v]) => [p.x[i] + dx * u - dz * v, p.z[i] + dz * u + dx * v]);
      for (let k = 0; k < 4; k++) {
        const [r, s] = [c[k], c[(k + 1) % 4]];
        q.quad([s[0], yB, s[1]], [r[0], yB, r[1]], [r[0], yT, r[1]], [s[0], yT, s[1]], PIER);
      }
    }
  }
}

/** lower rim of an old stone bridge, or null: arches between massive piers */
function archOf(on, bi) {
  for (const [name, span, pier] of ARCHES) {
    if (!on.some((w) => name.test(w.name ?? ''))) continue;
    // the bridge is straight: measure along the line between its ends
    let a = null;
    let b = null;
    for (const w of on) {
      const p = w.profile;
      for (let i = 0; i < p.x.length; i++) {
        if (p.body[i] !== bi) continue;
        const v = [p.x[i], p.z[i]];
        a ??= v;
        if (!b || Math.hypot(v[0] - a[0], v[1] - a[1]) > Math.hypot(b[0] - a[0], b[1] - a[1])) b = v;
      }
    }
    for (const w of on) {
      const p = w.profile;
      for (let i = 0; i < p.x.length; i++) {
        if (p.body[i] === bi && Math.hypot(p.x[i] - b[0], p.z[i] - b[1]) > Math.hypot(b[0] - a[0], b[1] - a[1])) a = [p.x[i], p.z[i]];
      }
    }
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const dx = (b[0] - a[0]) / len;
    const dz = (b[1] - a[1]) / len;
    const n = Math.max(1, Math.round((len - 2 * pier) / (span + 2 * pier)));
    const pitch = len / n;
    const rim = (x, z, y) => {
      const s = (x - a[0]) * dx + (z - a[1]) * dz;
      const g = groundY(x, z);
      const u = (((s % pitch) + pitch) % pitch) - pitch / 2; // from the middle of the opening
      const half = pitch / 2 - pier;
      if (s < 0 || s > len || Math.abs(u) >= half) return g - 4;
      const spring = Math.min(g + 1.2, y - 2.6);
      const crown = y - 1.5;
      return spring + (crown - spring) * Math.sqrt(1 - (u / half) ** 2);
    };
    rim.arch = true;
    return rim;
  }
  return null;
}
