// Trams on the real lines: timetable departures (headway by time of day),
// IDM driving with a curve speed profile, dwell at every stop, headway
// keeping on shared track, and priority over cars at junctions (turning
// cars wait while a tram passes; the tram waits if a car is already across).
import { samplePose } from './geom.js';

const SECTION = 10.2; // GT-N style: three articulated sections
const GAP = 0.6;
export const TRAM_LEN = SECTION * 3 + GAP * 2;
const A = 1.0; // m/s²
const B = 1.2;
const LOOK = 160;

/** departures per hour for a line at the given time (Würzburg-like) */
function frequency(line, minutes) {
  const h = (minutes / 60) % 24;
  const main = /^[1-5]$/.test(line);
  if (main) {
    if (h >= 5.5 && h < 20) return 6; // every 10 min
    if (h >= 20 && h < 24) return 4; // every 15 min
    if (h < 0.75) return 3;
    return 0;
  }
  // evening / weekend variants (5x)
  if (h >= 20 || h < 1) return 2;
  return 0;
}

export class TramSystem {
  constructor(tramNet, sim) {
    this.net = tramNet;
    this.sim = sim;
    this.trams = [];
    this.nextId = 1;
    this.rand = sim.rand;
    this.svState = tramNet.services.map(() => ({ next: 0 }));
    this.blocked = new Map(); // connector idx → tram id (turning paths closed for a passing tram)
    // several relations per line (directions, short-turn variants) share its frequency
    const perLine = new Map();
    for (const sv of tramNet.services) perLine.set(sv.line, (perLine.get(sv.line) ?? 0) + 1);
    this.share = tramNet.services.map((sv) => 1 / Math.max(1, perLine.get(sv.line) / 2));
    this.setClock(sim.minutes, true);
  }

  /** place trams along their lines as if the timetable had been running */
  setClock(minutes, initial = false) {
    for (const t of this.trams) this.release(t);
    this.trams = [];
    this.net.services.forEach((sv, i) => {
      const f = frequency(sv.line, minutes) * this.share[i];
      const st = this.svState[i];
      st.next = minutes * 60 + (f > 0 ? this.rand() * (3600 / f) : 600);
      if (f <= 0) return;
      const headwayM = (3600 / f) * 7.5; // ~27 km/h average incl. stops
      for (let s = sv.pl.len - TRAM_LEN - 10 - this.rand() * headwayM; s > TRAM_LEN + 5; s -= headwayM) {
        this.spawn(i, s, 6);
      }
    });
    void initial;
  }

  spawn(svIdx, s, v) {
    const sv = this.net.services[svIdx];
    for (const o of this.trams) {
      if (o.sv === svIdx && Math.abs(o.s - s) < TRAM_LEN + 20) return null;
    }
    const t = {
      id: this.nextId++,
      sv: svIdx,
      s,
      v,
      acc: 0,
      dwell: 0,
      nextStop: sv.stops.findIndex((st) => st.s + TRAM_LEN / 2 > s + 1),
      cross: sv.crossings.findIndex((c) => c.sOut > s),
      holding: [], // connectors this tram has closed
      fade: 0,
      born: this.sim.t,
      dist: 0,
      wait: 0,
    };
    if (t.nextStop < 0) t.nextStop = sv.stops.length;
    if (t.cross < 0) t.cross = sv.crossings.length;
    this.trams.push(t);
    return t;
  }

  release(t) {
    for (const ci of t.holding) if (this.blocked.get(ci) === t.id) this.blocked.delete(ci);
    t.holding = [];
  }

  segAt(sv, s) {
    for (const g of sv.segments) if (s >= g.sFrom && s < g.sTo) return g;
    return sv.segments[sv.segments.length - 1];
  }

