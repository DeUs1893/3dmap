// Street furniture on the traffic network: lamps moved off the carriageway,
// give-way and stop signs at the mapped positions, bus shelters at the stops
// and parked cars filling the car parks. Everything is instanced and static;
// each piece also registers a collision shape for the player's car.
import * as THREE from 'three';
import { castUpToCascade } from './lighting.js';
import { NO_MIRROR } from './water.js';
import { project } from './geo.js';
import { groundY } from './terrain.js';
import { projectRing, pointInRing, ringArea } from './polyutil.js';
import { samplePose } from './sim/geom.js';
import { CURB_H, ROAD_LIFT } from './roadlayout.js';

const CELL = 40;

/** ground height beside a lane, or the deck when the lane is on a bridge */
function onDeck(x, z, laneY) {
  const g = groundY(x, z);
  return laneY - ROAD_LIFT - g > 0.8 ? laneY - ROAD_LIFT : g;
}

/** static collision shapes (capsules) in a grid */
export class StaticObstacles {
  constructor() {
    this.grid = new Map();
    this.count = 0;
  }
  add(x, z, yaw, hl, r) {
    const k = Math.floor(x / CELL) * 4096 + Math.floor(z / CELL);
    let cell = this.grid.get(k);
    if (!cell) this.grid.set(k, (cell = []));
    cell.push({ x, z, yaw, hl, r });
    this.count++;
  }
  near(x, z, out) {
    const cx = Math.floor(x / CELL);
    const cz = Math.floor(z / CELL);
    for (let ix = cx - 1; ix <= cx + 1; ix++) {
      for (let iz = cz - 1; iz <= cz + 1; iz++) {
        const cell = this.grid.get(ix * 4096 + iz);
        if (!cell) continue;
        for (const o of cell) if (Math.abs(o.x - x) < 16 && Math.abs(o.z - z) < 16) out.push(o);
      }
    }
    return out;
  }
}

/**
 * Lamps standing inside a carriageway (mapped a little off, or generated
 * from a narrower road width) move out to the kerb line.
 */
export function clearLampsOffRoads(lamps, world, obstacles) {
  let moved = 0;
  for (const l of lamps) {
    const n = world.nearestLane(l.x, l.z, 16);
    if (n) {
      const lat = (l.x - n.cx) * -n.hz + (l.z - n.cz) * n.hx; // + = right of the lane's travel direction
      const want = n.halfWidth + 0.55;
      if (Math.abs(lat) < want) {
        const sgn = lat < 0 ? -1 : 1;
        l.x = n.cx + -n.hz * sgn * want;
        l.z = n.cz + n.hx * sgn * want;
        l.y = onDeck(l.x, l.z, n.y);
        // the arm of a modern mast reaches over the road
        if (!l.classic) l.yaw = Math.atan2(n.hx * sgn, n.hz * sgn);
        moved++;
      }
    }
    obstacles.add(l.x, l.z, 0, 0, 0.14);
  }
  return moved;
}

const tmpM = new THREE.Matrix4();
const tmpQ = new THREE.Quaternion();
const tmpP = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const ONE = new THREE.Vector3(1, 1, 1);

function instanced(scene, geo, mat, list, name) {
  if (!geo || !list.length) return null;
  const mesh = new THREE.InstancedMesh(geo, mat, list.length);
  list.forEach((s, i) => {
    tmpM.compose(tmpP.set(s.x, s.y, s.z), tmpQ.setFromAxisAngle(UP, s.yaw), ONE);
    mesh.setMatrixAt(i, tmpM);
  });
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.layers.set(NO_MIRROR);
  castUpToCascade(mesh, 1);
  mesh.name = name;
  scene.add(mesh);
  return mesh;
}

/**
 * Signs and shelters.
 * @param models street.glb geometries (sign_giveway, sign_stop, bus_shelter)
 */
