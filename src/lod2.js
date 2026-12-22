// Loader for the baked Bavarian LoD2 building models (tools/bake-lod2.mjs).
// If public/data/lod2.bin exists, these surveyed models (real roof shapes)
// replace the extruded OSM buildings. Shares the OSM building material so
// windows, floodlight and facade detail keep working.
import * as THREE from 'three';
import { LANDMARKS } from './config.js';
import { project, hash01 } from './geo.js';
import { groundY } from './terrain.js';
import { chunkMesh } from './chunks.js';
import { createBuildingMaterial, isStone, windowsAllowed, colorFromTag, tameColor } from './buildings.js';
import { projectRing, pointInRing } from './polyutil.js';
import { dopAlbedo } from './dop.js';
import { ROAD_LIFT } from './roadlayout.js';
import { RoofDetails } from './roofdetails.js';
import { bridgeBuildings } from './bridges.js';

// plaster colors: warm and varied in the old town, mostly pale further out
const toColors = (list) => list.map((c) => new THREE.Color(c));
const OLD_TOWN = toColors([
  0xd6bd92, 0xddd0b4, 0xe2ddd0, 0xd3ad98, 0xc6a48e, 0xdfd0a6, 0xc9c5bb, 0xcbbb9c, 0xbcc0a6, 0xb4b7b4, 0xc99f80, 0xe0d4b0, 0xdbbfa8, 0xbbad94,
]);
const OUTER = toColors([
  0xe2dfd8, 0xdcd6c8, 0xcfcabe, 0xe0d5b8, 0xcdc4b4, 0xc9cac6, 0xd8c3b0, 0xb7b7b2, 0xe6e2da, 0xd5c8a6, 0xc6b096, 0xd9d9d2, 0xaeb2a6, 0xccb9ac,
]);
const RUBBLE = new THREE.Color(0xa09079); // free-standing walls: limestone and sandstone
const ROOF_PALETTE = [0x9a5743, 0x8d4f3d, 0xa05f48, 0x86503f, 0x6e4636, 0x7a5a48, 0x5f5d63].map(
  (c) => new THREE.Color(c)
);
const STONE = new THREE.Color(0xb6a890);
const STONE_ROOF = new THREE.Color(0x77705f);

// Spatial index over OSM footprints so surveyed LoD2 buildings inherit their
// type (church towers must not get the residential window grid …)
function buildTypeIndex(osmBuildings) {
  const CELL = 80;
  const cells = new Map();
  const entries = [];
  for (const b of osmBuildings) {
    const typed = b.type && b.type !== 'yes';
    if (!typed && !b.wallColor) continue;
    const ring = projectRing(b.outer);
    if (ring.length < 3) continue;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const v of ring) {
      minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x);
      minZ = Math.min(minZ, v.y); maxZ = Math.max(maxZ, v.y);
    }
    const idx = entries.push({ ring, minX, maxX, minZ, maxZ, type: typed ? b.type : null, wallColor: b.wallColor }) - 1;
    for (let cx = Math.floor(minX / CELL); cx <= Math.floor(maxX / CELL); cx++) {
      for (let cz = Math.floor(minZ / CELL); cz <= Math.floor(maxZ / CELL); cz++) {
        const key = `${cx}_${cz}`;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(idx);
      }
    }
  }
  return (x, z) => {
    const bucket = cells.get(`${Math.floor(x / CELL)}_${Math.floor(z / CELL)}`);
    if (!bucket) return null;
    for (const i of bucket) {
      const e = entries[i];
      if (x >= e.minX && x <= e.maxX && z >= e.minZ && z <= e.maxZ && pointInRing(x, z, e.ring)) {
        return e;
      }
    }
    return null;
  };
}

