// Street lighting: lamp models at the real OSM street_lamp positions (plus
// generated ones along streets that have none mapped), glow sprites at the
// lamp heads and a baked "light map" — a top-down texture of all light
// pools that ground, roads and lower facades sample at night.
import * as THREE from 'three';
import { castUpToCascade } from '../lighting.js';
import { NO_MIRROR } from '../water.js';
import { project, getMapRect } from '../geo.js';
import { projectRing, densifyPath, clipPathToRect } from '../polyutil.js';
import { decksAt, heightOn } from '../bridges.js';

export const lampUniforms = {
  uLampMap: { value: null },
  uLampRect: { value: new THREE.Vector4(0, 0, 1, 1) }, // minX, minZ, 1/sizeX, 1/sizeZ
  uLampNight: { value: 0 },
};

/** lamp placements: OSM lamps first, then gaps along lit streets */
export function placeLamps(data, groundY) {
  const rect = getMapRect(-20);
  const markt = project(9.9289, 49.7941);
  const oldTown = (x, z) => Math.hypot(x - markt.x, z - markt.z) < 720;
  const lamps = [];
  const CELL = 25;
  const grid = new Map();
  const near = (x, z, r) => {
    const cx = Math.floor(x / CELL);
    const cz = Math.floor(z / CELL);
    for (let ox = -1; ox <= 1; ox++) {
      for (let oz = -1; oz <= 1; oz++) {
        for (const l of grid.get(`${cx + ox}_${cz + oz}`) ?? []) {
          if (Math.hypot(l.x - x, l.z - z) < r) return true;
        }
      }
    }
    return false;
  };
  const add = (l) => {
    const k = `${Math.floor(l.x / CELL)}_${Math.floor(l.z / CELL)}`;
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(l);
    lamps.push(l);
  };
  for (const pt of data.points ?? []) {
    if (pt.tags.highway !== 'street_lamp') continue;
    const p = project(pt.lon, pt.lat);
    if (p.x < rect.minX || p.x > rect.maxX || p.z < rect.minZ || p.z > rect.maxZ) continue;
    add({ x: p.x, z: p.z, y: decksAt(p.x, p.z)[0]?.y ?? groundY(p.x, p.z), classic: oldTown(p.x, p.z), yaw: 0, osm: true });
  }
  // fill streets without mapped lamps: alternating sides, ~30 m apart
  for (const road of data.roads) {
    if (road.tunnel || road.rank > 4) continue;
    if (road.highway === 'service' || road.highway === 'track') continue;
    const spacing = road.rank <= 1 ? 34 : road.rank === 4 ? 22 : 30;
    for (const piece of clipPathToRect(projectRing(road.path), rect)) {
      const pts = densifyPath(piece, spacing);
      let side = 1;
      for (let i = 1; i < pts.length - 1; i++) {
        const a = pts[i - 1];
        const b = pts[i + 1];
        const dx = b.x - a.x;
        const dz = b.y - a.y;
        const len = Math.hypot(dx, dz) || 1;
        const off = road.width / 2 + (road.rank === 4 ? -0.6 : 0.7);
        const sd = side;
        const x = pts[i].x + (-dz / len) * off * sd;
        const z = pts[i].y + (dx / len) * off * sd;
        side = road.rank <= 1 ? side : -side;
        if (near(x, z, spacing * 0.6)) continue;
        if (road.bridge && !decksAt(x, z).length) continue; // nothing to stand on beside the lanes
        // modern masts lean their arm (+x of the model) over the road
        add({ x, z, y: heightOn(road, x, z, groundY), classic: oldTown(x, z) || road.rank === 4, yaw: Math.atan2(sd * dx, sd * dz), osm: false });
      }
    }
  }
  return lamps;
}

const LAMP_BLOCK = 250;

