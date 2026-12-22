import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { getMapRect, project } from './geo.js';
import { groundY } from './terrain.js';
import { projectRing, densifyPath, clipPathToRect } from './polyutil.js';
import { weatherize } from './weather.js';
import { isCarRoad, roadLayout, ROAD_LIFT, RAIL_LIFT } from './roadlayout.js';
import { ROAD_RECT_MARGIN } from './groundfield.js';
import { heightOn, profileAt, profileRuns } from './bridges.js';
import { appendBridgeDecks } from './bridgedecks.js';
import { COTANGENT_GLSL } from './textures.js';

const NO_LANES = [0, 0, 0];
const NO_SURF = [-1, 0];

// textured surface per OSM surface tag: 0 asphalt, 1 granite setts, 2 paving
// slabs, 3 gravel/ground (procedural), -1 untextured
export function surfaceCode(road) {
  const s = road.tags?.surface ?? '';
  if (/sett|cobblestone/.test(s)) return 1;
  if (/paving_stones|concrete:plates|paved/.test(s)) return 2;
  if (/gravel|compacted|ground|dirt|grass|earth|unpaved|sand/.test(s)) return 3;
  if (/asphalt|concrete/.test(s)) return 0;
  const hw = road.highway;
  if (hw === 'pedestrian') return 1; // Würzburg's old-town zones: mostly setts
  if (hw === 'footway' || hw === 'steps') return 2;
  if (hw === 'path' || hw === 'track') return 3;
  return 0;
}

const ROAD_COLORS = {
  0: new THREE.Color(0x575b63),
  1: new THREE.Color(0x53575f),
  2: new THREE.Color(0x4d5159),
  3: new THREE.Color(0x46494f),
  4: new THREE.Color(0x5e574a), // pedestrian: warm cobblestone
  5: new THREE.Color(0x3d4046),
  6: new THREE.Color(0x4a463c), // paths: gravel
};
const RAIL_COLOR = new THREE.Color(0x2e2f33);
const BALLAST = new THREE.Color(0x6a6158);
const SKIRT = new THREE.Color(0x4f4d47); // edge of a road where the ground lies lower
const RANK_TRAM = 8; // track set flush into the street
const RANK_RAIL = 9; // ballasted railway track
const MARKT = project(9.9289, 49.7941);

