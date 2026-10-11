// Scheduled buses inside the car simulation: they are ordinary IDM vehicles
// (type Bus) that follow their line's dirlink chain instead of the routing
// tables, stop at the line's stops and leave at the end of the line.
import { VEHICLE_TYPES, BUS_TYPE } from './core.js';

/** headway in minutes for a timetable class at a time of day (Infinity = no service) */
export function headwayAt(kind, minutes) {
  const h = ((minutes / 60) % 24 + 24) % 24;
  if (kind === 'night') return h >= 0.5 && h < 5 ? 60 : Infinity;
  if (h < 5 || h >= 23.5) return Infinity;
  const peak = (h >= 6.5 && h < 9) || (h >= 15.5 && h < 18.5);
  if (kind === 'city') return h < 6 || h >= 20.5 ? 30 : peak ? 10 : 15;
  if (kind === 'regional') return h < 6 || h >= 20 ? 120 : peak ? 30 : 60;
  return h >= 6 && h < 20 ? 120 : Infinity;
}

const AVG_SPEED = 5.5; // m/s incl. stops, for warm start spacing

export class BusSystem {
  constructor(busNet, sim) {
    this.sim = sim;
    this.services = busNet.services;
    this.next = new Float64Array(this.services.length); // sim time (s) of the next departure
    this.count = 0;
  }

  /** timetable restart (clock jump): fresh departures, buses spread along the lines */
  reset(warm) {
    const sim = this.sim;
    for (let i = 0; i < this.services.length; i++) {
      const hw = headwayAt(this.services[i].kind, sim.minutes);
      this.next[i] = sim.t + (Number.isFinite(hw) ? sim.rand() * hw * 60 : 600);
      if (!warm || !Number.isFinite(hw)) continue;
      // buses already under way: one per headway along the line
      const sv = this.services[i];
      const spacing = AVG_SPEED * hw * 60;
      for (let pos = sim.rand() * spacing; pos < sv.len - 60; pos += spacing) this.place(i, pos);
    }
  }

  /** puts a bus `pos` meters along service i (warm start) */
  place(i, pos) {
    const sv = this.services[i];
    const dls = this.sim.net.dirlinks;
    let k = 0;
    while (k < sv.dls.length - 1 && pos > dls[sv.dls[k]].pl.len) pos -= dls[sv.dls[k++]].pl.len;
    const d = dls[sv.dls[k]];
    const L = VEHICLE_TYPES[BUS_TYPE].len;
    const s = Math.max(d.sStart + L, Math.min(d.sEnd - 1, pos));
    if (s > d.sEnd - 1 || !this.sim.laneHasRoom(sv.dls[k], 0, s, L + 6, 10)) return false;
    return this.spawn(i, k, s, d.speed * 0.5, 1);
  }

  spawn(i, k, s, v, fade) {
    const sim = this.sim;
    const sv = this.services[i];
    const veh = sim.makeVehicle(BUS_TYPE, sv.dls[k], 0, s, v, -1, { svc: i, i: k, stop: 0, dwell: 0 });
    // skip stops behind the start position
    const b = veh.bus;
    while (b.stop < sv.stops.length && (sv.stops[b.stop].k < k || (sv.stops[b.stop].k === k && sv.stops[b.stop].s < s + 2))) b.stop++;
    veh.color = sv.regional ? 0.75 : 0.25;
    veh.vf = 0.92;
    veh.fade = fade;
    sim.addVehicle(veh);
    return true;
  }

  step() {
    const sim = this.sim;
    let n = 0;
    for (const v of sim.vehicles) if (v.bus) n++;
    this.count = n;
    for (let i = 0; i < this.services.length; i++) {
      if (sim.t < this.next[i]) continue;
      const sv = this.services[i];
      const hw = headwayAt(sv.kind, sim.minutes);
      if (!Number.isFinite(hw)) {
        this.next[i] = sim.t + 600;
        continue;
      }
      const d = sim.net.dirlinks[sv.dls[0]];
      const L = VEHICLE_TYPES[BUS_TYPE].len;
      const s = d.sStart + L + 0.5;
      if (sim.closed[sv.dls[0]]) {
        this.next[i] += hw * 60; // first street closed: this departure is cancelled
      } else if (s < d.sEnd && sim.laneHasRoom(sv.dls[0], 0, s, L + 2, 18)) {
        this.spawn(i, 0, s, sv.startsAtEdge ? Math.min(d.speed * 0.8, 11) : 0, 0);
        this.next[i] += hw * 60 * (0.9 + sim.rand() * 0.2);
      } else {
        this.next[i] = sim.t + 5; // stop occupied: try again shortly
      }
    }
  }

  /** stop handling, called every step for a bus on a lane (not in a junction) */
  dwell(veh, dt) {
    const sv = this.services[veh.bus.svc];
    const b = veh.bus;
    const st = sv.stops[b.stop];
    if (!st || sv.dls[st.k] !== veh.dl) return;
    if (b.dwell > 0) {
      b.dwell -= dt;
      if (b.dwell <= 0) {
        b.dwell = 0;
        b.stop++;
      }
    } else if (veh.v < 0.3 && st.s - veh.s < 2.5) {
      if (st.s - veh.s < -4) {
        b.stop++; // overshot (queue pushed past): skip it
        return;
      }
      // longer dwell in the rush hour
      const h = (this.sim.minutes / 60) % 24;
      const busy = (h >= 7 && h < 9) || (h >= 16 && h < 18.5) ? 1.35 : 1;
      b.dwell = (8 + this.sim.rand() * 12) * busy;
      if (st.bay && veh.lane === 0) {
        // bus bay: pull out of the lane so traffic flows past
        this.sim.removeFrom(this.sim.laneVeh[veh.dl][veh.lane], veh);
        veh.inBay = true;
        veh.v = 0;
        veh.acc = 0;
        veh.ind = 0;
        veh.brake = 1;
      }
    }
  }

  /** a bus standing in a bay: dwell, then merge back once the lane has a gap */
  bay(veh, dt) {
    const sim = this.sim;
    const b = veh.bus;
    const BAY = 2.9;
    if (b.dwell > 0) {
      b.dwell -= dt;
      veh.latOff = Math.min(BAY, veh.latOff + dt * 1.4);
      veh.wait = 0;
      return;
    }
    veh.ind = -1; // indicating out
    if (veh.latOff < BAY - 0.05) {
      veh.latOff = Math.min(BAY, veh.latOff + dt * 1.4);
      return;
    }
    if (!sim.laneHasRoom(veh.dl, veh.lane, veh.s, veh.len + 4, 22)) return;
    // the lane behind must not be closing in fast
    const arr = sim.laneVeh[veh.dl][veh.lane];
    for (const o of arr) {
      if (o.s < veh.s - veh.len && veh.s - veh.len - o.s < o.v * 2.2) return;
    }
    b.stop++;
    veh.inBay = false;
    veh.brake = 0;
    veh.lcInd = -1;
    sim.insertSorted(arr, veh); // latOff settles back to 0 while it pulls out
  }

  /** current stop target for computeAccel: distance to it (or Infinity) */
  stopAhead(veh) {
    const sv = this.services[veh.bus.svc];
    const st = sv.stops[veh.bus.stop];
    if (!st || sv.dls[st.k] !== veh.dl) return Infinity;
    return st.s - veh.s;
  }

  info(veh) {
    const sv = this.services[veh.bus.svc];
    const st = sv.stops[veh.bus.stop];
    return {
      line: sv.line,
      to: sv.to,
      nextStop: st?.name ?? null,
      dwelling: veh.bus.dwell > 0,
    };
  }
}
