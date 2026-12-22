// Heights of everything that does not lie on the ground: bridges, and the bit
// of road on either side that leads onto them.
//
// The survey has the real deck of about sixty bridges (bridges.json, from the
// LoD2 models). Decks without a model are spanned between their abutments. OSM
// often ends a bridge short of the abutment, where the laser scan already
// shows the river bank: such roads are carried on until the ground meets them.
//
// prepareBridges() gives every way involved a `profile`; heightOn() reads it.
import { getMapRect } from './geo.js';
import { projectRing, densifyPath } from './polyutil.js';

const STEP = 2.5; // m between profile points
const CELL = 24; // m, lookup grid of the deck triangles
const FILL = 1.5; // m, a road higher than this above the ground stands on a deck, lower on a bank
const LEAD = 20; // m of road beside a deck whose height is better known from the deck than from the ground
const GAP = 45; // m beside a deck where the ground may still have the hole below the bridge
const JOIN = 8; // m beside a deck where the road keeps its own height

let bodies = [];
let grid = new Map();
const key = (cx, cz) => (cx + 4096) * 8192 + cz + 4096;

/** loads the surveyed decks; without the file bridges span between their ends */
export async function loadBridges(baseUrl = '') {
  try {
    const res = await fetch(`${baseUrl}data/bridges.json`);
    if (res.ok) setBridgeBodies(await res.json());
  } catch {
    /* no survey */
  }
}

export function setBridgeBodies(json) {
  bodies = json.bodies.map((b) => ({ index: b.i, t: Float32Array.from(b.t, (v) => v / 10) }));
  bodies.lod2Buildings = json.lod2Buildings;
  grid = new Map();
  bodies.forEach((b, bi) => {
    for (let k = 0; k < b.t.length; k += 9) {
      const xs = [b.t[k], b.t[k + 3], b.t[k + 6]];
      const zs = [b.t[k + 2], b.t[k + 5], b.t[k + 8]];
      for (let cx = Math.floor((Math.min(...xs) - 4) / CELL); cx <= Math.floor((Math.max(...xs) + 4) / CELL); cx++) {
        for (let cz = Math.floor((Math.min(...zs) - 4) / CELL); cz <= Math.floor((Math.max(...zs) + 4) / CELL); cz++) {
          const id = key(cx, cz);
          if (!grid.has(id)) grid.set(id, []);
          grid.get(id).push({ bi, k });
        }
      }
    }
  });
}

export const bridgeBodies = () => bodies;

/** index of the LoD2 buildings that are bridges, if they belong to this LoD2 file */
export function bridgeBuildings(lod2Buildings) {
  return new Set(bodies.lod2Buildings === lod2Buildings ? bodies.map((b) => b.index) : []);
}

/**
 * Surveyed decks at x/z, at most `margin` m beyond their edge:
 * [{ bi, y }], one per body.
 */
export function decksAt(x, z, margin = 0) {
  const list = grid.get(key(Math.floor(x / CELL), Math.floor(z / CELL)));
  if (!list) return [];
  const best = new Map();
  for (const { bi, k } of list) {
    const t = bodies[bi].t;
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = t.subarray(k, k + 9);
    const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    const u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
    const v = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
    const w = 1 - u - v;
    let dist = 0;
    let y = u * ay + v * by + w * cy;
    if (u < -1e-4 || v < -1e-4 || w < -1e-4) {
      if (!margin) continue;
      dist = Infinity;
      for (const [px, py, pz, qx, qy, qz] of [[ax, ay, az, bx, by, bz], [bx, by, bz, cx, cy, cz], [cx, cy, cz, ax, ay, az]]) {
        const l2 = (qx - px) ** 2 + (qz - pz) ** 2 || 1;
        const s = Math.max(0, Math.min(1, ((x - px) * (qx - px) + (z - pz) * (qz - pz)) / l2));
        const e = Math.hypot(px + (qx - px) * s - x, pz + (qz - pz) * s - z);
        if (e < dist) [dist, y] = [e, py + (qy - py) * s];
      }
      if (dist > margin) continue;
    }
    const old = best.get(bi);
    if (!old || dist < old.dist) best.set(bi, { bi, y, dist });
  }
  return [...best.values()];
}