// Asphalt grain, dashed center lines on major roads, edge lines and a light
// curb seam - driven by aRoad = (meters along road, -1..1 across, rank).
function createRoadMaterial(tex) {
  const T = tex?.ground;
  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.92,
    metalness: 0,
    side: THREE.DoubleSide,
  });
  mat.onBeforeCompile = (shader) => {
    if (T) {
      shader.uniforms.uAsA = { value: T.asphalt.albedo };
      shader.uniforms.uAsN = { value: T.asphalt.normal };
      shader.uniforms.uSeA = { value: T.sett.albedo };
      shader.uniforms.uSeN = { value: T.sett.normal };
      shader.uniforms.uSlA = { value: T.slabs.albedo };
      shader.uniforms.uSlN = { value: T.slabs.normal };
    }
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec3 aRoad;
        attribute vec3 aLane;
        attribute vec2 aSurf;
        varying vec3 vRoad;
        varying vec3 vLane;
        varying vec2 vSurf;`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vRoad = aRoad;
        vLane = aLane;
        vSurf = aSurf;`
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
        // roads lie flush in the ground and overlap at junctions: draw them a
        // hair closer to the eye, important ones above minor ones, tracks on top
        float layer = aRoad.z > 7.5 ? 9.0 : max(0.0, 7.0 - aRoad.z + 0.1 * min(8.0, aSurf.y));
        mvPosition.xyz *= 0.9995 - layer * 0.00007;
        gl_Position = projectionMatrix * mvPosition;`
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vRoad;
        varying vec3 vLane;
        varying vec2 vSurf;
        ${T ? 'uniform sampler2D uAsA; uniform sampler2D uAsN; uniform sampler2D uSeA; uniform sampler2D uSeN; uniform sampler2D uSlA; uniform sampler2D uSlN;' : ''}
        ${COTANGENT_GLSL}
        float roadHash(vec2 p) {
          return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
        }`
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        // Blender-baked surfaces: road-aligned uv in meters (u along, v across)
        vec2 rdUv = vec2(vRoad.x, vRoad.y * vSurf.y);
        float rdCode = vSurf.x;
        vec4 rdNrm = vec4(0.5, 0.5, 0.5, 1.0);
        vec2 rdTexUv = rdUv;
        bool rdTex = ${T ? 'rdCode > -0.5 && rdCode < 2.5' : 'false'};
        ${T ? `if (rdTex) {
          vec3 c;
          if (rdCode < 0.5) { rdTexUv = rdUv / 4.0; c = texture2D(uAsA, rdTexUv).rgb * 1.15; rdNrm = texture2D(uAsN, rdTexUv); }
          else if (rdCode < 1.5) { rdTexUv = rdUv / 2.0; c = texture2D(uSeA, rdTexUv).rgb * vec3(1.06, 1.02, 0.96); rdNrm = texture2D(uSeN, rdTexUv); }
          else { rdTexUv = rdUv / 1.8; c = texture2D(uSlA, rdTexUv).rgb * 0.55; rdNrm = texture2D(uSlN, rdTexUv); }
          diffuseColor.rgb = c;
        }` : ''}
        {
          float rank = vRoad.z;
          float u = vRoad.x;
          float v = vRoad.y;
          if (rank < 6.5 && !rdTex) {
            // asphalt / cobble grain
            float grain = 0.92 + 0.16 * roadHash(floor(vec2(u * 1.6, v * 5.0)));
            diffuseColor.rgb *= grain;
            // fine speckle for first-person range, fades with distance
            float nearF = 1.0 - smoothstep(30.0, 160.0, length(vViewPosition));
            if (nearF > 0.01) {
              float fine = roadHash(floor(vec2(u * 7.0, v * 26.0)) + 3.0);
              diffuseColor.rgb *= 1.0 + (fine - 0.5) * 0.15 * nearF;
            }
            // cobble pattern in pedestrian zones
            if (rank > 3.5 && rank < 4.5) {
              float cobble = 0.93 + 0.14 * roadHash(floor(vec2(u * 2.4, v * 8.0)) + 31.0);
              diffuseColor.rgb *= cobble;
            }
          }
          if (rank > 7.5) {
            // rails as thin steel lines (aSurf.y = half ribbon width in meters)
            float lat = abs(v) * vSurf.y;
            float gauge = rank > 8.5 ? 0.74 : 0.5; // half gauge: standard / metre
            float aa = max(fwidth(lat), 1e-4);
            if (rank > 8.5) {
              diffuseColor.rgb *= 0.8 + 0.4 * roadHash(floor(vec2(u * 5.0, v * 9.0)));
              float su = fract(u / 0.6);
              float sa = clamp(fwidth(u / 0.6), 1e-4, 1.0);
              float sleeper = smoothstep(0.0, sa, su) * (1.0 - smoothstep(0.42, 0.42 + sa, su));
              sleeper = mix(sleeper, 0.42, smoothstep(0.3, 0.8, sa)) * (1.0 - smoothstep(1.25 - aa, 1.25 + aa, lat));
              diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.2, 0.19, 0.175), sleeper * 0.8);
            }
            float hw = 0.036;
            float dr = abs(lat - gauge);
            // keep the painted width when a rail gets thinner than a pixel
            float cover = min(1.0, 2.0 * hw / aa);
            float groove = (1.0 - smoothstep(hw * 2.0, hw * 2.0 + aa, dr)) * cover;
            float rail = (1.0 - smoothstep(hw, hw + aa, dr)) * cover;
            diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.45, groove);
            diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.3, 0.3, 0.31), rail * 0.85);
          }
          if (rank < 6.5) {
            // lane markings matching the simulated lanes (vLane = lanes fwd,
            // lanes bwd, lane width in v units): direction divider, dashed
            // lane separators (3 m line / 6 m gap), edge lines on primaries
            float nF = vLane.x;
            float nB = vLane.y;
            float lw = vLane.z;
            if (rank < 2.5 && nF + nB > 0.5) {
              float fw = max(fwidth(v), 1e-4);
              float hw = 0.019 * lw;
              float dash = step(fract(u / 9.0), 0.34);
              float mark = 0.0;
              float vd = (nB - nF) * 0.5 * lw;
              if (nF > 0.5 && nB > 0.5) {
                float solid = step(3.5, nF + nB);
                float d = 1.0 - smoothstep(hw - fw, hw + fw, abs(v - vd));
                mark = max(mark, d * mix(dash, 1.0, solid));
              }
              for (int k = 1; k < 4; k++) {
                float fk = float(k);
                if (fk < nF) mark = max(mark, (1.0 - smoothstep(hw - fw, hw + fw, abs(v - (vd + fk * lw)))) * dash);
                if (fk < nB) mark = max(mark, (1.0 - smoothstep(hw - fw, hw + fw, abs(v - (vd - fk * lw)))) * dash);
              }
              if (rank < 1.5) {
                float edgeV = (nF + nB) * 0.5 * lw - hw * 1.5;
                mark = max(mark, 1.0 - smoothstep(hw - fw, hw + fw, abs(abs(v) - edgeV)));
              }
              diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.74, 0.74, 0.69), mark * 0.85);
            }
            // gutter along the curb: a darker band where dirt and water collect
            float curb = smoothstep(0.88, 0.99, abs(v));
            diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * (rdTex ? 0.7 : 1.45) + vec3(rdTex ? 0.0 : 0.025), curb * 0.65);
          }
        }`
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        if (vLane.z < -0.5) normal = normalize(vNormal); // the edge is lit from above on both sides
        if (rdTex) {
          mat3 rdTbn = cotangentFrame(normal, -vViewPosition, rdTexUv);
          float rdNear = 1.0 - smoothstep(60.0, 260.0, length(vViewPosition));
          normal = normalize(rdTbn * unpackNormalRG(rdNrm, rdNear * (rdCode > 0.5 && rdCode < 1.5 ? 1.0 : 0.8)));
        }`
      );
  };
  mat.customProgramCacheKey = () => `roads-${T ? 'tex' : 'proc'}-v6`;
  // roads read as plowed: thinner, patchier snow than roofs and meadows
  return weatherize(mat, { snow: true, snowMul: 0.55, wet: true });
}

