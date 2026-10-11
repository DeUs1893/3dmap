// Pedestrians: trips between real places (shops, cafés, bars, university,
// tram stops, homes, parks) weighted by time of day, walking on sidewalks
// and footways, crossing roads at junction mouths (lights or gaps), zebras
// (cars yield) and pedestrian lights. On the Alte Mainbrücke people linger
// with a glass of wine in the evening ("Brückenschoppen").
import { samplePose } from './geom.js';

const PED_PROFILE = [0.07, 0.04, 0.02, 0.01, 0.01, 0.03, 0.12, 0.35, 0.55, 0.7, 0.85, 0.95, 1, 0.95, 0.9, 0.92, 1, 1, 0.92, 0.78, 0.62, 0.46, 0.3, 0.15];

function profileAt(arr, minutes) {
  const h = ((minutes / 60) % 24 + 24) % 24;
  const i = Math.floor(h);
  const f = h - i;
  return arr[i] * (1 - f) + arr[(i + 1) % 24] * f;
}

class MinHeap {
  constructor() {
    this.k = [];
    this.v = [];
  }
  push(key, val) {
    const k = this.k;
    const v = this.v;
    let i = k.length;
    k.push(key);
    v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p];
      v[i] = v[p];
      i = p;
    }
    k[i] = key;
    v[i] = val;
  }
  pop() {
    const k = this.k;
    const v = this.v;
    const top = v[0];
    const lk = k.pop();
    const lv = v.pop();
    if (k.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= k.length) break;
        if (c + 1 < k.length && k[c + 1] < k[c]) c++;
        if (k[c] >= lk) break;
        k[i] = k[c];
        v[i] = v[c];
        i = c;
      }
      k[i] = lk;
      v[i] = lv;
    }
    return top;
  }
  get size() {
    return this.k.length;
  }
}

const segHit = (ax, az, bx, bz, cx, cz, dx, dz) => {
  const rx = bx - ax, rz = bz - az, sx = dx - cx, sz = dz - cz;
  const den = rx * sz - rz * sx;
  if (Math.abs(den) < 1e-9) return false;
  const qx = cx - ax, qz = cz - az;
  const t = (qx * sz - qz * sx) / den;
  const u = (qx * rz - qz * rx) / den;
  return t > 0.02 && t < 0.98 && u >= 0 && u <= 1;
};

export class PedSystem {
  constructor(pedNet, sim, peak = 1400) {
    this.net = pedNet;
    this.sim = sim;
    this.peak = peak;
    this.rand = sim.rand;
    this.peds = [];
    this.nextId = 1;
    this.tables = new Map(); // dest idx → Int8Array(nodes): local edge idx toward dest
    this.carLinksAt = new Map(); // car node → [{ link, segs }]
    this.tmp = {};
    this.tmp2 = {};
    this.setClock(sim.minutes);
  }

  // -------------------------------------------------------------------------
  // routing (lazy Dijkstra per destination)
  // -------------------------------------------------------------------------
  table(di) {
    let t = this.tables.get(di);
    if (t) return t;
    const { nodes, edges } = this.net;
    t = new Int8Array(nodes.length).fill(-1);
    const dist = new Float32Array(nodes.length).fill(Infinity);
    const target = this.net.dests[di].node;
    dist[target] = 0;
    t[target] = -2;
    const heap = new MinHeap();
    heap.push(0, target);
    while (heap.size) {
      const n = heap.pop();
      const base = dist[n];
      for (const ei of nodes[n].edges) {
        const e = edges[ei];
        const m = e.a === n ? e.b : e.a;
        const c = base + e.cost;
        if (c < dist[m]) {
          dist[m] = c;
          t[m] = nodes[m].edges.indexOf(ei);
          heap.push(c, m);
        }
      }
    }
    this.tables.set(di, t);
    return t;
  }

  // -------------------------------------------------------------------------
  // demand
  // -------------------------------------------------------------------------
  target() {
    return Math.round(this.peak * profileAt(PED_PROFILE, this.sim.minutes));
  }