export function buildStreetFurniture(scene, models, data, net, world, blockedAt, obstacles, material) {
  const pose = {};
  const signs = { give_way: [], stop: [] };
  const shelters = [];
  const taken = [];
  for (const pt of data.points) {
    const hw = pt.tags.highway;
    if (hw !== 'give_way' && hw !== 'stop' && hw !== 'bus_stop') continue;
    const p = project(pt.lon, pt.lat);
    const n = world.nearestLane(p.x, p.z, hw === 'bus_stop' ? 16 : 8);
    if (!n) continue;
    let d = net.dirlinks[n.di];
    if (hw === 'bus_stop') {
      // on the side of the road the stop is mapped on, open toward the street
      const lat = (p.x - n.cx) * -n.hz + (p.z - n.cz) * n.hx;
      const sgn = lat < 0 ? -1 : 1;
      const off = n.halfWidth + 1.55;
      const x = n.cx + -n.hz * sgn * off;
      const z = n.cz + n.hx * sgn * off;
      if (blockedAt(x, z) || taken.some((t) => Math.hypot(t.x - x, t.z - z) < 14)) continue;
      taken.push({ x, z });
      // model: open side = +Z → point it at the road
      const yaw = Math.atan2(n.hz * sgn, -n.hx * sgn);
      shelters.push({ x, y: onDeck(x, z, n.y) + ROAD_LIFT + CURB_H, z, yaw });
      obstacles.add(x, z, Math.atan2(n.hx, n.hz), 1.5, 0.8);
      continue;
    }
    // the approach the sign belongs to: the direction that ends within ~35 m
    let s = n.s;
    if (d.pl.len - s > 35) {
      const L = net.links[d.link];
      const other = L.dl[0] === n.di ? L.dl[1] : L.dl[0];
      if (other < 0 || s > 35) continue;
      d = net.dirlinks[other];
      s = d.pl.len - s;
    }
    samplePose(d.pl, s, n.halfWidth + 0.55, pose);
    if (blockedAt(pose.x, pose.z)) continue;
    // faces the traffic driving toward the junction
    signs[hw].push({ x: pose.x, y: onDeck(pose.x, pose.z, pose.y), z: pose.z, yaw: Math.atan2(-pose.hx, -pose.hz) });
    obstacles.add(pose.x, pose.z, 0, 0, 0.1);
  }
  instanced(scene, models.sign_giveway, material, signs.give_way, 'signs-giveway');
  instanced(scene, models.sign_stop, material, signs.stop, 'signs-stop');
  instanced(scene, models.bus_shelter, material, shelters, 'bus-shelters');
  return { giveWay: signs.give_way.length, stop: signs.stop.length, shelters: shelters.length };
}

// realistic body colors, mostly greys
const PARK_PAINT = [0xd8dadc, 0x2b2d30, 0x9ea2a6, 0x5d6166, 0xf1f1ee, 0x2b2d30, 0x9ea2a6, 0x1f3557, 0x7a1b1b, 0x34452f, 0x3d6f8f, 0xd8dadc].map(
  (c) => new THREE.Color(c)
);

/**
 * Parked cars in the mapped car parks: double rows along the longest edge
 * with a driving aisle between them, about two thirds of the bays taken.
 * @param geos [{ geo, len, width }] car bodies (the far-LOD models are plenty)
 */
