// Traffic simulation core (runs in a worker, testable in Node).
//
// Microscopic model: every vehicle follows the Intelligent Driver Model
// (Treiber et al.) against its leader and against virtual obstacles (red
// lights, yield lines, full exits, its parking spot). Lane changes are
// mandatory (route needs another lane) or discretionary (MOBIL-style gain
// with a keep-right bias). Junctions are resolved with precomputed conflict
// points between turning paths: a vehicle enters only if the light allows,
// the exit has room, no conflicting path is occupied and nobody with
// right of way is about to arrive. Demand follows a weekday profile.
import { samplePose, rng } from './geom.js';
import { Router } from './routing.js';
import { TramSystem } from './trams.js';
import { PedSystem } from './peds.js';
import { BusSystem } from './buses.js';

// vehicle classes: length, width, accel, comfortable decel, share
export const VEHICLE_TYPES = [
  { name: 'Pkw', len: 4.5, width: 1.8, a: 1.9, b: 2.6, share: 0.84 },
  { name: 'Transporter', len: 5.4, width: 2.0, a: 1.4, b: 2.4, share: 0.12 },
  { name: 'Lkw', len: 9.0, width: 2.45, a: 0.9, b: 2.0, share: 0.04 },
  { name: 'Bus', len: 12.0, width: 2.55, a: 1.0, b: 2.2, share: 0 }, // scheduled only (buses.js)
];
export const BUS_TYPE = 3;

// weekday traffic volume by hour (share of peak)
const PROFILE = [0.1, 0.06, 0.04, 0.04, 0.07, 0.18, 0.45, 0.88, 1.0, 0.78, 0.66, 0.68, 0.74, 0.72, 0.73, 0.82, 0.95, 1.0, 0.86, 0.62, 0.46, 0.35, 0.26, 0.17];

export function demandAt(minutes) {
  const h = ((minutes / 60) % 24 + 24) % 24;
  const i = Math.floor(h);
  const f = h - i;
  return PROFILE[i] * (1 - f) + PROFILE[(i + 1) % 24] * f;
}

const B_MAX = 8; // emergency decel cap
const LOOKAHEAD = 140;

export class Simulation {
  constructor(net, opts = {}) {
    this.net = net;
    this.rand = rng(opts.seed ?? 20261004);
    this.peakVehicles = opts.peakVehicles ?? 800;
    this.minutes = opts.minutes ?? 8 * 60;
    this.t = 0;
    this.nextId = 1;
    this.vehicles = [];
    this.stats = { spawned: 0, arrived: 0, stuck: 0, waiting: 0, avgSpeed: 0 };
    this.tmp = {};
    this.tmp2 = {};

    const D = net.dirlinks.length;
    this.laneVeh = net.dirlinks.map((d) => Array.from({ length: d.lanes }, () => []));
    this.connVeh = net.connectors.map(() => []);
    // short-lived reservations: a vehicle cleared to enter claims its turning
    // path, so two cars deciding in the same step can't both take conflicts
    this.connRes = new Int32Array(net.connectors.length);
    this.connResT = new Float32Array(net.connectors.length);
    this.sigState = new Uint8Array(net.signals.length); // 0 green, 1 yellow, 2 red (per phase below)
    this.sigPhase = new Int16Array(net.signals.length);
    this.sigPhaseT = new Float32Array(net.signals.length); // time in the current state
    this.sigGap = new Float32Array(net.signals.length); // time since the green phase last detected traffic
    this.sigNext = new Int16Array(net.signals.length);
    this.sigPedCall = new Float32Array(net.signals.length).fill(-1e9); // last pedestrian request
    // editable timing (tool mode): max green per phase, fixed-time switch
    this.sigMax = net.signals.map((s) => s.phases.map((p) => (p.dls.length ? Math.round(p.green * 1.6) : 12)));
    this.sigFixed = new Uint8Array(net.signals.length);
    // detectors per signal and phase: the stop lines its approaches end at.
    // Short approaches reach back onto the links feeding them — traffic held
    // upstream (nobody stops inside a junction box) must still call green.
    this.sigDet = net.signals.map((s) => s.phases.map(() => []));
    const feeders = Array.from({ length: D }, () => []);
    net.movements.forEach((m) => feeders[m.out].push(m.in));
    const addDet = (si, p, dl, s, off, depth) => {
      this.sigDet[si][p].push({ dl, s, off });
      const reach = off + (s - net.dirlinks[dl].sStart);
      if (depth < 2 && reach < 70) for (const u of feeders[dl]) addDet(si, p, u, net.dirlinks[u].sEnd, reach + 8, depth + 1);
    };
    net.dirlinks.forEach((d, di) => {
      if (d.ctrl >= 0 && d.phase >= 0) addDet(d.ctrl, d.phase, di, d.sEnd, 0, 0);
      for (const st of d.stops) if (st.ctrl >= 0) addDet(st.ctrl, st.phase, di, st.s, 0, 0);
    });
    for (let i = 0; i < net.signals.length; i++) {
      // start somewhere in the first green so the junctions don't switch in sync
      this.sigPhaseT[i] = (net.signals[i].offset % 7) | 0;
    }
    this.crossWait = new Map(); // zebra osm id → longest car wait in front of it (this step)
    // key figures (rolling window): finished trips and stuck removals
    this.tripLog = [];
    this.stuckLog = [];
    this.kpiStart = 0;
    // "Verkehrslage": per dirlink smoothed mean speed / free-flow speed (1 = free)
    this.cong = new Float32Array(D).fill(1);
    this.congT = 0;
    this.pedBlock = new Map(); // node idx → count of pedestrians crossing at a junction
    this.crossBusy = new Map(); // osm crossing node id → pedestrians on it

    // destinations: gate exits + zones
    this.dests = [];
    for (const g of net.gates) {
      if (g.exit >= 0 && g.rank <= 3) this.dests.push({ kind: 'gate', gate: g, dls: [g.exit], weight: g.weight, name: g.name });
    }
    for (const z of net.zones) this.dests.push({ kind: 'zone', zone: z, dls: z.dls, weight: z.weight, name: z.name });
    this.destOfDl = Array.from({ length: D }, () => []);
    this.dests.forEach((d, i) => d.dls.forEach((dl) => this.destOfDl[dl].push(i)));
    this.closed = new Uint8Array(D); // road closures (tool mode)
    // the player's car (drive mode): track key → { sR, sF, v } — lanes are
    // keyed dl * 16 + lane, turning paths -1 - connector
    this.pObst = new Map();
    this.pGrid = null;
    this.router = new Router(net, this.dests, this.rand, this.closed);
    this.routes = this.router.tables; // [variant][dest] → next movement per dirlink
    this.routeAcc = 0;
    this.routeIdx = 0;
    this.liveRouting = opts.liveRouting !== false;

    this.entryGates = net.gates.filter((g) => g.entry >= 0 && g.rank <= 3);
    this.gateDest = new Map();
    this.dests.forEach((d, i) => d.kind === 'gate' && this.gateDest.set(d.gate, i));
    this.zoneDests = this.dests.map((d, i) => (d.kind === 'zone' ? i : -1)).filter((i) => i >= 0);
    this.gateDests = this.dests.map((d, i) => (d.kind === 'gate' ? i : -1)).filter((i) => i >= 0);

    this.trams = opts.tramNet ? new TramSystem(opts.tramNet, this) : null;
    this.peds = opts.pedNet ? new PedSystem(opts.pedNet, this, opts.peakPeds ?? 1400) : null;

    this.updateSignals(0);
    if (opts.warm !== false) this.warmStart();
    this.buses = opts.busNet ? new BusSystem(opts.busNet, this) : null;
    this.buses?.reset(opts.warm !== false);
  }

  // -------------------------------------------------------------------------
  // signals
  // -------------------------------------------------------------------------
  /**
   * Traffic-actuated control (verkehrsabhängige Steuerung): a green phase
   * runs at least its minimum, is extended while vehicles arrive at or queue
   * on its stop lines and ends after a 3 s gap or at its maximum, but only
   * when another phase (or a pedestrian request) is waiting; otherwise it
   * rests in green. Phases without demand are skipped.
   */
  updateSignals(dt = 0) {
    const sigs = this.net.signals;
    for (let i = 0; i < sigs.length; i++) {
      const s = sigs[i];
      const p = this.sigPhase[i];
      this.sigPhaseT[i] += dt;
      const T = this.sigPhaseT[i];
      const st = this.sigState[i];
      if (st === 0) {
        const ph = s.phases[p];
        const carPhase = ph.dls.length > 0;
        if (carPhase && this.phaseDemand(i, p, 30)) this.sigGap[i] = 0;
        else this.sigGap[i] += dt;
        const minG = carPhase ? (s.kind === 'crossing' ? 16 : 7) : 10;
        const maxG = this.sigMax[i][p];
        if (this.sigFixed[i]) {
          // fixed time: every phase runs its full green, in order
          if (T >= maxG) {
            this.sigState[i] = 1;
            this.sigPhaseT[i] = 0;
            this.sigNext[i] = (p + 1) % s.phases.length;
          }
        } else if (T >= minG) {
          const next = this.nextDemand(i, p);
          if (next >= 0 && (!carPhase || this.sigGap[i] > 3 || T >= maxG)) {
            this.sigState[i] = 1;
            this.sigPhaseT[i] = 0;
            this.sigNext[i] = next;
          }
        }
      } else if (st === 1) {
        if (T >= s.yellow) {
          this.sigState[i] = 2;
          this.sigPhaseT[i] = 0;
        }
      } else if (T >= s.allRed) {
        this.sigPhase[i] = this.sigNext[i];
        this.sigState[i] = 0;
        this.sigPhaseT[i] = 0;
        this.sigGap[i] = 0;
      }
    }
  }