/** steepest change of height a way is built with */
function slopeOf(way) {
  if (!way.highway) return way.tram ? 0.05 : 0.02;
  if (way.highway === 'steps') return 0.7;
  return way.rank <= 2 ? 0.05 : way.rank <= 4 ? 0.08 : 0.12;
}

/** a way as points every 2.5 m; node = OSM node id or null */
function sampleWay(way, ground) {
  const pts = projectRing(way.path);
  const closed = way.nodes && way.nodes.length === pts.length + 1;
  if (closed) pts.push(pts[0].clone());
  const r = { way, x: [], z: [], s: [], node: [], slope: slopeOf(way) };
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    if (i) {
      const seg = densifyPath([pts[i - 1], pts[i]], STEP);
      for (let k = 1; k < seg.length; k++) {
        s += seg[k].distanceTo(seg[k - 1]);
        r.x.push(seg[k].x);
        r.z.push(seg[k].y);
        r.s.push(s);
        r.node.push(null);
      }
    } else {
      r.x.push(pts[0].x);
      r.z.push(pts[0].y);
      r.s.push(0);
      r.node.push(null);
    }
    r.node[r.node.length - 1] = way.nodes?.[i] ?? null;
  }
  const n = (r.n = r.x.length);
  r.g = Float64Array.from(r.x, (x, i) => ground(x, r.z[i]));
  r.y = r.g.slice();
  r.body = new Int32Array(n).fill(-1);
  r.deck = new Uint8Array(n);
  return r;
}

/** ground along a road without holes whose rims are steeper than any road */
function withoutGaps(r) {
  if (r.e) return r.e;
  const e = (r.e = r.g.slice());
  const k = Math.max(0.1, r.slope * 1.5);
  for (let i = 1; i < r.n; i++) e[i] = Math.max(e[i], e[i - 1] - k * (r.s[i] - r.s[i - 1]));
  for (let i = r.n - 2; i >= 0; i--) e[i] = Math.max(e[i], e[i + 1] - k * (r.s[i + 1] - r.s[i]));
  return e;
}

/** which surveyed deck a bridge runs on, point by point */
function followBodies(r) {
  let last = null;
  const cand = r.x.map((x, i) => decksAt(x, r.z[i], 3));
  for (let i = 0; i < r.n; i++) {
    if (!cand[i].length) continue;
    const near = Math.min(...cand[i].map((c) => c.dist));
    const list = cand[i].filter((c) => c.dist < near + 0.5);
    const c = last === null ? list[0] : list.reduce((a, b) => (Math.abs(b.y - last) < Math.abs(a.y - last) ? b : a));
    r.body[i] = c.bi;
    r.y[i] = last = c.y;
  }
}

/**
 * An ordinary road that meets a surveyed deck runs either on it or below it:
 * whichever makes the smoother road.
 */
function overOrUnder(r, nodeY) {
  const cand = r.x.map((x, i) => decksAt(x, r.z[i], 0.5));
  if (!cand.some((c) => c.length)) return false;
  const room = r.way.rank <= 5 || !r.way.highway ? 4 : 2.4;
  const cost = [];
  const from = [];
  const states = cand.map((c, i) => [{ y: r.g[i], bi: -1 }, ...c]);
  for (let i = 0; i < r.n; i++) {
    const fixed = nodeY.get(r.node[i]);
    cost.push([]);
    from.push([]);
    for (const st of states[i]) {
      let c = fixed === undefined ? 0 : Math.abs(st.y - fixed) * 2;
      // level with the deck: on it
      if (st.bi < 0 && states[i].some((o) => o.bi >= 0 && o.y - st.y < FILL)) c += 0.3;
      // too low to pass below it
      else if (st.bi < 0 && states[i].some((o) => o.bi >= 0 && !o.dist && o.y - st.y < room)) c += 0.8;
      let best = 0;
      let at = -1;
      if (i) {
        best = Infinity;
        const free = r.slope * (r.s[i] - r.s[i - 1]) + 0.02;
        states[i - 1].forEach((p, k) => {
          const t = cost[i - 1][k] + Math.max(0, Math.abs(st.y - p.y) - free);
          if (t < best) [best, at] = [t, k];
        });
      }
      cost[i].push(c + best);
      from[i].push(at);
    }
  }
  let k = cost[r.n - 1].indexOf(Math.min(...cost[r.n - 1]));
  for (let i = r.n - 1; i >= 0; i--) {
    const st = states[i][k];
    r.body[i] = st.bi;
    r.deck[i] = st.bi >= 0 ? 1 : 0;
    r.y[i] = st.y;
    k = from[i][k];
  }
  return true;
}