/**
 * Unit vectors to the right of a path at every point (miter-averaged).
 * before/after: directions in which the road arrives and goes on, if it does.
 */
function sideVectors(pts, before = null, after = null) {
  return pts.map((_, i) => {
    const on = i === 0 ? before : i === pts.length - 1 ? after : null;
    if (on && pts.length > 1) {
      const own = direction(pts[i ? i - 1 : 0], pts[i || 1]);
      const l = Math.hypot(own.x + on.x, own.y + on.y);
      if (l > 0.5) return { x: -(own.y + on.y) / l, z: (own.x + on.x) / l };
    }
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    return { x: -(b.y - a.y) / len, z: (b.x - a.x) / len };
  });
}

function direction(a, b) {
  const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  return { x: (b.x - a.x) / l, y: (b.y - a.y) / l };
}

/**
 * OSM splits roads into many ways. For both ends of every way: the direction
 * in which the road goes on, so that edges and lane lines meet without a jog.
 */
function continuations(ways) {
  const ends = new Map(); // node → [{ way, end, dir }], dir pointing away from the node
  for (const way of ways) {
    const pts = projectRing(way.path);
    if (way.tunnel || !way.nodes || pts.length < 2 || way.nodes.length !== pts.length) continue;
    const n = pts.length - 1;
    for (const [end, a, b] of [[0, pts[0], pts[1]], [1, pts[n], pts[n - 1]]]) {
      const node = way.nodes[end ? n : 0];
      if (!ends.has(node)) ends.set(node, []);
      ends.get(node).push({ way, end, kind: way.highway ? (way.rank <= 3 ? 0 : 1) : way.tram ? 2 : 3, dir: direction(a, b) });
    }
  }
  const out = new Map(ways.map((w) => [w, [null, null]]));
  for (const list of ends.values()) {
    const partner = (e) => {
      let best = null;
      let cos = -0.7;
      for (const o of list) {
        const c = o.dir.x * e.dir.x + o.dir.y * e.dir.y;
        if (o !== e && o.kind === e.kind && c < cos) [best, cos] = [o, c];
      }
      return best;
    };
    for (const e of list) {
      const o = partner(e);
      if (o && partner(o) === e) out.get(e.way)[e.end] = e.end ? o.dir : { x: -o.dir.x, y: -o.dir.y };
    }
  }
  return out;
}