  pickDest(fromX, fromZ, exclude = -1) {
    const h = this.sim.minutes;
    const A = this.net.activity;
    const ds = this.net.dests;
    let total = 0;
    const w = new Float32Array(ds.length);
    for (let i = 0; i < ds.length; i++) {
      if (i === exclude) continue;
      const d = ds[i];
      const act = profileAt(A[d.kind] ?? A.shop, h);
      if (act <= 0) continue;
      const dist = Math.hypot(d.x - fromX, d.z - fromZ);
      w[i] = d.weight * act * Math.exp(-dist / 700);
      total += w[i];
    }
    if (total <= 0) return -1;
    let r = this.rand() * total;
    for (let i = 0; i < ds.length; i++) {
      r -= w[i];
      if (r <= 0) return i;
    }
    return ds.length - 1;
  }

  /** place a pedestrian at a point on an edge, heading toward dest */
  spawnAt(edge, s, dest, fade = 0) {
    const e = this.net.edges[edge];
    const tbl = this.table(dest);
    // walk toward whichever end leads to the destination
    const ka = tbl[e.a];
    const kb = tbl[e.b];
    let dir = this.rand() < 0.5 ? 1 : -1;
    if (ka === -1 && kb !== -1) dir = 1;
    else if (kb === -1 && ka !== -1) dir = -1;
    else if (ka !== -1 && kb !== -1) {
      // pick the end that doesn't immediately route back over this edge
      const nextFromB = kb >= 0 ? this.net.nodes[e.b].edges[kb] : -1;
      dir = nextFromB === edge ? -1 : 1;
    }
    const v = 1.05 + this.rand() * 0.45 - (this.rand() < 0.12 ? 0.35 : 0);
    const p = {
      id: this.nextId++,
      e: edge,
      dir,
      s,
      off: this.sideOffset(e, null),
      v,
      dest,
      mode: 'walk',
      fade,
      fadeDir: 1,
      phase: this.rand() * 10,
      look: 0,
      color: this.rand(),
      tall: 0.9 + this.rand() * 0.2,
      born: this.sim.t,
      dist: 0,
      wait: 0,
      final: null,
      linger: 0,
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
    };
    this.pose(p);
    this.peds.push(p);
    return p;
  }

  sideOffset(e, prefer) {
    if (e.car) {
      if (prefer !== null && prefer !== undefined) return prefer;
      const sgn = e.sideSign || (this.rand() < 0.5 ? -1 : 1);
      return sgn * (e.side + this.rand() * 0.8);
    }
    return (this.rand() * 2 - 1) * e.side;
  }

  spawnOne() {
    const ds = this.net.dests;
    // origin: weighted like destinations (people leave the places they were at)
    const oi = this.pickDest(0, 0);
    if (oi < 0) return false;
    const o = ds[oi];
    const pt = o.points[Math.floor(this.rand() * o.points.length)];
    const di = this.pickDest(o.x, o.z, oi);
    if (di < 0) return false;
    if (this.table(di)[this.net.edges[pt.edge].a] === -1 && this.table(di)[this.net.edges[pt.edge].b] === -1) return false;
    this.spawnAt(pt.edge, pt.s, di, 0);
    return true;
  }

  setClock(minutes) {
    for (const p of this.peds) this.releaseCrossing(p);
    this.peds = [];
    const target = Math.round(this.peak * profileAt(PED_PROFILE, minutes));
    const edges = this.net.edges;
    let tries = 0;
    while (this.peds.length < target && tries++ < target * 6) {
      // anywhere on the network, weighted toward pedestrian streets
      const ei = Math.floor(this.rand() * edges.length);
      const e = edges[ei];
      if (e.car && this.rand() < 0.45) continue;
      const s = this.rand() * e.pl.len;
      const p0 = samplePose(e.pl, s, 0, this.tmp);
      const di = this.pickDest(p0.x, p0.z);
      if (di < 0) break;
      const t = this.table(di);
      if (t[e.a] === -1 && t[e.b] === -1) continue;
      const p = this.spawnAt(ei, s, di, 1);
      p.phase = this.rand() * 20;
    }
  }