/** solves A x = b for a symmetric positive definite matrix (rows of doubles) */
function cholesky(A, b) {
  const n = b.length;
  for (let j = 0; j < n; j++) {
    const Aj = A[j];
    let d = Aj[j];
    for (let k = 0; k < j; k++) d -= Aj[k] * Aj[k];
    d = Math.sqrt(Math.max(d, 1e-12));
    Aj[j] = d;
    for (let i = j + 1; i < n; i++) {
      const Ai = A[i];
      let v = Ai[j];
      if (v === 0 && j === 0) continue;
      for (let k = 0; k < j; k++) v -= Ai[k] * Aj[k];
      Ai[j] = v / d;
    }
  }
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < i; k++) b[i] -= A[i][k] * b[k];
    b[i] /= A[i][i];
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let k = i + 1; k < n; k++) b[i] -= A[k][i] * b[k];
    b[i] /= A[i][i];
  }
  return b;
}

/**
 * Spans the parts of the bridges the survey has no deck for, like a thin
 * beam through everything known: surveyed decks, abutments, other bridges.
 */
function spanBridges(recs, nodeY, lead) {
  // points: shared nodes once, everything else per way
  const ids = new Map();
  const pts = [];
  const pointOf = recs.map((r) =>
    r.node.map((node, i) => {
      if (node !== null && ids.has(node)) return ids.get(node);
      const id = pts.length;
      const known = r.body[i] >= 0 ? r.y[i] : node !== null ? nodeY.get(node) : undefined;
      pts.push({ y: known, g: r.g[i], nb: [] });
      if (node !== null) ids.set(node, id);
      return id;
    })
  );
  // bending at b between a and c
  const bends = [];
  recs.forEach((r, ri) => {
    const p = pointOf[ri];
    for (let i = 1; i < r.n; i++) {
      const h = Math.max(0.3, r.s[i] - r.s[i - 1]);
      const [dx, dz] = [(r.x[i] - r.x[i - 1]) / h, (r.z[i] - r.z[i - 1]) / h];
      pts[p[i - 1]].nb.push({ to: p[i], h, dx, dz });
      pts[p[i]].nb.push({ to: p[i - 1], h, dx: -dx, dz: -dz });
    }
  });
  for (const l of lead) {
    const id = ids.get(l.node);
    if (id === undefined) continue;
    pts.push({ y: l.y, g: l.y, nb: [] });
    pts[id].nb.push({ to: pts.length - 1, h: l.h, dx: l.dx, dz: l.dz });
  }
  pts.forEach((p, b) => {
    for (let i = 0; i < p.nb.length; i++) {
      for (let k = i + 1; k < p.nb.length; k++) {
        const [m, o] = [p.nb[i], p.nb[k]];
        if (m.dx * o.dx + m.dz * o.dz < -0.8) bends.push({ a: m.to, b, c: o.to, ha: m.h, hc: o.h });
      }
    }
  });
  // connected groups of unknown points
  const group = new Int32Array(pts.length).fill(-1);
  for (let start = 0; start < pts.length; start++) {
    if (pts[start].y !== undefined || group[start] >= 0) continue;
    const list = [start];
    group[start] = start;
    let known = 0;
    for (let q = 0; q < list.length; q++) {
      for (const { to } of pts[list[q]].nb) {
        if (pts[to].y !== undefined) known++;
        else if (group[to] < 0) {
          group[to] = start;
          list.push(to);
        }
      }
    }
    if (!known) {
      for (const i of list) pts[i].solved = pts[i].g;
      continue;
    }
    const at = new Map(list.map((p, i) => [p, i]));
    const A = list.map(() => new Float64Array(list.length));
    const b = new Float64Array(list.length);
    const add = (terms, w) => {
      let rhs = 0;
      for (const [p, c] of terms) if (!at.has(p)) rhs -= c * pts[p].y;
      for (const [p, c] of terms) {
        const i = at.get(p);
        if (i === undefined) continue;
        b[i] += w * c * rhs;
        for (const [q, d] of terms) {
          const j = at.get(q);
          if (j !== undefined) A[i][j] += w * c * d;
        }
      }
    };
    for (const p of list) for (const { to, h } of pts[p].nb) add([[p, 1 / h], [to, -1 / h]], 0.004);
    for (const e of bends) {
      if (!at.has(e.a) && !at.has(e.b) && !at.has(e.c)) continue;
      if ([e.a, e.b, e.c].some((p) => !at.has(p) && pts[p].y === undefined)) continue;
      add([[e.a, 1 / e.ha], [e.b, -1 / e.ha - 1 / e.hc], [e.c, 1 / e.hc]], 1);
    }
    cholesky(A, b).forEach((y, i) => (pts[list[i]].solved = y));
  }
  recs.forEach((r, ri) => {
    for (let i = 0; i < r.n; i++) {
      const p = pts[pointOf[ri][i]];
      if (r.body[i] < 0 || r.node[i] !== null) r.y[i] = p.y ?? p.solved;
      r.deck[i] = 1;
      if (r.node[i] !== null) nodeY.set(r.node[i], r.y[i]);
    }
  });
}