/**
 * A road lying in the ground: points close enough together that both edges
 * follow it within 1 cm, no more than needed on even stretches.
 * Returns { pts, ys: [right edge, left edge][] }.
 */
function layOnGround(piece, half, lift, heightAt = groundY, before = null, after = null) {
  const pts = densifyPath(piece, 3);
  const side = sideVectors(pts, before, after);
  const ys = pts.map((p, i) => [1, -1].map((s) => heightAt(p.x + side[i].x * half * s, p.y + side[i].z * half * s) + lift));
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  // bends stay
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1];
    const b = pts[i + 1];
    const c = pts[i];
    if (Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) > 0.02 * Math.hypot(b.x - a.x, b.y - a.y)) keep[i] = 1;
  }
  const split = (from, to) => {
    let worst = 0.01;
    let at = -1;
    const len = pts[from].distanceTo(pts[to]) || 1;
    for (let i = from + 1; i < to; i++) {
      const t = pts[from].distanceTo(pts[i]) / len;
      for (const s of [0, 1]) {
        const e = Math.abs(ys[i][s] - ys[from][s] - (ys[to][s] - ys[from][s]) * t);
        if (e > worst) [worst, at] = [e, i];
      }
    }
    if (at < 0) return;
    keep[at] = 1;
    split(from, at);
    split(at, to);
  };
  let last = 0;
  for (let i = 1; i < pts.length; i++) {
    if (!keep[i]) continue;
    split(last, i);
    last = i;
  }
  return { pts: pts.filter((_, i) => keep[i]), ys: ys.filter((_, i) => keep[i]), side: side.filter((_, i) => keep[i]) };
}

// Where two roads overlap, the more important one lies on top, then the wider
// one: half a centimeter per rank decides it up close, the shader's depth
// layers further away.
const ribbonLift = (road) => ROAD_LIFT + 0.005 * (1.5 - road.rank) + 0.001 * Math.min(8, road.width / 2);

/** @param ys height per point, or [right, left] per point */
function appendRibbon(arrays, pts, ys, width, color, withSkirts, rank = 7, laneInfo = NO_LANES, surfInfo = NO_SURF, side = sideVectors(pts)) {
  const { pos, col, idx, road, lane, surf } = arrays;
  const n = pts.length;
  if (n < 2) return;
  const half = width / 2;
  const start = pos.length / 3;

  let u = 0;
  for (let i = 0; i < n; i++) {
    const px = side[i].x;
    const pz = side[i].z;
    const [yr, yl] = Array.isArray(ys[i]) ? ys[i] : [ys[i], ys[i]];
    if (i > 0) u += pts[i].distanceTo(pts[i - 1]);
    pos.push(pts[i].x + px * half, yr, pts[i].y + pz * half);
    pos.push(pts[i].x - px * half, yl, pts[i].y - pz * half);
    col.push(color.r, color.g, color.b, color.r, color.g, color.b);
    road.push(u, 1, rank, u, -1, rank);
    lane.push(...laneInfo, ...laneInfo);
    surf.push(...surfInfo, ...surfInfo);
  }
  for (let i = 0; i < n - 1; i++) {
    const a = start + i * 2;
    idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
  }

  if (withSkirts) {
    // skirts down into the terrain: far away the ground is drawn coarser and
    // dips below the roads
    for (const side of [0, 1]) {
      const s0 = pos.length / 3;
      for (let i = 0; i < n; i++) {
        const topIdx = (start + i * 2 + side) * 3;
        const x = pos[topIdx];
        const y = pos[topIdx + 1];
        const z = pos[topIdx + 2];
        arrays.edge[pos.length / 3] = arrays.edge[pos.length / 3 + 1] = 1;
        // starts just below the surface, or it shows as a dark seam where two roads overlap
        pos.push(x, y - 0.035, z, x, y - 0.8, z);
        col.push(
          SKIRT.r, SKIRT.g, SKIRT.b,
          SKIRT.r * 0.6, SKIRT.g * 0.6, SKIRT.b * 0.6
        );
        road.push(0, 0, 7, 0, 0, 7);
        lane.push(0, 0, -1, 0, 0, -1);
        surf.push(-1, 0, -1, 0);
      }
      for (let i = 0; i < n - 1; i++) {
        const a = s0 + i * 2;
        // front faces look outwards: seen from behind, ambient occlusion turns them black
        if (side === 0) idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
        else idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
      }
    }
  }
}