// Lays out the window grid of every facade of a building. Wall triangles are
// grouped into facades (same tangent, same plane, no gap between them); u then
// runs in meters from the facade's left end, and the facade gets a whole number
// of bays between two solid corners. The tangent sign is canonicalized so mixed
// source winding can't mirror the grid between the two triangles of one facade,
// and the small building-local values keep float precision.
//
// Written per vertex of a facade: edge = (length, bay width, storey height, eaves
// height of this facade), extra.w = 1 + height of its foot, 0 = no windows.
const CORNER = 0.35; // m of solid wall at least at both ends
function layoutFacades(pos, win, edge, extra, flag, b, { wide, spacing, storey, windows }) {
  const { cx, cz } = b;
  const tris = [];
  for (let t = b.s; t + 2 < b.s + b.n; t += 3) {
    if (!flag[t]) continue;
    // Tangent = the widest horizontal span of the triangle. The normal of a long
    // sliver is mostly rounding noise and would put it on a facade of its own.
    let tx = 1;
    let tz = 0;
    let span = 0;
    for (let k = 0; k < 3; k++) {
      const p = (t + k) * 3;
      const q = (t + ((k + 1) % 3)) * 3;
      const dx = pos[q] - pos[p];
      const dz = pos[q + 2] - pos[p + 2];
      const len = Math.hypot(dx, dz);
      if (len > span) [span, tx, tz] = [len, dx / len, dz / len];
    }
    if (tx < -1e-4 || (Math.abs(tx) <= 1e-4 && tz < 0)) {
      tx = -tx;
      tz = -tz;
    }
    tris.push({ t, tx, tz, span, angle: Math.atan2(tz, tx), plane: 0 });
  }
  // Facades = clusters with tolerance (5° / 0.3 m), not rounded bins: nearly
  // coincident duplicate surfaces in the source data must land in the same
  // facade, or their differing grids z-fight into visible speckle.
  const facades = [];
  tris.sort((p, q) => p.angle - q.angle);
  let i0 = 0;
  for (let i = 1; i <= tris.length; i++) {
    if (i < tris.length && tris[i].angle - tris[i0].angle < 0.087) continue;
    const group = tris.slice(i0, i);
    const [tx, tz] = meanTangent(group);
    for (const g of group) g.plane = (pos[g.t * 3] - cx) * tz - (pos[g.t * 3 + 2] - cz) * tx;
    group.sort((p, q) => p.plane - q.plane);
    let j0 = 0;
    for (let j = 1; j <= group.length; j++) {
      if (j < group.length && group[j].plane - group[j - 1].plane < 0.3) continue;
      splitGaps(group.slice(j0, j), pos, win, cx, cz, facades);
      j0 = j;
    }
    i0 = i;
  }
  // round towers and bays: most of the wall is in narrow strips, one window each
  const length = (f) => f.max - f.min;
  const total = facades.reduce((s, f) => s + length(f), 0);
  const strips = facades.reduce((s, f) => s + (length(f) < 2.7 ? length(f) : 0), 0) > total * 0.6;

  for (const f of facades) {
    const len = length(f);
    let foot = Infinity;
    let left = -Infinity;
    let right = -Infinity;
    for (const { t } of f.tris) {
      for (let i = t; i < t + 3; i++) {
        win[i * 2] -= f.min;
        const u = win[i * 2];
        const v = win[i * 2 + 1];
        foot = Math.min(foot, v);
        if (u < 0.25) left = Math.max(left, v);
        if (u > len - 0.25) right = Math.max(right, v);
      }
    }
    const eave = Math.min(left, right); // gables rise above it
    const narrowest = strips ? 1.6 : wide ? 2.9 : 2.2;
    let bay = len;
    if (!strips || len > 3) {
      const count = Math.max(1, Math.round((len - 2 * CORNER) / spacing));
      bay = Math.max(1.9, (len - 2 * CORNER) / count);
    }
    const open = windows && len >= narrowest && eave - foot > 2.4;
    const e = [len, bay, storey, eave].map(toHalf);
    for (const { t } of f.tris) {
      for (let i = t; i < t + 3; i++) {
        edge.set(e, i * 4);
        extra[i * 4 + 3] = open ? 1 + Math.max(0, foot) : 0;
      }
    }
  }
}

// one shared tangent per facade, long triangles count most: 0.1 m quantization
// tilts the individual ones slightly, which would offset the grid along their diagonal
function meanTangent(group) {
  let tx = 0;
  let tz = 0;
  for (const f of group) {
    tx += f.tx * f.span * f.span;
    tz += f.tz * f.span * f.span;
  }
  const len = Math.hypot(tx, tz);
  return len > 0 ? [tx / len, tz / len] : [1, 0];
}

// walls in one plane but apart from each other (two wings) are separate facades
function splitGaps(group, pos, win, cx, cz, out) {
  const [tx, tz] = meanTangent(group);
  for (const f of group) {
    f.min = Infinity;
    f.max = -Infinity;
    for (let i = f.t; i < f.t + 3; i++) {
      const u = (pos[i * 3] - cx) * tx + (pos[i * 3 + 2] - cz) * tz;
      win[i * 2] = u;
      f.min = Math.min(f.min, u);
      f.max = Math.max(f.max, u);
    }
  }
  group.sort((p, q) => p.min - q.min);
  let cur = null;
  for (const f of group) {
    if (!cur || f.min > cur.max + 0.15) out.push((cur = { tris: [], min: f.min, max: f.max }));
    cur.tris.push(f);
    cur.max = Math.max(cur.max, f.max);
  }
}