/**
 * Works out the height profile of all bridges and of the roads leading onto
 * them. ground(x, z) is the bare survey, before roads are levelled in.
 */
export function prepareBridges(roads, rails, ground) {
  const ways = [...roads, ...rails].filter((w) => !w.tunnel && w.path.length > 1);
  for (const w of ways) w.profile = null;
  const rect = getMapRect(450);
  const inside = (w) => projectRing(w.path).some((p) => p.x > rect.minX && p.x < rect.maxX && p.y > rect.minZ && p.y < rect.maxZ);

  const byNode = new Map(); // node → ordinary ways
  for (const w of ways) {
    if (w.bridge || !w.nodes) continue;
    for (const n of new Set(w.nodes)) {
      if (!byNode.has(n)) byNode.set(n, []);
      byNode.get(n).push(w);
    }
  }
  const recs = new Map();
  const rec = (w) => {
    if (!recs.has(w)) recs.set(w, sampleWay(w, ground));
    return recs.get(w);
  };

  // ---- bridges: surveyed decks first ----
  const bridges = ways.filter((w) => w.bridge && inside(w)).map(rec);
  const seen = new Map();
  for (const r of bridges) {
    followBodies(r);
    for (let i = 0; i < r.n; i++) {
      if (r.node[i] === null || r.body[i] < 0) continue;
      const e = seen.get(r.node[i]) ?? [0, 0];
      seen.set(r.node[i], [e[0] + r.y[i], e[1] + 1]);
    }
  }
  const nodeY = new Map([...seen].map(([n, [sum, k]]) => [n, sum / k]));

  // ---- abutments: the road coming in tells the height, not the slope below it ----
  const lead = [];
  // the surveyed deck nearest to one end of a bridge that itself has none there
  const deckNear = (r, e) => {
    for (let i = e; i >= 0 && i < r.n && Math.abs(r.s[i] - r.s[e]) < 25; i += e ? -1 : 1) if (r.body[i] >= 0) return r.y[i];
    return null;
  };
  for (const r of bridges) {
    for (const e of [0, r.n - 1]) {
      const node = r.node[e];
      const i = e ? e - 1 : 1;
      const out = { x: r.x[e] - r.x[i], z: r.z[e] - r.z[i] };
      const l = Math.hypot(out.x, out.z) || 1;
      let best = null;
      for (const w of byNode.get(node) ?? []) {
        const q = rec(w);
        const at = q.node.indexOf(node);
        for (const dir of [1, -1]) {
          const k = at + dir;
          if (k < 0 || k >= q.n) continue;
          const d = q.s[at] - q.s[k];
          const cos = ((q.x[k] - q.x[at]) * out.x + (q.z[k] - q.z[at]) * out.z) / (l * Math.abs(d || 1));
          const score = cos - (w.rank > 4 && r.way.rank <= 4 ? 1 : 0);
          if (cos > 0.3 && (!best || score > best.score)) best = { q, at, dir, score };
        }
      }
      if (nodeY.has(node) && r.body[e] >= 0) continue;
      if (!best) {
        // loose end or a sharp corner: level with the ground there
        const land = byNode.has(node) || !bridges.some((o) => o !== r && o.node.includes(node));
        if (land && !nodeY.has(node)) nodeY.set(node, r.g[e]);
        continue;
      }
      const { q, at, dir } = best;
      let k = at;
      while (k + dir >= 0 && k + dir < q.n && Math.abs(q.s[k + dir] - q.s[at]) <= 20) k += dir;
      // from there back to the bridge, no steeper than roads are
      let y = q.g[k];
      const max = Math.max(r.slope, q.slope);
      const deck = deckNear(r, e);
      for (; k !== at; k -= dir) {
        const step = max * Math.abs(q.s[k] - q.s[k - dir]);
        // towards the deck if it is known, not down the bank
        y = Math.max(y - step, Math.min(y + step, deck === null ? q.g[k - dir] : Math.max(q.g[k - dir], deck)));
        if (Math.abs(q.s[k] - q.s[at]) < 5.1 && Math.abs(q.s[k] - q.s[at]) > 2.4) {
          const h = Math.abs(q.s[k] - q.s[at]);
          lead.push({ node, y, h, dx: (q.x[k] - q.x[at]) / h, dz: (q.z[k] - q.z[at]) / h });
        }
      }
      if (!nodeY.has(node)) nodeY.set(node, y);
    }
  }
  spanBridges(bridges, nodeY, lead);

  // ---- ordinary roads over the same decks ----
  if (bodies.length) {
    const near = ways.filter((w) => !w.bridge && w.nodes && projectRing(w.path).length && touchesDeck(w));
    for (let pass = 0; pass < 3; pass++) {
      for (const w of near) {
        const r = rec(w);
        if (!overOrUnder(r, nodeY)) continue;
        for (let i = 0; i < r.n; i++) if (r.deck[i] && r.node[i] !== null && !nodeY.has(r.node[i])) nodeY.set(r.node[i], r.y[i]);
      }
    }
  }

  // ---- lead the roads from the decks to the ground ----
  // no steeper than roads are for the first LEAD meters, after that the ground
  // is trusted again and wins quickly
  const reach = new Map(); // node → m already spent since the deck
  const todo = new Set();
  const touch = (node) => (byNode.get(node) ?? []).forEach((w) => todo.add(w));
  for (const n of nodeY.keys()) touch(n);
  for (const [w, r] of recs) if (!w.bridge && r.deck.includes(1)) todo.add(w);
  for (let guard = 0; todo.size && guard < 20000; guard++) {
    const w = todo.values().next().value;
    todo.delete(w);
    const r = rec(w);
    const e = w.highway && w.rank <= 3 ? withoutGaps(r) : r.g;
    const lo = new Float64Array(r.n).fill(-Infinity);
    const hi = new Float64Array(r.n).fill(Infinity);
    const dl = new Float64Array(r.n);
    const dh = new Float64Array(r.n);
    for (let i = 0; i < r.n; i++) {
      const y = r.body[i] >= 0 ? r.y[i] : nodeY.get(r.node[i]);
      if (y === undefined) continue;
      lo[i] = hi[i] = y;
      if (r.body[i] < 0) dl[i] = dh[i] = reach.get(r.node[i]) ?? 0;
    }
    const pass = (i, j) => {
      if (hi[i] === lo[i]) return;
      const d = Math.abs(r.s[i] - r.s[j]);
      const a = lo[j] - d * (dl[j] < LEAD ? r.slope : Math.max(0.3, r.slope));
      const b = hi[j] + d * (dh[j] < LEAD ? r.slope : Math.max(0.3, r.slope));
      if (a > lo[i]) [lo[i], dl[i]] = [a, dl[j] + d];
      if (b < hi[i]) [hi[i], dh[i]] = [b, dh[j] + d];
    };
    for (let i = 1; i < r.n; i++) pass(i, i - 1);
    for (let i = r.n - 2; i >= 0; i--) pass(i, i + 1);
    for (let i = 0; i < r.n; i++) {
      if (r.body[i] >= 0) continue;
      // two decks close together: split the difference
      r.y[i] = lo[i] > hi[i] ? (lo[i] + hi[i]) / 2 : Math.max(lo[i], Math.min(hi[i], Math.min(dl[i], dh[i]) < GAP && lo[i] > -Infinity ? e[i] : r.g[i]));
      if (r.node[i] !== null && !nodeY.has(r.node[i]) && Math.abs(r.y[i] - r.g[i]) > 0.1) {
        nodeY.set(r.node[i], r.y[i]);
        reach.set(r.node[i], r.y[i] > r.g[i] ? dl[i] : dh[i]);
        touch(r.node[i]);
      }
    }
  }
  for (const [w, r] of recs) {
    if (w.bridge) continue;
    for (let i = 0; i < r.n; i++) if (r.body[i] < 0) r.deck[i] = r.y[i] - r.g[i] > FILL ? 1 : 0;
    // no gaps of a few meters between two decks
    for (let i = 1; i < r.n; i++) {
      if (r.deck[i] || !r.deck[i - 1]) continue;
      let k = i;
      while (k < r.n && !r.deck[k]) k++;
      if (k < r.n && r.s[k] - r.s[i - 1] < 9) r.deck.fill(1, i, k);
    }
  }

  evenOut([...recs.values()], nodeY);

  let count = 0;
  for (const [w, r] of recs) {
    if (!r.deck.includes(1) && !r.y.some((y, i) => Math.abs(y - r.g[i]) > 0.05)) continue;
    // where cars and people take the height from here instead of the ground
    const own = r.deck.slice();
    for (let i = 0; i < r.n; i++) {
      if (!r.deck[i]) continue;
      for (let k = i; k >= 0 && r.s[i] - r.s[k] <= JOIN; k--) own[k] = 1;
      for (let k = i; k < r.n && r.s[k] - r.s[i] <= JOIN; k++) own[k] = 1;
    }
    w.profile = { x: Float64Array.from(r.x), z: Float64Array.from(r.z), s: Float64Array.from(r.s), y: r.y, deck: r.deck, own, body: r.body };
    count++;
  }
  return { bridges: bridges.length, ways: count, bodies: bodies.length };
}

