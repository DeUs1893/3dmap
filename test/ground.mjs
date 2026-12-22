// Streets must lie in the ground, not on it: checks the levelled height field
// against the drawn road ribbons, with the real survey and the real city.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

globalThis.fetch = async (url) => {
  const buf = readFileSync(`public/${String(url).replace(/^\.?\//, '')}`);
  return { ok: true, status: 200, json: async () => JSON.parse(buf), arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
};

const { loadTerrainData, groundY, isHighResTerrain } = await import('../src/terrain.js');
const { prepareGround } = await import('../src/groundfield.js');
const { Terrain } = await import('../src/terrainmesh.js');
const { buildLanduse } = await import('../src/landuse.js');
const { buildRoads } = await import('../src/roads.js');
const { loadBridges, bridgeBodies } = await import('../src/bridges.js');
const { parseOSM } = await import('../src/osm.js');
const { project } = await import('../src/geo.js');

await loadTerrainData('');
await loadBridges('');
assert(isHighResTerrain(), 'survey data missing');
assert(bridgeBodies().length > 50, 'surveyed bridges missing');
const osm = parseOSM(JSON.parse(readFileSync('public/data/osm.json')));
const at = project(9.9341, 49.7906); // hill side with streets and paths
const before = groundY(at.x, at.z);
const field = prepareGround({ roads: osm.roads, rails: osm.rails });
assert(field.h.every(Number.isFinite), 'NaN in the ground field');
assert(Math.abs(groundY(at.x, at.z) - before) < 3, 'ground moved too far');

// how far the levelled ground sticks out of a road, sampled across every quad
const { mesh } = buildRoads(osm.roads.filter((r) => !r.bridge && !r.tunnel && !r.profile), osm.rails.filter((r) => !r.bridge && !r.tunnel && !r.profile));
const P = mesh.geometry.attributes.position.array;
const R = mesh.geometry.attributes.aRoad.array;
const I = mesh.geometry.index.array;
let n = 0;
let covered = 0;
let floating = 0;
for (let t = 0; t < I.length; t += 6) {
  const [a, c, b, d] = [I[t], I[t + 1], I[t + 2], I[t + 5]].map((i) => i * 3); // right, right next, left, left next
  if (R[a + 2] === 7) continue; // skirts
  for (const u of [0.25, 0.75]) {
    for (const v of [0.02, 0.35, 0.65, 0.98]) {
      const p = [0, 1, 2].map((m) => (P[a + m] * (1 - v) + P[b + m] * v) * (1 - u) + (P[c + m] * (1 - v) + P[d + m] * v) * u);
      const gap = p[1] - groundY(p[0], p[2]);
      n++;
      if (gap < -0.03) covered++;
      if ((v < 0.1 || v > 0.9) && gap > 0.12) floating++;
    }
  }
}
console.log(`ground above road ${((covered / n) * 100).toFixed(2)} %, road edge floating ${((floating / n) * 200).toFixed(2)} %, ${P.length / 3} road vertices`);
assert(covered / n < 0.03, 'terrain cuts through the roads');
assert(floating / n < 0.012, 'road edges stand above the ground');

// bridges: level decks from bank to bank, and the car drives on what is drawn
const { buildRoadNetwork } = await import('../src/sim/network.js');
const { DriveWorld } = await import('../src/drive/world.js');
const frieden = osm.roads.filter((r) => [1109601610, 22972848, 1014908565].includes(r.id)); // Friedensbrücke
assert.equal(frieden.length, 3);
for (const r of frieden) assert(r.profile.y.every((y) => y > 11 && y < 15), 'Friedensbrücke sags');
const net = buildRoadNetwork(osm, groundY);
const world = new DriveWorld(osm.roads, net, () => null);
let steps = 0;
let off = 0;
let onBridges = 0;
for (const L of net.links) {
  if (L.tunnel) continue;
  const p = L.pl;
  for (let i = 0; i < p.x.length; i++) {
    if (L.bridge) onBridges++;
    if (Math.abs(world.surfaceY(p.x[i], p.z[i], p.y[i]) - p.y[i]) > 0.3) off++;
    if (L.bridge && i && Math.abs(p.y[i] - p.y[i - 1]) > 0.02 + 0.13 * (p.cum[i] - p.cum[i - 1])) steps++;
  }
}
console.log(`${onBridges} lane points on bridges, ${steps} steps, ${off} places where the car would leave the lane`);
assert(onBridges > 500 && steps < 6, 'bridge decks have steps');
assert(off < 90, 'drive mode and traffic disagree on the height');

// tiles: finest ones near the camera, coarse ones far away, everything finite
const t0 = performance.now();
const terrain = new Terrain(field, buildLanduse(osm.greens, field));
const coarse = performance.now() - t0;
terrain.update({ x: at.x, y: groundY(at.x, at.z) + 2, z: at.z }, true);
const shown = terrain.group.children.filter((m) => m.visible);
const area = shown.reduce((s, m) => s + (m.geometry.boundingBox.max.x - m.geometry.boundingBox.min.x) ** 2, 0);
assert.equal(area, (field.maxX - field.minX) * (field.maxZ - field.minZ), 'tiles leave holes or overlap');
assert(shown.every((m) => m.geometry.attributes.position.array.every(Number.isFinite)), 'NaN in a tile');
console.log(`ok ground: ${shown.length} tiles visible, coarse tiles in ${Math.round(coarse)} ms`);
