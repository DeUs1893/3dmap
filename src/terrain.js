import * as THREE from 'three';
import { MAP_BBOX, TERRAIN_MARGIN, BASE_ELEVATION } from './config.js';
import { project, unproject, noise2D } from './geo.js';
import { lonLatToUtm } from './utm.js';
import { weatherize } from './weather.js';
import { applyGroundSurface, GROUND_KIND, pavedShare } from './groundsurface.js';

let meta = null;
let grid = null;

function lonToTileX(lon, z) {
  return ((lon + 180) / 360) * 2 ** z;
}
function latToTileY(lat, z) {
  const rad = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 2 ** z;
}

async function tryLoad(baseUrl, name) {
  const metaRes = await fetch(`${baseUrl}data/${name}.json`);
  if (!metaRes.ok) return false;
  const binRes = await fetch(`${baseUrl}data/${name}.bin`);
  if (!binRes.ok) return false;
  const m = await metaRes.json();
  const g = new Uint16Array(await binRes.arrayBuffer());
  if (g.length !== m.width * m.height) return false;
  meta = m;
  grid = g;
  return true;
}

export async function loadTerrainData(baseUrl = '') {
  // surveyed 1 m DGM1 (locally baked) wins over the bundled satellite terrain
  try {
    if (await tryLoad(baseUrl, 'terrain-dgm1')) {
      console.info('[terrain] amtliches DGM1-Gelände geladen (1 m Laserscan)');
      return;
    }
  } catch {
    /* fall back */
  }
  if (!(await tryLoad(baseUrl, 'terrain'))) {
    throw new Error('Geländedaten konnten nicht geladen werden');
  }
}

// Elevation in meters above sea level, bilinear-filtered
export function sampleElevation(lon, lat) {
  let fx;
  let fy;
  if (meta.mode === 'utm32') {
    const { easting, northing } = lonLatToUtm(lon, lat);
    fx = (easting - meta.originE) / meta.cellSize;
    fy = (meta.originN - northing) / meta.cellSize;
  } else {
    fx = (lonToTileX(lon, meta.zoom) - meta.tileXMin) * 256;
    fy = (latToTileY(lat, meta.zoom) - meta.tileYMin) * 256;
  }
  const x0 = Math.max(0, Math.min(meta.width - 2, Math.floor(fx)));
  const y0 = Math.max(0, Math.min(meta.height - 2, Math.floor(fy)));
  const ax = Math.max(0, Math.min(1, fx - x0));
  const ay = Math.max(0, Math.min(1, fy - y0));
  const w = meta.width;
  const v00 = grid[y0 * w + x0];
  const v10 = grid[y0 * w + x0 + 1];
  const v01 = grid[(y0 + 1) * w + x0];
  const v11 = grid[(y0 + 1) * w + x0 + 1];
  return ((v00 * (1 - ax) + v10 * ax) * (1 - ay) + (v01 * (1 - ax) + v11 * ax) * ay) / 10;
}

export function isHighResTerrain() {
  return meta?.mode === 'utm32';
}

/**
 * Close-range procedural grain so ground surfaces don't look like smooth
 * plastic at first-person height; fades out with distance to avoid shimmer.
 */
export function applyGroundDetail(mat) {
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vGroundPos;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGroundPos = position.xz;');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec2 vGroundPos;
        float gHash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
        }`
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        {
          float nearF = 1.0 - smoothstep(40.0, 200.0, length(vViewPosition));
          if (nearF > 0.01) {
            float g1 = gHash(floor(vGroundPos * 2.3));
            float g2 = gHash(floor(vGroundPos * 0.5) + 11.0);
            diffuseColor.rgb *= 1.0 + ((g1 - 0.5) * 0.14 + (g2 - 0.5) * 0.08) * nearF;
          }
        }`
      );
  };
  return mat;
}

// Scene-space ground height (y) at local x/z
export function groundY(x, z) {
  const { lon, lat } = unproject(x, z);
  return sampleElevation(lon, lat) - BASE_ELEVATION;
}

const BANK_SLOPE = 1.5; // rise per meter from the waterline