  // -------------------------------------------------------------------------
  // road crossing logic
  // -------------------------------------------------------------------------
  linksNear(cn) {
    let list = this.carLinksAt.get(cn);
    if (list) return list;
    const rn = this.sim.net;
    const node = rn.nodes[cn];
    list = [];
    rn.links.forEach((L, li) => {
      if (L.a !== cn && L.b !== cn) return;
      const di = L.dl[0] >= 0 ? L.dl[0] : L.dl[1];
      if (di < 0) return;
      const pl = rn.dirlinks[di].pl;
      const segs = [];
      for (let i = 0; i < pl.x.length - 1; i++) {
        const near = Math.hypot(pl.x[i] - node.x, pl.z[i] - node.z) < 30 || Math.hypot(pl.x[i + 1] - node.x, pl.z[i + 1] - node.z) < 30;
        if (near) segs.push(pl.x[i], pl.z[i], pl.x[i + 1], pl.z[i + 1]);
      }
      if (segs.length) list.push({ link: li, segs });
    });
    this.carLinksAt.set(cn, list);
    return list;
  }

  crossedLink(cn, ax, az, bx, bz) {
    for (const { link, segs } of this.linksNear(cn)) {
      for (let i = 0; i < segs.length; i += 4) {
        if (segHit(ax, az, bx, bz, segs[i], segs[i + 1], segs[i + 2], segs[i + 3])) return link;
      }
    }
    return -1;
  }

  /** may we cross car link `li` at junction `cn` now? */
  safeAtJunction(cn, li) {
    const sim = this.sim;
    const rn = sim.net;
    const L = rn.links[li];
    let controlled = false;
    for (const di of L.dl) {
      if (di < 0) continue;
      const d = rn.dirlinks[di];
      if (d.to === cn && d.ctrl >= 0) {
        controlled = true;
        if (sim.lightFor(d.ctrl, d.phase) !== 2) {
          sim.callPed(d.ctrl); // request button
          return false;
        }
      }
    }
    if (controlled) return true;
    for (const di of L.dl) {
      if (di < 0) continue;
      const d = rn.dirlinks[di];
      for (const lane of sim.laneVeh[di]) {
        for (const v of lane) {
          if (d.to === cn) {
            const dist = d.sEnd - v.s;
            if (dist < 4 || (dist < 26 && v.v > 1)) return false;
          } else if (d.from === cn && v.s - v.len < d.sStart + 6) return false;
        }
      }
    }
    // cars inside the junction turning into / out of this street
    for (const ci of this.connsAt(cn)) {
      if (!sim.connVeh[ci].length) continue;
      const m = rn.movements[rn.connectors[ci].mv];
      if (rn.dirlinks[m.in].link === li || rn.dirlinks[m.out].link === li) return false;
    }
    return true;
  }

  connsAt(cn) {
    if (!this.nodeConns) {
      this.nodeConns = new Map();
      const rn = this.sim.net;
      rn.connectors.forEach((c, ci) => {
        const node = rn.movements[c.mv].node;
        if (!this.nodeConns.has(node)) this.nodeConns.set(node, []);
        this.nodeConns.get(node).push(ci);
      });
    }
    return this.nodeConns.get(cn) ?? [];
  }

  safeAtCrossing(cross, osm) {
    const sim = this.sim;
    if (cross.ctrl >= 0) {
      if (sim.lightFor(cross.ctrl, 0) === 2) return true;
      sim.callPed(cross.ctrl);
      return false;
    }
    // a car has been waiting a while: let it through before stepping out
    if ((sim.crossWait.get(osm) ?? 0) > 10) return false;
    for (const { dl, s } of cross.dls) {
      for (const lane of sim.laneVeh[dl]) {
        for (const v of lane) {
          const dist = s - v.s;
          if (dist < -1 || dist > 60) continue;
          const stop = (v.v * v.v) / (2 * 3.5) + 4;
          if (dist < stop) return false;
        }
      }
    }
    return true;
  }

