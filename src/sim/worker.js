// Simulation worker: owns the traffic state, advances it on request and
// streams compact pose buffers back to the render thread.
import { Simulation } from './core.js';

let sim = null;
let carCap = 0;
let wantCong = false;

function frame() {
  const n = sim.vehicles.length;
  if (n > carCap) carCap = Math.ceil(n * 1.25) + 64;
  const cars = new Float32Array(carCap * 8);
  const ids = new Int32Array(carCap);
  const count = sim.writeCars(cars, ids);
  const signals = sim.signalStates(new Uint8Array(sim.net.signals.length));
  const out = {
    type: 'frame',
    minutes: sim.minutes,
    count,
    cars,
    ids,
    signals,
    stats: {
      vehicles: count,
      avgSpeed: sim.stats.avgSpeed * 3.6,
      waiting: sim.stats.waiting,
      arrived: sim.stats.arrived,
      stuck: sim.stats.stuck,
      buses: sim.buses?.count ?? 0,
    },
  };
  const transfer = [cars.buffer, ids.buffer, signals.buffer];
  if (sim.trams) {
    const t = sim.trams.write();
    out.trams = t;
    transfer.push(t.buf.buffer, t.ids.buffer);
    out.stats.trams = t.count;
  }
  if (wantCong) {
    // per dirlink: level 0..255, closed flag
    const D = sim.cong.length;
    const c = new Uint8Array(D * 2);
    for (let i = 0; i < D; i++) {
      c[i * 2] = Math.round(sim.cong[i] * 255);
      c[i * 2 + 1] = sim.closed[i] ? 255 : 0;
    }
    out.cong = c;
    transfer.push(c.buffer);
    out.kpi = sim.kpis();
  }
  if (sim.peds) {
    const p = sim.peds.write();
    out.peds = p;
    transfer.push(p.buf.buffer, p.ids.buffer);
    out.stats.peds = p.count;
  }
  postMessage(out, transfer);
}

onmessage = (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'init') {
      const t0 = performance.now();
      sim = new Simulation(msg.net, msg.opts);
      postMessage({ type: 'ready', ms: performance.now() - t0, signals: msg.net.signals.length });
      frame();
    } else if (msg.type === 'advance') {
      const t0 = performance.now();
      // never fall behind more than ~6 simulated minutes per request
      sim.advance(Math.min(msg.dt, 360), msg.dt > 30 ? 0.4 : 0.2);
      sim.lastStepMs = performance.now() - t0;
      frame();
    } else if (msg.type === 'signal') {
      sim.setSignal(msg.si, msg.patch);
      frame();
    } else if (msg.type === 'closure') {
      sim.setClosure(msg.link, msg.on);
      frame();
    } else if (msg.type === 'setClock') {
      sim.setClock(msg.minutes);
      frame();
    } else if (msg.type === 'player') {
      sim.setPlayer(msg.p);
    } else if (msg.type === 'inspect') {
      postMessage({ type: 'inspect', req: msg.req, info: sim.inspectAny(msg.kind, msg.id) });
    } else if (msg.type === 'config') {
      if (msg.peakVehicles) sim.peakVehicles = msg.peakVehicles;
      if (msg.peakPeds && sim.peds) sim.peds.peak = msg.peakPeds;
      if (msg.congestion !== undefined) wantCong = msg.congestion;
    }
  } catch (err) {
    postMessage({ type: 'error', message: err.message, stack: err.stack });
  }
};