export function buildLampMeshes(scene, lamps, assets, glowTex, clampPointSize) {
  const classic = lamps.filter((l) => l.classic);
  const modern = lamps.filter((l) => !l.classic);
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.4 });
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, lampUniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aLight;\nvarying float vLampCode;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvLampCode = aLight;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uLampNight;\nvarying float vLampCode;')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        if (vLampCode > 10.5) totalEmissiveRadiance += vec3(1.0, 0.78, 0.5) * (0.05 + uLampNight * 4.0);`
      );
  };
  mat.customProgramCacheKey = () => 'lamps-v1';
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const one = new THREE.Vector3(1, 1, 1);
  const p = new THREE.Vector3();
  const meshes = [];
  for (const [list, geo] of [[classic, assets?.lamp_classic], [modern, assets?.lamp_modern]]) {
    if (!geo || !list.length) continue;
    // one mesh per block, so only the lamps near the camera are drawn
    const blocks = new Map();
    for (const l of list) {
      const key = `${Math.floor(l.x / LAMP_BLOCK)}_${Math.floor(l.z / LAMP_BLOCK)}`;
      if (!blocks.has(key)) blocks.set(key, []);
      blocks.get(key).push(l);
    }
    for (const block of blocks.values()) {
      const mesh = new THREE.InstancedMesh(geo, mat, block.length);
      block.forEach((l, i) => {
        p.set(l.x, l.y, l.z);
        q.setFromAxisAngle(up, l.yaw);
        m.compose(p, q, one);
        mesh.setMatrixAt(i, m);
      });
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.name = 'street-lamps';
      mesh.layers.set(NO_MIRROR);
      castUpToCascade(mesh, 1);
      mesh.computeBoundingSphere();
      scene.add(mesh);
      meshes.push(mesh);
    }
  }
  // glow at the lamp heads
  const pos = [];
  const col = [];
  const warm = new THREE.Color(0xffc98a);
  const neutral = new THREE.Color(0xffe2b8);
  for (const l of lamps) {
    if (l.classic) {
      pos.push(l.x, l.y + 4.3, l.z);
      col.push(warm.r, warm.g, warm.b);
    } else {
      // arm end: +x of the model, rotated by yaw
      pos.push(l.x + Math.cos(l.yaw) * 1.18, l.y + 7.42, l.z - Math.sin(l.yaw) * 1.18);
      col.push(neutral.r, neutral.g, neutral.b);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  const points = new THREE.Points(
    geo,
    clampPointSize(
      new THREE.PointsMaterial({ size: 3.2, map: glowTex, vertexColors: true, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false, sizeAttenuation: true }),
      30
    )
  );
  points.name = 'lamp-glow';
  points.frustumCulled = false;
  scene.add(points);
  const last = new THREE.Vector3(1e9, 0, 0);
  return {
    meshes,
    points,
    /** hides the masts that are thinner than a pixel; their glow stays */
    update(cam) {
      if (last.distanceToSquared(cam) < 400) return;
      last.copy(cam);
      for (const mesh of meshes) mesh.visible = mesh.boundingSphere.distanceToPoint(cam) < 700;
    },
  };
}

/** top-down light-pool texture over the map extent */
export function bakeLightMap(lamps, maxSize = 4096) {
  const rect = getMapRect(0);
  const sx = rect.maxX - rect.minX;
  const sz = rect.maxZ - rect.minZ;
  const scale = Math.min(maxSize / sx, maxSize / sz); // px per meter
  const w = Math.round(sx * scale);
  const h = Math.round(sz * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, w, h);
  ctx.globalCompositeOperation = 'lighter';
  const pool = (x, z, r, rgb, a) => {
    const px = (x - rect.minX) * scale;
    const pz = (z - rect.minZ) * scale;
    const pr = Math.max(2, r * scale);
    const g = ctx.createRadialGradient(px, pz, 0, px, pz, pr);
    // bright core, quick falloff: distinct pools instead of a lit carpet
    g.addColorStop(0, `rgba(${rgb},${a})`);
    g.addColorStop(0.22, `rgba(${rgb},${a * 0.7})`);
    g.addColorStop(0.55, `rgba(${rgb},${a * 0.18})`);
    g.addColorStop(1, `rgba(${rgb},0)`);
    ctx.fillStyle = g;
    ctx.fillRect(px - pr, pz - pr, pr * 2, pr * 2);
  };
  for (const l of lamps) {
    if (l.classic) pool(l.x, l.z, 9, '255,190,120', 0.5);
    else pool(l.x + Math.cos(l.yaw) * 1.18, l.z - Math.sin(l.yaw) * 1.18, 14, '255,212,165', 0.46);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace;
  tex.flipY = false; // canvas row 0 = minZ
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  lampUniforms.uLampMap.value = tex;
  lampUniforms.uLampRect.value.set(rect.minX, rect.minZ, 1 / sx, 1 / sz);
  return tex;
}

/**
 * Lets a material receive the light pools at night. mode 'ground' lights the
 * full surface, 'facade' fades with height above the building base (vWin.y).
 */
export function receiveLampLight(mat, mode = 'ground') {
  const prev = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey.call(mat);
  mat.customProgramCacheKey = () => `lamp|${mode}|${prevKey}`;
  mat.onBeforeCompile = (shader, renderer) => {
    prev?.call(mat, shader, renderer);
    Object.assign(shader.uniforms, lampUniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vLampXZ;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        {
          vec3 lp = transformed;
          #ifdef USE_INSTANCING
          lp = (instanceMatrix * vec4(lp, 1.0)).xyz;
          #endif
          vLampXZ = (modelMatrix * vec4(lp, 1.0)).xz;
        }`
      );
    const heightTerm = mode === 'facade' ? '0.7 * vExtra.y * exp(-max(vWin.y, 0.0) / 3.5)' : '1.0';
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform sampler2D uLampMap;
        uniform vec4 uLampRect;
        uniform float uLampNight;
        varying vec2 vLampXZ;`
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        if (uLampNight > 0.01) {
          vec2 luv = (vLampXZ - uLampRect.xy) * uLampRect.zw;
          if (luv.x > 0.0 && luv.x < 1.0 && luv.y > 0.0 && luv.y < 1.0) {
            vec3 pool = texture2D(uLampMap, luv).rgb;
            totalEmissiveRadiance += diffuseColor.rgb * pool * (2.6 * uLampNight) * ${heightTerm};
          }
        }`
      );
  };
  return mat;
}