  /** distance to the nearest tram ahead (any line) on the track we will use */
  leaderGap(t) {
    const sv = this.net.services[t.sv];
    let best = Infinity;
    let bestV = 0;
    for (const o of this.trams) {
      if (o === t) continue;
      const osv = this.net.services[o.sv];
      // o's rear position on the ways it occupies
      const oRear = o.s - TRAM_LEN;
      const og = this.segAt(osv, Math.max(0, oRear + 0.1));
      for (const g of sv.segments) {
        if (g.key !== og.key || g.sTo < t.s - 1 || g.sFrom > t.s + LOOK) continue;
        // common coordinate along the way
        const oWay = oRear - og.sFrom;
        const sAt = g.sFrom + oWay; // o's rear mapped onto our path
        const gap = sAt - t.s;
        if (gap > -1 && gap < best) {
          best = gap;
          bestV = o.v;
        }
      }
    }
    return { gap: best, v: bestV };
  }

  idm(t, v0, gap, dv) {
    const free = 1 - Math.pow(t.v / Math.max(0.1, v0), 4);
    if (gap === Infinity) return A * free;
    const sStar = 3 + Math.max(0, t.v * 1.4 + (t.v * dv) / (2 * Math.sqrt(A * B)));
    const g = Math.max(gap, 0.1);
    return A * (free - (sStar / g) ** 2);
  }

  stopAt(t, v0, dist) {
    const free = 1 - Math.pow(t.v / Math.max(0.1, v0), 4);
    const sStar = 0.4 + Math.max(0, t.v * 0.8 + (t.v * t.v) / (2 * Math.sqrt(A * B)));
    const g = Math.max(dist, 0.05);
    return A * (free - (sStar / g) ** 2);
  }

  step(dt) {
    const sim = this.sim;
    // timetable departures
    const now = sim.minutes * 60;
    this.net.services.forEach((sv, i) => {
      const st = this.svState[i];
      // clock wrapped past midnight
      if (st.next - now > 43200) st.next -= 86400;
      if (now >= st.next) {
        const f = frequency(sv.line, sim.minutes) * this.share[i];
        st.next = now + (f > 0 ? 3600 / f : 600);
        if (f > 0) {
          const t = this.spawn(i, TRAM_LEN + 0.5, sv.startsAtEdge ? 8 : 0);
          if (t && !sv.startsAtEdge) t.dwell = 20; // departs from the terminus after boarding
        }
      }
    });

    for (const t of this.trams) {
      const sv = this.net.services[t.sv];
      const seg = this.segAt(sv, t.s);
      let v0 = seg.speed;
      // curve profile ahead
      let acc;
      const k0 = Math.floor(t.s / 5);
      for (let k = k0; k < Math.min(sv.prof.length, k0 + 14); k++) {
        const vmax = Math.min(sv.prof[k], seg.speed);
        if (k === k0) v0 = Math.min(v0, vmax);
        const dist = k * 5 - t.s;
        if (t.v > vmax && dist > 0) {
          const need = (vmax * vmax - t.v * t.v) / (2 * dist);
          acc = Math.min(acc ?? Infinity, need);
        }
      }
      let a = this.idm(t, v0, Infinity, 0);
      if (acc !== undefined) a = Math.min(a, Math.max(acc, -B * 1.3));
      const L = this.leaderGap(t);
      if (L.gap < LOOK) a = Math.min(a, this.idm(t, v0, L.gap, t.v - L.v));

      // stops
      if (t.dwell > 0) {
        t.dwell -= dt;
        a = -B * 2;
        if (t.dwell <= 0) t.nextStop++;
      } else if (t.nextStop < sv.stops.length) {
        const target = sv.stops[t.nextStop].s + TRAM_LEN / 2;
        const dist = target - t.s;
        if (dist < 0.8 && t.v < 0.4) {
          t.dwell = 16 + this.rand() * 14;
          t.v = 0;
        } else if (dist < LOOK) {
          a = Math.min(a, this.stopAt(t, v0, dist));
        }
      }

      // junction crossings: close conflicting turns, or wait for them to clear
      while (t.cross < sv.crossings.length && sv.crossings[t.cross].sOut < t.s - TRAM_LEN) {
        this.release(t);
        t.cross++;
      }
      if (t.cross < sv.crossings.length) {
        const cr = sv.crossings[t.cross];
        const dist = cr.sIn - t.s;
        if (dist < 45) {
          let clear = true;
          for (const ci of cr.conns) {
            const holder = this.blocked.get(ci);
            if ((holder && holder !== t.id) || sim.connVeh[ci].length) clear = false;
          }
          if (t.holding.length || clear) {
            for (const ci of cr.conns) {
              if (!this.blocked.has(ci)) {
                this.blocked.set(ci, t.id);
                t.holding.push(ci);
              }
            }
          } else if (dist > 0.5) {
            a = Math.min(a, this.stopAt(t, v0, dist - 0.5));
          }
        }
      }
      t.acc = Math.max(-3, a);
    }

    // integrate + retire
    let w = 0;
    for (const t of this.trams) {
      const sv = this.net.services[t.sv];
      const v1 = Math.max(0, t.v + t.acc * dt);
      const ds = 0.5 * (t.v + v1) * dt;
      t.v = v1;
      t.s += ds;
      t.dist += ds;
      t.wait = t.v < 0.2 && t.dwell <= 0 ? t.wait + dt : 0;
      if (t.fade < 1) t.fade = Math.min(1, t.fade + dt / 1.5);
      const left = sv.pl.len - t.s;
      if (left < 30 && !sv.endsAtEdge) t.fade = Math.min(t.fade, Math.max(0, left / 30));
      if (t.s >= sv.pl.len - 0.5 || t.wait > 240) {
        this.release(t);
        continue;
      }
      this.trams[w++] = t;
    }
    this.trams.length = w;
  }

