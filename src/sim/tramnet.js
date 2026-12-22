// Tram network from the OSM route relations: one "service" per relation
// (line + direction), its track path through the map, the stops on it, the
// track segments it shares with other lines (for headway keeping) and the
// car junctions it crosses (trams get priority there).
import { project, getMapRect } from '../geo.js';
import { makePolyline, samplePose } from './geom.js';
import { SIM_RECT_MARGIN } from './network.js';
import { RAIL_LIFT } from '../roadlayout.js';
import { heightOn } from '../bridges.js';

function wayGeometry(rail, groundY) {
  const nodes = rail.path.map(([lon, lat]) => project(lon, lat));
  // close enough together to follow the ground and the crown of a bridge
  const pts = [nodes[0]];
  for (let i = 1; i < nodes.length; i++) {
    const [a, b] = [nodes[i - 1], nodes[i]];
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / 6));
    for (let k = 1; k <= n; k++) pts.push({ x: a.x + ((b.x - a.x) * k) / n, z: a.z + ((b.z - a.z) * k) / n });
  }
  const d = [0];
  for (let i = 1; i < pts.length; i++) d.push(d[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
  const total = d[d.length - 1];
  const ys = pts.map((p) => heightOn(rail, p.x, p.z, groundY) + RAIL_LIFT);
  return { pts, ys, d, total };
}

function parseSpeed(v) {
  const m = v && String(v).match(/\d+/);
  return m ? parseInt(m[0], 10) / 3.6 : null;
}

export function buildTramNetwork(data, groundY, roadNet = null) {
  const rect = getMapRect(SIM_RECT_MARGIN);
  const inside = (p) => p.x >= rect.minX && p.x <= rect.maxX && p.z >= rect.minZ && p.z <= rect.maxZ;
  const rails = new Map();
  for (const r of data.rails) if (r.tram && r.nodes) rails.set(r.id, r);
  const geoCache = new Map();
  const geom = (id) => {
    if (!geoCache.has(id)) geoCache.set(id, wayGeometry(rails.get(id), groundY));
    return geoCache.get(id);
  };
  const pointsById = new Map((data.points ?? []).map((p) => [p.id, p]));

  const services = [];
  const stopsAll = new Map();
  for (const route of data.tramRoutes ?? []) {
    const wayIds = route.members.filter((m) => m.type === 'way' && !/platform/.test(m.role) && rails.has(m.ref)).map((m) => m.ref);
    if (wayIds.length === 0) continue;
    // orient consecutive ways by shared end nodes; gaps split the route
    const chains = [];
    let chain = [];
    for (let i = 0; i < wayIds.length; i++) {
      const w = rails.get(wayIds[i]);
      const first = w.nodes[0];
      const last = w.nodes[w.nodes.length - 1];
      if (!chain.length) {
        // orientation of the first way: whichever end touches the next way
        let dir = 1;
        const nxt = rails.get(wayIds[i + 1]);
        if (nxt) {
          const ns = new Set([nxt.nodes[0], nxt.nodes[nxt.nodes.length - 1]]);
          if (ns.has(first) && !ns.has(last)) dir = -1;
        }
        chain.push({ id: w.id, dir });
        continue;
      }
      const prev = chain[chain.length - 1];
      const pw = rails.get(prev.id);
      const prevEnd = prev.dir > 0 ? pw.nodes[pw.nodes.length - 1] : pw.nodes[0];
      if (first === prevEnd) chain.push({ id: w.id, dir: 1 });
      else if (last === prevEnd) chain.push({ id: w.id, dir: -1 });
      else {
        chains.push(chain);
        chain = [];
        i--; // restart chain with this way
      }
    }
    if (chain.length) chains.push(chain);

    for (const ch of chains) {
      // concatenate geometry; remember which way each stretch belongs to
      const xs = [];
      const zs = [];
      const ys = [];
      const segs = [];
      let s = 0;
      for (const { id, dir } of ch) {
        const g = geom(id);
        const n = g.pts.length;
        const startS = s;
        for (let k = 0; k < n; k++) {
          const idx = dir > 0 ? k : n - 1 - k;
          if (xs.length && k === 0) continue; // shared node
          if (xs.length) s += Math.hypot(g.pts[idx].x - xs[xs.length - 1], g.pts[idx].z - zs[zs.length - 1]);
          xs.push(g.pts[idx].x);
          zs.push(g.pts[idx].z);
          ys.push(g.ys[idx]);
        }
        segs.push({ key: `${id}${dir > 0 ? '+' : '-'}`, sFrom: startS, sTo: s, wayLen: g.total });
      }
      // clip to the simulated area: keep the longest inside stretch
      let best = null;
      let cur = null;
      for (let i = 0; i < xs.length; i++) {
        const isIn = inside({ x: xs[i], z: zs[i] });
        if (isIn) {
          if (!cur) cur = { a: i, b: i };
          cur.b = i;
        } else if (cur) {
          if (!best || cur.b - cur.a > best.b - best.a) best = cur;
          cur = null;
        }
      }
      if (cur && (!best || cur.b - cur.a > best.b - best.a)) best = cur;
      if (!best || best.b - best.a < 4) continue;
      const pl = makePolyline(xs.slice(best.a, best.b + 1), zs.slice(best.a, best.b + 1), ys.slice(best.a, best.b + 1));
      if (pl.len < 300) continue;
      // arc length offset of the clipped start in the unclipped path
      let s0 = 0;
      for (let i = 1; i <= best.a; i++) s0 += Math.hypot(xs[i] - xs[i - 1], zs[i] - zs[i - 1]);
      const segments = segs
        .map((g) => ({ key: g.key, sFrom: g.sFrom - s0, sTo: g.sTo - s0, wayLen: g.wayLen }))
        .filter((g) => g.sTo > 0 && g.sFrom < pl.len);
      // speed limits per segment
      for (const g of segments) {
        const id = Number(g.key.slice(0, -1));
        g.speed = parseSpeed(rails.get(id).tags?.maxspeed) ?? 50 / 3.6;
      }
      // stops: project onto the path
      const stops = [];
      const tmp = {};
      for (const m of route.members) {
        if (m.type !== 'node' || !/stop/.test(m.role) || m.lat === undefined) continue;
        const p = project(m.lon, m.lat);
        let bestS = -1;
        let bestD = 30;
        for (let i = 0; i < pl.x.length - 1; i++) {
          const ax = pl.x[i], az = pl.z[i], bx = pl.x[i + 1], bz = pl.z[i + 1];
          const dx = bx - ax, dz = bz - az;
          const L2 = dx * dx + dz * dz || 1e-9;
          const t = Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.z - az) * dz) / L2));
          const d = Math.hypot(ax + dx * t - p.x, az + dz * t - p.z);
          if (d < bestD) {
            bestD = d;
            bestS = pl.cum[i] + t * (pl.cum[i + 1] - pl.cum[i]);
          }
        }
        if (bestS < 15 || bestS > pl.len - 15) continue;
        const name = pointsById.get(m.ref)?.tags?.name ?? 'Haltestelle';
        if (stops.some((st) => Math.abs(st.s - bestS) < 40)) continue;
        stops.push({ s: bestS, name });
        samplePose(pl, bestS, 0, tmp);
        stopsAll.set(name, { name, x: tmp.x, z: tmp.z });
      }
      stops.sort((a, b) => a.s - b.s);
      // curve speed profile every 5 m (a_lat ≤ 0.9 m/s² for standing passengers)
      const prof = new Float32Array(Math.ceil(pl.len / 5) + 1);
      for (let k = 0; k < prof.length; k++) {
        const sA = Math.max(0, k * 5 - 6);
        const sB = Math.min(pl.len, k * 5 + 6);
        const a = samplePose(pl, sA, 0, {});
        const b = samplePose(pl, sB, 0, {});
        const ang = Math.abs(Math.atan2(a.hx * b.hz - a.hz * b.hx, a.hx * b.hx + a.hz * b.hz));
        const kappa = ang / Math.max(1, sB - sA);
        prof[k] = kappa > 1e-4 ? Math.min(20, Math.sqrt(0.9 / kappa)) : 20;
      }
      const atBoundary = (i) => !inside({ x: xs[i] + 0.0, z: zs[i] }) || i === 0 || i === xs.length - 1;
      services.push({
        line: String(route.ref),
        name: route.name ?? `Linie ${route.ref}`,
        to: route.to ?? (route.name?.split(/=>|->|-|–/).pop()?.trim() || ''),
        colour: route.colour ?? null,
        pl,
        segments,
        stops,
        prof,
        startsAtEdge: best.a > 0 || atBoundary(0),
        endsAtEdge: best.b < xs.length - 1,
        crossings: [],
      });
    }
  }

  // car junctions the tram passes through: conflicting turning paths
  if (roadNet) {
    const CELL = 50;
    const grid = new Map();
    roadNet.nodes.forEach((n, i) => {
      if (n.boundary) return;
      const k = `${Math.floor(n.x / CELL)}_${Math.floor(n.z / CELL)}`;
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(i);
    });
    const connsAt = new Map();
    roadNet.connectors.forEach((c, ci) => {
      const node = roadNet.movements[c.mv].node;
      if (!connsAt.has(node)) connsAt.set(node, []);
      connsAt.get(node).push(ci);
    });
    for (const sv of services) {
      const pl = sv.pl;
      const seen = new Map();
      for (let i = 0; i < pl.x.length; i++) {
        const cx = Math.floor(pl.x[i] / CELL);
        const cz = Math.floor(pl.z[i] / CELL);
        for (let ox = -1; ox <= 1; ox++) {
          for (let oz = -1; oz <= 1; oz++) {
            for (const ni of grid.get(`${cx + ox}_${cz + oz}`) ?? []) {
              const n = roadNet.nodes[ni];
              if (Math.hypot(n.x - pl.x[i], n.z - pl.z[i]) > 16) continue;
              if (!seen.has(ni)) seen.set(ni, { lo: pl.cum[i], hi: pl.cum[i] });
              const r = seen.get(ni);
              r.lo = Math.min(r.lo, pl.cum[i]);
              r.hi = Math.max(r.hi, pl.cum[i]);
            }
          }
        }
      }
      for (const [ni, r] of seen) {
        // turning paths that come within 3 m of the track
        const conns = [];
        for (const ci of connsAt.get(ni) ?? []) {
          const c = roadNet.connectors[ci];
          let hit = false;
          for (let a = 0; a < c.pl.x.length && !hit; a += 2) {
            for (let i = 0; i < pl.x.length; i++) {
              if (pl.cum[i] < r.lo - 25 || pl.cum[i] > r.hi + 25) continue;
              if (Math.hypot(c.pl.x[a] - pl.x[i], c.pl.z[a] - pl.z[i]) < 3.2) {
                hit = true;
                break;
              }
            }
          }
          if (hit) conns.push(ci);
        }
        if (conns.length) sv.crossings.push({ node: ni, sIn: Math.max(0, r.lo - 14), sOut: r.hi + 14, conns });
      }
      sv.crossings.sort((a, b) => a.sIn - b.sIn);
    }
  }

  return { services, stops: [...stopsAll.values()] };
}