/** spreads steps where surveyed decks do not quite meet over a longer stretch */
function evenOut(recs, nodeY) {
  const shared = new Map();
  const pts = [];
  const segs = [];
  for (const r of recs) {
    r.p = r.node.map((node, i) => {
      let p = node !== null ? shared.get(node) : undefined;
      if (!p) {
        pts.push((p = { y: node !== null ? nodeY.get(node) ?? r.y[i] : r.y[i], free: false }));
        if (node !== null) shared.set(node, p);
      }
      if (r.deck[i] || Math.abs(r.y[i] - r.g[i]) > 0.05) p.free = true;
      return p;
    });
    const max = r.way.highway ? (r.way.highway === 'steps' ? 0.75 : r.way.rank <= 2 ? 0.07 : 0.12) : r.way.tram ? 0.07 : 0.03;
    for (let i = 1; i < r.n; i++) if (r.p[i].free || r.p[i - 1].free) segs.push({ a: r.p[i - 1], b: r.p[i], max: max * (r.s[i] - r.s[i - 1]) });
  }
  let beside = [];
  for (let k = 0; k < 400; k++) {
    if (k === 60) beside = overlaps(recs); // once the worst steps are gone
    let worst = 0;
    // tracks and slip roads share the surface of the road they overlap
    for (const { p, a, b, t } of beside) {
      const over = a.y + (b.y - a.y) * t - p.y;
      if (Math.abs(over) <= 0.005) continue;
      worst = Math.max(worst, Math.abs(over));
      p.y += over;
    }
    for (const { a, b, max } of segs) {
      const over = Math.abs(b.y - a.y) - max;
      if (over <= 0.002) continue;
      worst = Math.max(worst, over);
      const step = (Math.sign(b.y - a.y) * over) / (a.free && b.free ? 2 : 1);
      if (a.free) a.y += step;
      if (b.free) b.y -= step;
    }
    if (worst < 0.01 && k > 60) break;
  }
  for (const r of recs) for (let i = 0; i < r.n; i++) r.y[i] = r.p[i].y;
}