export function buildParkedCars(scene, geos, vehicleMaterial, greens, world, blockedAt, obstacles, max = 3200) {
  const spots = [];
  let seed = 1234567;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (const g of greens) {
    if (g.kind !== 'parking' || spots.length >= max) continue;
    const ring = projectRing(g.outer);
    if (ring.length < 3 || Math.abs(ringArea(ring)) < 140) continue;
    // axes: u along the longest edge, v across
    let ux = 1;
    let uz = 0;
    let best = 0;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      const l = Math.hypot(b.x - a.x, b.y - a.y);
      if (l > best) {
        best = l;
        ux = (b.x - a.x) / l;
        uz = (b.y - a.y) / l;
      }
    }
    const vx = -uz;
    const vz = ux;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const p of ring) {
      const u = p.x * ux + p.y * uz;
      const v = p.x * vx + p.y * vz;
      u0 = Math.min(u0, u); u1 = Math.max(u1, u);
      v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    const inside = (u, v) => pointInRing(u * ux + v * vx, u * uz + v * vz, ring);
    // rows: | bay | aisle 6 m | bay bay | aisle | …
    const rows = [];
    for (let v = v0 + 2.7; v < v1 - 2.5; ) {
      rows.push(v);
      v += rows.length % 2 === 1 ? 11.2 : 5.1;
    }
    for (const v of rows) {
      for (let u = u0 + 1.6; u < u1 - 1.4; u += 2.65) {
        if (rnd() > 0.66 || spots.length >= max) continue;
        if (!inside(u - 1.0, v - 2.3) || !inside(u + 1.0, v - 2.3) || !inside(u - 1.0, v + 2.3) || !inside(u + 1.0, v + 2.3)) continue;
        const x = u * ux + v * vx;
        const z = u * uz + v * vz;
        if (blockedAt(x, z) || blockedAt(x + vx * 2.2, z + vz * 2.2) || blockedAt(x - vx * 2.2, z - vz * 2.2)) continue;
        const n = world.nearestLane(x, z, 12);
        if (n && n.dist < n.halfWidth + 2.6) continue;
        const flip = rnd() < 0.5 ? Math.PI : 0;
        const yaw = Math.atan2(vx, vz) + flip + (rnd() - 0.5) * 0.06;
        spots.push({ x: x + (rnd() - 0.5) * 0.2, y: groundY(x, z) + ROAD_LIFT, z: z + (rnd() - 0.5) * 0.2, yaw, model: Math.floor(rnd() * 1e6), color: Math.floor(rnd() * PARK_PAINT.length) });
      }
    }
  }
  // model mix: mostly cars, the odd van
  const pick = (m) => {
    const r = (m % 100) / 100;
    return r < 0.36 ? 0 : r < 0.66 ? 1 : r < 0.93 ? 2 : Math.min(3, geos.length - 1);
  };
  // one mesh per model and 240 m block, so only the car parks near the camera are drawn
  const BLOCK = 240;
  const groups = new Map();
  for (const s of spots) {
    const t = Math.min(pick(s.model), geos.length - 1);
    const k = `${t}_${Math.floor(s.x / BLOCK)}_${Math.floor(s.z / BLOCK)}`;
    if (!groups.has(k)) groups.set(k, { t, list: [] });
    groups.get(k).list.push(s);
  }
  const chunks = [];
  const c = new THREE.Color();
  groups.forEach(({ t, list }) => {
    const geo = geos[t].geo.clone();
    const st = new Float32Array(list.length * 2);
    for (let i = 0; i < list.length; i++) {
      st[i * 2] = 16; // parked: lights off
      st[i * 2 + 1] = 1;
    }
    geo.setAttribute('iState', new THREE.InstancedBufferAttribute(st, 2));
    const mesh = new THREE.InstancedMesh(geo, vehicleMaterial, list.length);
    list.forEach((s, i) => {
      tmpM.compose(tmpP.set(s.x, s.y, s.z), tmpQ.setFromAxisAngle(UP, s.yaw), ONE);
      mesh.setMatrixAt(i, tmpM);
      mesh.setColorAt(i, c.copy(PARK_PAINT[s.color]));
      obstacles.add(s.x, s.z, s.yaw, (geos[t].len - geos[t].width) / 2, geos[t].width / 2);
    });
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.name = `parked-${t}`;
    mesh.layers.set(NO_MIRROR);
    castUpToCascade(mesh, 1);
    mesh.computeBoundingSphere();
    scene.add(mesh);
    chunks.push({ mesh, x: mesh.boundingSphere.center.x, z: mesh.boundingSphere.center.z });
  });
  const last = new THREE.Vector3(1e9, 0, 0);
  return {
    count: spots.length,
    /** hides the blocks that are too far away to matter */
    update(cam) {
      if (last.distanceToSquared(cam) < 400) return;
      last.copy(cam);
      const far = 650 + Math.min(600, cam.y);
      for (const ch of chunks) ch.mesh.visible = cam.y < 900 && Math.hypot(ch.x - cam.x, ch.z - cam.z) < far;
    },
  };
}
