// Bakes the tree cadastre of the city (species, height, crown width of about
// 43,000 public trees) into a compact list for the map area.
//
//   npm run bake-trees                       # downloads the dataset
//   node tools/bake-trees.mjs --from <file>  # converts a downloaded JSON export
//   node tools/bake-trees.mjs --out <dir>    # output dir (default public/data)
//
// Output: trees.json { genera, trees: flat [lon, lat, genus, height, crown, girth, …] }
//   lon/lat in 1e-6 degrees relative to `origin`, height and crown in meters,
//   girth (circumference) in cm; 0 = unknown
// Data source: Stadt Würzburg, Fachabteilung Gartenamt — Baumkataster (dl-de/by-2-0)
// https://opendata.wuerzburg.de/explore/dataset/baumkataster_stadt_wuerzburg/

import { readFileSync, writeFileSync } from 'node:fs';
import { MAP_BBOX } from '../src/config.js';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
};
const URL_EXPORT = 'https://opendata.wuerzburg.de/api/explore/v2.1/catalog/datasets/baumkataster_stadt_wuerzburg/exports/json';
const PAD = 0.009; // the terrain reaches beyond the map box

let rows;
if (arg('--from')) {
  rows = JSON.parse(readFileSync(arg('--from'), 'utf8'));
} else {
  const res = await fetch(URL_EXPORT);
  if (!res.ok) throw new Error(`Baumkataster: HTTP ${res.status}`);
  rows = await res.json();
}

const genera = [];
const index = new Map();
const trees = [];
let skipped = 0;
// a few records carry obvious typing errors (81 m tall)
const sane = (v, max) => (v > 0 && v <= max ? Math.round(v) : 0);
for (const r of rows) {
  const p = r.geo_punkt;
  if (!p || p.lon < MAP_BBOX.west - PAD || p.lon > MAP_BBOX.east + PAD || p.lat < MAP_BBOX.south - PAD || p.lat > MAP_BBOX.north + PAD) continue;
  const genus = (r.baumart_la ?? '').trim().split(/\s+/)[0];
  if (/^(Gehölz|Hecke|Strauch)/i.test(genus)) {
    skipped++; // shrub areas, not single trees
    continue;
  }
  const g = /^[A-Z][a-z]+$/.test(genus) && genus !== 'Unbekannt' ? genus : r.baumtyp === 'Nadelbaum' ? 'Pinus' : '';
  if (!index.has(g)) {
    index.set(g, genera.length);
    genera.push(g);
  }
  trees.push(
    Math.round((p.lon - MAP_BBOX.west) * 1e6),
    Math.round((p.lat - MAP_BBOX.south) * 1e6),
    index.get(g),
    sane(r.baumhoehe, 45),
    sane(r.kronenbrei, 30),
    sane(r.stammumfan, 700)
  );
}
const out = { source: 'Stadt Würzburg, Gartenamt: Baumkataster (dl-de/by-2-0)', origin: [MAP_BBOX.west, MAP_BBOX.south], genera, trees };
const file = `${arg('--out', 'public/data')}/trees.json`;
writeFileSync(file, JSON.stringify(out));
console.log(`${trees.length / 6} Bäume, ${genera.length} Gattungen, ${skipped} Gehölzflächen ausgelassen → ${file}`);