  /** stride 21 per tram: 3 sections × (x, y, z, yaw, pitch, -), line idx, flags, fade */
  write() {
    const n = this.trams.length;
    const buf = new Float32Array(Math.max(1, n) * 21);
    const ids = new Int32Array(Math.max(1, n));
    const a = {};
    const b = {};
    for (let i = 0; i < n; i++) {
      const t = this.trams[i];
      const sv = this.net.services[t.sv];
      for (let k = 0; k < 3; k++) {
        const front = t.s - k * (SECTION + GAP);
        const back = front - SECTION;
        samplePose(sv.pl, Math.max(0, Math.min(sv.pl.len, front)), 0, a);
        samplePose(sv.pl, Math.max(0, Math.min(sv.pl.len, back)), 0, b);
        const o = i * 21 + k * 6;
        buf[o] = (a.x + b.x) / 2;
        buf[o + 1] = (a.y + b.y) / 2;
        buf[o + 2] = (a.z + b.z) / 2;
        buf[o + 3] = Math.atan2(a.x - b.x, a.z - b.z);
        buf[o + 4] = Math.atan2(a.y - b.y, Math.hypot(a.x - b.x, a.z - b.z) || 1);
      }
      buf[i * 21 + 18] = t.sv;
      buf[i * 21 + 19] = (t.dwell > 0 ? 1 : 0) | (t.acc < -0.4 || t.v < 0.05 ? 2 : 0);
      buf[i * 21 + 20] = t.fade;
      ids[i] = t.id;
    }
    return { buf, ids, count: n };
  }

  inspect(id) {
    const t = this.trams.find((x) => x.id === id);
    if (!t) return null;
    const sv = this.net.services[t.sv];
    const next = sv.stops[Math.min(t.nextStop, sv.stops.length - 1)];
    let status = 'fährt';
    if (t.dwell > 0) status = `hält · ${next?.name ?? ''}`;
    else if (t.v < 0.3) status = t.holding.length ? 'wartet' : 'wartet auf freie Kreuzung';
    const pts = [];
    const p = {};
    for (let s = t.s; s < sv.pl.len; s += 6) {
      samplePose(sv.pl, s, 0, p);
      pts.push(p.x, p.y + 0.3, p.z);
    }
    return {
      kind: 'tram',
      id,
      title: `Linie ${sv.line} → ${sv.to}`,
      status,
      rows: [
        ['Tempo', `${Math.round(t.v * 3.6)} km/h`],
        ['Nächster Halt', t.nextStop < sv.stops.length ? next.name : 'Endstation'],
        ['Halte', `${sv.stops.length} im Stadtgebiet`],
        ['Unterwegs', `${Math.round((this.sim.t - t.born) / 60)} min`],
        ['Strecke', `${(t.dist / 1000).toFixed(2)} km`],
      ],
      route: pts,
    };
  }
}
