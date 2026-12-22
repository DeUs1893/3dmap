// Render side of the traffic simulation: instanced vehicles with working
// brake lights, indicators and headlights, traffic-light heads that show
// the simulated phases, and a route ribbon for the inspected vehicle.
import * as THREE from 'three';
import { castUpToCascade } from '../lighting.js';
import { NO_MIRROR } from '../water.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { samplePose } from './geom.js';
import { weatherize } from '../weather.js';

// light codes baked per vertex (aLight): 1 tail, 2 head, 3 indicator left,
// 4 indicator right, 5 lamp red, 6 lamp yellow, 7 lamp green
const L_TAIL = 1;
const L_HEAD = 2;
const L_IND_L = 3;
const L_IND_R = 4;

export const lightUniforms = {
  uNight: { value: 0 }, // 0 day … 1 night (headlights on)
  uBlink: { value: 0 }, // indicator phase 0/1
};

/** sets per-vertex color, paint mask and light code on a geometry part */
function part(geo, color, paint = 0, light = 0) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const n = g.attributes.position.count;
  const c = new THREE.Color(color);
  const col = new Float32Array(n * 3);
  const pm = new Float32Array(n);
  const lc = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
    pm[i] = paint;
    lc[i] = light;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('aPaint', new THREE.BufferAttribute(pm, 1));
  g.setAttribute('aLight', new THREE.BufferAttribute(lc, 1));
  if (g.attributes.uv) g.deleteAttribute('uv');
  return g;
}

const box = (w, h, d, x, y, z, r = 0) =>
  (r > 0 ? new RoundedBoxGeometry(w, h, d, 2, r) : new THREE.BoxGeometry(w, h, d)).translate(x, y, z);

function wheels(width, len, radius, wheelbase, color = 0x1a1a1c) {
  const parts = [];
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const w = new THREE.CylinderGeometry(radius, radius, 0.26, 12).rotateZ(Math.PI / 2);
      w.translate(sx * (width / 2 - 0.13), radius, sz * wheelbase * 0.5);
      parts.push(part(w, color));
      const hub = new THREE.CylinderGeometry(radius * 0.55, radius * 0.55, 0.27, 8).rotateZ(Math.PI / 2);
      hub.translate(sx * (width / 2 - 0.12), radius, sz * wheelbase * 0.5);
      parts.push(part(hub, 0x8b9096));
    }
  }
  return parts;
}

function lights(width, len, yHead, yTail, inset = 0.32) {
  const p = [];
  for (const sx of [-1, 1]) {
    p.push(part(box(0.38, 0.13, 0.06, sx * (width / 2 - inset), yHead, len / 2 - 0.02), 0xdfe6ee, 0, L_HEAD));
    p.push(part(box(0.34, 0.14, 0.06, sx * (width / 2 - inset), yTail, -len / 2 + 0.02), 0x6e0d0d, 0, L_TAIL));
    const ind = sx < 0 ? L_IND_R : L_IND_L; // +x is the car's left when facing +z
    p.push(part(box(0.12, 0.08, 0.06, sx * (width / 2 - 0.1), yHead, len / 2 - 0.03), 0x9a6a1a, 0, ind));
    p.push(part(box(0.12, 0.08, 0.06, sx * (width / 2 - 0.1), yTail + 0.13, -len / 2 + 0.03), 0x9a6a1a, 0, ind));
  }
  return p;
}

const GLASS = 0x1c2630;

/** hatchback/sedan, 4.5 × 1.8 m, +z forward */
function carGeometry() {
  const L = 4.45;
  const W = 1.8;
  const parts = [
    part(box(W, 0.62, L, 0, 0.62, 0, 0.18), 0xffffff, 1),
    part(box(W - 0.06, 0.12, L - 0.3, 0, 0.29, 0, 0.05), 0x222326), // sills / bumpers
    part(box(W - 0.22, 0.5, 2.3, 0, 1.16, -0.25, 0.16), GLASS), // greenhouse
    part(box(W - 0.3, 0.07, 1.9, 0, 1.43, -0.3, 0.03), 0xffffff, 1), // roof
    part(box(W - 0.02, 0.05, 1.35, 0, 0.94, 1.45, 0.02), 0xffffff, 1), // hood line
    ...wheels(W, L, 0.33, 2.65),
    ...lights(W, L, 0.74, 0.8),
  ];
  return mergeGeometries(parts);
}

function vanGeometry() {
  const L = 5.3;
  const W = 2.0;
  const parts = [
    part(box(W, 1.55, L - 0.9, 0, 1.25, -0.45, 0.14), 0xffffff, 1),
    part(box(W, 0.75, 0.95, 0, 0.78, L / 2 - 0.5, 0.16), 0xffffff, 1), // hood
    part(box(W - 0.08, 0.55, 0.12, 0, 1.45, L / 2 - 1.0, 0.02), GLASS), // windscreen
    part(box(W + 0.01, 0.42, 1.0, 0, 1.55, L / 2 - 1.5, 0.02), GLASS), // side windows
    part(box(W - 0.04, 0.12, L - 0.2, 0, 0.32, 0, 0.04), 0x222326),
    ...wheels(W, L, 0.36, 3.3),
    ...lights(W, L, 0.9, 0.95, 0.3),
  ];
  return mergeGeometries(parts);
}