// facade style by location/type: 0 old town (shutters, sandstone surrounds,
// shops below), 1 outer districts (modern windows), 2 baroque palaces
const MARKT = project(9.9289, 49.7941);
function facadeStyle(cx, cz, osmType, flood) {
  if (osmType === 'palace' || (flood > 0.35 && isStone(osmType))) return 2;
  return Math.hypot(cx - MARKT.x, cz - MARKT.z) < 950 ? 0 : 1;
}

// Mean footprint width: a long rectangle has area L·w and perimeter 2L, so
// w ≈ 2 · roof area / perimeter. Garden, city and terrace walls come out below
// two meters or so and must not get a window grid.
function meanWidth(qPos, flag, start, count, height) {
  let roof = 0;
  let wall = 0;
  for (let t = start; t + 2 < start + count; t += 3) {
    const a = t * 3;
    const ux = (qPos[a + 3] - qPos[a]) / 10, uy = (qPos[a + 4] - qPos[a + 1]) / 10, uz = (qPos[a + 5] - qPos[a + 2]) / 10;
    const vx = (qPos[a + 6] - qPos[a]) / 10, vy = (qPos[a + 7] - qPos[a + 1]) / 10, vz = (qPos[a + 8] - qPos[a + 2]) / 10;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    if (flag[t]) wall += Math.hypot(nx, nz) / 2;
    else roof += Math.abs(ny) / 2; // plan area
  }
  return wall > 0 ? (2 * roof * height) / wall : Infinity;
}

// Baked roof colors and edge kinds (tools/bake-roofs.mjs). Optional.
async function loadRoofs(url, buildings, triangles) {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length !== buildings * 6 + triangles) return null;
    return { color: buf.subarray(0, buildings * 6), edges: buf.subarray(buildings * 6) };
  } catch {
    return null;
  }
}

const toHalf = THREE.DataUtils.toHalfFloat;
// Distance of every roof vertex to the three edges of its triangle. Interpolated,
// this gives the shader the distance to the ridge, valley or eaves at each pixel.
function setEdgeDistances(edge, pos, t) {
  const P = (k, c) => pos[(t + k) * 3 + c];
  for (let k = 0; k < 3; k++) {
    const a = k;
    const b = (k + 1) % 3;
    const o = (k + 2) % 3;
    const ex = P(b, 0) - P(a, 0), ey = P(b, 1) - P(a, 1), ez = P(b, 2) - P(a, 2);
    const wx = P(o, 0) - P(a, 0), wy = P(o, 1) - P(a, 1), wz = P(o, 2) - P(a, 2);
    const len = Math.hypot(ex, ey, ez);
    if (len < 1e-4) continue;
    edge[(t + o) * 4 + k] = toHalf(Math.hypot(ey * wz - ez * wy, ez * wx - ex * wz, ex * wy - ey * wx) / len);
  }
}

// Finds the eaves and the longest ridge in the baked edge kinds.
function addRoofDetails(details, pos, flag, edges, extra, b, roofC, seed, chimneys) {
  const at = (i) => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];
  const depth = b.eave < 3.2 ? 0.25 : 0.4 + 0.2 * seed;
  let ridge = null;
  for (let t = b.s; t + 2 < b.s + b.n; t += 3) {
    if (flag[t]) continue;
    const bits = edges[Math.floor(t / 3)];
    if (!bits) continue;
    const p = [at(t), at(t + 1), at(t + 2)];
    for (let k = 0; k < 3; k++) {
      const kind = (bits >> (k * 2)) & 3;
      if (kind !== 1 && kind !== 3) continue;
      const [a, c, o] = [p[k], p[(k + 1) % 3], p[(k + 2) % 3]];
      const len = Math.hypot(a[0] - c[0], a[2] - c[2]);
      if (len < 1.2 || Math.abs(a[1] - c[1]) > 0.12 * len) continue; // level edges only
      const run = Math.abs((o[0] - a[0]) * (c[2] - a[2]) - (o[2] - a[2]) * (c[0] - a[0])) / len;
      const rise = o[1] - (a[1] + c[1]) / 2;
      if (kind === 3 && run > 0.5 && rise > 0.5 && rise > 0.3 * run) {
        details.addEaves(a, c, o, roofC, seed, depth);
        // the roof runs on here: no edge line
        for (let i = t; i < t + 3; i++) extra[i * 4 + 3] -= 3 << (k * 2);
      } else if (kind === 1 && rise < -0.3 * run && (!ridge || len > ridge.len)) ridge = { a, b: c, len };
    }
  }
  if (chimneys && ridge && ridge.len > 3) details.addChimneys(ridge, seed);
}