  claimJunction(p, cn, li) {
    const m = this.sim.pedBlock;
    if (!m.has(cn)) m.set(cn, new Map());
    const inner = m.get(cn);
    inner.set(li, (inner.get(li) ?? 0) + 1);
    p.claim = { kind: 'j', cn, li };
  }

  claimCrossing(p, osm) {
    const m = this.sim.crossBusy;
    m.set(osm, (m.get(osm) ?? 0) + 1);
    p.claim = { kind: 'c', osm };
  }

  releaseCrossing(p) {
    const c = p.claim;
    if (!c) return;
    if (c.kind === 'j') {
      const inner = this.sim.pedBlock.get(c.cn);
      if (inner) {
        const n = (inner.get(c.li) ?? 1) - 1;
        if (n <= 0) inner.delete(c.li);
        else inner.set(c.li, n);
        if (!inner.size) this.sim.pedBlock.delete(c.cn);
      }
    } else {
      const n = (this.sim.crossBusy.get(c.osm) ?? 1) - 1;
      if (n <= 0) this.sim.crossBusy.delete(c.osm);
      else this.sim.crossBusy.set(c.osm, n);
    }
    p.claim = null;
  }

  // -------------------------------------------------------------------------
  // movement
  // -------------------------------------------------------------------------
  endNode(p) {
    const e = this.net.edges[p.e];
    return p.dir > 0 ? e.b : e.a;
  }

  /** at the end of an edge: choose the next one (or arrive) */
  arrive(p) {
    const net = this.net;
    const n = this.endNode(p);
    const dest = net.dests[p.dest];
    if (n === dest.node) {
      // final approach to one of the places around this node
      const near = dest.points.filter((pt) => {
        const e = net.edges[pt.edge];
        return e.a === n || e.b === n;
      });
      if (near.length && !p.final) {
        const pt = near[Math.floor(this.rand() * near.length)];
        const e = net.edges[pt.edge];
        p.final = pt;
        this.beginEdge(p, pt.edge, e.a === n ? 1 : -1, n);
        return;
      }
      this.reachDest(p);
      return;
    }
    let k = this.table(p.dest)[n];
    let next;
    if (k < 0) {
      // lost: wander on and pick a new destination
      const opts = net.nodes[n].edges.filter((ei) => ei !== p.e);
      next = opts.length ? opts[Math.floor(this.rand() * opts.length)] : p.e;
      const di = this.pickDest(net.nodes[n].x, net.nodes[n].z);
      if (di >= 0) p.dest = di;
    } else {
      next = net.nodes[n].edges[k];
    }
    const e2 = net.edges[next];
    this.beginEdge(p, next, e2.a === n ? 1 : -1, n);
  }

  /** move onto edge `ei` from node n — with a straight transition (and maybe a road crossing) */
  beginEdge(p, ei, dir, n) {
    const net = this.net;
    const e = net.edges[p.e];
    const e2 = net.edges[ei];
    const a = samplePose(e.pl, p.dir > 0 ? e.pl.len : 0, p.off, this.tmp);
    const ax = a.x, az = a.z, ay = a.y;
    const s2 = dir > 0 ? 0 : e2.pl.len;
    // sidewalk side on the next street: the nearer one (no needless crossing)
    let off2;
    if (e2.car) {
      const side = e2.side + 0.4;
      const pA = samplePose(e2.pl, s2, side, this.tmp2);
      const dA = Math.hypot(pA.x - ax, pA.z - az);
      const pB = samplePose(e2.pl, s2, -side, this.tmp2);
      const dB = Math.hypot(pB.x - ax, pB.z - az);
      off2 = e2.sideSign ? e2.sideSign * side : dA <= dB ? side : -side;
    } else {
      off2 = Math.max(-e2.side, Math.min(e2.side, p.off));
    }
    const b = samplePose(e2.pl, s2, off2, this.tmp2);
    p.e = ei;
    p.dir = dir;
    p.s = s2;
    p.off = off2;
    const gap = Math.hypot(b.x - ax, b.z - az);
    if (gap > 0.6) {
      p.trans = { ax, ay, az, bx: b.x, by: b.y, bz: b.z, t: 0, len: gap };
      // crossing a carriageway at a junction?
      const cn = net.nodes[n].car;
      if (cn >= 0) {
        const li = this.crossedLink(cn, ax, az, b.x, b.z);
        if (li >= 0) {
          p.trans.cross = { cn, li };
          p.mode = 'wait';
          p.wait = 0;
          return;
        }
      }
      p.mode = 'trans';
    } else {
      p.trans = null;
      p.mode = 'walk';
    }
  }