export function buildRoads(roads, rails, tex = null) {
  const arrays = { pos: [], col: [], idx: [], road: [], lane: [], surf: [], edge: [] };
  const rect = getMapRect(ROAD_RECT_MARGIN);

  const statueSpots = [];
  // stretches of a way: { pts, ys, deck }
  const goesOn = new Map([...continuations(roads), ...continuations(rails)]);
  const stretches = (way, half, lift) => {
    const out = [];
    const lay = (path, height, deck, before, after) => {
      for (const piece of clipPathToRect(path, rect)) {
        if (piece.length < 2) continue;
        // where the map ends nothing goes on
        const b = piece[0].distanceTo(path[0]) < 0.01 ? before : null;
        const a = piece[piece.length - 1].distanceTo(path[path.length - 1]) < 0.01 ? after : null;
        out.push({ ...layOnGround(piece, half, lift, height, b, a), deck });
      }
    };
    const [before, after] = goesOn.get(way);
    if (!way.profile) {
      lay(projectRing(way.path), groundY, false, before, after);
      return out;
    }
    const p = way.profile;
    for (const { deck, from, to } of profileRuns(p)) {
      const run = [];
      const at = (i) => new THREE.Vector2(p.x[i], p.z[i]);
      for (let i = from; i <= to; i++) run.push(at(i));
      const b = from > 0 ? direction(at(from - 1), at(from)) : before;
      const a = to < p.x.length - 1 ? direction(at(to), at(to + 1)) : after;
      // decks reach a little into the next stretch: no wedge-shaped gap in bends
      if (deck) {
        const m = run.length - 1;
        const [u, v] = [run[0].clone().sub(run[1]).setLength(0.4), run[m].clone().sub(run[m - 1]).setLength(0.4)];
        run[0].add(u);
        run[m].add(v);
      }
      const height = deck ? (x, z) => profileAt(way, x, z).y : (x, z) => Math.max(heightOn(way, x, z, groundY), groundY(x, z));
      lay(run, height, deck, b, a);
    }
    return out;
  };
  for (const road of roads) {
    if (road.tunnel) continue;
    const color = ROAD_COLORS[road.rank] ?? ROAD_COLORS[5];
    let laneInfo = NO_LANES;
    if (road.tags && isCarRoad(road.tags)) {
      const lay = roadLayout(road.tags);
      laneInfo = [lay.lanesF, lay.lanesB, lay.laneWidth / (road.width / 2)];
    }
    for (const { pts, ys, side, deck } of stretches(road, road.width / 2, ribbonLift(road))) {
      if (pts.length < 2) continue;
      appendRibbon(arrays, pts, ys, road.width, color, !deck, road.rank, laneInfo, [surfaceCode(road), road.width / 2], side);
      if (deck && /^Alte Mainbr/i.test(road.name ?? '')) collectStatueSpots(statueSpots, pts, ys.map((y) => y[0]), road.width);
    }
  }

  for (const rail of rails) {
    if (rail.tunnel) continue;
    for (const { pts, ys, side, deck } of stretches(rail, rail.tram ? 1.2 : 1.8, RAIL_LIFT)) {
      if (pts.length < 2) continue;
      if (rail.tram) {
        // the track bed follows the street: setts in the old town, asphalt outside
        const mid = pts[pts.length >> 1];
        const setts = Math.hypot(mid.x - MARKT.x, mid.y - MARKT.z) < 750;
        appendRibbon(arrays, pts, ys, 2.4, RAIL_COLOR, !deck, RANK_TRAM, NO_LANES, [setts ? 1 : 0, 1.2], side);
      } else {
        appendRibbon(arrays, pts, ys, 3.6, BALLAST, !deck, RANK_RAIL, NO_LANES, [-1, 1.8], side);
      }
    }
  }
  appendBridgeDecks(arrays, roads, rails);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(arrays.pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(arrays.col, 3));
  geo.setAttribute('aRoad', new THREE.Float32BufferAttribute(arrays.road, 3));
  geo.setAttribute('aLane', new THREE.Float32BufferAttribute(arrays.lane, 3));
  geo.setAttribute('aSurf', new THREE.Float32BufferAttribute(arrays.surf, 2));
  geo.setIndex(arrays.idx);
  geo.computeVertexNormals();
  // light the few centimeters of edge like the road, or it draws a black outline
  const nor = geo.attributes.normal;
  for (let i = 0; i < nor.count; i++) if (arrays.edge[i]) nor.setXYZ(i, 0, 1, 0);

  const mat = createRoadMaterial(tex);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.name = 'roads';
  return { mesh, statues: buildStatues(statueSpots) };
}

