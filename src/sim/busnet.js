// Bus services from the OSM route relations, laid onto the car lane network:
// each relation (line + direction) becomes a chain of dirlinks the bus
// follows instead of the shortest-path tables, plus its stops (positions on
// those dirlinks) and a timetable class for the headways.
import { project } from '../geo.js';

// long-distance coaches pass through but don't serve the city
const COACH = /flix|reisen|euroclub|blaguss|umbrella|krapp|grasmann/i;

/** timetable class: city · regional · night · other */
function lineClass(ref) {
  const r = String(ref ?? '');
  if (/^N/i.test(r)) return 'night';
  const n = parseInt(r, 10);
  if (/^\d+$/.test(r) && n <= 40 && !r.startsWith('0')) return 'city';
  if (/^0?\d{2,3}$/.test(r) || /\//.test(r)) return 'regional';
  return 'other';
}

export function buildBusNetwork(data, roadNet) {
  const roads = new Map();
  for (const r of data.roads) if (r.nodes) roads.set(r.id, r);
  // links of each OSM way in way order (link index order follows the way)
  const linksOfWay = new Map();
  roadNet.links.forEach((L, li) => {
    if (L.way === undefined) return;
    if (!linksOfWay.has(L.way)) linksOfWay.set(L.way, []);
    linksOfWay.get(L.way).push(li);
  });
  const pointsById = new Map((data.points ?? []).map((p) => [p.id, p]));
  const { dirlinks, movements } = roadNet;
  const moveTo = (a, b) => dirlinks[a].movements.find((mi) => movements[mi].out === b) ?? -1;
  // a few hops through the network to bridge gaps (joined junctions, short links)
  const bridge = (a, b) => {
    const prev = new Map([[a, -1]]);
    let frontier = [a];
    for (let depth = 0; depth < 3 && frontier.length; depth++) {
      const next = [];
      for (const d of frontier) {
        for (const mi of dirlinks[d].movements) {
          const o = movements[mi].out;
          if (prev.has(o)) continue;
          prev.set(o, d);
          if (o === b) {
            const path = [];
            for (let x = prev.get(b); x !== a; x = prev.get(x)) path.unshift(x);
            return path;
          }
          next.push(o);
        }
      }
      frontier = next;
    }
    return null;
  };

  const services = [];
  for (const route of data.busRoutes ?? []) {
    if (COACH.test(route.operator ?? '') || route.service === 'long_distance') continue;
    const wayIds = route.members.filter((m) => m.type === 'way' && !/platform/.test(m.role) && roads.has(m.ref)).map((m) => m.ref);
    if (wayIds.length < 2) continue;
    // orient consecutive ways by shared end nodes
    const oriented = [];
    for (let i = 0; i < wayIds.length; i++) {
      const w = roads.get(wayIds[i]);
      const first = w.nodes[0];
      const last = w.nodes[w.nodes.length - 1];
      let dir = 0;
      if (oriented.length) {
        const p = oriented[oriented.length - 1];
        const pw = roads.get(p.id);
        const end = p.dir > 0 ? pw.nodes[pw.nodes.length - 1] : pw.nodes[0];
        if (first === end) dir = 1;
        else if (last === end) dir = -1;
      }
      if (!dir) {
        const nxt = roads.get(wayIds[i + 1]);
        dir = 1;
        if (nxt) {
          const ns = new Set([nxt.nodes[0], nxt.nodes[nxt.nodes.length - 1]]);
          if (ns.has(first) && !ns.has(last)) dir = -1;
        }
      }
      oriented.push({ id: w.id, dir });
    }
    // way chain → dirlink chain; breaks split the route into pieces
    const pieces = [];
    let cur = [];
    const close = () => {
      if (cur.length) pieces.push(cur);
      cur = [];
    };
    for (const { id, dir } of oriented) {
      const lis = linksOfWay.get(id) ?? [];
      const seq = dir > 0 ? lis : [...lis].reverse();
      for (const li of seq) {
        const L = roadNet.links[li];
        const dl = L.dl[dir > 0 ? 0 : 1];
        if (dl < 0) {
          if (L.internal) continue; // inside a joined junction: the movement spans it
          close(); // against a one-way
          continue;
        }
        const prev = cur[cur.length - 1];
        if (prev === dl) continue;
        if (prev === undefined || moveTo(prev, dl) >= 0) {
          cur.push(dl);
          continue;
        }
        const via = bridge(prev, dl);
        if (via) cur.push(...via, dl);
        else {
          close();
          cur.push(dl);
        }
      }
    }
    close();
    const kind = lineClass(route.ref);
    for (const dls of pieces) {
      let len = 0;
      for (const dl of dls) len += dirlinks[dl].pl.len;
      if (len < 400) continue;
      // stops: nearest point on the chain (stop positions, else platforms)
      const stops = [];
      const roleOrder = [/^stop/, /^platform/];
      for (const re of roleOrder) {
        for (const m of route.members) {
          if (m.type !== 'node' || !re.test(m.role) || m.lat === undefined) continue;
          const p = project(m.lon, m.lat);
          let best = null;
          let bestD = re === roleOrder[0] ? 14 : 24;
          dls.forEach((dl, k) => {
            const d = dirlinks[dl];
            const pl = d.pl;
            for (let i = 0; i < pl.x.length - 1; i++) {
              const ax = pl.x[i], az = pl.z[i];
              const dx = pl.x[i + 1] - ax, dz = pl.z[i + 1] - az;
              const L2 = dx * dx + dz * dz || 1e-9;
              const t = Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.z - az) * dz) / L2));
              const dd = Math.hypot(ax + dx * t - p.x, az + dz * t - p.z);
              if (dd < bestD) {
                bestD = dd;
                best = { k, s: pl.cum[i] + t * (pl.cum[i + 1] - pl.cum[i]) };
              }
            }
          });
          if (!best) continue;
          const d = dirlinks[dls[best.k]];
          // stop where the bus fits on the link, clear of the junction it
          // just left (a waiting bus would block the exit)
          const lo = d.sStart + (d.sEnd - d.sStart > 70 ? 26 : 13);
          const hi = d.sEnd - 3;
          if (hi <= lo) continue;
          best.s = Math.max(lo, Math.min(hi, best.s));
          if (stops.some((st) => st.k === best.k && Math.abs(st.s - best.s) < 30)) continue;
          const name = pointsById.get(m.ref)?.tags?.name ?? null;
          // main roads have bus bays; side streets and the old town stop in the lane
          const bay = d.rank <= 2 && d.sEnd - best.s > 8;
          stops.push({ k: best.k, s: best.s, name, bay });
        }
        if (stops.length >= 2) break;
      }
      stops.sort((a, b) => a.k - b.k || a.s - b.s);
      const first = dirlinks[dls[0]];
      const last = dirlinks[dls[dls.length - 1]];
      services.push({
        line: String(route.ref ?? '?'),
        name: route.name ?? `Bus ${route.ref}`,
        to: route.to ?? null,
        kind,
        regional: kind !== 'city' && kind !== 'night',
        dls,
        stops,
        len,
        startsAtEdge: roadNet.nodes[first.from].boundary,
        endsAtEdge: roadNet.nodes[last.to].boundary,
      });
    }
  }
  return { services };
}