/** points of tracks, paths and minor roads lying on a more important road at nearly its height */
function overlaps(recs) {
  const half = (w) => (w.highway ? w.width / 2 : w.tram ? 1.2 : 1.8);
  const weight = (w) => (w.highway ? 10 - w.rank + w.width / 100 + (w.id % 97) / 1e5 : w.tram ? 1 : 0);
  const cells = new Map();
  for (const r of recs) {
    if (!r.way.highway || r.way.rank > 3) continue;
    for (let i = 1; i < r.n; i++) {
      const id = key(Math.floor(r.x[i] / CELL), Math.floor(r.z[i] / CELL));
      if (!cells.has(id)) cells.set(id, []);
      cells.get(id).push({ r, i });
    }
  }
  const out = new Map(); // point → what it follows
  // second round: roads of estimated height follow lesser ones that are bound themselves
  for (const round of [1, 2]) for (const r of recs) {
    for (let i = 0; i < r.n; i++) {
      const p = r.p[i];
      if (!p.free || out.has(p) || (round === 2 && !(r.deck[i] && r.body[i] < 0))) continue;
      let best = null;
      const [cx, cz] = [Math.floor(r.x[i] / CELL), Math.floor(r.z[i] / CELL)];
      for (let gx = cx - 1; gx <= cx + 1; gx++) {
        for (let gz = cz - 1; gz <= cz + 1; gz++) {
          for (const { r: q, i: k } of cells.get(key(gx, gz)) ?? []) {
            if (q === r) continue;
            // the survey counts more than the class of the road
            const known = (q.body[k] >= 0 ? 1 : 0) - (r.body[i] >= 0 ? 1 : 0);
            if (known < 0) continue;
            if (round === 1 ? !known && weight(q.way) <= weight(r.way) : !out.has(q.p[k]) || out.get(q.p[k]).q === r) continue;
            const [a, b] = [q.p[k - 1], q.p[k]];
            if (a === p || b === p) continue;
            const [dx, dz] = [q.x[k] - q.x[k - 1], q.z[k] - q.z[k - 1]];
            const t = ((r.x[i] - q.x[k - 1]) * dx + (r.z[i] - q.z[k - 1]) * dz) / (dx * dx + dz * dz || 1);
            if (t < -0.05 || t > 1.05) continue;
            const d = Math.hypot(q.x[k - 1] + dx * t - r.x[i], q.z[k - 1] + dz * t - r.z[i]) - half(q.way) - half(r.way);
            // sidewalks belong to the road beside them, even with a gap; the
            // survey often has a single flat step there
            const j = i || 1;
            const [ex, ez] = [r.x[j] - r.x[j - 1], r.z[j] - r.z[j - 1]];
            const along = Math.abs(ex * dx + ez * dz) > 0.9 * Math.hypot(ex, ez) * Math.hypot(dx, dz);
            const walk = r.way.highway && r.way.rank > 3 && r.way.highway !== 'steps' && r.deck[i] && along;
            // heights without a survey are only estimates and give way more
            const tol = r.deck[i] && (walk || r.body[i] < 0) ? 1.6 : 0.7;
            if (d > (walk ? 2 : 0.2) || Math.abs(a.y + (b.y - a.y) * t - p.y) > tol) continue;
            if (!best || d < best.d) best = { p, a, b, t, d, q };
          }
        }
      }
      if (best) out.set(p, best);
    }
  }
  return [...out.values()];
}