function truckGeometry() {
  const L = 9.0;
  const W = 2.45;
  const parts = [
    part(box(W, 2.1, 2.1, 0, 1.75, L / 2 - 1.05, 0.12), 0xffffff, 1), // cab
    part(box(W - 0.1, 0.8, 0.1, 0, 2.15, L / 2 - 0.02, 0.02), GLASS),
    part(box(W, 2.7, L - 2.4, 0, 2.15, -1.15, 0.05), 0xd9d9d6), // box body
    part(box(W - 0.2, 0.35, L - 0.4, 0, 0.55, 0, 0.03), 0x2a2b2e), // chassis
    ...wheels(W, L, 0.5, 5.2),
    ...lights(W, L, 0.95, 0.95, 0.35),
  ];
  return mergeGeometries(parts);
}

function busGeometry() {
  const L = 12.0;
  const W = 2.55;
  const parts = [
    part(box(W, 2.6, L, 0, 1.62, 0, 0.12), 0xffffff, 1), // body (livery)
    part(box(W + 0.02, 1.4, L - 1.6, 0, 1.85, -0.3, 0.02), GLASS), // window band
    part(box(W - 0.1, 1.5, 0.1, 0, 1.75, L / 2 - 0.02, 0.02), GLASS), // windshield
    ...wheels(W, L, 0.48, 6.1),
    ...lights(W, L, 0.62, 1.0, 0.35),
  ];
  return mergeGeometries(parts);
}

// bus liveries: city lines (WVV) white / regional lines red
const BUS_PAINT = [new THREE.Color(0xeef0ee), new THREE.Color(0xa3221e)];

// realistic body colors: mostly greys/black/white/silver, some color
const PAINT = [
  [0xd8dadc, 16], [0x2b2d30, 18], [0x9ea2a6, 16], [0x5d6166, 12], [0xf1f1ee, 10],
  [0x1f3557, 7], [0x7a1b1b, 5], [0x34452f, 3], [0x8a6f4b, 2], [0xb48a2c, 1], [0x3d6f8f, 3],
].flatMap(([c, w]) => Array(w).fill(c)).map((c) => new THREE.Color(c));