  /** vehicles within `range` m of a stop line of phase p (arriving or queued) */
  phaseDemand(si, p, range) {
    for (const { dl, s, off } of this.sigDet[si][p]) {
      if (off >= range) continue;
      for (const arr of this.laneVeh[dl]) {
        for (let k = arr.length - 1; k >= 0; k--) {
          const v = arr[k];
          if (v.s > s + 1) continue;
          if (s - v.s < range - off) return true;
          break;
        }
      }
    }
    return false;
  }

  /** the next phase after p that has demand (cars, or waiting pedestrians), or -1 */
  nextDemand(si, p) {
    const s = this.net.signals[si];
    const n = s.phases.length;
    const ped = this.t - this.sigPedCall[si] < 15;
    for (let k = 1; k < n; k++) {
      const q = (p + k) % n;
      if (s.phases[q].dls.length ? this.phaseDemand(si, q, 70) : ped) return q;
    }
    // pedestrians crossing the roads that have green: any other phase frees them
    return ped && n > 1 ? (p + 1) % n : -1;
  }

  /** tool mode: change a signal's max green for one phase and/or its mode */
  setSignal(si, { phase, maxGreen, fixed } = {}) {
    if (!this.net.signals[si]) return;
    if (phase !== undefined && maxGreen !== undefined) this.sigMax[si][phase] = Math.max(8, Math.min(120, Math.round(maxGreen)));
    if (fixed !== undefined) this.sigFixed[si] = fixed ? 1 : 0;
  }

  /** live state of one signal controller for the inspector */
  inspectSignal(si) {
    const net = this.net;
    const s = net.signals[si];
    if (!s) return null;
    const phases = s.phases.map((ph, p) => {
      const names = new Set();
      let waiting = 0;
      for (const { dl, off } of this.sigDet[si][p]) {
        if (off > 0) continue;
        const d = net.dirlinks[dl];
        if (d.name) names.add(d.name);
        for (const arr of this.laneVeh[dl]) for (const v of arr) if (v.v < 0.5 && d.sEnd - v.s < 120) waiting++;
      }
      return {
        label: ph.dls.length ? [...names].slice(0, 2).join(' / ') || 'Zufahrt ohne Namen' : 'Fußgänger',
        maxGreen: this.sigMax[si][p],
        waiting,
        cars: ph.dls.length > 0,
        active: this.sigPhase[si] === p,
      };
    });
    const allNames = new Set();
    for (const ph of phases) if (ph.cars) for (const n of ph.label.split(' / ')) allNames.add(n);
    const st = this.sigState[si];
    const T = Math.round(this.sigPhaseT[si]);
    const status = st === 0 ? `Phase ${this.sigPhase[si] + 1} grün seit ${T} s` : st === 1 ? 'Gelb' : 'Räumzeit (alle Rot)';
    return {
      kind: 'signal',
      id: si,
      title: s.kind === 'crossing' ? 'Fußgängerampel' : [...allNames].slice(0, 3).join(' · ') || 'Ampelkreuzung',
      status,
      fixed: !!this.sigFixed[si],
      phases,
      rows: [
        ['Steuerung', this.sigFixed[si] ? 'Festzeit (feste Umlaufzeit)' : 'verkehrsabhängig'],
        ['Phasen', String(s.phases.length)],
      ],
    };
  }

  /** a pedestrian waits for red at signal si */
  callPed(si) {
    if (si >= 0) this.sigPedCall[si] = this.t;
  }

  /** 0 green, 1 yellow, 2 red for an approach in `phase` of controller `ctrl` */
  lightFor(ctrl, phase) {
    if (ctrl < 0) return 0;
    if (this.sigPhase[ctrl] !== phase) return 2;
    return this.sigState[ctrl];
  }

  // -------------------------------------------------------------------------
  // spawning
  // -------------------------------------------------------------------------
  pickType() {
    let r = this.rand();
    for (let i = 0; i < VEHICLE_TYPES.length; i++) {
      r -= VEHICLE_TYPES[i].share;
      if (r <= 0) return i;
    }
    return 0;
  }

  weighted(list, w) {
    let total = 0;
    for (const x of list) total += w(x);
    let r = this.rand() * total;
    for (const x of list) {
      r -= w(x);
      if (r <= 0) return x;
    }
    return list[list.length - 1];
  }

  /** trip mix by time of day: through / inbound / outbound / internal */
  tripKind() {
    const h = (this.minutes / 60) % 24;
    let inb = 0.25;
    let outb = 0.25;
    if (h >= 6 && h < 10) { inb = 0.36; outb = 0.14; }
    else if (h >= 15 && h < 19.5) { inb = 0.15; outb = 0.35; }
    const r = this.rand();
    if (r < 0.28) return 'through';
    if (r < 0.28 + inb) return 'in';
    if (r < 0.28 + inb + outb) return 'out';
    return 'internal';
  }

  pickDest(kind, excludeGate = null) {
    const list = kind === 'gate' ? this.gateDests : this.zoneDests;
    if (!list.length) return -1;
    return this.weighted(list, (i) => (this.dests[i].gate === excludeGate ? 0 : this.dests[i].weight));
  }

  makeVehicle(type, dl, lane, s, v, dest, bus = null) {
    const T = VEHICLE_TYPES[type];
    const veh = {
      id: this.nextId++,
      type,
      len: T.len,
      a: T.a * (0.85 + this.rand() * 0.3),
      b: T.b,
      T: 1.0 + this.rand() * 0.6,
      s0: 2.0,
      vf: 0.9 + this.rand() * 0.22,
      dl,
      lane,
      conn: -1,
      s,
      v,
      acc: 0,
      dest,
      variant: this.rand() < 0.5 ? 0 : 1,
      mv: -1,
      latOff: 0,
      lcCool: this.rand() * 2,
      wait: 0,
      stopped: 0,
      park: -1,
      fade: 0,
      fadeDir: 1,
      ind: 0,
      brake: 0,
      go: 0,
      goKey: -1,
      goMv: -1,
      prev: null, // previous track for rear sampling { pl, off, len }
      color: this.rand(),
      born: this.t,
      dist: 0,
      standT: 0, // time spent standing (s)
      bus, // { svc, i (index in the line's dirlinks), stop, dwell } for scheduled buses
    };
    this.planMovement(veh);
    return veh;
  }

  /** does dirlink `out` still lead to the vehicle's goal? */
  reaches(veh, out) {
    if (this.closed[out]) return false;
    if (veh.bus) return this.buses.services[veh.bus.svc].dls.indexOf(out, veh.bus.i) >= 0;
    return veh.dest >= 0 && this.routes[veh.variant][veh.dest][out] !== -1;
  }

  /** bus: movement from dirlink dl (at line index ≥ bus.i) onto the next one of its line */
  busMovement(veh, dl) {
    const sv = this.buses.services[veh.bus.svc];
    const j = sv.dls.indexOf(dl, veh.bus.i);
    if (j < 0 || j === sv.dls.length - 1) return { j, mv: -1 };
    const next = sv.dls[j + 1];
    const mv = this.net.dirlinks[dl].movements.find((mi) => this.net.movements[mi].out === next);
    return { j, mv: mv ?? -1 };
  }

  /** a bus pushed off its line drives on as an ordinary vehicle */
  leaveLine(veh) {
    veh.bus = null;
    veh.dest = -1;
  }

