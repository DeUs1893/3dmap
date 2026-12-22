import { BASE_ELEVATION } from './config.js';
import { unproject } from './geo.js';
import { lonLatToUtm } from './utm.js';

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

/** the raw survey grid, for groundfield.js */
export const surveyGrid = () => ({ meta, grid });

let field = null;
/** from now on groundY() reads the levelled ground (groundfield.js) */
export function setGroundField(f) {
  field = f;
}

// Scene-space ground height (y) at local x/z
export function groundY(x, z) {
  if (field?.contains(x, z)) return field.at(x, z);
  const { lon, lat } = unproject(x, z);
  return sampleElevation(lon, lat) - BASE_ELEVATION;
}