function isFlat(q, i) {
  const a = i * 3;
  const ux = q[a + 3] - q[a], uy = q[a + 4] - q[a + 1], uz = q[a + 5] - q[a + 2];
  const vx = q[a + 6] - q[a], vy = q[a + 7] - q[a + 1], vz = q[a + 8] - q[a + 2];
  const ny = uz * vx - ux * vz;
  return Math.abs(ny) > 0.97 * Math.hypot(uy * vz - uz * vy, ny, ux * vy - uy * vx);
}

// Flat roofs get meters along their longest edge as uv, so the seams of the
// roofing felt run parallel to the building.
function alignFlatRoofs(pos, win, qPos, qFlag, b) {
  let best = 0;
  let dx = 1;
  let dz = 0;
  const flat = [];
  for (let t = b.s; t + 2 < b.s + b.n; t += 3) {
    if (qFlag[t] || !isFlat(qPos, t)) continue;
    flat.push(t);
    for (let k = 0; k < 3; k++) {
      const p = (t + k) * 3;
      const q = (t + ((k + 1) % 3)) * 3;
      const ex = pos[q] - pos[p];
      const ez = pos[q + 2] - pos[p + 2];
      const len = Math.hypot(ex, ez);
      if (len > best) {
        best = len;
        dx = ex / len;
        dz = ez / len;
      }
    }
  }
  for (const t of flat) {
    for (let i = t; i < t + 3; i++) {
      const x = pos[i * 3] - b.cx;
      const z = pos[i * 3 + 2] - b.cz;
      win[i * 2] = x * dx + z * dz;
      win[i * 2 + 1] = -x * dz + z * dx;
    }
  }
}

