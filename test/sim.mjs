// Headless traffic simulation test on the real Würzburg network:
// builds the lane network from the baked OSM snapshot, runs simulated time
// and checks for collisions, gridlock, throughput and step performance.
//
// Usage: node test/sim.mjs [minutesToSimulate=20] [startHour=8]
import { readFileSync, existsSync } from 'node:fs';
import assert from 'node:assert';

globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
globalThis.fetch = async (url) => {
  const path = `public/${String(url).replace(/^.*?data\//, 'data/')}`;
  if (!existsSync(path)) return { ok: false };
  const buf = readFileSync(path);
  return {
    ok: true,
    json: async () => JSON.parse(buf.toString()),
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  };
};

const { loadTerrainData, groundY } = await import('../src/terrain.js');
const { parseOSM } = await import('../src/osm.js');
const { buildRoadNetwork } = await import('../src/sim/network.js');
const { buildTramNetwork } = await import('../src/sim/tramnet.js').catch(() => ({}));
const { buildPedNetwork } = await import('../src/sim/pednet.js').catch(() => ({}));
const { buildBusNetwork } = await import('../src/sim/busnet.js').catch(() => ({}));
const { Simulation } = await import('../src/sim/core.js');

const SIM_MIN = Number(process.argv[2] ?? 20);
const START_H = Number(process.argv[3] ?? 8);

await loadTerrainData('');
const data = parseOSM(JSON.parse(readFileSync('public/data/osm.json', 'utf8')));

let t0 = performance.now();
const net = buildRoadNetwork(data, groundY);
const tBuild = performance.now() - t0;
const conflicts = net.connectors.reduce((s, c) => s + c.conflicts.length, 0);
console.log(
  `network: ${net.nodes.length} nodes, ${net.links.length} links, ${net.dirlinks.length} dirlinks, ` +
    `${net.movements.length} movements, ${net.connectors.length} connectors (${conflicts} conflicts), ` +
    `${net.signals.length} signals, ${net.gates.length} gates, ${net.zones.length} zones — ${tBuild.toFixed(0)} ms`
);
assert(net.dirlinks.length > 1000, 'network too small');
assert(net.signals.length > 20, 'expected signalized junctions');

const tramNet = buildTramNetwork ? buildTramNetwork(data, groundY, net) : null;
if (tramNet) console.log(`trams: ${tramNet.services.length} services, ${tramNet.stops.length} stops`);
const pedNet = buildPedNetwork ? buildPedNetwork(data, groundY, net, tramNet) : null;
if (pedNet) console.log(`peds: ${pedNet.nodes.length} nodes, ${pedNet.edges.length} edges, ${pedNet.dests.length} destinations`);
const busNet = buildBusNetwork ? buildBusNetwork(data, net) : null;
if (busNet) {
  const st = busNet.services.reduce((s, sv) => s + sv.stops.length, 0);
  const km = busNet.services.reduce((s, sv) => s + sv.len, 0) / 1000;
  console.log(`buses: ${busNet.services.length} services (${new Set(busNet.services.map((s) => s.line)).size} lines), ${st} stops, ${km.toFixed(0)} km of route`);
}

t0 = performance.now();
const sim = new Simulation(net, { minutes: START_H * 60, peakVehicles: Number(process.env.PEAK ?? 800), tramNet, pedNet, busNet });
console.log(`sim init (routing + warm start): ${(performance.now() - t0).toFixed(0)} ms, ${sim.vehicles.length} vehicles, ${sim.dests.length} destinations`);

// collision check: vehicles on the same lane/connector must not overlap
function overlaps() {
  let bad = 0;
  const check = (arr) => {
    for (let i = 1; i < arr.length; i++) {
      const gap = arr[i].s - arr[i].len - arr[i - 1].s;
      if (gap < -0.8) bad++;
    }
  };
  for (const lanes of sim.laneVeh) for (const arr of lanes) check(arr);
  for (const arr of sim.connVeh) check(arr);
  return bad;
}

const DT = 0.2;
const steps = Math.round((SIM_MIN * 60) / DT);
let maxOverlap = 0;
let stepMs = 0;
let minCount = Infinity;
for (let i = 0; i < steps; i++) {
  const ts = performance.now();
  sim.step(DT);
  stepMs += performance.now() - ts;
  if (i % 50 === 0) {
    maxOverlap = Math.max(maxOverlap, overlaps());
    minCount = Math.min(minCount, sim.vehicles.length);
  }
  if (i % Math.round(300 / DT) === 0) {
    const h = Math.floor(sim.minutes / 60);
    const m = Math.floor(sim.minutes % 60);
    console.log(
      `  ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}  vehicles ${sim.vehicles.length}  ` +
        `Ø ${(sim.stats.avgSpeed * 3.6).toFixed(1)} km/h  standing ${sim.stats.waiting}  ` +
        `arrived ${sim.stats.arrived}  stuck ${sim.stats.stuck}` +
        (sim.trams ? `  trams ${sim.trams.trams.length}` : '') +
        (sim.buses ? `  buses ${sim.buses.count}` : '') +
        (sim.peds ? `  peds ${sim.peds.peds.length}` : '')
    );
  }
}
// why are long-waiting vehicles waiting?
if (process.env.SIM_DEBUG) {
  const reasons = new Map();
  const where = new Map();
  for (const v of sim.vehicles) {
    if (v.wait < 40) continue;
    let r;
    if (v.conn >= 0) r = 'in junction';
    else {
      const d = net.dirlinks[v.dl];
      const arr = sim.laneVeh[v.dl][v.lane];
      const front = arr[arr.length - 1] === v;
      if (!front) r = 'queued';
      else if (v.mv < 0) r = v.park >= 0 ? 'parking' : 'no movement';
      else if (sim.connFor(v.mv, v.lane) < 0) r = 'wrong lane';
      else if (d.ctrl >= 0 && sim.lightFor(d.ctrl, d.phase) === 2) r = 'red light';
      else r = `blocked (go=${v.go}, dist=${(d.sEnd - v.s).toFixed(1)})`;
      if (front) {
        const key = `${d.name ?? '?'} @node ${d.to}`;
        where.set(key, (where.get(key) ?? 0) + 1);
      }
    }
    reasons.set(r.replace(/dist=.*\)/, 'dist)'), (reasons.get(r.replace(/dist=.*\)/, 'dist)')) ?? 0) + 1);
  }
  console.log('long waits by reason:', Object.fromEntries(reasons));
  console.log('front-of-queue hotspots:', [...where].sort((a, b) => b[1] - a[1]).slice(0, 12));
}
const perStep = stepMs / steps;
console.log(`step: ${perStep.toFixed(2)} ms avg (${sim.vehicles.length} vehicles) → ${(DT * 1000 / perStep).toFixed(0)}× realtime on one core`);
console.log(`max overlapping pairs seen: ${maxOverlap}, stuck removals: ${sim.stats.stuck}, arrivals: ${sim.stats.arrived}`);

assert(sim.stats.arrived > SIM_MIN * 20, 'too few trips completed — traffic not flowing');
assert(sim.stats.avgSpeed * 3.6 > 8, 'average speed too low — gridlock?');
assert(maxOverlap < 12, 'vehicles overlapping');
console.log('\nSimulation test passed.');
