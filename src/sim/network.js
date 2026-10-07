// Lane-level road network for the traffic simulation, built from OSM.
//
// links      — road pieces between junctions (OSM ways split at shared nodes)
// dirlinks   — a link in one travel direction with its lanes, speed limit,
//              stop lines (sStart/sEnd are the setbacks from the junctions)
// movements  — allowed turns at a node (in-dirlink → out-dirlink), with
//              turn restrictions, lane assignment and turning priority
// connectors — one smooth turning path per (movement, in-lane), with the
//              precomputed conflict points against crossing/merging paths
// signals    — controllers for signalized junction clusters and mid-block
//              pedestrian lights, with phase plans per approach
// gates      — where roads leave the simulated area (spawn/despawn)
// zones      — inner origins/destinations (residential, shops, parking)
//
// Runs on the main thread (needs terrain heights); the result is plain data
// that is structured-cloned to the simulation worker.
import { project, getMapRect } from '../geo.js';
import { isCarRoad, roadLayout, laneOffset, speedLimit } from '../roadlayout.js';
import {
  makePolyline,
  reversePolyline,
  endHeading,
  samplePose,
  bezierPolyline,
  polylineIntersection,
} from './geom.js';

// Overpass returns complete ways crossing the data bbox but nothing beyond
// them, so the network is cut slightly inside the bbox: every road leaving
// the city ends in a gate instead of a dead end in the margin.
export const SIM_RECT_MARGIN = -15;
const ROAD_Y = 0.4; // ribbons sit this far above the terrain (roads.js)

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function clipSegment(ax, az, bx, bz, r) {
  // Liang–Barsky: returns [t0, t1] of the part inside r, or null
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dz = bz - az;
  const p = [-dx, dx, -dz, dz];
  const q = [ax - r.minX, r.maxX - ax, az - r.minZ, r.maxZ - az];
  for (let i = 0; i < 4; i++) {
    if (Math.abs(p[i]) < 1e-12) {
      if (q[i] < 0) return null;
    } else {
      const t = q[i] / p[i];
      if (p[i] < 0) t0 = Math.max(t0, t);
      else t1 = Math.min(t1, t);
    }
  }
  return t0 <= t1 ? [t0, t1] : null;
}

function bridgeHeights(groundY) {
  // same arch as roads.js pathHeights(): level span between abutments + 1.6 m crown
  return (pts, total) => {
    const first = pts[0];
    const last = pts[pts.length - 1];
    const y0 = groundY(first.x, first.z) + ROAD_Y;
    const y1 = groundY(last.x, last.z) + ROAD_Y;
    return (d) => {
      const t = total > 0 ? d / total : 0;
      return y0 + (y1 - y0) * t + Math.sin(t * Math.PI) * 1.6;
    };
  };
}

/** which sides (relative to the way direction) carry a sidewalk */
export function sidewalkSides(tags) {
  const v = (k) => tags[k];
  const yes = (x) => x === 'yes' || x === 'both';
  let left = null;
  let right = null;
  const sw = v('sidewalk');
  if (sw === 'both' || sw === 'yes') left = right = true;
  else if (sw === 'left') { left = true; right = false; }
  else if (sw === 'right') { left = false; right = true; }
  else if (sw === 'no' || sw === 'none' || sw === 'separate') left = right = false;
  if (v('sidewalk:both')) left = right = yes(v('sidewalk:both'));
  if (v('sidewalk:left')) left = yes(v('sidewalk:left'));
  if (v('sidewalk:right')) right = yes(v('sidewalk:right'));
  if (left === null || right === null) {
    // untagged: urban streets have sidewalks, ramps/service/through roads don't
    const urban = /^(primary|secondary|tertiary|unclassified|residential)$/.test(tags.highway);
    if (left === null) left = urban;
    if (right === null) right = urban;
  }
  return { left, right };
}

const angleBetween = (a, b) => Math.atan2(a.x * b.z - a.z * b.x, a.x * b.x + a.z * b.z); // + = right turn