export async function loadLOD2(baseUrl = '', osmBuildings = [], waterMask = null, tex = null) {
  let meta;
  let bin;
  let roofs = null;
  try {
    const metaRes = await fetch(`${baseUrl}data/lod2.json`);
    if (!metaRes.ok) return null;
    meta = await metaRes.json();
    const binRes = await fetch(`${baseUrl}data/lod2.bin`);
    if (!binRes.ok) return null;
    bin = await binRes.arrayBuffer();
    roofs = await loadRoofs(`${baseUrl}data/roofs.bin`, meta.buildings.length, meta.vertexCount / 3);
  } catch {
    return null;
  }

  const n = meta.vertexCount;
  if (!n || bin.byteLength < n * 11) {
    console.warn('[lod2] Datei unvollständig — nutze OSM-Gebäude');
    return null;
  }
  const qPos = new Int16Array(bin, 0, n * 3);
  const qWin = new Uint16Array(bin, n * 6, n * 2);
  const qFlag = new Uint8Array(bin, n * 10, n);

  const pos = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  const win = new Float32Array(n * 2);
  const extra = new Float32Array(n * 4);
  const style = new Uint8Array(n);
  const edge = new Uint16Array(n * 4); // half floats: setEdgeDistances() for roofs, layoutFacades() for walls
  const details = new RoofDetails();
  const gnd = new Float32Array(n); // street level under each vertex (plinth height)

  const landmarkPts = LANDMARKS.map((lm) => ({ ...project(lm.lon, lm.lat), r: lm.floodRadius }));
  const typeAt = buildTypeIndex(osmBuildings);
  const tmp = new THREE.Color();
  let stoneCount = 0;
  const bridges = bridgeBuildings(meta.buildings.length); // drawn by bridgedecks.js
  let bridgeSkips = 0;
  let wallCount = 0;

  for (let bi = 0; bi < meta.buildings.length; bi++) {
    const b = meta.buildings[bi];
    const seed = hash01(Math.round(b.cx * 7 + b.cz * 13));
    // Align the surveyed base with our (coarser) terrain. Long structures like
    // the fortress walls span slopes, so sample the ground under many vertices
    // and sink the base to the lowest point — buried beats floating.
    let minGround = groundY(b.cx, b.cz);
    let samples = 0;
    let waterHits = 0;
    const stride = Math.max(1, Math.floor(b.n / 32));
    for (let i = b.s; i < b.s + b.n; i += stride) {
      const x = qPos[i * 3] / 10;
      const z = qPos[i * 3 + 2] / 10;
      const g = groundY(x, z);
      if (g < minGround) minGround = g;
      samples++;
      if (waterMask && waterMask(x, z) !== null) waterHits++;
    }
    // bridges are drawn with the roads (deck, piers, parapets), not as buildings
    if (bridges.has(bi) || (samples > 0 && waterHits / samples > 0.4)) {
      bridgeSkips++;
      continue; // vertices stay zeroed → zero-area triangles, invisible
    }
    // deterministic ±3 cm jitter separates coplanar party walls of adjacent
    // row houses — otherwise their differing window patterns z-fight as dither
    const jx = (hash01(Math.round(b.cx * 17 + b.cz * 5)) - 0.5) * 0.06;
    const jz = (hash01(Math.round(b.cx * 3 + b.cz * 29)) - 0.5) * 0.06;
    const yShift = minGround - b.minH - 0.75;
    let flood = 0;
    for (const lm of landmarkPts) {
      const d = Math.hypot(b.cx - lm.x, b.cz - lm.z);
      if (d < lm.r) flood = Math.max(flood, 1 - (d / lm.r) * 0.5);
    }
    // churches & castles: stone look; windows only where real storeys fit
    // (palaces keep their baroque window rows, garden walls get none)
    const osm = typeAt(b.cx, b.cz);
    const osmType = osm?.type ?? null;
    const stone = isStone(osmType);
    if (stone) stoneCount++;
    const isFreeWall = meanWidth(qPos, qFlag, b.s, b.n, b.eave) < 2.4;
    if (isFreeWall) wallCount++;
    const st = facadeStyle(b.cx, b.cz, osmType, flood);
    const palette = st === 1 ? OUTER : OLD_TOWN;
    const tagged = osm?.wallColor && colorFromTag(osm.wallColor);
    const wallC = tmp
      .copy(isFreeWall ? RUBBLE : stone ? STONE : tagged ? tameColor(tagged) : palette[Math.floor(hash01(Math.round(b.cx * 11 + b.cz * 23)) * palette.length)])
      .multiplyScalar(0.8 + hash01(Math.round(b.cx * 31)) * 0.2)
      .clone();
    const roofC = (stone
      ? STONE_ROOF
      : ROOF_PALETTE[Math.floor(hash01(Math.round(b.cz * 17)) * ROOF_PALETTE.length)]
    )
      .clone()
      .multiplyScalar(0.85 + hash01(Math.round(b.cx * 3 + b.cz)) * 0.3);
    const pitchedC = roofs && !stone ? dopAlbedo(new THREE.Color(), roofs.color, bi * 6) : roofC;
    const flatC = roofs ? dopAlbedo(new THREE.Color(), roofs.color, bi * 6 + 3) : roofC;

    let flatFace = false;
    for (let i = b.s; i < b.s + b.n; i++) {
      if ((i - b.s) % 3 === 0) flatFace = !qFlag[i] && isFlat(qPos, i);
      pos[i * 3] = qPos[i * 3] / 10 + jx;
      pos[i * 3 + 1] = qPos[i * 3 + 1] / 10 + yShift;
      pos[i * 3 + 2] = qPos[i * 3 + 2] / 10 + jz;
      const isWall = qFlag[i];
      const c = isWall ? wallC : flatFace ? flatC : pitchedC;
      col[i * 3] = c.r;
      col[i * 3 + 1] = c.g;
      col[i * 3 + 2] = c.b;
      win[i * 2] = qWin[i * 2] / 10;
      win[i * 2 + 1] = qWin[i * 2 + 1] / 10;
      extra[i * 4] = seed;
      extra[i * 4 + 1] = isWall;
      extra[i * 4 + 2] = flood * (isWall ? 1 : 0.7);
      extra[i * 4 + 3] = !isWall && roofs ? roofs.edges[Math.floor(i / 3)] : 0;
      style[i] = st;
      gnd[i] = isWall ? groundY(pos[i * 3], pos[i * 3 + 2]) + ROAD_LIFT : 0;
    }
    for (let t = b.s; t + 2 < b.s + b.n; t += 3) if (!qFlag[t]) setEdgeDistances(edge, pos, t);
    if (roofs) alignFlatRoofs(pos, win, qPos, qFlag, b);
    // the shader picks the same window type from the seed (bayLayer in buildings.js)
    const pick = (seed * 7.77) % 1;
    const wide = st === 2 || (st === 0 ? pick < 0.4 || (pick >= 0.66 && pick < 0.84) : pick >= 0.7);
    const vary = hash01(Math.round(b.cx * 5 + b.cz * 41));
    const storeys = Math.max(1, Math.round((b.eave - 0.9) / (st === 1 ? 2.95 : 3.2)));
    layoutFacades(pos, win, edge, extra, qFlag, b, {
      wide,
      spacing: wide ? 2.7 + vary * 0.7 : 2.2 + vary * 1.1,
      storey: Math.max(2.6, Math.min(3.8, (b.eave - 1.1) / storeys)),
      windows: !isFreeWall && windowsAllowed(osmType, b.eave),
    });
    if (isFreeWall) for (let i = b.s; i < b.s + b.n; i++) if (qFlag[i]) extra[i * 4 + 3] = -1;
    if (roofs && !isFreeWall) addRoofDetails(details, pos, qFlag, roofs.edges, extra, b, pitchedC, seed, !stone && b.eave > 3.5);
  }

  // corrupt source surfaces (2D posLists, parser slips) yield triangles spanning
  // hundreds of meters — collapse anything with an implausibly long edge
  let dropped = 0;
  const MAX_EDGE_SQ = 220 * 220;
  for (let t = 0; t < n; t += 3) {
    let bad = false;
    for (let k = 0; k < 3 && !bad; k++) {
      const a = (t + k) * 3;
      const b = (t + ((k + 1) % 3)) * 3;
      const dx = pos[a] - pos[b];
      const dy = pos[a + 1] - pos[b + 1];
      const dz = pos[a + 2] - pos[b + 2];
      if (dx * dx + dy * dy + dz * dz > MAX_EDGE_SQ) bad = true;
    }
    if (bad) {
      for (let k = 1; k < 3; k++) {
        pos[(t + k) * 3] = pos[t * 3];
        pos[(t + k) * 3 + 1] = pos[t * 3 + 1];
        pos[(t + k) * 3 + 2] = pos[t * 3 + 2];
      }
      dropped++;
    }
  }
  if (dropped) console.info(`[lod2] ${dropped} fehlerhafte Riesen-Dreiecke entfernt`);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('aWin', new THREE.BufferAttribute(win, 2));
  geo.setAttribute('aExtra', new THREE.BufferAttribute(extra, 4));
  geo.setAttribute('aStyle', new THREE.BufferAttribute(style, 1));
  geo.setAttribute('aEdge', new THREE.Float16BufferAttribute(edge, 4));
  geo.setAttribute('aGnd', new THREE.BufferAttribute(gnd, 1));
  geo.computeVertexNormals();

  // Quantization collapses some sliver triangles to zero area; their normals
  // become NaN and a single NaN poisons the whole GTAO/bloom framebuffer.
  const nor = geo.attributes.normal.array;
  let repaired = 0;
  for (let i = 0; i < nor.length; i += 3) {
    if (!Number.isFinite(nor[i]) || !Number.isFinite(nor[i + 1]) || !Number.isFinite(nor[i + 2])) {
      nor[i] = 0;
      nor[i + 1] = 1;
      nor[i + 2] = 0;
      repaired++;
    }
  }
  if (repaired) console.info(`[lod2] ${repaired} degenerierte Normalen repariert`);

  // surveyed surfaces have mixed winding after triangulation — render both sides
  const mesh = new THREE.Mesh(geo, createBuildingMaterial(THREE.DoubleSide, tex, true));
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.name = 'buildings-lod2';
  console.info(
    `[lod2] ${meta.buildings.length} amtliche Gebäudemodelle geladen, ${stoneCount} als Kirche/Turm/Burg, ${wallCount} als Mauer erkannt` +
      (bridgeSkips ? `, ${bridgeSkips} Brückenbauwerke übersprungen` : '')
  );
  const group = chunkMesh(mesh, 300);
  if (details.eaves) group.add(...chunkMesh(details.build(mesh.material), 450).children);
  console.info(`[lod2] ${details.eaves} Dachüberstände, ${details.chimneys} Schornsteine`);
  return { mesh: group, material: mesh.material, count: meta.buildings.length };
}