function vehicleMaterial() {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.38, metalness: 0.35 });
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, lightUniforms);
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute float aPaint;
        attribute float aLight;
        attribute vec2 iState; // flags (brake 1, indL 2, indR 4), fade
        varying float vLight;
        varying float vState;
        varying float vFade;`
      )
      .replace(
        '#include <color_vertex>',
        `vColor = vec3(1.0);
        #ifdef USE_COLOR
          vColor *= color;
        #endif
        #ifdef USE_INSTANCING_COLOR
          vColor = mix(vColor, vColor * instanceColor.rgb, aPaint); // paint only the body
        #endif
        vLight = aLight;
        vState = iState.x;
        vFade = iState.y;`
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uNight;
        uniform float uBlink;
        varying float vLight;
        varying float vState;
        varying float vFade;`
      )
      .replace(
        '#include <clipping_planes_fragment>',
        `#include <clipping_planes_fragment>
        // dissolve while spawning / parking
        if (vFade < 0.999) {
          float d = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453);
          if (d > vFade) discard;
        }`
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        {
          float st = floor(vState + 0.5); // interpolation leaves 15.9999, which would switch on every flag
          float brake = mod(st, 2.0);
          float indL = step(1.5, mod(st, 4.0));
          float indR = step(3.5, mod(st, 8.0));
          float lit = 1.0 - step(15.5, st); // 16 = parked, lights off
          if (vLight > 0.5 && vLight < 1.5) {
            totalEmissiveRadiance += vec3(1.0, 0.06, 0.03) * (0.25 + uNight * 1.1 * lit + brake * 3.2);
          } else if (vLight > 1.5 && vLight < 2.5) {
            totalEmissiveRadiance += vec3(1.0, 0.95, 0.85) * (0.05 + uNight * 3.0 * lit);
          } else if (vLight > 2.5 && vLight < 3.5) {
            totalEmissiveRadiance += vec3(1.0, 0.55, 0.05) * indL * uBlink * 3.5;
          } else if (vLight > 3.5 && vLight < 4.5) {
            totalEmissiveRadiance += vec3(1.0, 0.55, 0.05) * indR * uBlink * 3.5;
          } else if (vLight > 8.5 && vLight < 9.5) {
            // destination display (amber LED)
            totalEmissiveRadiance += vec3(1.0, 0.55, 0.08) * (0.35 + uNight * 1.6);
          } else if (vLight > 9.5 && vLight < 10.5) {
            // lit passenger compartment after dark
            totalEmissiveRadiance += vec3(0.85, 0.9, 1.0) * uNight * 0.55;
          }
        }`
      );
  };
  mat.customProgramCacheKey = () => 'sim-vehicles-v4';
  return weatherize(mat, { wet: true, snow: true, snowMul: 0.6 });
}

const TYPE_GEOMS = [carGeometry, vanGeometry, truckGeometry, busGeometry];
// Blender models (if loaded): sim type 0 (Pkw) picks a body style by seed
const MODEL_NAMES = ['car_hatch', 'car_sedan', 'car_suv', 'van', 'truck', 'bus'];
function modelFor(type, seed) {
  if (type === 1) return 3;
  if (type === 2) return 4;
  if (type === 3) return 5;
  const r = (seed * 7.31) % 1;
  return r < 0.42 ? 0 : r < 0.76 ? 1 : 2;
}
const tmpM = new THREE.Matrix4();
const tmpP = new THREE.Vector3();
const tmpQ = new THREE.Quaternion();
const tmpS = new THREE.Vector3();
const tmpE = new THREE.Euler(0, 0, 0, 'YXZ');
const tmpC = new THREE.Color();

// cars and people just outside the picture still throw shadows into it
const VIEW_MARGIN = 40;

/** instanced vehicles fed from the worker's pose buffers */
export class VehicleView {
  constructor(scene, capacity = 1600, assets = null) {
    this.capacity = capacity;
    this.material = vehicleMaterial();
    this.models = assets && MODEL_NAMES.every((n) => assets[n]);
    // with models: [near LODs…, far LODs…] — far ones swap in beyond LOD_DIST
    this.lod = this.models && MODEL_NAMES.every((n) => assets[n + '_lod1']);
    const geos = this.models
      ? [...MODEL_NAMES.map((n) => assets[n].clone()), ...(this.lod ? MODEL_NAMES.map((n) => assets[n + '_lod1'].clone()) : [])]
      : TYPE_GEOMS.map((make) => make());
    this.meshes = geos.map((geo, t) => {
      const mesh = new THREE.InstancedMesh(geo, this.material, capacity);
      const st = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 2), 2);
      st.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('iState', st);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.setColorAt(0, new THREE.Color(1, 1, 1));
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      mesh.count = 0;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.name = `vehicles-${t}`;
      castUpToCascade(mesh, 1);
      mesh.userData.ids = new Int32Array(capacity);
      scene.add(mesh);
      return mesh;
    });
    this.byId = new Map(); // vehicle id → { x, y, z, yaw }
  }

  setVisible(v) {
    for (const m of this.meshes) m.visible = v;
  }

  /** consume a worker frame */
  update(frame, cam = null, view = null) {
    const counts = this.meshes.map(() => 0);
    const { cars, ids, count } = frame;
    const LOD_D2 = 70 * 70;
    const farOffset = this.lod ? MODEL_NAMES.length : 0;
    this.byId.clear();
    for (let i = 0; i < count; i++) {
      const o = i * 8;
      const typeSeed = cars[o + 5];
      const type = Math.min(3, Math.floor(typeSeed));
      this.byId.set(ids[i], { x: cars[o], y: cars[o + 1], z: cars[o + 2], yaw: cars[o + 3], type });
      if (view && !view.sees(cars[o], cars[o + 1], cars[o + 2], VIEW_MARGIN)) continue;
      let model = this.models ? modelFor(type, typeSeed - type) : type;
      if (farOffset && cam) {
        const dx = cars[o] - cam.x;
        const dz = cars[o + 2] - cam.z;
        const dy = cars[o + 1] - cam.y;
        if (dx * dx + dy * dy + dz * dz > LOD_D2) model += farOffset;
      }
      const mesh = this.meshes[model];
      const k = counts[model]++;
      if (k >= this.capacity) continue;
      const flags = cars[o + 6];
      const hidden = (flags & 8) !== 0;
      tmpP.set(cars[o], cars[o + 1], cars[o + 2]);
      tmpE.set(-cars[o + 4], cars[o + 3], 0);
      tmpQ.setFromEuler(tmpE);
      const s = hidden ? 0 : 1;
      tmpS.set(s, s, s);
      tmpM.compose(tmpP, tmpQ, tmpS);
      mesh.setMatrixAt(k, tmpM);
      const seed = typeSeed - type;
      if (type === 3) tmpC.copy(BUS_PAINT[seed < 0.5 ? 0 : 1]);
      else tmpC.copy(PAINT[Math.floor(seed * PAINT.length) % PAINT.length]);
      if (type === 2) tmpC.lerp(new THREE.Color(0xffffff), 0.3);
      mesh.setColorAt(k, tmpC);
      const st = mesh.geometry.attributes.iState;
      st.array[k * 2] = flags & 7;
      st.array[k * 2 + 1] = cars[o + 7];
      mesh.userData.ids[k] = ids[i];
    }
    for (let t = 0; t < this.meshes.length; t++) {
      const mesh = this.meshes[t];
      mesh.count = Math.min(counts[t], this.capacity);
      mesh.instanceMatrix.needsUpdate = true;
      mesh.instanceColor.needsUpdate = true;
      mesh.geometry.attributes.iState.needsUpdate = true;
    }
  }

  /** raycast → vehicle id */
  pick(raycaster) {
    let best = null;
    for (const mesh of this.meshes) {
      if (!mesh.count) continue;
      const hits = raycaster.intersectObject(mesh, false);
      if (hits.length && (!best || hits[0].distance < best.distance)) {
        best = { distance: hits[0].distance, id: mesh.userData.ids[hits[0].instanceId] };
      }
    }
    return best;
  }
}

/** additive glow sprites for head- and taillights (night + bloom) */
export class VehicleGlow {
  constructor(scene, texture, clampPointSize, capacity = 1600) {
    this.capacity = capacity;
    this.pos = new Float32Array(capacity * 2 * 3);
    this.col = new Float32Array(capacity * 2 * 3);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('color', new THREE.BufferAttribute(this.col, 3).setUsage(THREE.DynamicDrawUsage));
    this.points = new THREE.Points(
      geo,
      clampPointSize(
        new THREE.PointsMaterial({
          size: 2.4,
          map: texture,
          vertexColors: true,
          transparent: true,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          sizeAttenuation: true,
        }),
        26
      )
    );
    this.points.frustumCulled = false;
    this.points.name = 'vehicle-glow';
    scene.add(this.points);
  }

  update(frame) {
    const { cars, count } = frame;
    const n = Math.min(count, this.capacity);
    const p = this.pos;
    const c = this.col;
    const HALF = [2.15, 2.55, 4.4];
    for (let i = 0; i < n; i++) {
      const o = i * 8;
      const type = Math.min(2, Math.floor(cars[o + 5]));
      const fx = Math.sin(cars[o + 3]);
      const fz = Math.cos(cars[o + 3]);
      const hidden = (cars[o + 6] & 8) !== 0;
      const fade = hidden ? 0 : cars[o + 7];
      const brake = cars[o + 6] & 1;
      const h = HALF[type];
      const y = cars[o + 1] + (type === 0 ? 0.75 : 0.95);
      p[i * 6] = cars[o] + fx * h;
      p[i * 6 + 1] = y;
      p[i * 6 + 2] = cars[o + 2] + fz * h;
      p[i * 6 + 3] = cars[o] - fx * h;
      p[i * 6 + 4] = y + 0.05;
      p[i * 6 + 5] = cars[o + 2] - fz * h;
      c[i * 6] = 1.0 * fade;
      c[i * 6 + 1] = 0.93 * fade;
      c[i * 6 + 2] = 0.78 * fade;
      const tail = (brake ? 1.0 : 0.45) * fade;
      c[i * 6 + 3] = tail;
      c[i * 6 + 4] = 0.06 * tail;
      c[i * 6 + 5] = 0.04 * tail;
    }
    this.points.geometry.setDrawRange(0, n * 2);
    this.points.geometry.attributes.position.needsUpdate = true;
    this.points.geometry.attributes.color.needsUpdate = true;
  }
}

// ---------------------------------------------------------------------------
// trams: three articulated sections, line colour stripe
// ---------------------------------------------------------------------------
const TRAM_W = 2.4;
const TRAM_SEC = 10.2;

function tramSection(withCab, withPanto) {
  const L = TRAM_SEC;
  const W = TRAM_W;
  const parts = [
    part(box(W, 2.45, L - (withCab ? 1.2 : 0), 0, 1.78, withCab ? -0.6 : 0, 0.22), 0xf2f2ee, 0), // body
    part(box(W + 0.02, 0.3, L - (withCab ? 1.25 : 0.05), 0, 0.72, withCab ? -0.6 : 0, 0.05), 0x2a2d31), // skirt
    part(box(W + 0.03, 1.0, L - (withCab ? 1.6 : 0.6), 0, 2.05, withCab ? -0.7 : 0, 0.04), GLASS, 0, 10), // window band
    part(box(W + 0.035, 0.16, L - (withCab ? 1.3 : 0.1), 0, 1.38, withCab ? -0.6 : 0, 0.02), 0xffffff, 1), // line stripe
    part(box(W - 0.6, 0.28, L * 0.5, 0, 3.12, 0, 0.06), 0xb8bcc0), // roof equipment
  ];
  if (withCab) {
    // sloped nose with a big windscreen
    parts.push(part(box(W - 0.06, 2.1, 1.3, 0, 1.6, L / 2 - 0.62, 0.35), 0xf2f2ee));
    parts.push(part(box(W - 0.2, 1.05, 0.14, 0, 2.15, L / 2 + 0.02, 0.05), GLASS));
    parts.push(part(box(W - 0.3, 0.22, 0.06, 0, 2.86, L / 2 - 0.05, 0.02), 0x111111, 0, 9)); // destination display
    for (const sx of [-1, 1]) {
      parts.push(part(box(0.3, 0.14, 0.06, sx * (W / 2 - 0.35), 0.98, L / 2 + 0.04), 0xdfe6ee, 0, L_HEAD));
      parts.push(part(box(0.18, 0.12, 0.06, sx * (W / 2 - 0.12), 1.2, L / 2 + 0.03), 0x6e0d0d, 0, L_TAIL));
    }
  }
  if (withPanto) {
    parts.push(part(box(0.08, 0.6, 1.4, 0, 3.55, 0, 0).rotateX(0.5), 0x3a3d40));
    parts.push(part(box(1.6, 0.05, 0.12, 0, 3.9, 0.3, 0), 0x3a3d40));
  }
  // bogies
  for (const z of [-L / 2 + 1.6, L / 2 - 1.6]) parts.push(part(box(W - 0.3, 0.45, 1.9, 0, 0.42, z, 0.08), 0x1d1f22));
  return mergeGeometries(parts);
}

function tramMaterial() {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.32, metalness: 0.2 });
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, lightUniforms);
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute float aPaint;
        attribute float aLight;
        attribute vec2 iState; // flags (brake 2, rear 8), fade
        varying float vLight;
        varying float vState;
        varying float vFade;`
      )
      .replace(
        '#include <color_vertex>',
        `vColor = vec3(1.0);
        #ifdef USE_COLOR
          vColor *= color;
        #endif
        #ifdef USE_INSTANCING_COLOR
          vColor = mix(vColor, instanceColor.rgb, aPaint);
        #endif
        vLight = aLight;
        vState = iState.x;
        vFade = iState.y;`
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uNight;\nvarying float vLight;\nvarying float vState;\nvarying float vFade;')
      .replace(
        '#include <clipping_planes_fragment>',
        `#include <clipping_planes_fragment>
        if (vFade < 0.999) {
          float d = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453);
          if (d > vFade) discard;
        }`
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        {
          float st = floor(vState + 0.5);
          float rear = step(7.5, st);
          float brake = step(1.5, mod(st, 4.0));
          if (vLight > 0.5 && vLight < 1.5) {
            totalEmissiveRadiance += vec3(1.0, 0.06, 0.03) * (0.15 + uNight * 0.9 + brake * 2.0) * rear;
          } else if (vLight > 1.5 && vLight < 2.5) {
            // headlights at the front cab, red tail lights at the rear cab
            vec3 head = vec3(1.0, 0.95, 0.85) * (0.08 + uNight * 3.0);
            vec3 tail = vec3(1.0, 0.06, 0.03) * (0.2 + uNight * 1.2 + brake * 2.5);
            totalEmissiveRadiance += mix(head, tail, rear);
          } else if (vLight > 8.5 && vLight < 9.5) {
            totalEmissiveRadiance += vec3(1.0, 0.62, 0.12) * (0.6 + uNight * 1.6) * (1.0 - rear);
          } else if (vLight > 9.5) {
            // warm interior light through the windows at night
            totalEmissiveRadiance += vec3(1.0, 0.9, 0.72) * uNight * 0.45;
          }
        }`
      );
  };
  mat.customProgramCacheKey = () => 'sim-tram-v2';
  return weatherize(mat, { wet: true, snow: true, snowMul: 0.6 });
}

export class TramView {
  constructor(scene, services, capacity = 80, assets = null) {
    this.capacity = capacity;
    const mat = tramMaterial();
    const make = (geo, n, name) => {
      const st = new THREE.InstancedBufferAttribute(new Float32Array(n * 2), 2);
      st.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('iState', st);
      const mesh = new THREE.InstancedMesh(geo, mat, n);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.setColorAt(0, new THREE.Color(1, 1, 1));
      mesh.count = 0;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.name = name;
      mesh.userData.ids = new Int32Array(n);
      scene.add(mesh);
      return mesh;
    };
    const useModels = assets?.tram_cab && assets?.tram_mid;
    this.cabs = make(useModels ? assets.tram_cab.clone() : tramSection(true, false), capacity * 2, 'tram-cabs');
    this.mids = make(useModels ? assets.tram_mid.clone() : tramSection(false, true), capacity, 'tram-mids');
    this.colors = services.map((sv) => new THREE.Color(sv.colour ?? '#8a93a3'));
    this.byId = new Map();
  }

  setVisible(v) {
    this.cabs.visible = v;
    this.mids.visible = v;
  }

  update(t) {
    if (!t) return;
    const { buf, ids, count } = t;
    let nc = 0;
    let nm = 0;
    this.byId.clear();
    const put = (mesh, k, o, flip, col, flags, fade, id) => {
      tmpP.set(buf[o], buf[o + 1], buf[o + 2]);
      tmpE.set(flip ? buf[o + 4] : -buf[o + 4], buf[o + 3] + (flip ? Math.PI : 0), 0);
      tmpQ.setFromEuler(tmpE);
      tmpS.set(1, 1, 1);
      tmpM.compose(tmpP, tmpQ, tmpS);
      mesh.setMatrixAt(k, tmpM);
      mesh.setColorAt(k, col);
      const st = mesh.geometry.attributes.iState.array;
      st[k * 2] = flags + (flip ? 8 : 0);
      st[k * 2 + 1] = fade;
      mesh.userData.ids[k] = id;
    };
    for (let i = 0; i < Math.min(count, this.capacity); i++) {
      const o = i * 21;
      const col = this.colors[buf[o + 18]] ?? this.colors[0];
      const flags = buf[o + 19];
      const fade = buf[o + 20];
      put(this.cabs, nc++, o, false, col, flags, fade, ids[i]);
      put(this.mids, nm++, o + 6, false, col, flags, fade, ids[i]);
      put(this.cabs, nc++, o + 12, true, col, flags, fade, ids[i]);
      this.byId.set(ids[i], { x: buf[o], y: buf[o + 1], z: buf[o + 2], yaw: buf[o + 3] });
    }
    for (const [mesh, n] of [[this.cabs, nc], [this.mids, nm]]) {
      mesh.count = n;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.geometry.attributes.iState.needsUpdate = true;
    }
  }

  pick(raycaster) {
    let best = null;
    for (const mesh of [this.cabs, this.mids]) {
      if (!mesh.count) continue;
      mesh.boundingSphere = null;
      const hits = raycaster.intersectObject(mesh, false);
      if (hits.length && (!best || hits[0].distance < best.distance)) {
        best = { distance: hits[0].distance, id: mesh.userData.ids[hits[0].instanceId] };
      }
    }
    return best;
  }
}

// ---------------------------------------------------------------------------
// pedestrians: low-poly people with a procedural walk cycle (vertex shader)
// ---------------------------------------------------------------------------
// aPart: 0 static, 1/2 legs (hip pivot), 3/4 arms (shoulder pivot)
// aRegion: 0 skin/hair/shoes (as painted), 1 top (instance color), 2 bottom
function personPart(geo, color, partId, region) {
  const g = part(geo, color);
  const n = g.attributes.position.count;
  g.setAttribute('aPart', new THREE.BufferAttribute(new Float32Array(n).fill(partId), 1));
  g.setAttribute('aRegion', new THREE.BufferAttribute(new Float32Array(n).fill(region), 1));
  g.deleteAttribute('aPaint');
  g.deleteAttribute('aLight');
  return g;
}

function personGeometry() {
  // plain boxes + a low-poly head: ~150 triangles, cheap enough for thousands
  const pb = (w, h, d, x, y, z) => new THREE.BoxGeometry(w, h, d).translate(x, y, z);
  const parts = [];
  for (const [sx, id] of [[-1, 1], [1, 2]]) {
    parts.push(personPart(pb(0.15, 0.82, 0.17, sx * 0.1, 0.5, 0), 0xffffff, id, 2)); // leg
    parts.push(personPart(pb(0.15, 0.09, 0.27, sx * 0.1, 0.05, 0.04), 0x2a2522, id, 0)); // shoe
  }
  parts.push(personPart(pb(0.4, 0.62, 0.24, 0, 1.21, 0), 0xffffff, 0, 1)); // torso
  parts.push(personPart(pb(0.36, 0.12, 0.22, 0, 0.92, 0), 0xffffff, 0, 2)); // hips
  for (const [sx, id] of [[-1, 3], [1, 4]]) {
    parts.push(personPart(pb(0.11, 0.56, 0.12, sx * 0.255, 1.18, 0), 0xffffff, id, 1)); // sleeve
    parts.push(personPart(pb(0.09, 0.1, 0.1, sx * 0.255, 0.86, 0), 0xd5a888, id, 0)); // hand
  }
  parts.push(personPart(new THREE.CylinderGeometry(0.055, 0.06, 0.08, 5).translate(0, 1.56, 0), 0xd5a888, 0, 0)); // neck
  parts.push(personPart(new THREE.IcosahedronGeometry(0.12, 1).scale(0.95, 1.12, 1).translate(0, 1.7, 0.01), 0xd5a888, 0, 0)); // head
  parts.push(personPart(new THREE.SphereGeometry(0.126, 7, 3, 0, Math.PI * 2, 0, Math.PI * 0.5).translate(0, 1.73, -0.01), 0x2b2017, 0, 0)); // hair
  return mergeGeometries(parts);
}

const TOPS = [0x1f2a44, 0x7a2e2e, 0x2f4f3a, 0xd9d4c7, 0x3b3b40, 0x8a6a3a, 0x4a6a8a, 0xb35a3a, 0x5c3f6e, 0xe0b04a, 0x2d6b6b, 0x9c9c9c].map((c) => new THREE.Color(c));

export class PedView {
  constructor(scene, capacity = 2200) {
    this.capacity = capacity;
    const geo = personGeometry();
    const anim = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
    anim.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iAnim', anim);
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0 });
    mat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          attribute float aPart;
          attribute float aRegion;
          attribute vec4 iAnim; // walk phase (m), speed (m/s), seed, fade
          varying float vFade;
          mat3 rotX(float a) { float c = cos(a), s = sin(a); return mat3(1.0, 0.0, 0.0, 0.0, c, s, 0.0, -s, c); }`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          {
            float moving = clamp(iAnim.y / 1.3, 0.0, 1.3);
            float cyc = sin(iAnim.x * 3.14159 / 0.78);
            float swing = 0.0;
            float pivot = 0.0;
            if (aPart > 0.5 && aPart < 1.5) { swing = cyc * 0.5; pivot = 0.92; }
            else if (aPart > 1.5 && aPart < 2.5) { swing = -cyc * 0.5; pivot = 0.92; }
            else if (aPart > 2.5 && aPart < 3.5) { swing = -cyc * 0.4; pivot = 1.45; }
            else if (aPart > 3.5) { swing = cyc * 0.4; pivot = 1.45; }
            swing *= moving;
            if (aPart > 0.5) {
              vec3 p = transformed - vec3(0.0, pivot, 0.0);
              transformed = rotX(swing) * p + vec3(0.0, pivot, 0.0);
            }
            // a little body bob while walking
            transformed.y += abs(cyc) * 0.035 * moving;
          }`
        )
        .replace(
          '#include <color_vertex>',
          `vColor = vec3(1.0);
          #ifdef USE_COLOR
            vColor *= color;
          #endif
          #ifdef USE_INSTANCING_COLOR
            float seed = iAnim.z;
            vec3 bottom = mix(vec3(0.09, 0.12, 0.2), vec3(0.25, 0.23, 0.21), step(0.55, fract(seed * 7.13)));
            bottom = mix(bottom, instanceColor.rgb * 0.55, step(0.82, fract(seed * 3.7)));
            if (aRegion > 0.5 && aRegion < 1.5) vColor *= instanceColor.rgb;
            else if (aRegion > 1.5) vColor *= bottom;
            else if (fract(seed * 11.3) > 0.6 && color.r > 0.6) vColor *= vec3(0.62, 0.45, 0.33); // skin tones
          #endif
          vFade = iAnim.w;`
        );
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vFade;')
        .replace(
          '#include <clipping_planes_fragment>',
          `#include <clipping_planes_fragment>
          if (vFade < 0.999) {
            float d = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453);
            if (d > vFade) discard;
          }`
        );
    };
    mat.customProgramCacheKey = () => 'sim-peds-v1';
    weatherize(mat, { wet: true, snow: true, snowMul: 0.4 });
    const mesh = new THREE.InstancedMesh(geo, mat, capacity);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.setColorAt(0, new THREE.Color(1, 1, 1));
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.name = 'pedestrians';
    mesh.layers.set(NO_MIRROR);
    castUpToCascade(mesh, 1);
    mesh.userData.ids = new Int32Array(capacity);
    scene.add(mesh);
    this.mesh = mesh;
    this.anim = anim;
    this.byId = new Map();
  }

  setVisible(v) {
    this.mesh.visible = v;
  }

  update(f, view = null) {
    if (!f) return;
    const { buf, ids, count } = f;
    const n = Math.min(count, this.capacity);
    let k = 0;
    const mesh = this.mesh;
    const a = this.anim.array;
    this.byId.clear();
    for (let i = 0; i < n; i++) {
      const o = i * 8;
      this.byId.set(ids[i], { x: buf[o], y: buf[o + 1], z: buf[o + 2], yaw: buf[o + 3] });
      if (view && !view.sees(buf[o], buf[o + 1], buf[o + 2], VIEW_MARGIN)) continue;
      const seed = buf[o + 6];
      const tall = 0.88 + (seed * 9.7 % 1) * 0.22;
      tmpP.set(buf[o], buf[o + 1], buf[o + 2]);
      tmpE.set(0, buf[o + 3], 0);
      tmpQ.setFromEuler(tmpE);
      tmpS.set(tall * 0.97, tall, tall * 0.97);
      tmpM.compose(tmpP, tmpQ, tmpS);
      mesh.setMatrixAt(k, tmpM);
      mesh.setColorAt(k, TOPS[Math.floor(seed * TOPS.length) % TOPS.length]);
      a[k * 4] = buf[o + 4];
      a[k * 4 + 1] = buf[o + 5];
      a[k * 4 + 2] = seed;
      a[k * 4 + 3] = buf[o + 7];
      mesh.userData.ids[k++] = ids[i];
    }
    mesh.count = k;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.instanceColor.needsUpdate = true;
    this.anim.needsUpdate = true;
  }

  pick(raycaster) {
    if (!this.mesh.count) return null;
    this.mesh.boundingSphere = null;
    const hits = raycaster.intersectObject(this.mesh, false);
    return hits.length ? { distance: hits[0].distance, id: this.mesh.userData.ids[hits[0].instanceId] } : null;
  }
}

// ---------------------------------------------------------------------------
// traffic lights
// ---------------------------------------------------------------------------
function signalHeadGeometry() {
  const parts = [
    part(new THREE.CylinderGeometry(0.06, 0.07, 3.1, 8).translate(0, 1.55, 0), 0x5b6066),
    part(box(0.34, 0.95, 0.26, 0, 3.0, 0.02, 0.03), 0x1d1f22),
    part(box(0.5, 1.1, 0.03, 0, 3.0, -0.12), 0x2a2c30), // back plate
  ];
  const lampY = [3.3, 3.0, 2.7];
  lampY.forEach((y, i) => {
    const lamp = new THREE.CylinderGeometry(0.085, 0.085, 0.04, 12).rotateX(Math.PI / 2).translate(0, y, 0.16);
    parts.push(part(lamp, 0x111111, 0, 5 + i));
  });
  return mergeGeometries(parts);
}

export class SignalView {
  /** heads: one per signalized approach (junction stop lines + mid-block stops) */
  constructor(scene, net, assets = null) {
    const heads = [];
    const p = {};
    for (const d of net.dirlinks) {
      if (d.ctrl >= 0) heads.push({ d, s: d.sEnd, ctrl: d.ctrl, phase: d.phase });
      for (const st of d.stops) heads.push({ d, s: st.s, ctrl: st.ctrl, phase: st.phase });
    }
    this.heads = heads;
    const geo = assets?.signal ? assets.signal.clone() : signalHeadGeometry();
    const state = new THREE.InstancedBufferAttribute(new Float32Array(heads.length), 1);
    state.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iLamp', state);
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.3 });
    mat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aLight;\nattribute float iLamp;\nvarying float vLamp;\nvarying float vLit;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvLamp = aLight;\nvLit = iLamp;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vLamp;\nvarying float vLit;')
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
          // iLamp: 0 green, 1 yellow, 2 red, 3 red+yellow
          if (vLamp > 4.5) {
            float lamp = vLamp - 5.0; // 0 red, 1 yellow, 2 green
            float on = 0.0;
            vec3 c = vec3(0.0);
            if (lamp < 0.5) { on = step(1.5, vLit); c = vec3(1.0, 0.08, 0.04); }
            else if (lamp < 1.5) { on = step(0.5, vLit) * (1.0 - step(1.5, vLit)) + step(2.5, vLit); c = vec3(1.0, 0.6, 0.05); }
            else { on = 1.0 - step(0.5, vLit); c = vec3(0.1, 1.0, 0.45); }
            totalEmissiveRadiance += c * on * 4.0;
            diffuseColor.rgb = mix(diffuseColor.rgb, c * 0.25, on);
          }`
        );
    };
    const mesh = new THREE.InstancedMesh(geo, mat, Math.max(1, heads.length));
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const one = new THREE.Vector3(1, 1, 1);
    const pos = new THREE.Vector3();
    heads.forEach((h, i) => {
      const d = h.d;
      const curb = (d.offs[0] ?? 0) + 2.0; // right of the rightmost lane
      samplePose(d.pl, Math.max(0, h.s - 1.5), curb, p);
      pos.set(p.x, p.y - 0.4, p.z);
      // face the approaching drivers
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(-p.hx, -p.hz));
      m.compose(pos, q, one);
      mesh.setMatrixAt(i, m);
    });
    mesh.count = heads.length;
    mesh.castShadow = true;
    mesh.name = 'signals';
    mesh.layers.set(NO_MIRROR);
    castUpToCascade(mesh, 1);
    scene.add(mesh);
    this.mesh = mesh;
    this.state = state;
  }

  update(sig) {
    const a = this.state.array;
    for (let i = 0; i < this.heads.length; i++) {
      const h = this.heads[i];
      const code = sig[h.ctrl];
      const phase = code >> 2;
      const st = code & 3;
      let lamp = phase === h.phase ? st : 2;
      a[i] = lamp;
    }
    this.state.needsUpdate = true;
  }
}