  planBus(veh) {
    const d = this.net.dirlinks[veh.dl];
    const sv = this.buses.services[veh.bus.svc];
    const { j, mv } = this.busMovement(veh, veh.dl);
    if (j < 0) {
      this.leaveLine(veh);
      this.planMovement(veh);
      return;
    }
    veh.bus.i = j;
    if (j === sv.dls.length - 1) {
      // end of the line: off the map, or into the terminus (last stop / end of street)
      veh.mv = -1;
      if (!sv.endsAtEdge) {
        const last = sv.stops[sv.stops.length - 1];
        const at = last && last.k === j ? last.s : d.sEnd - 3;
        veh.park = Math.max(veh.s + 2, at);
      }
      return;
    }
    if (mv < 0 || this.closed[this.net.movements[mv].out]) {
      this.leaveLine(veh); // closed or broken line: carry on as a normal vehicle
      this.planMovement(veh);
      return;
    }
    veh.mv = mv;
    if (this.tooShortToChange(d, veh.s, mv, veh.lane)) veh.mv = this.laneMovement(veh, veh.dl, veh.lane, mv);
  }

  /** decide which movement to take at the end of the current dirlink */
  planMovement(veh) {
    this.planRoute(veh);
    // nowhere to go and not leaving the map (dead end): park at its end
    const d = this.net.dirlinks[veh.dl];
    if (veh.mv < 0 && veh.park < 0 && !this.net.nodes[d.to].boundary) veh.park = Math.max(veh.s + 1, d.sEnd - 4);
  }

  planRoute(veh) {
    if (veh.bus) return this.planBus(veh);
    const d = this.net.dirlinks[veh.dl];
    if (veh.dest < 0) {
      // lost its way: head for any reachable exit
      for (let k = 0; k < 4 && veh.dest < 0; k++) {
        const g = this.pickDest('gate');
        if (g >= 0 && this.routes[veh.variant][g][veh.dl] !== -1) veh.dest = g;
      }
      if (veh.dest < 0) {
        veh.mv = this.randomMovement(d);
        return;
      }
    }
    const k = this.routes[veh.variant][veh.dest][veh.dl];
    if (k === -2) {
      // arrived in the destination: zones → park somewhere along this street
      const dest = this.dests[veh.dest];
      if (dest.kind === 'zone') {
        const lo = Math.max(veh.s + 12, d.sStart + 4);
        const hi = d.sEnd - 6;
        if (hi > lo) {
          veh.park = lo + this.rand() * (hi - lo);
          veh.mv = -1;
          return;
        }
        // street too short to park: keep driving within the zone
        veh.mv = this.randomMovement(d);
        return;
      }
      veh.mv = -1; // gate exit: drive off the map
      return;
    }
    if (k >= 0) {
      veh.mv = d.movements[k];
      // too little road left to change over: take what this lane allows
      if (this.tooShortToChange(d, veh.s, veh.mv, veh.lane)) veh.mv = this.laneMovement(veh, veh.dl, veh.lane, veh.mv);
      return;
    }
    // unreachable: wander and pick a new destination later
    veh.mv = this.randomMovement(d);
    veh.dest = -1;
  }

  /** any movement at the end of dirlink d, preferring open streets */
  randomMovement(d) {
    if (!d.movements.length) return -1;
    const net = this.net;
    // open streets that lead on (or off the map), no dead ends
    const open = d.movements.filter((mi) => {
      const o = net.movements[mi].out;
      return !this.closed[o] && (net.dirlinks[o].movements.length > 0 || net.nodes[net.dirlinks[o].to].boundary);
    });
    const list = open.length ? open : d.movements;
    return list[Math.floor(this.rand() * list.length)];
  }

  /** closes / reopens both directions of a street link and reroutes everybody */
  setClosure(link, on) {
    const L = this.net.links[link];
    if (!L) return;
    for (const dl of L.dl) if (dl >= 0) this.closed[dl] = on ? 1 : 0;
    this.router.rebuildAll();
    for (const v of this.vehicles) {
      if (v.conn >= 0 || v.inBay || v.park >= 0) continue;
      v.go = 0;
      this.planMovement(v);
    }
  }

  /** live figures of one street segment for the inspector */
  inspectLink(dl) {
    const net = this.net;
    const d = net.dirlinks[dl];
    if (!d) return null;
    let n = 0;
    let stand = 0;
    for (const arr of this.laneVeh[dl]) {
      for (const v of arr) {
        n++;
        if (v.v < 0.5) stand++;
      }
    }
    const closed = !!this.closed[dl];
    const lvl = this.cong[dl];
    const avg = lvl * d.speed * 0.85 * 3.6;
    const state = closed ? 'gesperrt' : lvl > 0.75 ? 'frei' : lvl > 0.5 ? 'dicht' : lvl > 0.28 ? 'zähfließend' : 'Stau';
    return {
      kind: 'link',
      id: dl,
      link: d.link,
      closed,
      title: d.name ?? 'Straße ohne Namen',
      status: state,
      rows: [
        ['Ø Tempo', closed ? '—' : `${Math.round(avg)} km/h (erlaubt ${Math.round(d.speed * 3.6)})`],
        ['Fahrzeuge', `${n}${n ? ` · ${stand} stehen` : ''}`],
        ['Fahrstreifen', `${d.lanes} in dieser Richtung`],
        ['Länge', `${Math.round(d.pl.len)} m`],
        ['Ampel', d.ctrl >= 0 ? 'am Ende des Abschnitts' : '—'],
      ],
    };
  }

  /** route lookup for a dirlink without side effects (−1 = arrive / unknown) */
  peekMovement(veh, dl, lane) {
    let mv;
    const d = this.net.dirlinks[dl];
    if (veh.bus) {
      mv = this.busMovement(veh, dl).mv;
      if (mv < 0) return -1;
    } else {
      if (veh.dest < 0) return -1;
      const k = this.routes[veh.variant][veh.dest][dl];
      if (k < 0) return -1;
      mv = d.movements[k];
    }
    // arriving on a short link in the wrong lane → planMovement will take
    // what this lane offers; mirror that so the early decision stays valid
    if (this.tooShortToChange(d, d.sStart, mv, lane)) return this.laneMovement(veh, dl, lane, mv);
    return mv;
  }

  tooShortToChange(d, s, mv, lane) {
    const lanes = this.net.movements[mv].inLanes;
    if (lanes.includes(lane)) return false;
    let need = Infinity;
    for (const l of lanes) need = Math.min(need, Math.abs(l - lane));
    return d.sEnd - s < 30 * need + 10;
  }

  /** best movement from `lane` of dirlink dl that still reaches the destination */
  laneMovement(veh, dl, lane, fallback) {
    const d = this.net.dirlinks[dl];
    let any = -1;
    for (const mi of d.movements) {
      if (!this.net.movements[mi].inLanes.includes(lane)) continue;
      if (any < 0) any = mi;
      if (this.reaches(veh, this.net.movements[mi].out)) return mi;
    }
    return any >= 0 ? any : fallback;
  }

  laneHasRoom(dl, lane, s, before, after) {
    const arr = this.laneVeh[dl][lane];
    for (const o of arr) {
      if (o.s > s - before && o.s - o.len < s + after) return false;
    }
    return true;
  }