// The Alte Mainbrücke's twelve bridge saints, alternating sides every ~16 m
function collectStatueSpots(spots, pts, ys, width) {
  const lengths = [0];
  for (let i = 1; i < pts.length; i++) lengths.push(lengths[i - 1] + pts[i].distanceTo(pts[i - 1]));
  const total = lengths[lengths.length - 1];
  if (total < 60) return;
  let side = 1;
  for (let s = 18; s < total - 14; s += 16) {
    let i = 1;
    while (i < lengths.length - 1 && lengths[i] < s) i++;
    const t = (s - lengths[i - 1]) / Math.max(0.001, lengths[i] - lengths[i - 1]);
    const x = pts[i - 1].x + (pts[i].x - pts[i - 1].x) * t;
    const z = pts[i - 1].y + (pts[i].y - pts[i - 1].y) * t;
    const deckY = ys[i - 1] + (ys[i] - ys[i - 1]) * t;
    let dx = pts[i].x - pts[i - 1].x;
    let dz = pts[i].y - pts[i - 1].y;
    const len = Math.hypot(dx, dz) || 1;
    spots.push({
      x: x + (-dz / len) * (width / 2 - 0.4) * side,
      z: z + (dx / len) * (width / 2 - 0.4) * side,
      y: deckY,
      rot: Math.atan2(dx, dz) + (side > 0 ? Math.PI : 0),
    });
    side = -side;
  }
}

function buildStatues(spots) {
  if (!spots.length) return null;
  const pedestal = new THREE.BoxGeometry(1.0, 2.6, 1.0).translate(0, 1.3, 0);
  const figure = new THREE.CapsuleGeometry(0.38, 1.5, 4, 8).translate(0, 3.7, 0);
  const geo = mergeGeometries([pedestal, figure]);
  const mat = new THREE.MeshStandardMaterial({
    color: 0xa99d88,
    roughness: 0.9,
    metalness: 0,
    emissive: 0x1a1208,
    emissiveIntensity: 1,
  });
  const mesh = new THREE.InstancedMesh(geo, mat, spots.length);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < spots.length; i++) {
    const s = spots[i];
    dummy.position.set(s.x, s.y, s.z);
    dummy.rotation.set(0, s.rot, 0);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  }
  mesh.castShadow = true;
  mesh.name = 'statues';
  return mesh;
}