// ---------------------------------------------------------------------------
// route ribbon for the inspected vehicle
// ---------------------------------------------------------------------------
export class RouteLine {
  constructor(scene) {
    this.geo = new THREE.BufferGeometry();
    this.mesh = new THREE.Mesh(
      this.geo,
      new THREE.MeshBasicMaterial({ color: 0x7fd4ff, transparent: true, opacity: 0.6, depthWrite: false, depthTest: false, fog: false, side: THREE.DoubleSide, toneMapped: false })
    );
    this.mesh.renderOrder = 5;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    scene.add(this.mesh);
  }

  set(points) {
    if (!points || points.length < 6) {
      this.mesh.visible = false;
      return;
    }
    const n = points.length / 3;
    const pos = new Float32Array(n * 2 * 3);
    const idx = [];
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - 1);
      const b = Math.min(n - 1, i + 1);
      let dx = points[b * 3] - points[a * 3];
      let dz = points[b * 3 + 2] - points[a * 3 + 2];
      const l = Math.hypot(dx, dz) || 1;
      dx /= l;
      dz /= l;
      const w = 0.7;
      pos.set([points[i * 3] - dz * w, points[i * 3 + 1], points[i * 3 + 2] + dx * w], i * 6);
      pos.set([points[i * 3] + dz * w, points[i * 3 + 1], points[i * 3 + 2] - dx * w], i * 6 + 3);
      if (i < n - 1) idx.push(i * 2, i * 2 + 2, i * 2 + 1, i * 2 + 1, i * 2 + 2, i * 2 + 3);
    }
    this.geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.geo.setIndex(idx);
    this.geo.computeBoundingSphere();
    this.mesh.visible = true;
  }
}