function touchesDeck(w) {
  const pts = densifyPath(projectRing(w.path), 6);
  return pts.some((p) => grid.has(key(Math.floor(p.x / CELL), Math.floor(p.y / CELL))) && decksAt(p.x, p.y, 3).length);
}

/** the profile at the point of the way nearest to x/z: { y, deck, own, dist } */
export function profileAt(way, x, z) {
  const p = way.profile;
  if (!p) return null;
  let best = Infinity;
  let out = null;
  for (let i = 1; i < p.x.length; i++) {
    const dx = p.x[i] - p.x[i - 1];
    const dz = p.z[i] - p.z[i - 1];
    const l2 = dx * dx + dz * dz;
    const t = l2 ? Math.max(0, Math.min(1, ((x - p.x[i - 1]) * dx + (z - p.z[i - 1]) * dz) / l2)) : 0;
    const d = (p.x[i - 1] + dx * t - x) ** 2 + (p.z[i - 1] + dz * t - z) ** 2;
    if (d >= best) continue;
    best = d;
    out = { i, t };
  }
  if (!out) return null;
  const { i, t } = out;
  const k = t < 0.5 ? i - 1 : i;
  return { y: p.y[i - 1] + (p.y[i] - p.y[i - 1]) * t, deck: !!p.deck[k], own: !!p.own[k], dist: Math.sqrt(best) };
}

