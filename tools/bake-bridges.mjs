// Picks the bridges out of the baked LoD2 models and keeps their deck surfaces:
//
//   npm run bake-bridges        # after bake-lod2
//
// The survey models a bridge as a body whose underside lies exactly 1 m below
// the lowest point of its deck, and keeps bridges next to each other in the
// files. A run of such bodies counts as bridges when an OSM bridge crosses one.
//
// Output: public/data/bridges.json, { lod2Buildings, bodies: [{ i: index in
// lod2.json, t: deck triangles, x y z per corner in decimeters }] }
// Data source: Bayerische Vermessungsverwaltung, LoD2 (CC BY 4.0)

import { readFileSync, writeFileSync } from 'node:fs';
import { project } from '../src/geo.js';

const DIR = 'public/data';
const { buildings, vertexCount } = JSON.parse(readFileSync(`${DIR}/lod2.json`, 'utf8'));
const bin = readFileSync(`${DIR}/lod2.bin`);
const pos = new Int16Array(bin.buffer.slice(bin.byteOffset, bin.byteOffset + vertexCount * 6));
const wall = bin.subarray(vertexCount * 10, vertexCount * 11);

/** deck triangles of a body, or null when it is not built like a bridge */
function deckOf(b) {
  const base = Math.round(b.minH * 10);
  const t = [];
  let low = Infinity;
  for (let i = b.s; i < b.s + b.n; i += 3) {
    if (wall[i]) continue;
    const c = Array.from(pos.subarray(i * 3, i * 3 + 9));
    if (Math.max(c[1], c[4], c[7]) < base + 4) continue; // underside
    if (Math.abs((c[3] - c[0]) * (c[8] - c[2]) - (c[6] - c[0]) * (c[5] - c[2])) < 2) continue; // sliver
    low = Math.min(low, c[1], c[4], c[7]);
    t.push(...c);
  }
  return t.length && Math.abs(low - base - 10) <= 0 ? t : null;
}
const decks = buildings.map(deckOf);

function covers(t, x, z) {
  for (let i = 0; i < t.length; i += 9) {
    const [ax, , az, bx, , bz, cx, , cz] = t.slice(i, i + 9);
    const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    const u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
    const v = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
    if (u >= 0 && v >= 0 && u + v <= 1) return true;
  }
  return false;
}

// bodies under an OSM bridge
const crossed = new Set();
const osm = JSON.parse(readFileSync(`${DIR}/osm.json`, 'utf8')).elements;
for (const w of osm) {
  if (!w.geometry || !w.tags?.bridge || w.tags.bridge === 'no' || !(w.tags.highway || w.tags.railway)) continue;
  const g = w.geometry.map((p) => project(p.lon, p.lat));
  for (let i = 1; i < g.length; i++) {
    const n = Math.ceil(Math.hypot(g[i].x - g[i - 1].x, g[i].z - g[i - 1].z) / 3);
    for (let k = 0; k < n; k++) {
      const x = (g[i - 1].x + ((g[i].x - g[i - 1].x) * (k + 0.5)) / n) * 10;
      const z = (g[i - 1].z + ((g[i].z - g[i - 1].z) * (k + 0.5)) / n) * 10;
      decks.forEach((t, bi) => {
        const b = buildings[bi];
        if (!t || crossed.has(bi) || Math.abs(b.cx * 10 - x) > 4000 || Math.abs(b.cz * 10 - z) > 4000) return;
        if (covers(t, x, z)) crossed.add(bi);
      });
    }
  }
}

const bodies = [];
for (let i = 0; i < decks.length; ) {
  let end = i;
  while (end < decks.length && decks[end]) end++;
  if (end === i) {
    i++;
    continue;
  }
  for (let k = i; k < end; k++) if ([...crossed].some((c) => c >= i && c < end)) bodies.push({ i: k, t: decks[k] });
  i = end;
}
writeFileSync(`${DIR}/bridges.json`, JSON.stringify({ source: 'Bayerische Vermessungsverwaltung LoD2 (CC BY 4.0)', lod2Buildings: buildings.length, bodies }));
console.log(`${bodies.length} Brückenbauwerke (${crossed.size} unter OSM-Brücken): ${bodies.map((b) => b.i).join(' ')}`);
