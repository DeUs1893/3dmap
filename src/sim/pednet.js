// Walk network for the pedestrian simulation: every walkable way (with
// implied sidewalks along urban roads), destinations from the real POIs,
// tram stops, parking, homes and landmarks, plus the road crossings where
// pedestrians interact with cars (junction mouths, zebras, pedestrian lights).
import { project, getMapRect } from '../geo.js';
import { isCarRoad, isFootRoad } from '../roadlayout.js';
import { sidewalkSides } from './network.js';
import { makePolyline, samplePose } from './geom.js';
import { LANDMARKS } from '../config.js';

const WALK_RECT_MARGIN = -120; // pedestrians stay out of the outer margin

// destination categories: opening-hours-like activity curves (hour → weight)
const ACTIVITY = {
  shop: [0, 0, 0, 0, 0, 0, 0, 0.1, 0.4, 0.9, 1, 1, 1, 1, 1, 1, 1, 1, 0.9, 0.6, 0.15, 0, 0, 0],
  cafe: [0, 0, 0, 0, 0, 0, 0.1, 0.5, 0.9, 1, 1, 1, 0.9, 0.9, 1, 1, 0.9, 0.7, 0.4, 0.2, 0.1, 0, 0, 0],
  food: [0.1, 0, 0, 0, 0, 0, 0, 0.05, 0.1, 0.2, 0.4, 0.9, 1, 0.8, 0.4, 0.3, 0.4, 0.7, 1, 1, 0.9, 0.6, 0.3, 0.2],
  bar: [0.6, 0.4, 0.15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.1, 0.1, 0.1, 0.2, 0.3, 0.5, 0.8, 1, 1, 1, 1, 0.9],
  culture: [0, 0, 0, 0, 0, 0, 0, 0, 0.2, 0.6, 1, 1, 1, 1, 1, 1, 1, 0.8, 0.5, 0.4, 0.4, 0.2, 0, 0],
  edu: [0, 0, 0, 0, 0, 0, 0, 0.6, 1, 1, 1, 1, 0.8, 0.9, 1, 1, 0.8, 0.5, 0.2, 0.1, 0, 0, 0, 0],
  stop: [0.15, 0.05, 0, 0, 0.1, 0.3, 0.8, 1, 1, 0.8, 0.7, 0.7, 0.8, 0.8, 0.8, 0.9, 1, 1, 0.9, 0.7, 0.5, 0.4, 0.3, 0.25],
  home: [0.1, 0.05, 0, 0, 0, 0.1, 0.6, 1, 0.8, 0.5, 0.4, 0.4, 0.5, 0.5, 0.5, 0.6, 0.8, 1, 1, 0.8, 0.6, 0.4, 0.3, 0.2],
  bridge: [0.2, 0.1, 0, 0, 0, 0, 0, 0, 0.1, 0.3, 0.5, 0.6, 0.6, 0.6, 0.6, 0.7, 0.9, 1, 1, 1, 1, 0.8, 0.5, 0.3],
  park: [0, 0, 0, 0, 0, 0, 0.1, 0.3, 0.4, 0.5, 0.6, 0.7, 0.7, 0.7, 0.8, 0.9, 1, 1, 0.9, 0.6, 0.3, 0.1, 0, 0],
};

function categorize(tags) {
  const a = tags.amenity;
  if (tags.shop) return 'shop';
  if (a === 'cafe' || a === 'ice_cream') return 'cafe';
  if (a === 'restaurant' || a === 'fast_food' || a === 'biergarten') return 'food';
  if (a === 'bar' || a === 'pub' || a === 'nightclub') return 'bar';
  if (a === 'university' || a === 'college' || a === 'school' || a === 'library') return 'edu';
  if (a === 'theatre' || a === 'cinema' || a === 'arts_centre' || a === 'place_of_worship' || a === 'townhall' || tags.tourism) return 'culture';
  if (a === 'parking') return 'home'; // people leave/return to their cars
  if (a) return 'shop'; // pharmacies, banks, post …
  return null;
}