/**
 * Builds the terrain mesh. shore(x, z) → { d, level } | null (water.js) shapes
 * the banks: the ground crosses the water level exactly at the waterline. With the Blender
 * surface textures the meadow is textured (dry patches, stony slopes) and
 * open ground between buildings (builtUp(x, z) → 0..1) turns to paving.
 */
export function buildTerrainMesh(shore = null, tex = null, builtUp = null) {
  const sw = project(MAP_BBOX.west, MAP_BBOX.south);
  const ne = project(MAP_BBOX.east, MAP_BBOX.north);
  const minX = Math.min(sw.x, ne.x) - TERRAIN_MARGIN;
  const maxX = Math.max(sw.x, ne.x) + TERRAIN_MARGIN;
  const minZ = Math.min(sw.z, ne.z) - TERRAIN_MARGIN;
  const maxZ = Math.max(sw.z, ne.z) + TERRAIN_MARGIN;
  const sizeX = maxX - minX;
  const sizeZ = maxZ - minZ;

  // finer mesh when the surveyed DGM1 heightmap is loaded
  const step = isHighResTerrain() ? 5 : 8;
  const segX = Math.min(960, Math.round(sizeX / step));
  const segZ = Math.min(960, Math.round(sizeZ / step));

  const geo = new THREE.PlaneGeometry(sizeX, sizeZ, segX, segZ);
  geo.rotateX(-Math.PI / 2); // plane in xz, +y up
  geo.translate(minX + sizeX / 2, 0, minZ + sizeZ / 2);

  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  const ground = new Float32Array(pos.count * 4);
  const cValley = new THREE.Color(0x2e3527);
  const cHill = new THREE.Color(0x3e4633);
  const cField = new THREE.Color(0x4d4a33); // dry meadow / field patches
  const cRock = new THREE.Color(0x49443c);
  const cBed = new THREE.Color(0x141d22);
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    let y = groundY(x, z);
    let isBed = false;
    const s = shore?.(x, z);
    if (s) {
      if (s.d < 0) y = Math.min(y, Math.max(s.level - 2.5, s.level + s.d * BANK_SLOPE));
      else y = Math.min(Math.max(y, s.level + Math.min(0.3, s.d * 0.12)), s.level + s.d * BANK_SLOPE);
      // the surface kind is interpolated between vertices, so switch to the
      // riverbed only where the water hides the transition
      isBed = s.d < -6;
    }
    pos.setY(i, y);
    const t = THREE.MathUtils.clamp((y - 0) / 170, 0, 1);
    tmp.copy(cValley).lerp(cHill, t);
    // large-scale meadow/field patches + fine grain so the ground isn't uniform
    const patch = noise2D(x / 150, z / 150);
    tmp.lerp(cField, patch * patch * 0.45);
    const grain = 0.92 + noise2D(x / 16, z / 16) * 0.16;
    tmp.multiplyScalar(grain);
    // slope shading: steeper ground gets rockier and darker
    const slope =
      Math.abs(groundY(x + 14, z) - y) + Math.abs(groundY(x, z + 14) - y);
    const rocky = THREE.MathUtils.clamp((slope - 3) / 12, 0, 1);
    tmp.lerp(cRock, rocky * 0.55).multiplyScalar(1 - rocky * 0.18);
    if (isBed) tmp.copy(cBed);
    ground[i * 4] = isBed ? GROUND_KIND.bed : GROUND_KIND.meadow;
    ground[i * 4 + 1] = Math.min(1, patch * patch * 1.6);
    ground[i * 4 + 2] = rocky;
    ground[i * 4 + 3] = builtUp && !isBed ? pavedShare(x, z, builtUp(x, z)) : 0;
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.setAttribute('aGround', new THREE.BufferAttribute(ground, 4));
  geo.computeVertexNormals();

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.95,
    metalness: 0.0,
  });
  if (tex) applyGroundSurface(mat, tex);
  else applyGroundDetail(mat);
  weatherize(mat, { snow: 'ground', wet: true });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.name = 'terrain';
  return { mesh, bounds: { minX, maxX, minZ, maxZ } };
}