/** height of the way's surface (without the road's thickness): deck or ground */
export function heightOn(way, x, z, groundY) {
  const p = profileAt(way, x, z);
  return p?.own ? p.y : groundY(x, z);
}

/**
 * The way cut into stretches on the ground and on decks: [{ deck, from, to }],
 * indices into its profile, both ends included. Neighbours share a point.
 */
export function profileRuns(p) {
  const runs = [];
  // a segment belongs to the deck when either end does
  const on = (i) => !!(p.deck[i] || p.deck[i + 1]);
  let from = 0;
  for (let i = 1; i < p.x.length; i++) {
    if (i < p.x.length - 1 && on(i) === on(i - 1)) continue;
    runs.push({ deck: on(i - 1), from, to: i });
    from = i;
  }
  return runs;
}

/** how far the drawn deck of body bi lies above the survey, taken from the ways on it */
export function deckOffsets(ways) {
  const perBody = bodies.map(() => []);
  for (const w of ways) {
    const p = w.profile;
    if (!p) continue;
    for (let i = 0; i < p.x.length; i++) {
      if (p.body[i] < 0) continue;
      const c = decksAt(p.x[i], p.z[i], 3).find((d) => d.bi === p.body[i]);
      if (c) perBody[p.body[i]].push(p.x[i], p.z[i], p.y[i] - c.y);
    }
  }
  return (bi, x, z) => {
    const l = perBody[bi];
    let sum = 0;
    let wt = 0;
    for (let i = 0; i < l.length; i += 3) {
      const d2 = (l[i] - x) ** 2 + (l[i + 1] - z) ** 2;
      const w = 1 / (d2 * d2 + 0.5);
      sum += w * l[i + 2];
      wt += w;
    }
    return wt ? sum / wt : 0;
  };
}