export function buildPedNetwork(data, groundY, roadNet, tramNet = null, opts = {}) {
  const rect = getMapRect(opts.margin ?? WALK_RECT_MARGIN);
  const inside = (p) => p.x >= rect.minX && p.x <= rect.maxX && p.z >= rect.minZ && p.z <= rect.maxZ;

  // ---- ways → clipped pieces ----
  const pieces = [];
  for (const road of data.roads) {
    if (!road.nodes || !road.tags || road.tunnel || !isFootRoad(road.tags)) continue;
    if (road.nodes.length !== road.path.length) continue;
    const car = isCarRoad(road.tags);
    // sidewalks only where OSM says there are any (sides relative to the way)
    const sides = car ? sidewalkSides(road.tags) : null;
    if (car && !sides.left && !sides.right) continue;
    const sideSign = !car || (sides.left && sides.right) ? 0 : sides.right ? 1 : -1;
    const pts = road.path.map(([lon, lat], i) => {
      const p = project(lon, lat);
      return { id: road.nodes[i], x: p.x, z: p.z };
    });
    let cur = [];
    for (const p of pts) {
      if (inside(p)) cur.push(p);
      else {
        if (cur.length >= 2) pieces.push({ road, pts: cur, car, sideSign });
        cur = [];
      }
    }
    if (cur.length >= 2) pieces.push({ road, pts: cur, car, sideSign });
  }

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
  const nodeOf = new Map();
  const nodeAt = (p) => {
    let i = nodeOf.get(p.id);
    if (i === undefined) {
      i = nodes.length;
      nodeOf.set(p.id, i);
      nodes.push({ osm: p.id, x: p.x, z: p.z, edges: [], car: roadNet?.osmNode?.get(p.id) ?? -1 });
    }
    return i;
  };
  const edges = [];
  for (const pc of pieces) {
    let start = 0;
    const tags = pc.road.tags;
    const width = pc.road.width;
    for (let i = 1; i < pc.pts.length; i++) {
      const isEnd = i === pc.pts.length - 1;
      if (!isEnd && (usage.get(pc.pts[i].id) ?? 0) < 2) continue;
      const seg = pc.pts.slice(start, i + 1);
      start = i;
      const xs = [];
      const zs = [];
      for (let k = 0; k < seg.length; k++) {
        if (k > 0) {
          const a = seg[k - 1];
          const b = seg[k];
          const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / 6));
          for (let m = 1; m < n; m++) {
            xs.push(a.x + ((b.x - a.x) * m) / n);
            zs.push(a.z + ((b.z - a.z) * m) / n);
          }
        }
        xs.push(seg[k].x);
        zs.push(seg[k].z);
      }
      // height: bridges ride their deck arch, sidewalks sit a little below the ribbon
      let ys;
      if (pc.road.bridge) {
        const y0 = groundY(xs[0], zs[0]) + 0.4;
        const y1 = groundY(xs[xs.length - 1], zs[zs.length - 1]) + 0.4;
        const pl0 = makePolyline(xs, zs, xs.map(() => 0));
        ys = Array.from(pl0.cum, (c) => {
          const t = pl0.len > 0 ? c / pl0.len : 0;
          return y0 + (y1 - y0) * t + Math.sin(t * Math.PI) * 1.6;
        });
      } else {
        // sidewalks: road surface (+0.4) plus the curb (streetscape.js CURB_H)
        ys = xs.map((x, k) => groundY(x, zs[k]) + (pc.car ? 0.54 : 0.42));
      }
      const pl = makePolyline(xs, zs, ys);
      if (pl.len < 1) continue;
      const a = nodeAt(seg[0]);
      const b = nodeAt(seg[seg.length - 1]);
      if (a === b) continue;
      const ei = edges.length;
      const hw = tags.highway;
      edges.push({
        a,
        b,
        pl,
        car: pc.car,
        // lateral room: sidewalks sit beyond the carriageway, paths are narrow
        side: pc.car ? width / 2 + 1.0 : Math.max(0, width / 2 - 0.45),
        sideSign: pc.sideSign ?? 0,
        cost: pl.len * (pc.car ? 1.2 : hw === 'steps' ? 1.6 : hw === 'pedestrian' ? 0.85 : 1),
        name: pc.road.name ?? null,
        bridge: pc.road.bridge,
        hw,
      });
      nodes[a].edges.push(ei);
      nodes[b].edges.push(ei);
    }
  }

  // ---- road crossings away from junctions (zebras, pedestrian lights) ----
  const crossAt = new Map(); // osm node id → { dls: [{ dl, s }], ctrl, half }
  if (roadNet) {
    roadNet.dirlinks.forEach((d, di) => {
      for (const cr of d.crossings) {
        if (!crossAt.has(cr.node)) crossAt.set(cr.node, { dls: [], ctrl: -1, half: 0, zebra: cr.zebra });
        const c = crossAt.get(cr.node);
        c.dls.push({ dl: di, s: cr.s });
        c.half = Math.max(c.half, (d.offs[0] ?? 2) + 2);
      }
      for (const st of d.stops) {
        if (st.node === undefined) continue;
        if (!crossAt.has(st.node)) crossAt.set(st.node, { dls: [], ctrl: st.ctrl, half: 0, zebra: false });
        const c = crossAt.get(st.node);
        c.ctrl = st.ctrl;
        c.dls.push({ dl: di, s: st.s + 2 });
        c.half = Math.max(c.half, (d.offs[0] ?? 2) + 2);
      }
    });
  }
  for (const n of nodes) {
    const c = crossAt.get(n.osm);
    if (c) n.cross = c;
  }

  // ---- spatial index for snapping points onto walkways ----
  const CELL = 40;
  const grid = new Map();
  edges.forEach((e, ei) => {
    for (let i = 0; i < e.pl.x.length; i++) {
      const k = `${Math.floor(e.pl.x[i] / CELL)}_${Math.floor(e.pl.z[i] / CELL)}`;
      if (!grid.has(k)) grid.set(k, new Set());
      grid.get(k).add(ei);
    }
  });
  const snap = (x, z, maxD = 60) => {
    let best = null;
    let bestD = maxD;
    const cx = Math.floor(x / CELL);
    const cz = Math.floor(z / CELL);
    for (let ox = -1; ox <= 1; ox++) {
      for (let oz = -1; oz <= 1; oz++) {
        for (const ei of grid.get(`${cx + ox}_${cz + oz}`) ?? []) {
          const pl = edges[ei].pl;
          for (let i = 0; i < pl.x.length - 1; i++) {
            const ax = pl.x[i], az = pl.z[i];
            const dx = pl.x[i + 1] - ax, dz = pl.z[i + 1] - az;
            const L2 = dx * dx + dz * dz || 1e-9;
            const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / L2));
            const d = Math.hypot(ax + dx * t - x, az + dz * t - z);
            if (d < bestD) {
              bestD = d;
              best = { edge: ei, s: pl.cum[i] + t * (pl.cum[i + 1] - pl.cum[i]) };
            }
          }
        }
      }
    }
    return best;
  };

  // ---- destinations (clustered so routing tables stay small) ----
  const clusters = new Map();
  const addPoint = (x, z, kind, name, w = 1) => {
    if (!inside({ x, z })) return;
    const sp = snap(x, z);
    if (!sp) return;
    const key = `${kind}_${Math.floor(x / 150)}_${Math.floor(z / 150)}`;
    if (!clusters.has(key)) clusters.set(key, { kind, points: [], weight: 0, x: 0, z: 0, names: new Map() });
    const c = clusters.get(key);
    c.points.push(sp);
    c.weight += w;
    c.x += x;
    c.z += z;
    if (name) c.names.set(name, (c.names.get(name) ?? 0) + 1);
  };
  for (const pt of data.points ?? []) {
    const kind = categorize(pt.tags);
    if (!kind) continue;
    const p = project(pt.lon, pt.lat);
    addPoint(p.x, p.z, kind, pt.tags.name ?? null);
  }
  for (const st of tramNet?.stops ?? []) addPoint(st.x, st.z, 'stop', st.name, 6);
  for (const lm of LANDMARKS) {
    const p = project(lm.lon, lm.lat);
    addPoint(p.x, p.z, 'culture', lm.name, 8);
  }
  // homes: a sample of residential buildings
  let bi = 0;
  for (const b of data.buildings ?? []) {
    if (!/^(residential|apartments|house|terrace|yes|detached)$/.test(b.type)) continue;
    if (bi++ % 6) continue;
    const [lon, lat] = b.outer[0];
    const p = project(lon, lat);
    addPoint(p.x, p.z, 'home', null, 0.6);
  }
  for (const g of data.greens ?? []) {
    if (g.kind !== 'green') continue;
    const [lon, lat] = g.outer[0];
    const p = project(lon, lat);
    addPoint(p.x, p.z, 'park', null, 1.5);
  }
  // Brückenschoppen: people linger on the Alte Mainbrücke
  edges.forEach((e) => {
    if (!e.bridge || !e.name || !/alte mainbr/i.test(e.name)) return;
    for (let s = 8; s < e.pl.len - 8; s += 12) {
      const p = samplePose(e.pl, s, 0, {});
      addPoint(p.x, p.z, 'bridge', 'Alte Mainbrücke', 30);
    }
  });

  // the old town draws the crowds: weight destinations toward the Marktplatz
  const markt = project(9.9289, 49.7941);
  const KIND_W = { home: 0.35, park: 0.5 };
  const dests = [];
  for (const c of clusters.values()) {
    const n0 = c.points.length;
    const dc = Math.hypot(c.x / n0 - markt.x, c.z / n0 - markt.z);
    c.weight *= (KIND_W[c.kind] ?? 1) * (0.35 + 2.4 * Math.exp(-dc / 650));
    const n = c.points.length;
    // the graph node nearest to the cluster's first point is the routing target
    const p0 = c.points[0];
    const e = edges[p0.edge];
    const node = p0.s < e.pl.len / 2 ? e.a : e.b;
    let name = null;
    let best = 0;
    for (const [nm, k] of c.names) if (k > best) { best = k; name = nm; }
    dests.push({ kind: c.kind, weight: c.weight, node, points: c.points, x: c.x / n, z: c.z / n, name });
  }

  return {
    nodes: nodes.map((n) => ({ x: n.x, z: n.z, edges: n.edges, car: n.car, cross: n.cross ?? null, osm: n.osm })),
    edges,
    dests,
    activity: ACTIVITY,
  };
}