  insertSorted(arr, veh) {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].s < veh.s) lo = mid + 1;
      else hi = mid;
    }
    arr.splice(lo, 0, veh);
  }

  removeFrom(arr, veh) {
    const i = arr.indexOf(veh);
    if (i >= 0) arr.splice(i, 1);
  }

  spawnFromGate() {
    const g = this.weighted(this.entryGates, (x) => x.weight);
    if (!g) return false;
    const d = this.net.dirlinks[g.entry];
    if (this.closed[g.entry]) return false;
    const lane = Math.floor(this.rand() * d.lanes);
    const type = this.pickType();
    const L = VEHICLE_TYPES[type].len;
    if (!this.laneHasRoom(g.entry, lane, d.sStart + L, L + 2, 18)) return false;
    const kind = this.tripKind();
    const dest = kind === 'through' || kind === 'out' ? this.pickDest('gate', g) : this.pickDest('zone');
    if (dest < 0 || this.routes[0][dest][g.entry] === -1) return false;
    const veh = this.makeVehicle(type, g.entry, lane, d.sStart + L, Math.min(d.speed * 0.8, 12), dest);
    veh.fade = 0; // fades in at the city limits
    this.addVehicle(veh);
    return true;
  }

  spawnFromZone() {
    const zi = this.weighted(this.zoneDests, (i) => this.dests[i].weight);
    if (zi === undefined) return false;
    const zone = this.dests[zi].zone;
    const dl = zone.dls[Math.floor(this.rand() * zone.dls.length)];
    if (this.closed[dl]) return false;
    const d = this.net.dirlinks[dl];
    const s = d.sStart + 6 + this.rand() * Math.max(0, d.sEnd - d.sStart - 14);
    const type = this.rand() < 0.93 ? 0 : 1;
    if (!this.laneHasRoom(dl, 0, s, 14, 22)) return false;
    const kind = this.tripKind();
    const dest = kind === 'out' || kind === 'through' ? this.pickDest('gate') : this.pickDest('zone');
    if (dest < 0 || dest === zi || this.routes[0][dest][dl] === -1) return false;
    const veh = this.makeVehicle(type, dl, 0, s, 0, dest);
    veh.fade = 0;
    this.addVehicle(veh);
    return true;
  }

  addVehicle(veh) {
    this.vehicles.push(veh);
    this.insertSorted(this.laneVeh[veh.dl][veh.lane], veh);
    this.stats.spawned++;
  }

  /** fills the network to the current target count at random positions */
  warmStart() {
    const target = Math.round(this.peakVehicles * demandAt(this.minutes));
    const dls = this.net.dirlinks;
    const RANK_W = [3, 3, 2, 0.7, 0.4, 0.15, 0.1];
    const candidates = [];
    dls.forEach((d, i) => {
      if (d.sEnd - d.sStart > 12 && !this.net.nodes[d.from].boundary && !this.closed[i]) candidates.push(i);
    });
    let tries = 0;
    while (this.vehicles.length < target && tries++ < target * 12) {
      const di = this.weighted(candidates, (i) => (dls[i].sEnd - dls[i].sStart) * dls[i].lanes * (RANK_W[dls[i].rank] ?? 0.1));
      const d = dls[di];
      const lane = Math.floor(this.rand() * d.lanes);
      const type = this.pickType();
      const L = VEHICLE_TYPES[type].len;
      const s = d.sStart + L + this.rand() * Math.max(0, d.sEnd - d.sStart - L - 2);
      if (!this.laneHasRoom(di, lane, s, L + 7, 9)) continue;
      const dest = this.rand() < 0.5 ? this.pickDest('gate') : this.pickDest('zone');
      if (dest < 0 || this.routes[0][dest][di] === -1) continue;
      const veh = this.makeVehicle(type, di, lane, s, d.speed * 0.55, dest);
      veh.fade = 1;
      veh.warm = true; // started mid-trip: no trip statistics
      // the route may need another lane: start in an allowed one if possible
      this.addVehicle(veh);
    }
    this.stats.spawned = 0;
  }

  /** jump the clock (re-populates when the demand differs a lot) */
  setClock(minutes) {
    const before = demandAt(this.minutes);
    this.minutes = minutes;
    const after = demandAt(minutes);
    if (Math.abs(after - before) > 0.15) {
      for (const v of this.vehicles) this.detach(v);
      this.vehicles = [];
      this.tripLog.length = 0;
      this.stuckLog.length = 0;
      this.kpiStart = this.t;
      this.warmStart();
      this.buses?.reset(true);
    } else this.buses?.reset(false);
    this.trams?.setClock(minutes);
    this.peds?.setClock(minutes);
  }

  detach(veh) {
    if (veh.inBay) return; // pulled over: in no lane
    if (veh.conn >= 0) this.removeFrom(this.connVeh[veh.conn], veh);
    else this.removeFrom(this.laneVeh[veh.dl][veh.lane], veh);
  }

  // -------------------------------------------------------------------------
  // the player's car as an obstacle
  // -------------------------------------------------------------------------
  /**
   * p = { x, z, yaw, v, len, width } | null. The car is projected onto every
   * lane and turning path it overlaps; traffic on those tracks follows it like
   * any other leader (or waits behind it while it stands in the way).
   */
  setPlayer(p) {
    this.pObst.clear();
    if (!p) return;
    const net = this.net;
    const CELL = 40;
    if (!this.pGrid) {
      const grid = (this.pGrid = new Map());
      const add = (pl, id) => {
        for (let i = 0; i < pl.x.length - 1; i++) {
          const ax = Math.floor(Math.min(pl.x[i], pl.x[i + 1]) / CELL);
          const bx = Math.floor(Math.max(pl.x[i], pl.x[i + 1]) / CELL);
          const az = Math.floor(Math.min(pl.z[i], pl.z[i + 1]) / CELL);
          const bz = Math.floor(Math.max(pl.z[i], pl.z[i + 1]) / CELL);
          for (let cx = ax; cx <= bx; cx++) {
            for (let cz = az; cz <= bz; cz++) {
              const k = cx * 4096 + cz;
              let list = grid.get(k);
              if (!list) grid.set(k, (list = []));
              list.push(id, i);
            }
          }
        }
      };
      net.dirlinks.forEach((d, i) => add(d.pl, i));
      net.connectors.forEach((c, i) => add(c.pl, -1 - i));
    }
    const fx = Math.sin(p.yaw);
    const fz = Math.cos(p.yaw);
    const best = new Map(); // track → closest projection
    const cx0 = Math.floor(p.x / CELL);
    const cz0 = Math.floor(p.z / CELL);
    for (let cx = cx0 - 1; cx <= cx0 + 1; cx++) {
      for (let cz = cz0 - 1; cz <= cz0 + 1; cz++) {
        const list = this.pGrid.get(cx * 4096 + cz);
        if (!list) continue;
        for (let k = 0; k < list.length; k += 2) {
          const id = list[k];
          const i = list[k + 1];
          const pl = id >= 0 ? net.dirlinks[id].pl : net.connectors[-1 - id].pl;
          const dx = pl.x[i + 1] - pl.x[i];
          const dz = pl.z[i + 1] - pl.z[i];
          const l = Math.hypot(dx, dz);
          if (l < 1e-4) continue;
          const hx = dx / l;
          const hz = dz / l;
          const rx = p.x - pl.x[i];
          const rz = p.z - pl.z[i];
          const along = rx * hx + rz * hz;
          if (along < -p.len || along > l + p.len) continue;
          const lat = rx * -hz + rz * hx; // + = right of travel
          const t = Math.min(l, Math.max(0, along));
          const off = Math.hypot(rx - hx * t, rz - hz * t);
          const cur = best.get(id);
          if (cur && cur.off <= off) continue;
          best.set(id, { off, s: pl.cum[i] + along, lat, cos: hx * fx + hz * fz });
        }
      }
    }
    for (const [id, b] of best) {
      const ac = Math.abs(b.cos);
      const as = Math.sqrt(Math.max(0, 1 - b.cos * b.cos));
      const hl = (ac * p.len + as * p.width) / 2;
      const hw = (as * p.len + ac * p.width) / 2;
      const ob = { sR: b.s - hl, sF: b.s + hl, v: Math.max(0, p.v * b.cos) };
      if (id < 0) {
        if (Math.abs(b.lat) < hw + 1.1) this.pObst.set(id, ob);
        continue;
      }
      const d = net.dirlinks[id];
      if (ob.sF < d.sStart - 1 || ob.sR > d.sEnd + 1) continue;
      for (let lane = 0; lane < d.lanes; lane++) {
        if (Math.abs(b.lat - d.offs[lane]) < hw + 1.1) this.pObst.set(id * 16 + lane, ob);
      }
    }
  }

  // -------------------------------------------------------------------------
  // car-following
  // -------------------------------------------------------------------------
  idm(veh, v0, gap, dv) {
    const v = veh.v;
    const free = 1 - Math.pow(v / Math.max(0.1, v0), 4);
    if (gap === Infinity) return veh.a * free;
    const sStar = veh.s0 + Math.max(0, v * veh.T + (v * dv) / (2 * Math.sqrt(veh.a * veh.b)));
    const g = Math.max(gap, 0.1);
    return veh.a * (free - (sStar / g) * (sStar / g));
  }

  /** IDM against a standing obstacle at distance `dist` (stop line) */
  idmStop(veh, v0, dist) {
    const v = veh.v;
    const free = 1 - Math.pow(v / Math.max(0.1, v0), 4);
    const sStar = 0.6 + Math.max(0, v * 0.9 + (v * v) / (2 * Math.sqrt(veh.a * veh.b)));
    const g = Math.max(dist, 0.05);
    return veh.a * (free - (sStar / g) * (sStar / g));
  }

  /** the movement's connector for this lane (or -1 if wrong lane) */
  connFor(mv, lane) {
    if (mv < 0) return -1;
    return this.net.movements[mv].conns[lane] ?? -1;
  }

  /** right of way & room check before entering the junction box */
  deny(reason) {
    this.denyReason = reason;
    return false;
  }

  canEnter(veh, d, distToLine, mv = veh.mv, lane = veh.lane, reserve = true) {
    const net = this.net;
    if (mv < 0) return this.deny("no-route");
    if (this.closed[net.movements[mv].out]) return this.deny('closed');
    const ci = this.connFor(mv, lane);
    if (ci < 0) return this.deny("wrong-lane");
    // a tram is passing through this turning path
    if (this.trams && this.trams.blocked.has(ci)) return this.deny('tram');
    // lights
    if (d.ctrl >= 0) {
      const l = this.lightFor(d.ctrl, d.phase);
      if (l === 2) return this.deny("red");
      if (l === 1 && distToLine > (veh.v * veh.v) / (2 * 4) + 1) return this.deny("yellow");
    }
    // pedestrians crossing the street we turn into (or come from)
    if (this.pedBlock.size) {
      const m = net.movements[mv];
      const outLink = net.dirlinks[m.out].link;
      const blk = this.pedBlock.get(m.node);
      if (blk && (blk.has(outLink) || blk.has(d.link))) return this.deny('pedestrians');
    }
    const conn = net.connectors[ci];
    // don't block the box: a standing queue on the exit needs room for us
    // (plus whoever is already turning ahead of us)
    const dout = net.dirlinks[net.movements[mv].out];
    const last = this.laneVeh[net.movements[mv].out][conn.outLane][0];
    if (last && last.v < 3) {
      let room = last.s - last.len - dout.sStart;
      for (const o of this.connVeh[ci]) room -= o.len + 2;
      if (room < veh.len + 1.5) return this.deny("exit-full");
    }
    // conflicting turning paths
    const patience = veh.wait > 14;
    for (const k of conn.conflicts) {
      if (this.connRes[k.c] && this.connRes[k.c] !== veh.id && this.connResT[k.c] > this.t) return this.deny('reserved');
      const occ = this.connVeh[k.c];
      for (const o of occ) {
        if (o.s - o.len < k.so + 2.2) return this.deny("box-occupied"); // hasn't cleared the conflict point
      }
      if (!k.yield || patience) continue;
      const c2 = net.connectors[k.c];
      const m2 = net.movements[c2.mv];
      const d2 = net.dirlinks[m2.in];
      const light2 = d2.ctrl >= 0 ? this.lightFor(d2.ctrl, d2.phase) : 0;
      if (light2 === 2) continue;
      const arr = this.laneVeh[m2.in][c2.inLane];
      for (let i = arr.length - 1; i >= 0 && i >= arr.length - 2; i--) {
        const o = arr[i];
        if (o.mv !== c2.mv) continue;
        const dist = d2.sEnd - o.s;
        if (dist < 0) continue;
        // oncoming traffic stopping for yellow: left-turners clear now
        if (light2 === 1 && dist > (o.v * o.v) / 8 + 1) continue;
        const tta = dist / Math.max(o.v, 0.8);
        if (tta < 4.5 || dist < 6) return this.deny("yield");
      }
    }
    if (reserve) {
      this.connRes[ci] = veh.id;
      this.connResT[ci] = this.t + Math.min(6, distToLine / Math.max(veh.v, 2) + 1.5);
    }
    return true;
  }

  /**
   * Junction decision for the stop line at the end of dirlink `d`, cached per
   * stop line: once cleared and too close to stop comfortably, a vehicle is
   * committed. If the link behind the junction is too short to wait on, the
   * junction after it must be clear as well (never stop inside a box).
   */
  decide(veh, d, dl, toLine, mv, lane) {
    if (veh.goKey !== dl) {
      veh.goKey = dl;
      veh.go = 0;
    }
    const committed = veh.go === 1 && veh.goMv === mv && toLine < (veh.v * veh.v) / (2 * 5) + 1;
    if (committed) return true;
    // claim the turning path only when we're about to use it
    const reserve = toLine < Math.max(12, veh.v * 2.5);
    let ok = this.canEnter(veh, d, toLine, mv, lane, reserve);
    if (ok) {
      const c = this.net.connectors[this.connFor(mv, lane)];
      const m = this.net.movements[mv];
      const dout = this.net.dirlinks[m.out];
      if (dout.sEnd - dout.sStart < veh.len + 4 && !this.net.nodes[dout.to].boundary) {
        const mv2 = this.peekMovement(veh, m.out, c.outLane);
        if (mv2 >= 0 && !this.canEnter(veh, dout, toLine + c.pl.len + (dout.sEnd - dout.sStart), mv2, c.outLane, false)) {
          ok = false;
          this.denyReason = 'next-blocked';
          const ci = this.connFor(mv, lane);
          if (this.connRes[ci] === veh.id) this.connRes[ci] = 0;
        }
      }
    }
    if (!ok) {
      const ci = this.connFor(mv, lane);
      if (ci >= 0 && this.connRes[ci] === veh.id) this.connRes[ci] = 0;
    }
    veh.go = ok ? 1 : -1;
    veh.goMv = mv;
    veh.why = ok ? null : this.denyReason;
    return ok;
  }

  computeAccel(veh) {
    const net = this.net;
    const onConn = veh.conn >= 0;
    let v0;
    let arr;
    if (onConn) {
      const c = net.connectors[veh.conn];
      v0 = Math.min(c.vmax, net.dirlinks[net.movements[c.mv].out].speed * veh.vf);
      arr = this.connVeh[veh.conn];
    } else {
      v0 = net.dirlinks[veh.dl].speed * veh.vf;
      arr = this.laneVeh[veh.dl][veh.lane];
    }
    let acc = this.idm(veh, v0, Infinity, 0);
    const idx = arr.indexOf(veh);
    const isFront = idx === arr.length - 1;
    if (!isFront) {
      const l = arr[idx + 1];
      acc = Math.min(acc, this.idm(veh, v0, l.s - l.len - veh.s, veh.v - l.v));
    }
    veh.ind = 0;
    let busHold = false; // a stop ahead on this link: no junction decision yet
    const pObst = this.pObst;
    if (pObst.size) {
      // the player's car on our own track, unless it is already behind us
      const po = pObst.get(onConn ? -1 - veh.conn : veh.dl * 16 + veh.lane);
      if (po && (po.sR + po.sF) / 2 > veh.s - veh.len * 0.5) {
        acc = Math.min(acc, this.idm(veh, v0, Math.max(0.1, po.sR - veh.s), veh.v - po.v));
      }
    }

    // ---- obstacles on our own lane ----
    if (!onConn) {
      const d = net.dirlinks[veh.dl];
      for (const st of d.stops) {
        const dist = st.s - veh.s;
        if (dist < 0 || dist > LOOKAHEAD) continue;
        const l = this.lightFor(st.ctrl, st.phase);
        if (l === 2 || (l === 1 && dist > (veh.v * veh.v) / 8 + 1)) acc = Math.min(acc, this.idmStop(veh, v0, dist));
        break;
      }
      if (this.crossBusy.size) {
        for (const cr of d.crossings) {
          const dist = cr.s - 2.5 - veh.s;
          if (dist < -1 || dist > 45) continue;
          if (this.crossBusy.get(cr.node) && dist > (veh.v * veh.v) / (2 * 6)) {
            acc = Math.min(acc, this.idmStop(veh, v0, Math.max(0.1, dist)));
            if (dist < 12) this.crossWait.set(cr.node, Math.max(this.crossWait.get(cr.node) ?? 0, veh.wait));
          }
        }
      }
      if (veh.park >= 0) {
        acc = Math.min(acc, this.idmStop(veh, v0, veh.park - veh.s));
        veh.ind = 1;
      }
      if (veh.bus) {
        const dist = this.buses.stopAhead(veh);
        if (dist > -4 && dist < LOOKAHEAD) {
          busHold = true;
          acc = Math.min(acc, this.idmStop(veh, v0, Math.max(0.05, dist)));
          if (dist < 35) veh.ind = 1;
        }
      }
    }

    // ---- walk the planned path ahead: leaders, curves, the next stop line ----
    let leaderOnExit = false;
    let ahead; // distance from our front to the start of the segment being scanned
    let dl;
    let lane;
    let mv;
    let fromS; // where scanning starts on lane `dl`
    if (onConn) {
      const c = net.connectors[veh.conn];
      const m = net.movements[c.mv];
      veh.ind = m.turn === 'L' || m.turn === 'U' ? -1 : m.turn === 'R' ? 1 : 0;
      ahead = c.pl.len - veh.s;
      dl = m.out;
      lane = c.outLane;
      mv = veh.goKey === dl && veh.go !== 0 ? veh.goMv : this.peekMovement(veh, dl, lane);
      fromS = net.dirlinks[dl].sStart;
      if (isFront) {
        const a2 = this.laneVeh[dl][lane];
        if (a2.length) {
          const l = a2[0];
          acc = Math.min(acc, this.idm(veh, v0, ahead + (l.s - fromS) - l.len, veh.v - l.v));
          leaderOnExit = true;
        }
      }
    } else {
      ahead = 0;
      dl = veh.dl;
      lane = veh.lane;
      // parking or serving a stop: the junction comes later (no claims on it now)
      mv = veh.park >= 0 || busHold ? -1 : veh.mv;
      fromS = veh.s;
    }
    let stopDecided = false;
    let leaderSeen = !isFront || leaderOnExit;
    for (let hop = 0; hop < 5 && ahead < LOOKAHEAD; hop++) {
      const d = net.dirlinks[dl];
      const toLine = ahead + (d.sEnd - fromS);
      if (hop > 0 && !leaderSeen) {
        const a2 = this.laneVeh[dl][lane];
        if (a2.length) {
          const l = a2[0];
          acc = Math.min(acc, this.idm(veh, v0, ahead + (l.s - d.sStart) - l.len, veh.v - l.v));
          leaderSeen = true;
        }
      }
      if (hop > 0 && pObst.size) {
        const po = pObst.get(dl * 16 + lane);
        if (po) acc = Math.min(acc, this.idm(veh, v0, Math.max(0.1, ahead + (po.sR - d.sStart)), veh.v - po.v));
      }
      // speed limit drop ahead
      if (hop > 0 && veh.v > d.speed * veh.vf) {
        const need = ((d.speed * veh.vf) ** 2 - veh.v * veh.v) / (2 * Math.max(ahead, 1));
        acc = Math.min(acc, Math.max(need, -veh.b));
      }
      if (mv < 0) {
        // own lane without a movement: parking (handled) / leaving the map / dead end
        if (hop === 0 && !onConn && veh.park < 0 && !net.nodes[d.to].boundary) acc = Math.min(acc, this.idmStop(veh, v0, toLine));
        break;
      }
      const m = net.movements[mv];
      const ci = this.connFor(mv, lane);
      if (hop === 0 && !onConn && toLine < 45) veh.ind = m.turn === 'L' || m.turn === 'U' ? -1 : m.turn === 'R' ? 1 : 0;
      // the next stop line: decide once we're close enough (front of queue only)
      if (!stopDecided) {
        stopDecided = true;
        if (!isFront) break; // queued: our leader decides, we follow
        if (toLine < Math.max(28, (veh.v * veh.v) / (2 * veh.b) + 14)) {
          if (!this.decide(veh, d, dl, toLine, mv, lane)) {
            acc = Math.min(acc, this.idmStop(veh, v0, toLine - 0.3));
            break;
          }
        } else {
          veh.goKey = -1;
          veh.go = 0;
        }
      }
      if (ci < 0) break;
      const c = net.connectors[ci];
      if (pObst.size) {
        const po = pObst.get(-1 - ci);
        if (po && (onConn || hop > 0 || po.sF > 0)) acc = Math.min(acc, this.idm(veh, v0, Math.max(0.1, toLine + po.sR), veh.v - po.v));
      }
      // curve ahead
      if (veh.v > c.vmax) {
        const need = (c.vmax * c.vmax - veh.v * veh.v) / (2 * Math.max(toLine, 0.5));
        acc = Math.min(acc, Math.max(need, -veh.b * 1.5));
      }
      // vehicles in the box on our path, or leaving our lane mouth on another turn
      if (!leaderSeen) {
        const carr = this.connVeh[ci];
        if (carr.length) {
          const l = carr[0];
          acc = Math.min(acc, this.idm(veh, v0, toLine + l.s - l.len, veh.v - l.v));
          leaderSeen = true;
        }
      }
      if (hop === 0 && !onConn) {
        for (const mi of d.movements) {
          const c2 = net.movements[mi].conns[lane];
          if (c2 < 0 || c2 === ci) continue;
          const o = this.connVeh[c2][0];
          if (o && o.s - o.len < 1.5) acc = Math.min(acc, this.idm(veh, v0, toLine + o.s - o.len, veh.v - o.v));
        }
      }
      // continue onto the exit lane
      ahead = toLine + c.pl.len;
      dl = m.out;
      lane = c.outLane;
      fromS = net.dirlinks[dl].sStart;
      mv = this.peekMovement(veh, dl, lane);
    }
    if (!onConn && veh.lcInd) veh.ind = veh.lcInd;
    veh.acc = Math.max(-B_MAX, acc);
  }

  // -------------------------------------------------------------------------
  // lane changes
  // -------------------------------------------------------------------------
  lcCheck(veh, target, minFront, minBack) {
    const arr = this.laneVeh[veh.dl][target];
    let leader = null;
    let follower = null;
    for (const o of arr) {
      if (o.s > veh.s) {
        leader = o;
        break;
      }
      follower = o;
    }
    const gapF = leader ? leader.s - leader.len - veh.s : Infinity;
    const gapB = follower ? veh.s - veh.len - follower.s : Infinity;
    if (gapF < minFront + veh.v * 0.35 || gapB < minBack + (follower ? follower.v * 0.6 : 0)) return null;
    // we must be able to follow the new leader without a hard stop
    if (leader) {
      const v0 = this.net.dirlinks[veh.dl].speed * veh.vf;
      if (this.idm(veh, v0, gapF, veh.v - leader.v) < -3.5) return null;
    }
    // the new follower must not have to brake hard
    if (follower) {
      const sStar = follower.s0 + follower.v * follower.T + (follower.v * (follower.v - veh.v)) / (2 * Math.sqrt(follower.a * follower.b));
      const accF = follower.a * (1 - (sStar / Math.max(gapB, 0.1)) ** 2);
      if (accF < -3.5) return null;
    }
    return { leader, gapF };
  }

  laneChanges(dt) {
    const net = this.net;
    for (const veh of this.vehicles) {
      if (veh.conn >= 0 || veh.fadeDir < 0 || veh.inBay) continue;
      veh.lcCool -= dt;
      const d = net.dirlinks[veh.dl];
      if (d.lanes < 2 || veh.lcCool > 0) continue;
      const distToLine = d.sEnd - veh.s;
      let target = -1;
      let mandatory = false;
      if ((veh.park >= 0 || (veh.bus && this.buses.stopAhead(veh) < 160)) && veh.lane > 0) {
        // parking / serving a stop: over to the curb lane
        target = veh.lane - 1;
        mandatory = true;
      } else if (veh.mv >= 0) {
        const lanes = net.movements[veh.mv].inLanes;
        if (!lanes.includes(veh.lane)) {
          let best = lanes[0];
          for (const l of lanes) if (Math.abs(l - veh.lane) < Math.abs(best - veh.lane)) best = l;
          target = veh.lane + Math.sign(best - veh.lane);
          mandatory = true;
        }
      }
      if (mandatory) {
        veh.lcCool = 0.4;
        // no merging inside the junction mouth or right at the stop line
        const canMove = veh.s - veh.len >= d.sStart - 1 && distToLine > 6;
        const urgency = Math.max(0, Math.min(1, 1 - distToLine / 120));
        const ok = canMove && this.lcCheck(veh, target, 2.5 - urgency * 1.5, 3 - urgency * 2);
        if (ok) this.doLaneChange(veh, target);
        else if (veh.park < 0 && (distToLine < 12 || veh.v < 0.5)) {
          veh.stuckLane = (veh.stuckLane ?? 0) + 0.4;
          // can't get over: take what this lane offers and re-route from there
          if (veh.stuckLane > 3 || distToLine < 8) this.rerouteFromLane(veh);
        }
        continue;
      }
      if (veh.s - veh.len < d.sStart - 1) continue; // still in the junction mouth
      // discretionary: only away from junctions
      if (distToLine < 60 || veh.v < 2) {
        veh.lcCool = 0.8;
        continue;
      }
      const lanes = veh.mv >= 0 ? net.movements[veh.mv].inLanes : [...Array(d.lanes).keys()];
      const arr = this.laneVeh[veh.dl][veh.lane];
      const idx = arr.indexOf(veh);
      const cur = idx < arr.length - 1 ? arr[idx + 1] : null;
      const v0 = d.speed * veh.vf;
      const accCur = cur ? this.idm(veh, v0, cur.s - cur.len - veh.s, veh.v - cur.v) : this.idm(veh, v0, Infinity, 0);
      let best = -1;
      let bestGain = 0;
      for (const t of [veh.lane - 1, veh.lane + 1]) {
        if (t < 0 || t >= d.lanes || !lanes.includes(t)) continue;
        const ok = this.lcCheck(veh, t, 4, 6);
        if (!ok) continue;
        const accT = ok.leader ? this.idm(veh, v0, ok.gapF, veh.v - ok.leader.v) : this.idm(veh, v0, Infinity, 0);
        const bias = t < veh.lane ? 0.25 : -0.25; // keep right
        const gain = accT - accCur + bias;
        if (gain > 0.45 && gain > bestGain) {
          best = t;
          bestGain = gain;
        }
      }
      if (best >= 0) this.doLaneChange(veh, best);
      veh.lcCool = 1 + this.rand();
    }
  }

  doLaneChange(veh, target) {
    const d = this.net.dirlinks[veh.dl];
    this.removeFrom(this.laneVeh[veh.dl][veh.lane], veh);
    veh.latOff += d.offs[veh.lane] - d.offs[target];
    veh.lcInd = target < veh.lane ? 1 : -1; // lower index = further right
    veh.lane = target;
    veh.stuckLane = 0;
    this.insertSorted(this.laneVeh[veh.dl][target], veh);
  }

  rerouteFromLane(veh) {
    const d = this.net.dirlinks[veh.dl];
    const opts = d.movements.filter((mi) => this.net.movements[mi].inLanes.includes(veh.lane));
    if (!opts.length) return;
    // prefer one that still reaches the destination
    let pick = opts[0];
    for (const mi of opts) {
      if (this.reaches(veh, this.net.movements[mi].out)) {
        pick = mi;
        break;
      }
    }
    veh.mv = pick;
    veh.stuckLane = 0;
  }

  // -------------------------------------------------------------------------
  // integration + track transitions
  // -------------------------------------------------------------------------
  integrate(veh, dt) {
    const net = this.net;
    if (veh.bus && veh.conn < 0) this.buses.dwell(veh, dt);
    const v0 = veh.v;
    let v1 = v0 + veh.acc * dt;
    let ds;
    if (v1 < 0) {
      ds = (-0.5 * v0 * v0) / Math.min(veh.acc, -1e-3);
      v1 = 0;
    } else {
      ds = 0.5 * (v0 + v1) * dt;
    }
    veh.v = v1;
    veh.s += ds;
    veh.dist += ds;
    veh.brake = veh.acc < -0.6 || v1 < 0.05 ? 1 : 0;
    if (v1 < 0.3) veh.wait += dt;
    if (v1 < 0.5) veh.standT += dt;
    else if (v1 > 2) veh.wait = 0;
    // lateral settle after a lane change (~2.5 s)
    if (veh.latOff !== 0) {
      const step = Math.max(0.6, Math.abs(veh.latOff) * 0.9) * dt * Math.min(1, 0.35 + veh.v / 6);
      veh.latOff = Math.abs(veh.latOff) <= step ? 0 : veh.latOff - Math.sign(veh.latOff) * step;
      if (veh.latOff === 0) veh.lcInd = 0;
    }
    // fades
    if (veh.fadeDir > 0 && veh.fade < 1) veh.fade = Math.min(1, veh.fade + dt / 1.2);

    if (veh.conn >= 0) {
      const c = net.connectors[veh.conn];
      if (veh.s >= c.pl.len) {
        const m = net.movements[c.mv];
        this.removeFrom(this.connVeh[veh.conn], veh);
        if (this.connRes[veh.conn] === veh.id) this.connRes[veh.conn] = 0;
        veh.prev = { pl: c.pl, off: 0, len: c.pl.len };
        veh.s = net.dirlinks[m.out].sStart + (veh.s - c.pl.len);
        veh.conn = -1;
        veh.dl = m.out;
        veh.lane = c.outLane;
        veh.wait = 0;
        this.insertSorted(this.laneVeh[veh.dl][veh.lane], veh);
        this.planMovement(veh);
        // a decision taken inside the junction only holds if the plan still matches
        if (veh.goKey === veh.dl && veh.goMv !== veh.mv) veh.go = 0;
      }
      return;
    }
    const d = net.dirlinks[veh.dl];
    if (veh.park >= 0 && veh.v < 0.4 && Math.abs(veh.park - veh.s) < 3) {
      veh.fadeDir = -1;
    }
    if (veh.mv < 0 && veh.park < 0 && net.nodes[d.to].boundary) {
      veh.fade = Math.min(veh.fade, Math.max(0, (d.pl.len - veh.s) / 25)); // fade out at the city limits
      if (veh.s >= d.pl.len - 1) {
        veh.fadeDir = -2; // left the map
        return;
      }
    }
    if (veh.s >= d.sEnd) {
      const ci = this.connFor(veh.mv, veh.lane);
      // hard stop line: nobody enters a junction without clearance
      if (ci < 0 || veh.go !== 1 || veh.goKey !== veh.dl || veh.goMv !== veh.mv) {
        veh.s = d.sEnd - 0.01;
        veh.v = 0;
        return;
      }
      this.removeFrom(this.laneVeh[veh.dl][veh.lane], veh);
      veh.prev = { pl: d.pl, off: d.offs[veh.lane] + veh.latOff, len: d.sEnd };
      veh.latOff = 0;
      veh.lcInd = 0;
      veh.s -= d.sEnd;
      veh.conn = ci;
      this.insertSorted(this.connVeh[ci], veh);
    }
  }

  // -------------------------------------------------------------------------
  // main step
  // -------------------------------------------------------------------------
  step(dt) {
    this.t += dt;
    this.minutes = (this.minutes + dt / 60) % 1440;
    this.updateSignals(dt);
    if (this.peds) this.peds.step(dt);

    const vs = this.vehicles;
    this.crossWait.clear();
    for (let i = 0; i < vs.length; i++) if (!vs[i].inBay) this.computeAccel(vs[i]);
    for (let i = 0; i < vs.length; i++) {
      if (vs[i].inBay) this.buses.bay(vs[i], dt);
      else this.integrate(vs[i], dt);
    }
    this.laneChanges(dt);
    if (this.trams) this.trams.step(dt);
    if (this.buses) this.buses.step();
    this.updateCongestion(dt);
    // live rerouting: destination after destination gets tables with the
    // current travel times (a full sweep every ~5 simulated minutes)
    if (this.liveRouting) {
      this.routeAcc += (dt * this.dests.length) / 300;
      while (this.routeAcc >= 1) {
        this.routeAcc -= 1;
        this.refreshRoute();
      }
    }

    // removals: parked (faded out), left the map, hopelessly stuck
    let w = 0;
    let waiting = 0;
    let speedSum = 0;
    for (let i = 0; i < vs.length; i++) {
      const veh = vs[i];
      if (veh.fadeDir === -1) veh.fade -= dt / 1.0;
      if (veh.wait > 150 && veh.fadeDir > 0) {
        veh.fadeDir = -1;
        this.stats.stuck++;
        this.stuckLog.push(this.t);
      }
      const gone = veh.fadeDir === -2 || (veh.fadeDir === -1 && veh.fade <= 0);
      if (gone) {
        this.detach(veh);
        if (veh.fadeDir === -2 || veh.park >= 0) {
          this.stats.arrived++;
          // throughput counts every arrival; times only trips seen from their start
          if (veh.type !== BUS_TYPE) this.tripLog.push({ t: this.t, dur: this.t - veh.born, dist: veh.dist, stand: veh.standT, full: !veh.warm });
        }
        continue;
      }
      if (veh.v < 0.5) waiting++;
      speedSum += veh.v;
      vs[w++] = veh;
    }
    vs.length = w;
    this.stats.waiting = waiting;
    this.stats.avgSpeed = w ? speedSum / w : 0;

    // demand: spawn toward the target count (bounded rate)
    const target = Math.round(this.peakVehicles * demandAt(this.minutes));
    this.spawnBudget = Math.min(6, (this.spawnBudget ?? 0) + dt * Math.max(0.4, target / 160));
    let guard = 0;
    // scheduled buses count toward the volume: each one replaces car trips
    while (this.vehicles.length < target && this.spawnBudget >= 1 && guard++ < 8) {
      const ok = this.rand() < 0.55 ? this.spawnFromGate() : this.spawnFromZone();
      if (ok) this.spawnBudget -= 1;
    }
  }

  /** key figures over the last `win` simulated seconds (finished car trips) */
  kpis(win = 900) {
    const from = this.t - win;
    while (this.tripLog.length && this.tripLog[0].t < from) this.tripLog.shift();
    while (this.stuckLog.length && this.stuckLog[0] < from) this.stuckLog.shift();
    const span = Math.max(60, Math.min(win, this.t - this.kpiStart));
    let dur = 0;
    let dist = 0;
    let stand = 0;
    let full = 0;
    for (const r of this.tripLog) {
      if (!r.full) continue;
      full++;
      dur += r.dur;
      dist += r.dist;
      stand += r.stand;
    }
    const n = this.tripLog.length;
    let jam = 0;
    let slow = 0;
    const dls = this.net.dirlinks;
    for (let i = 0; i < dls.length; i++) {
      const d = dls[i];
      if (d.rank > 3 || this.closed[i]) continue;
      if (this.cong[i] < 0.3) jam += d.sEnd - d.sStart;
      else if (this.cong[i] < 0.55) slow += d.sEnd - d.sStart;
    }
    return {
      span,
      tripsPerHour: (n * 3600) / span,
      avgSpeed: dur > 0 ? (dist / dur) * 3.6 : 0,
      avgTripMin: full ? dur / full / 60 : 0,
      standPerTrip: full ? stand / full : 0,
      stuckPerHour: (this.stuckLog.length * 3600) / span,
      jamKm: jam / 1000,
      slowKm: slow / 1000,
      trips: full,
      // short trips finish first: the averages settle after ~15 simulated minutes
      settling: this.t - this.kpiStart < 900,
    };
  }

  refreshRoute() {
    const r = this.router;
    if (this.routeIdx === 0) {
      // travel time grows as the speed ratio drops (capped: a jam costs ≤ 4×)
      for (let i = 0; i < r.load.length; i++) r.load[i] = Math.min(4, 1 / Math.max(0.25, this.cong[i]));
    }
    r.rebuild(this.routeIdx);
    this.routeIdx = (this.routeIdx + 1) % this.dests.length;
  }

  /** once per simulated second: EMA of the speed ratio on every dirlink */
  updateCongestion(dt) {
    this.congT += dt;
    if (this.congT < 1) return;
    const h = this.congT;
    this.congT = 0;
    const kOcc = 1 - Math.exp(-h / 50); // with traffic: follows within ~1 min
    const kFree = 1 - Math.exp(-h / 140); // empty: recovers more slowly
    const dls = this.net.dirlinks;
    for (let i = 0; i < dls.length; i++) {
      const free = dls[i].speed * 0.85;
      let n = 0;
      let sum = 0;
      for (const arr of this.laneVeh[i]) {
        for (const v of arr) {
          n++;
          sum += Math.min(1, v.v / free);
        }
      }
      this.cong[i] += ((n ? sum / n : 1) - this.cong[i]) * (n ? kOcc : kFree);
    }
  }

  /** advance by dt seconds of simulated time in stable substeps */
  advance(dt, maxStep = 0.2) {
    let left = dt;
    while (left > 1e-6) {
      const h = Math.min(maxStep, left);
      this.step(h);
      left -= h;
    }
  }

  // -------------------------------------------------------------------------
  // render output
  // -------------------------------------------------------------------------
  /** pose of a point `back` meters behind the vehicle front, across tracks */
  sampleAlong(veh, back, out) {
    const net = this.net;
    let s = veh.s - back;
    if (veh.conn >= 0) {
      const c = net.connectors[veh.conn];
      if (s >= 0 || !veh.prev) return samplePose(c.pl, Math.max(0, s), veh.latOff, out);
      return samplePose(veh.prev.pl, Math.max(0, veh.prev.len + s), veh.prev.off, out);
    }
    const d = net.dirlinks[veh.dl];
    const off = d.offs[veh.lane] + veh.latOff;
    if (s >= d.sStart - 0.01 || !veh.prev) return samplePose(d.pl, Math.max(0, s), off, out);
    // rear still inside the junction we came through
    const over = d.sStart - s;
    return samplePose(veh.prev.pl, Math.max(0, veh.prev.len - over), veh.prev.off, out);
  }

  /** writes cars into a Float32Array (stride 8) + ids; returns count */
  writeCars(buf, ids) {
    const a = this.tmp;
    const b = this.tmp2;
    let n = 0;
    for (const veh of this.vehicles) {
      const L = veh.len;
      this.sampleAlong(veh, L * 0.22, a);
      this.sampleAlong(veh, L * 0.78, b);
      const o = n * 8;
      buf[o] = (a.x + b.x) / 2;
      buf[o + 1] = (a.y + b.y) / 2;
      buf[o + 2] = (a.z + b.z) / 2;
      buf[o + 3] = Math.atan2(a.x - b.x, a.z - b.z);
      const hd = Math.hypot(a.x - b.x, a.z - b.z) || 1;
      buf[o + 4] = Math.atan2(a.y - b.y, hd);
      buf[o + 5] = veh.type + veh.color * 0.999;
      const d = veh.conn < 0 ? this.net.dirlinks[veh.dl] : null;
      buf[o + 6] = (veh.brake ? 1 : 0) | (veh.ind < 0 ? 2 : 0) | (veh.ind > 0 ? 4 : 0) | (d && d.tunnel ? 8 : 0);
      buf[o + 7] = veh.fadeDir === -1 ? Math.max(0, veh.fade) : veh.fade;
      ids[n] = veh.id;
      n++;
    }
    return n;
  }

  signalStates(out) {
    for (let i = 0; i < this.net.signals.length; i++) out[i] = this.sigState[i] + 4 * this.sigPhase[i];
    return out;
  }

  // -------------------------------------------------------------------------
  // inspection
  // -------------------------------------------------------------------------
  findVehicle(id) {
    for (const v of this.vehicles) if (v.id === id) return v;
    return null;
  }

  /** route ahead as a polyline (for drawing) */
  routePolyline(veh, maxLen = 2500) {
    const net = this.net;
    const pts = [];
    const p = {};
    const push = (pl, from, to, off) => {
      for (let s = from; s < to; s += 4) {
        samplePose(pl, s, off, p);
        pts.push(p.x, p.y + 0.6, p.z);
      }
      samplePose(pl, to, off, p);
      pts.push(p.x, p.y + 0.6, p.z);
    };
    let total = 0;
    let dl = veh.dl;
    let lane = veh.lane;
    let s = veh.s;
    let mv = veh.mv;
    if (veh.conn >= 0) {
      const c = net.connectors[veh.conn];
      push(c.pl, veh.s, c.pl.len, 0);
      const m = net.movements[c.mv];
      dl = m.out;
      lane = c.outLane;
      s = net.dirlinks[dl].sStart;
      mv = this.peekMovement(veh, dl, lane);
    }
    for (let guard = 0; guard < 200 && total < maxLen; guard++) {
      const d = net.dirlinks[dl];
      const end = veh.park >= 0 && dl === veh.dl ? veh.park : mv >= 0 ? d.sEnd : d.pl.len;
      push(d.pl, s, Math.max(s, end), d.offs[Math.min(lane, d.lanes - 1)]);
      total += end - s;
      if (mv < 0) break;
      const m = net.movements[mv];
      let ci = m.conns[lane];
      if (ci < 0) ci = m.conns.find((x) => x >= 0) ?? -1;
      if (ci < 0) break;
      const c = net.connectors[ci];
      push(c.pl, 0, c.pl.len, 0);
      dl = m.out;
      lane = c.outLane;
      s = net.dirlinks[dl].sStart;
      if (veh.bus) {
        mv = this.peekMovement(veh, dl, lane);
        if (mv < 0) {
          const dd = net.dirlinks[dl];
          push(dd.pl, s, dd.sEnd, dd.offs[Math.min(lane, dd.lanes - 1)]);
          break;
        }
        continue;
      }
      const k = veh.dest >= 0 ? this.routes[veh.variant][veh.dest][dl] : -1;
      if (k === -2) {
        const dd = net.dirlinks[dl];
        push(dd.pl, s, (s + dd.sEnd) / 2, dd.offs[Math.min(lane, dd.lanes - 1)]);
        break;
      }
      mv = k >= 0 ? net.dirlinks[dl].movements[k] : -1;
    }
    return pts;
  }

  inspectAny(kind, id) {
    if (kind === 'link') return this.inspectLink(id);
    if (kind === 'signal') return this.inspectSignal(id);
    if (kind === 'tram') return this.trams?.inspect(id) ?? null;
    if (kind === 'ped') return this.peds?.inspect(id) ?? null;
    return this.inspect(id);
  }

  inspect(id) {
    const veh = this.findVehicle(id);
    if (!veh) return null;
    const net = this.net;
    const d = net.dirlinks[veh.conn >= 0 ? net.movements[net.connectors[veh.conn].mv].out : veh.dl];
    const dest = veh.dest >= 0 ? this.dests[veh.dest] : null;
    let status = 'fährt';
    const bus = veh.bus ? this.buses.info(veh) : null;
    if (bus?.dwelling) status = `hält${bus.nextStop ? ' · ' + bus.nextStop : ' an der Haltestelle'}`;
    else if (veh.park >= 0) status = veh.type === BUS_TYPE ? 'erreicht die Endhaltestelle' : 'sucht Parkplatz';
    else if (veh.v < 0.3) {
      if (d.ctrl >= 0 && this.lightFor(d.ctrl, d.phase) === 2 && veh.conn < 0 && d.sEnd - veh.s < 30) status = 'wartet an roter Ampel';
      else if (veh.go === -1) status = 'wartet auf Vorfahrt';
      else status = 'steht im Stau';
    } else if (veh.acc < -1.2) status = 'bremst';
    return {
      kind: 'car',
      id,
      type: VEHICLE_TYPES[veh.type].name,
      speed: veh.v * 3.6,
      limit: d.speed * 3.6,
      street: d.name,
      dest: bus
        ? `Linie ${bus.line}${bus.to ? ' → ' + bus.to : ''}`
        : dest ? (dest.kind === 'gate' ? `Stadtausfahrt${dest.name ? ' · ' + dest.name : ''}` : dest.name ?? 'Innenstadt') : 'ohne Ziel',
      nextStop: bus && !bus.dwelling ? bus.nextStop : null,
      status,
      wait: veh.wait,
      dist: veh.dist,
      age: this.t - veh.born,
      route: this.routePolyline(veh),
    };
  }
}