// ---------------------------------------------------------------------------
// main builder
// ---------------------------------------------------------------------------
export function buildRoadNetwork(data, groundY, opts = {}) {
  const rect = getMapRect(opts.margin ?? SIM_RECT_MARGIN);
  const archFor = bridgeHeights(groundY);
  let synthId = -1;

  // ---- 1. car ways → clipped pieces with node ids + along-way distance ----
  const pieces = [];
  for (const road of data.roads) {
    if (!road.nodes || !road.tags || !isCarRoad(road.tags)) continue;
    if (road.nodes.length !== road.path.length) continue;
    const pts = road.path.map(([lon, lat], i) => {
      const p = project(lon, lat);
      return { id: road.nodes[i], x: p.x, z: p.z, d: 0 };
    });
    for (let i = 1; i < pts.length; i++) {
      pts[i].d = pts[i - 1].d + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    }
    const total = pts[pts.length - 1].d;
    const arch = road.bridge ? archFor(pts, total) : null;
    const inside = (p) => p.x >= rect.minX && p.x <= rect.maxX && p.z >= rect.minZ && p.z <= rect.maxZ;
    let cur = null;
    const flush = () => {
      if (cur && cur.length >= 2) pieces.push({ road, pts: cur, arch });
      cur = null;
    };
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const pin = inside(p);
      if (i > 0) {
        const a = pts[i - 1];
        const ain = inside(a);
        if (ain !== pin) {
          const c = clipSegment(a.x, a.z, p.x, p.z, rect);
          if (c) {
            const t = ain ? c[1] : c[0];
            const bp = {
              id: synthId--,
              x: a.x + (p.x - a.x) * t,
              z: a.z + (p.z - a.z) * t,
              d: a.d + (p.d - a.d) * t,
              boundary: true,
            };
            if (ain) {
              cur.push(bp);
              flush();
            } else {
              cur = [bp];
            }
          }
        }
      }
      if (pin) {
        if (!cur) cur = [];
        cur.push(p);
      }
    }
    flush();
  }

  // ---- 2. junction detection: nodes used by ≥2 pieces, or piece ends ----
  const usage = new Map();
  for (const pc of pieces) {
    const seen = new Set();
    for (const p of pc.pts) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      usage.set(p.id, (usage.get(p.id) ?? 0) + 1);
    }
  }

  const nodes = [];
  const nodeIndex = new Map(); // osm id → node idx
  const nodeAt = (p) => {
    let idx = nodeIndex.get(p.id);
    if (idx === undefined) {
      idx = nodes.length;
      nodeIndex.set(p.id, idx);
      nodes.push({ id: p.id, x: p.x, z: p.z, y: groundY(p.x, p.z) + ROAD_Y, links: [], boundary: !!p.boundary, signal: -1 });
    }
    return idx;
  };

  // ---- 3. links ----
  const links = [];
  const wayNodeLink = new Map(); // osm node id → [{ link, d (along link) }] for signal/crossing lookup
  for (const pc of pieces) {
    let start = 0;
    for (let i = 1; i < pc.pts.length; i++) {
      const p = pc.pts[i];
      const isEnd = i === pc.pts.length - 1;
      if (!isEnd && (usage.get(p.id) ?? 0) < 2) continue;
      const seg = pc.pts.slice(start, i + 1);
      start = i;
      // densify to ≤5 m so heights follow the terrain and curves stay smooth
      const xs = [];
      const zs = [];
      const ds = [];
      const ids = [];
      for (let k = 0; k < seg.length; k++) {
        if (k > 0) {
          const a = seg[k - 1];
          const b = seg[k];
          const len = Math.hypot(b.x - a.x, b.z - a.z);
          const n = Math.max(1, Math.ceil(len / 5));
          for (let m = 1; m < n; m++) {
            const t = m / n;
            xs.push(a.x + (b.x - a.x) * t);
            zs.push(a.z + (b.z - a.z) * t);
            ds.push(a.d + (b.d - a.d) * t);
            ids.push(null);
          }
        }
        xs.push(seg[k].x);
        zs.push(seg[k].z);
        ds.push(seg[k].d);
        ids.push(seg[k].id);
      }
      const ys = xs.map((x, k) => (pc.arch ? pc.arch(ds[k]) : groundY(x, zs[k]) + ROAD_Y));
      const pl = makePolyline(xs, zs, ys);
      if (pl.len < 0.5) continue;
      const a = nodeAt(seg[0]);
      const b = nodeAt(seg[seg.length - 1]);
      if (a === b && pl.len < 8) continue;
      const tags = pc.road.tags;
      const layout = roadLayout(tags);
      const li = links.length;
      links.push({
        a,
        b,
        pl,
        way: pc.road.id,
        name: pc.road.name ?? null,
        tags,
        layout,
        rank: layout.rank,
        hw: tags.highway,
        bridge: pc.road.bridge,
        tunnel: pc.road.tunnel,
        roundabout: tags.junction === 'roundabout' || tags.junction === 'circular',
        dl: [-1, -1], // forward / backward dirlink
      });
      nodes[a].links.push(li);
      if (b !== a) nodes[b].links.push(li);
      for (let k = 0; k < ids.length; k++) {
        if (ids[k] === null) continue;
        if (!wayNodeLink.has(ids[k])) wayNodeLink.set(ids[k], []);
        wayNodeLink.get(ids[k]).push({ link: li, s: pl.cum[k] });
      }
    }
  }

  // ---- 3b. junction consolidation ----
  // OSM models big intersections as several nodes joined by stubs of a few
  // meters. Cars must never stop on those stubs (they'd block cross traffic
  // → gridlock), so tightly connected junction nodes become one junction and
  // the stubs disappear into its turning paths (like SUMO's joined junctions).
  const JOIN_LEN = opts.joinLen ?? 16;
  const grp = nodes.map((_, i) => i);
  const gfind = (x) => {
    while (grp[x] !== x) {
      grp[x] = grp[grp[x]];
      x = grp[x];
    }
    return x;
  };
  const gbox = nodes.map((n) => ({ minX: n.x, maxX: n.x, minZ: n.z, maxZ: n.z }));
  const shortLinks = [];
  links.forEach((L, i) => {
    if (L.pl.len < JOIN_LEN && L.a !== L.b && !nodes[L.a].boundary && !nodes[L.b].boundary) shortLinks.push(i);
  });
  shortLinks.sort((p, q) => links[p].pl.len - links[q].pl.len);
  for (const li of shortLinks) {
    const L = links[li];
    if (nodes[L.a].links.length < 3 || nodes[L.b].links.length < 3) continue; // a bend, not a junction
    const ra = gfind(L.a);
    const rb = gfind(L.b);
    if (ra === rb) continue;
    const A = gbox[ra];
    const B = gbox[rb];
    const box = { minX: Math.min(A.minX, B.minX), maxX: Math.max(A.maxX, B.maxX), minZ: Math.min(A.minZ, B.minZ), maxZ: Math.max(A.maxZ, B.maxZ) };
    if (box.maxX - box.minX > 48 || box.maxZ - box.minZ > 48) continue;
    grp[ra] = rb;
    gbox[rb] = box;
  }
  const nodes0 = nodes.slice();
  const newIdx = new Int32Array(nodes0.length);
  const merged = [];
  const rootIdx = new Map();
  for (let i = 0; i < nodes0.length; i++) {
    const r = gfind(i);
    let ni = rootIdx.get(r);
    if (ni === undefined) {
      ni = merged.length;
      rootIdx.set(r, ni);
      merged.push({ ...nodes0[i], links: [], members: [], x: 0, z: 0, y: 0 });
    }
    newIdx[i] = ni;
    const m = merged[ni];
    m.members.push(i);
    m.x += nodes0[i].x;
    m.z += nodes0[i].z;
    m.y += nodes0[i].y;
  }
  for (const m of merged) {
    m.x /= m.members.length;
    m.z /= m.members.length;
    m.y /= m.members.length;
  }
  for (const [id, i] of nodeIndex) nodeIndex.set(id, newIdx[i]);
  // reachability inside joined junctions (respects one-way stubs)
  const internalOut = new Map(); // orig node → [orig nodes]
  links.forEach((L, li) => {
    L.a0 = L.a;
    L.b0 = L.b;
    const a = newIdx[L.a];
    const b = newIdx[L.b];
    if (a === b && L.a !== L.b) {
      L.internal = true;
      if (L.layout.oneway >= 0) (internalOut.get(L.a) ?? internalOut.set(L.a, []).get(L.a)).push(L.b);
      if (L.layout.oneway <= 0) (internalOut.get(L.b) ?? internalOut.set(L.b, []).get(L.b)).push(L.a);
    }
    L.a = a;
    L.b = b;
    if (!L.internal) {
      merged[a].links.push(li);
      if (b !== a) merged[b].links.push(li);
    }
  });
  const reachCache = new Map();
  const reachable = (u, w) => {
    if (u === w) return true;
    let set = reachCache.get(u);
    if (!set) {
      set = new Set([u]);
      const stack = [u];
      while (stack.length) {
        const x = stack.pop();
        for (const y of internalOut.get(x) ?? []) {
          if (!set.has(y)) {
            set.add(y);
            stack.push(y);
          }
        }
      }
      reachCache.set(u, set);
    }
    return set.has(w);
  };
  nodes.length = 0;
  nodes.push(...merged);

  // ---- 4. setbacks (room for the turning curves at junctions) ----
  const halfW = (l) => links[l].layout.width / 2;
  const setbackAt = (li, ni) => {
    const node = nodes[ni];
    if (node.boundary) return 0;
    const others = node.links.filter((o) => o !== li);
    if (others.length === 0) return 0; // dead end
    if (others.length === 1) return 1.5; // continuation (lane count may change)
    let w = 0;
    for (const o of others) w = Math.max(w, halfW(o));
    return Math.min(w + 2.5, 18);
  };

  // ---- 5. dirlinks ----
  const dirlinks = [];
  for (let li = 0; li < links.length; li++) {
    const L = links[li];
    if (L.internal) continue;
    const dirs = [];
    if (L.layout.oneway >= 0 && (L.layout.oneway === 1 || L.layout.lanesF > 0)) dirs.push(1);
    if (L.layout.oneway <= 0 && (L.layout.oneway === -1 || L.layout.lanesB > 0)) dirs.push(-1);
    for (const dir of dirs) {
      const lanes = dir > 0 ? Math.max(1, L.layout.lanesF) : Math.max(1, L.layout.lanesB);
      const from = dir > 0 ? L.a : L.b;
      const to = dir > 0 ? L.b : L.a;
      const pl = dir > 0 ? L.pl : reversePolyline(L.pl);
      let sStart = Math.min(setbackAt(li, from), pl.len * 0.42);
      let sEnd = pl.len - Math.min(setbackAt(li, to), pl.len * 0.42);
      if (sEnd - sStart < 0.6) {
        const mid = (sStart + sEnd) / 2;
        sStart = Math.max(0, mid - 0.3);
        sEnd = Math.min(pl.len, mid + 0.3);
      }
      const offs = [];
      for (let i = 0; i < lanes; i++) offs.push(laneOffset(L.layout, i));
      const turnSets = dir > 0 ? L.layout.turnF : L.layout.turnB;
      const idx = dirlinks.length;
      dirlinks.push({
        link: li,
        dir,
        from,
        to,
        from0: dir > 0 ? L.a0 : L.b0, // original OSM-level junction nodes
        to0: dir > 0 ? L.b0 : L.a0,
        pl,
        lanes,
        offs,
        turnSets,
        speed: speedLimit(L.tags, dir),
        rank: L.rank,
        sStart,
        sEnd,
        movements: [],
        laneMask: [], // per lane: bitmask over this dirlink's movements
        ctrl: -1, // signal controller at the end stop line
        phase: -1,
        stops: [], // mid-block stop points { s, ctrl, phase }
        crossings: [], // zebra crossings { s }
        prio: 0,
        tunnel: L.tunnel,
        name: L.name,
      });
      L.dl[dir > 0 ? 0 : 1] = idx;
    }
  }

  // ---- 6. movements, turn restrictions, lane assignment ----
  const restrict = new Map(); // `${fromWay}_${viaNode}` → { no: Set(toWay), only: toWay|null }
  for (const r of data.restrictions ?? []) {
    const key = `${r.from}_${r.via}`;
    if (!restrict.has(key)) restrict.set(key, { no: new Set(), only: null });
    const e = restrict.get(key);
    if (/^only_/.test(r.kind)) e.only = r.to;
    else if (/^no_/.test(r.kind)) e.no.add(r.to);
  }

  const movements = [];
  const inByNode = nodes.map(() => []);
  const outByNode = nodes.map(() => []);
  dirlinks.forEach((d, i) => {
    inByNode[d.to].push(i);
    outByNode[d.from].push(i);
  });

  for (let ni = 0; ni < nodes.length; ni++) {
    const node = nodes[ni];
    if (node.boundary) continue;
    const degree = new Set(node.links).size;
    const joined = node.members.length > 1;
    for (const di of inByNode[ni]) {
      const din = dirlinks[di];
      const hIn = endHeading(din.pl, true);
      const fromWay = links[din.link].way;
      const r = restrict.get(`${fromWay}_${nodes0[din.to0].id}`);
      const cands = [];
      for (const dout of outByNode[ni]) {
        const dO = dirlinks[dout];
        const uturn = dO.link === din.link;
        if (uturn && degree > 1) continue;
        if (joined && !reachable(din.to0, dO.from0)) continue; // one-way stubs inside the junction
        const toWay = links[dO.link].way;
        if (r) {
          if (r.only !== null && toWay !== r.only) continue;
          if (r.no.has(toWay)) continue;
        }
        if (joined) {
          // "no_" restrictions via any member node of the joined junction
          let banned = false;
          for (const mi of node.members) {
            const rr = restrict.get(`${fromWay}_${nodes0[mi].id}`);
            if (rr && rr.no.has(toWay)) banned = true;
          }
          if (banned) continue;
        }
        const hOut = endHeading(dO.pl, false);
        const ang = angleBetween(hIn, hOut);
        if (Math.abs(ang) > 2.6 && degree > 1) continue; // no U-turns at real junctions
        let turn;
        if (uturn || Math.abs(ang) > 2.6) turn = 'U';
        else if (Math.abs(ang) < 0.6) turn = 'S';
        else turn = ang > 0 ? 'R' : 'L';
        cands.push({ out: dout, ang, turn });
      }
      // a straight-ish continuation dominates "slight" turns of the same side
      cands.sort((a, b) => b.ang - a.ang); // right-most first
      for (const c of cands) {
        const mi = movements.length;
        movements.push({ in: di, out: c.out, node: ni, turn: c.turn, ang: c.ang, conns: [], inLanes: [] });
        din.movements.push(mi);
      }
    }
  }

  // lane assignment per in-dirlink
  for (const din of dirlinks) {
    const n = din.lanes;
    const mvs = din.movements.map((mi) => movements[mi]);
    din.laneMask = new Array(n).fill(0);
    mvs.forEach((m, k) => {
      let lanesFor = [];
      if (din.turnSets) {
        for (let i = 0; i < n; i++) if (din.turnSets[i].has(m.turn === 'U' ? 'L' : m.turn)) lanesFor.push(i);
      }
      if (!lanesFor.length) {
        if (n === 1) lanesFor = [0];
        else if (m.turn === 'R') lanesFor = [0];
        else if (m.turn === 'L' || m.turn === 'U') lanesFor = [n - 1];
        else lanesFor = [...Array(n).keys()];
      }
      m.inLanes = lanesFor;
      for (const i of lanesFor) din.laneMask[i] |= 1 << k;
    });
    // every lane must lead somewhere: orphan lanes get the nearest movement
    for (let i = 0; i < n; i++) {
      if (din.laneMask[i] || !mvs.length) continue;
      let best = 0;
      let bestD = Infinity;
      mvs.forEach((m, k) => {
        for (const j of m.inLanes) {
          if (Math.abs(j - i) < bestD) {
            bestD = Math.abs(j - i);
            best = k;
          }
        }
      });
      mvs[best].inLanes.push(i);
      mvs[best].inLanes.sort((a, b) => a - b);
      din.laneMask[i] |= 1 << best;
    }
  }

  // ---- 7. connectors (turning paths) ----
  const connectors = [];
  const tmp = {};
  const lanePoint = (d, s, lane) => {
    samplePose(d.pl, s, d.offs[lane], tmp);
    return { x: tmp.x, z: tmp.z, y: tmp.y, hx: tmp.hx, hz: tmp.hz };
  };
  for (let mi = 0; mi < movements.length; mi++) {
    const m = movements[mi];
    const din = dirlinks[m.in];
    const dout = dirlinks[m.out];
    const nOut = dout.lanes;
    const lanes = m.inLanes;
    m.conns = new Array(din.lanes).fill(-1);
    lanes.forEach((inLane, k) => {
      let outLane;
      if (m.turn === 'R') outLane = Math.min(k, nOut - 1);
      else if (m.turn === 'L' || m.turn === 'U') outLane = Math.max(0, nOut - 1 - (lanes.length - 1 - k));
      else outLane = Math.min(nOut - 1, Math.max(0, inLane - lanes[0]));
      const p0 = lanePoint(din, din.sEnd, inLane);
      const p3 = lanePoint(dout, dout.sStart, outLane);
      const dist = Math.hypot(p3.x - p0.x, p3.z - p0.z);
      const k1 = m.turn === 'U' ? Math.max(4, dist) : Math.max(0.5, dist * 0.42);
      const pl = bezierPolyline(
        p0,
        { x: p0.x + p0.hx * k1, z: p0.z + p0.hz * k1 },
        { x: p3.x - p3.hx * k1, z: p3.z - p3.hz * k1 },
        p3,
        p0.y,
        p3.y,
        1
      );
      // curvature speed: v = sqrt(a_lat / kappa) with kappa ≈ heading change / length
      const turnAng = Math.abs(Math.atan2(p0.hx * p3.hz - p0.hz * p3.hx, p0.hx * p3.hx + p0.hz * p3.hz));
      const kappa = turnAng / Math.max(1, pl.len);
      const vCurve = kappa > 1e-3 ? Math.sqrt(2.2 / kappa) : 99;
      const ci = connectors.length;
      connectors.push({ mv: mi, inLane, outLane, pl, vmax: Math.min(vCurve, Math.max(din.speed, dout.speed)), conflicts: [] });
      m.conns[inLane] = ci;
    });
  }

  // ---- 8. approach priorities + conflicts + yield rules ----
  // priority signs on approaches (give_way / stop nodes within 30 m of the junction)
  const signNodes = new Map();
  for (const pt of data.points ?? []) {
    const hw = pt.tags.highway;
    if (hw === 'give_way' || hw === 'stop') signNodes.set(pt.id, hw);
  }
  for (const d of dirlinks) {
    d.prio = 10 - 2 * d.rank + (links[d.link].roundabout ? 6 : 0);
  }
  for (const [id, kind] of signNodes) {
    for (const { link, s } of wayNodeLink.get(id) ?? []) {
      for (const di of links[link].dl) {
        if (di < 0) continue;
        const d = dirlinks[di];
        const sDir = d.dir > 0 ? s : d.pl.len - s;
        if (d.pl.len - sDir < 30) d.prio -= kind === 'stop' ? 9 : 8;
      }
    }
  }

  for (let ni = 0; ni < nodes.length; ni++) {
    const cs = [];
    for (const di of inByNode[ni]) {
      for (const mi of dirlinks[di].movements) for (const ci of movements[mi].conns) if (ci >= 0) cs.push(ci);
    }
    for (let i = 0; i < cs.length; i++) {
      const c1 = connectors[cs[i]];
      const m1 = movements[c1.mv];
      for (let j = i + 1; j < cs.length; j++) {
        const c2 = connectors[cs[j]];
        const m2 = movements[c2.mv];
        const sameOut = m1.out === m2.out && c1.outLane === c2.outLane;
        if (m1.in === m2.in) {
          // same approach: only lane drops (two lanes into one) conflict;
          // the lane that has to shift over yields
          if (!sameOut) continue;
          const shift1 = Math.abs(c1.inLane - c1.outLane);
          const shift2 = Math.abs(c2.inLane - c2.outLane);
          const y1 = shift1 > shift2 || (shift1 === shift2 && c1.inLane > c2.inLane);
          c1.conflicts.push({ c: cs[j], s: c1.pl.len, so: c2.pl.len, yield: y1 });
          c2.conflicts.push({ c: cs[i], s: c2.pl.len, so: c1.pl.len, yield: !y1 });
          continue;
        }
        let hit = null;
        if (sameOut) {
          hit = { s1: c1.pl.len, s2: c2.pl.len, merge: true };
        } else {
          hit = polylineIntersection(c1.pl, c2.pl);
        }
        if (!hit) continue;
        // who yields?
        const a1 = dirlinks[m1.in];
        const a2 = dirlinks[m2.in];
        let y1 = false; // c1 yields to c2
        let y2 = false;
        if (a1.prio > a2.prio + 0.5) y2 = true;
        else if (a2.prio > a1.prio + 0.5) y1 = true;
        else {
          const h1 = endHeading(a1.pl, true);
          const h2 = endHeading(a2.pl, true);
          const arm2 = { x: -h2.x, z: -h2.z }; // direction from node toward a2's origin
          const r1 = { x: -h1.z, z: h1.x };
          const side = arm2.x * r1.x + arm2.z * r1.z;
          const ahead = arm2.x * h1.x + arm2.z * h1.z;
          if (ahead > 0.6) {
            // oncoming: left turners yield
            const l1 = m1.turn === 'L' || m1.turn === 'U';
            const l2 = m2.turn === 'L' || m2.turn === 'U';
            if (l1 && !l2) y1 = true;
            else if (l2 && !l1) y2 = true;
          } else if (side > 0.3) y1 = true; // a2 comes from the right → c1 yields
          else if (side < -0.3) y2 = true;
        }
        if (hit.merge && !y1 && !y2) {
          // zipper: the straight one keeps going, turners merge in
          if (m1.turn !== 'S' && m2.turn === 'S') y1 = true;
          else y2 = true;
        }
        c1.conflicts.push({ c: cs[j], s: hit.s1, so: hit.s2, yield: y1 });
        c2.conflicts.push({ c: cs[i], s: hit.s2, so: hit.s1, yield: y2 });
      }
    }
  }

  // ---- 9. traffic signals ----
  const signals = [];
  const sigJunction = new Set();
  const midSignals = []; // { link, s, dirs }
  const junctionDeg = (ni) => new Set(nodes[ni].links).size;
  for (const pt of data.points ?? []) {
    const t = pt.tags;
    const isSig = t.highway === 'traffic_signals' || (t.highway === 'crossing' && (t.crossing === 'traffic_signals' || t['crossing:signals'] === 'yes'));
    if (!isSig) continue;
    const ni = nodeIndex.get(pt.id);
    if (ni !== undefined && junctionDeg(ni) >= 3) {
      sigJunction.add(ni);
      continue;
    }
    const occ = wayNodeLink.get(pt.id);
    if (!occ) continue;
    let attached = false;
    // a light on a stub inside a joined junction belongs to that junction
    const internal = occ.find((o) => links[o.link].internal);
    if (internal) {
      sigJunction.add(links[internal.link].a);
      continue;
    }
    if (t.highway === 'traffic_signals') {
      for (const { link, s } of occ) {
        const L = links[link];
        const dirTag = t['traffic_signals:direction'] ?? t.direction;
        const cands = [];
        if (dirTag !== 'backward') cands.push({ ni: L.b, dist: L.pl.len - s });
        if (dirTag !== 'forward') cands.push({ ni: L.a, dist: s });
        cands.sort((p, q) => p.dist - q.dist);
        for (const c of cands) {
          if (c.dist < 50 && junctionDeg(c.ni) >= 3 && !nodes[c.ni].boundary) {
            sigJunction.add(c.ni);
            attached = true;
            break;
          }
        }
        if (attached) break;
      }
    }
    if (!attached) {
      const { link, s } = occ[0];
      midSignals.push({ link, s, node: pt.id });
    }
  }

  // cluster nearby signalized junctions (dual carriageways, offset T's)
  const parent = new Map();
  const find = (x) => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  for (const ni of sigJunction) parent.set(ni, ni);
  for (const L of links) {
    if (sigJunction.has(L.a) && sigJunction.has(L.b) && L.pl.len < 45) {
      const ra = find(L.a);
      const rb = find(L.b);
      if (ra !== rb) parent.set(ra, rb);
    }
  }
  const clusters = new Map();
  for (const ni of sigJunction) {
    const r = find(ni);
    if (!clusters.has(r)) clusters.set(r, []);
    clusters.get(r).push(ni);
  }
  let sigSeed = 1;
  for (const members of clusters.values()) {
    const set = new Set(members);
    const approaches = [];
    for (const ni of members) {
      for (const di of inByNode[ni]) {
        if (!set.has(dirlinks[di].from)) approaches.push(di);
      }
    }
    if (!approaches.length) continue;
    // phase grouping by approach axis; the most important road defines phase 0
    approaches.sort((p, q) => dirlinks[p].rank - dirlinks[q].rank);
    const h0 = endHeading(dirlinks[approaches[0]].pl, true);
    const groups = [[], []];
    for (const di of approaches) {
      const h = endHeading(dirlinks[di].pl, true);
      const c = Math.abs(h.x * h0.x + h.z * h0.z);
      groups[c > 0.6 ? 0 : 1].push(di);
    }
    const mainRank = dirlinks[approaches[0]].rank;
    const phases = [{ dls: groups[0], green: mainRank <= 1 ? 32 : 26 }];
    if (groups[1].length) phases.push({ dls: groups[1], green: 18 });
    else phases.push({ dls: [], green: 12 }); // pedestrian-only phase
    const si = signals.length;
    let cx = 0;
    let cz = 0;
    for (const ni of members) {
      cx += nodes[ni].x;
      cz += nodes[ni].z;
      nodes[ni].signal = si;
    }
    const cycle = phases.reduce((s, p) => s + p.green + 5, 0);
    sigSeed = (sigSeed * 16807) % 2147483647;
    signals.push({ kind: 'junction', x: cx / members.length, z: cz / members.length, nodes: members, phases, yellow: 3, allRed: 2, cycle, offset: (sigSeed / 2147483647) * cycle });
    phases.forEach((p, pi) => {
      for (const di of p.dls) {
        dirlinks[di].ctrl = si;
        dirlinks[di].phase = pi;
      }
    });
    // inside a controlled cluster everyone has equal priority (lights decide)
    for (const ni of members) for (const di of inByNode[ni]) dirlinks[di].signalized = true;
  }
  // re-derive yield flags for signalized approaches: only the oncoming-left rule applies
  for (const c of connectors) {
    const m = movements[c.mv];
    const a = dirlinks[m.in];
    if (!a.signalized) continue;
    for (const k of c.conflicts) {
      const m2 = movements[connectors[k.c].mv];
      const a2 = dirlinks[m2.in];
      if (!a2.signalized) continue;
      const h1 = endHeading(a.pl, true);
      const h2 = endHeading(a2.pl, true);
      const oncoming = -(h1.x * h2.x + h1.z * h2.z) > 0.6;
      const l1 = m.turn === 'L' || m.turn === 'U';
      const l2 = m2.turn === 'L' || m2.turn === 'U';
      if (oncoming) k.yield = l1 && !l2;
      else if (a.phase !== a2.phase || a.phase < 0) k.yield = false; // different phases never meet on green
      else {
        const r1 = { x: -h1.z, z: h1.x };
        k.yield = (-h2.x * r1.x - h2.z * r1.z) > 0.3;
      }
    }
  }

  for (const ms of midSignals) {
    const L = links[ms.link];
    const si = signals.length;
    const dls = L.dl.filter((d) => d >= 0);
    sigSeed = (sigSeed * 16807) % 2147483647;
    const phases = [{ dls, green: 34 }, { dls: [], green: 12 }];
    const cycle = phases.reduce((s, p) => s + p.green + 5, 0);
    samplePose(L.pl, ms.s, 0, tmp);
    signals.push({ kind: 'crossing', osm: ms.node, x: tmp.x, z: tmp.z, nodes: [], phases, yellow: 3, allRed: 2, cycle, offset: (sigSeed / 2147483647) * cycle });
    for (const di of dls) {
      const d = dirlinks[di];
      const sDir = d.dir > 0 ? ms.s : d.pl.len - ms.s;
      if (sDir > d.sStart + 2 && sDir < d.sEnd - 2) d.stops.push({ s: sDir - 2, ctrl: si, phase: 0, node: ms.node });
    }
  }
  for (const d of dirlinks) d.stops.sort((p, q) => p.s - q.s);

  // zebra / uncontrolled crossings (cars yield to pedestrians there)
  for (const pt of data.points ?? []) {
    const t = pt.tags;
    if (t.highway !== 'crossing' || t.crossing === 'traffic_signals' || t.crossing === 'no') continue;
    for (const { link, s } of wayNodeLink.get(pt.id) ?? []) {
      for (const di of links[link].dl) {
        if (di < 0) continue;
        const d = dirlinks[di];
        const sDir = d.dir > 0 ? s : d.pl.len - s;
        if (sDir > d.sStart + 1 && sDir < d.sEnd - 1) d.crossings.push({ s: sDir, node: pt.id, zebra: t.crossing === 'zebra' || t.crossing === 'marked' || t.crossing_ref === 'zebra' });
      }
    }
  }

  // ---- 10. gates (map boundary) ----
  const gates = [];
  for (let ni = 0; ni < nodes.length; ni++) {
    const node = nodes[ni];
    if (!node.boundary) continue;
    const entry = outByNode[ni][0] ?? -1;
    const exit = inByNode[ni][0] ?? -1;
    const d = dirlinks[entry >= 0 ? entry : exit];
    if (!d) continue;
    const rank = d.rank;
    const weight = rank === 0 ? 10 : rank === 1 ? 6 : rank === 2 ? 2.2 : rank === 3 ? 0.5 : 0.1;
    gates.push({ node: ni, entry, exit, rank, weight, x: node.x, z: node.z, name: d.name });
  }

  // ---- 11. zones (inner origins / destinations) ----
  const CELL = opts.zoneCell ?? 320;
  const cellKey = (x, z) => `${Math.floor(x / CELL)}_${Math.floor(z / CELL)}`;
  const zoneMap = new Map();
  const addWeight = (x, z, w) => {
    const k = cellKey(x, z);
    if (!zoneMap.has(k)) zoneMap.set(k, { dls: [], weight: 0, names: new Map(), x: 0, z: 0, n: 0 });
    zoneMap.get(k).weight += w;
  };
  for (const b of data.buildings ?? []) {
    const [lon, lat] = b.outer[0];
    const p = project(lon, lat);
    addWeight(p.x, p.z, b.type === 'garage' || b.type === 'garages' ? 0.2 : 1);
  }
  for (const g of data.greens ?? []) {
    if (g.kind !== 'parking') continue;
    const [lon, lat] = g.outer[0];
    const p = project(lon, lat);
    addWeight(p.x, p.z, 14);
  }
  for (const pt of data.points ?? []) {
    if (!pt.tags.shop && !pt.tags.amenity && !pt.tags.tourism) continue;
    const p = project(pt.lon, pt.lat);
    addWeight(p.x, p.z, pt.tags.amenity === 'parking' ? 10 : 1.5);
  }
  const inner = getMapRect(60);
  dirlinks.forEach((d, di) => {
    if (d.rank < 1 || d.tunnel || d.sEnd - d.sStart < 18) return;
    if (nodes[d.from].boundary || nodes[d.to].boundary) return;
    samplePose(d.pl, (d.sStart + d.sEnd) / 2, 0, tmp);
    if (tmp.x < inner.minX || tmp.x > inner.maxX || tmp.z < inner.minZ || tmp.z > inner.maxZ) return;
    const k = cellKey(tmp.x, tmp.z);
    const z = zoneMap.get(k);
    if (!z) return;
    z.dls.push(di);
    z.x += tmp.x;
    z.z += tmp.z;
    z.n++;
    if (d.name) z.names.set(d.name, (z.names.get(d.name) ?? 0) + (d.sEnd - d.sStart));
  });
  const zones = [];
  for (const z of zoneMap.values()) {
    if (!z.dls.length || z.weight < 3) continue;
    let name = null;
    let best = 0;
    for (const [nm, w] of z.names) if (w > best) { best = w; name = nm; }
    zones.push({ dls: z.dls, weight: z.weight, x: z.x / z.n, z: z.z / z.n, name });
  }

  return {
    osmNode: nodeIndex, // OSM node id → (joined) junction index
    nodes: nodes.map((n) => ({ x: n.x, z: n.z, y: n.y, boundary: n.boundary, signal: n.signal })),
    links: links.map((L) => ({
      a: L.a,
      b: L.b,
      way: L.way, // OSM way id (bus lines are laid onto it)
      dl: L.dl,
      name: L.name,
      rank: L.rank,
      tunnel: L.tunnel,
      len: L.pl.len,
      // streetscape (sidewalks, markings) — the main thread uses these, the worker ignores them
      internal: !!L.internal,
      hw: L.hw,
      bridge: L.bridge,
      width: L.layout.width,
      sidewalk: sidewalkSides(L.tags),
      surface: L.tags.surface ?? null,
      pl: L.pl, // a → b (shared with the forward dirlink)
    })),
    dirlinks,
    movements,
    connectors,
    signals,
    gates,
    zones,
  };
}
