// Bakes the OpenStreetMap data for the map extent into public/data/osm.json,
// so the app starts instantly and doesn't depend on the (often overloaded)
// Overpass servers. Includes the simulation layer: traffic signals, crossings,
// tram routes & stops, turn restrictions, street lamps, trees and POIs.
//
// Usage: node tools/bake-osm.mjs [--from raw-overpass.json] [--out dir]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { buildQuery, trimOSM } from '../src/osm.js';
import { OVERPASS_ENDPOINTS } from '../src/config.js';

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : null;
};

async function download() {
  const query = buildQuery();
  for (let round = 0; round < 4; round++) {
    for (const ep of OVERPASS_ENDPOINTS) {
      const t0 = Date.now();
      try {
        const res = await fetch(ep, {
          method: 'POST',
          body: 'data=' + encodeURIComponent(query),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'wuerzburg3d-bake/1.0' },
          signal: AbortSignal.timeout(240000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        if (!json.elements || json.elements.length < 1000) throw new Error('Antwort unvollständig');
        console.log(`${new URL(ep).host}: ${json.elements.length} Elemente in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
        return json;
      } catch (err) {
        console.warn(`${new URL(ep).host}: ${err.message}`);
      }
    }
    console.log('Alle Server fehlgeschlagen — neuer Versuch in 30 s …');
    await new Promise((r) => setTimeout(r, 30000));
  }
  throw new Error('Overpass nicht erreichbar');
}

const from = arg('--from');
const raw = from ? JSON.parse(readFileSync(from, 'utf8')) : await download();
const trimmed = trimOSM(raw);

const counts = {};
for (const el of trimmed.elements) counts[el.type] = (counts[el.type] ?? 0) + 1;
const outDir = arg('--out') ?? 'public/data';
mkdirSync(outDir, { recursive: true });
const text = JSON.stringify({
  generator: 'wuerzburg3d bake-osm',
  timestamp: raw.osm3s?.timestamp_osm_base ?? new Date().toISOString(),
  copyright: 'Daten © OpenStreetMap-Mitwirkende, ODbL 1.0',
  elements: trimmed.elements,
});
writeFileSync(`${outDir}/osm.json`, text);
console.log(
  `osm.json: ${(text.length / 1e6).toFixed(1)} MB — ` +
    Object.entries(counts).map(([k, v]) => `${v} ${k}s`).join(', ')
);