  reachDest(p) {
    const d = this.net.dests[p.dest];
    if (d.kind === 'bridge' || d.kind === 'park') {
      p.mode = 'linger';
      p.linger = 120 + this.rand() * (d.kind === 'bridge' ? 900 : 400);
      return;
    }
    p.fadeDir = -1; // goes inside
  }

  step(dt) {
    const net = this.net;
    for (const p of this.peds) {
      if (p.fadeDir > 0 && p.fade < 1) p.fade = Math.min(1, p.fade + dt / 1.2);
      if (p.fadeDir < 0) {
        p.fade -= dt / 1.2;
        continue;
      }
      if (p.mode === 'linger') {
        p.linger -= dt;
        p.look += dt;
        if (p.linger <= 0) {
          const di = this.pickDest(p.x, p.z, p.dest);
          if (di < 0) p.fadeDir = -1;
          else {
            p.dest = di;
            p.final = null;
            p.mode = 'walk';
          }
        }
        continue;
      }
      if (p.mode === 'wait') {
        p.wait += dt;
        const c = p.trans.cross;
        if (this.safeAtJunction(c.cn, c.li) || p.wait > 45) {
          this.claimJunction(p, c.cn, c.li);
          p.mode = 'trans';
        }
        continue;
      }
      const step = p.v * dt;
      p.dist += step;
      p.phase += step;
      if (p.mode === 'trans') {
        const t = p.trans;
        t.t += step / Math.max(0.1, t.len);
        if (t.t >= 1) {
          p.trans = null;
          p.mode = 'walk';
          this.releaseCrossing(p);
        }
        this.pose(p);
        continue;
      }
      // walking along an edge
      const e = net.edges[p.e];
      // zebra / pedestrian light ahead on a footway that crosses a road
      const n = this.endNode(p);
      const node = net.nodes[n];
      if (!e.car && node.cross && !p.claim) {
        const toNode = p.dir > 0 ? e.pl.len - p.s : p.s;
        if (toNode < node.cross.half + 1.2 && toNode > node.cross.half - 1) {
          if (!this.safeAtCrossing(node.cross, node.osm)) {
            p.wait += dt;
            if (p.wait < 50) {
              this.pose(p);
              continue;
            }
          }
          this.claimCrossing(p, node.osm);
          p.crossLeft = node.cross.half * 2 + 2;
        }
      }
      if (p.claim && p.claim.kind === 'c') {
        p.crossLeft -= step;
        if (p.crossLeft <= 0) this.releaseCrossing(p);
      }
      p.wait = 0;
      // final approach: stop at the place and go in
      if (p.final && p.final.edge === p.e) {
        const left = p.dir > 0 ? p.final.s - p.s : p.s - p.final.s;
        if (left <= step) {
          this.reachDest(p);
          continue;
        }
      }
      p.s += step * p.dir;
      if (p.s >= e.pl.len || p.s <= 0) {
        p.s = Math.max(0, Math.min(e.pl.len, p.s));
        this.arrive(p);
      }
      this.pose(p);
    }
    // retire + respawn toward the target count
    let w = 0;
    for (const p of this.peds) {
      if (p.fadeDir < 0 && p.fade <= 0) {
        this.releaseCrossing(p);
        continue;
      }
      this.peds[w++] = p;
    }
    this.peds.length = w;
    const target = this.target();
    this.budget = Math.min(10, (this.budget ?? 0) + dt * Math.max(0.5, target / 240));
    let guard = 0;
    while (this.peds.length < target && this.budget >= 1 && guard++ < 10) {
      if (this.spawnOne()) this.budget -= 1;
    }
  }

  pose(p) {
    if (p.trans && (p.mode === 'trans' || p.mode === 'wait')) {
      const t = p.trans;
      const k = p.mode === 'wait' ? 0 : Math.min(1, t.t);
      p.x = t.ax + (t.bx - t.ax) * k;
      p.y = t.ay + (t.by - t.ay) * k;
      p.z = t.az + (t.bz - t.az) * k;
      p.yaw = Math.atan2(t.bx - t.ax, t.bz - t.az);
      return;
    }
    const e = this.net.edges[p.e];
    const q = samplePose(e.pl, p.s, p.off, this.tmp);
    p.x = q.x;
    p.y = q.y;
    p.z = q.z;
    p.yaw = Math.atan2(q.hx * p.dir, q.hz * p.dir);
  }

  /** stride 8: x, y, z, yaw, walk phase, moving, color seed + height, fade */
  write() {
    const n = this.peds.length;
    const buf = new Float32Array(Math.max(1, n) * 8);
    const ids = new Int32Array(Math.max(1, n));
    for (let i = 0; i < n; i++) {
      const p = this.peds[i];
      const o = i * 8;
      buf[o] = p.x;
      buf[o + 1] = p.y;
      buf[o + 2] = p.z;
      // lingering people turn now and then (looking around / at the river)
      buf[o + 3] = p.mode === 'linger' ? p.yaw + Math.sin(p.look * 0.05 + p.color * 9) * 1.4 : p.yaw;
      buf[o + 4] = p.phase;
      buf[o + 5] = p.mode === 'walk' || p.mode === 'trans' ? p.v : 0;
      buf[o + 6] = p.color; // clothing / height seed
      buf[o + 7] = p.fadeDir < 0 ? Math.max(0, p.fade) : p.fade;
      ids[i] = p.id;
    }
    return { buf, ids, count: n };
  }

  inspect(id) {
    const p = this.peds.find((x) => x.id === id);
    if (!p) return null;
    const d = this.net.dests[p.dest];
    const KIND = {
      shop: 'zum Einkaufen', cafe: 'ins Café', food: 'zum Essen', bar: 'in eine Bar', culture: 'zur Besichtigung',
      edu: 'zur Uni / Schule', stop: 'zur Haltestelle', home: 'nach Hause', bridge: 'auf die Alte Mainbrücke', park: 'in den Park',
    };
    let status = 'geht';
    if (p.mode === 'wait') status = 'wartet an der Straße';
    else if (p.mode === 'trans' && p.claim) status = 'überquert die Straße';
    else if (p.mode === 'linger') status = d.kind === 'bridge' ? 'genießt einen Schoppen auf der Brücke' : 'verweilt';
    else if (p.wait > 0) status = 'wartet am Überweg';
    const e = this.net.edges[p.e];
    return {
      kind: 'ped',
      id,
      title: 'Passant:in',
      status,
      rows: [
        ['Ziel', `${KIND[d.kind] ?? ''}${d.name ? ` · ${d.name}` : ''}`],
        ['Weg', e.name ?? (e.car ? 'Gehweg' : 'Fußweg')],
        ['Tempo', `${(p.v * 3.6).toFixed(1)} km/h`],
        ['Unterwegs', `${Math.round((this.sim.t - p.born) / 60)} min`],
        ['Strecke', `${Math.round(p.dist)} m`],
      ],
      route: null,
    };
  }
}
