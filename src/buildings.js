import * as THREE from 'three';
import { LANDMARKS } from './config.js';
import { project, hash01 } from './geo.js';
import { groundY } from './terrain.js';
import {
  projectRing,
  ringArea,
  ringCentroid,
  triangulatePolygon,
  subdivideTriangles,
} from './polyutil.js';
import { weatherize } from './weather.js';
import { COTANGENT_GLSL } from './textures.js';

const WALL_PALETTE = [0xc9b896, 0xbfae90, 0xd2c2a4, 0xb3a288, 0xc4ad9d, 0xa9ab97, 0xcbb6a8, 0xbdb09a].map(
  (c) => new THREE.Color(c)
);
const ROOF_PALETTE = [0x9a5743, 0x8d4f3d, 0xa05f48, 0x86503f, 0x6e4636, 0x7a5a48, 0x5f5d63].map(
  (c) => new THREE.Color(c)
);
const STONE = new THREE.Color(0xb6a890);
const STONE_ROOF = new THREE.Color(0x6f6a60);
const COPPER = new THREE.Color(0x4e7d6e); // patinated church roofs/domes

export function isStone(type) {
  return (
    type === 'church' || type === 'cathedral' || type === 'chapel' ||
    type === 'castle' || type === 'tower' || type === 'palace' || type === 'monastery'
  );
}

// Structures that must not get the residential window grid: sacral/fortified
// buildings, plus anything that isn't a habitable floor (walls, sheds …).
const NO_WINDOW_TYPES = new Set([
  'church', 'cathedral', 'chapel', 'tower',
  'wall', 'retaining_wall', 'city_wall', 'garage', 'garages', 'shed', 'hut',
  'roof', 'carport', 'gate', 'bridge', 'greenhouse', 'ruins',
]);

export function windowsAllowed(type, eaveHeight) {
  if (type && NO_WINDOW_TYPES.has(type)) return false;
  return eaveHeight >= 3.2; // below that no real storey fits — it's a wall
}

// OSM colour tags: hex with/without '#', or CSS colour names
export function colorFromTag(value) {
  if (!value) return null;
  const v = String(value).trim().toLowerCase();
  try {
    if (/^#?[0-9a-f]{6}$/.test(v)) return new THREE.Color(v.startsWith('#') ? v : `#${v}`);
    if (/^[a-z]+$/.test(v)) {
      const c = new THREE.Color();
      // Color.setStyle warns on unknown names and leaves the color untouched
      const marker = c.getHex();
      c.setStyle(v);
      if (c.getHex() !== marker || v === 'white') return c;
    }
  } catch {
    /* unparseable tag */
  }
  return null;
}

// Pure CSS colors ("red", "blue") look like toy bricks — pull mapped colours
// toward architectural saturation/lightness without losing the hue.
export function tameColor(c) {
  const hsl = { h: 0, s: 0, l: 0 };
  c.getHSL(hsl);
  return c.setHSL(
    hsl.h,
    Math.min(hsl.s, 0.32),
    THREE.MathUtils.clamp(hsl.l, 0.28, 0.62)
  );
}

// Per-building floodlight factor from landmark proximity
function floodFactor(centroid) {
  let f = 0;
  for (const lm of LANDMARKS) {
    const p = project(lm.lon, lm.lat);
    const d = Math.hypot(centroid.x - p.x, centroid.y - p.z);
    if (d < lm.floodRadius) f = Math.max(f, 1 - (d / lm.floodRadius) * 0.5);
  }
  return f;
}

export const buildingUniforms = {
  u_windowGlow: { value: 1.05 },
  u_litRatio: { value: 0.45 },
  u_floodGlow: { value: 0.3 },
  u_skyRefl: { value: new THREE.Color(0.5, 0.6, 0.75) }, // what the window panes mirror (sky.js)
};

/**
 * @param groundAttr the geometry carries aGnd (street level under each vertex):
 *                   the plinth then follows the sloping ground instead of the
 *                   building's level base
 */
export function createBuildingMaterial(side = THREE.FrontSide, tex = null, groundAttr = false) {
  const bays = tex?.bays ?? null;
  const roofTex = tex?.ground?.roof ?? null;
  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.82,
    metalness: 0.02,
    flatShading: true,
    side,
  });
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, buildingUniforms);
    if (groundAttr) {
      shader.defines = shader.defines ?? {};
      shader.defines.USE_GND = '';
    }
    if (bays) {
      shader.defines = shader.defines ?? {};
      shader.defines.USE_BAYS = '';
      shader.uniforms.uBayA = { value: bays.albedo };
      shader.uniforms.uBayN = { value: bays.normal };
      shader.uniforms.uBayM = { value: bays.mask };
    }
    if (roofTex) {
      shader.defines = shader.defines ?? {};
      shader.defines.USE_ROOFTEX = '';
      shader.uniforms.uRoofA = { value: roofTex.albedo };
      shader.uniforms.uRoofN = { value: roofTex.normal };
    }
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec2 aWin;
        attribute vec4 aExtra;
        attribute float aStyle;
        #ifdef USE_GND
        attribute float aGnd;
        attribute vec4 aEdge;
        varying vec4 vEdge;
        varying float vGnd;
        #endif
        varying vec2 vWin;
        flat varying vec4 vExtra; // flat: the window hash amplifies interpolation error into per-pixel noise
        flat varying float vStyle;
        varying vec3 vWPos;`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vWin = aWin;
        vExtra = aExtra;
        vStyle = aStyle;
        #ifdef USE_GND
        vGnd = aGnd;
        vEdge = aEdge;
        #endif
        vWPos = (modelMatrix * vec4(position, 1.0)).xyz;`
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float u_windowGlow;
        uniform float u_litRatio;
        uniform float u_floodGlow;
        uniform vec3 u_skyRefl;
        #ifdef USE_GND
        varying float vGnd;
        varying vec4 vEdge;
        #endif
        varying vec2 vWin;
        flat varying vec4 vExtra; // flat: the window hash amplifies interpolation error into per-pixel noise
        flat varying float vStyle;
        varying vec3 vWPos;
        #ifdef USE_BAYS
        uniform highp sampler2DArray uBayA;
        uniform highp sampler2DArray uBayN;
        uniform highp sampler2DArray uBayM;
        #endif
        #ifdef USE_ROOFTEX
        uniform sampler2D uRoofA;
        uniform sampler2D uRoofN;
        #endif
        ${COTANGENT_GLSL}
        // coverage of a line of width w at distance d from its edge, for pixels of size px
        float roofLine(float d, float w, float px) {
          return clamp((w - d) / max(px, 1e-4) + 0.5, 0.0, 1.0) * min(1.0, w / max(px, 1e-4));
        }
        float winHash(vec2 cell, float seed) {
          return fract(sin(dot(cell + seed * 91.7, vec2(12.9898, 78.233))) * 43758.5453);
        }
        float winNoise(vec2 p, float seed) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(winHash(i, seed), winHash(i + vec2(1.0, 0.0), seed), u.x),
            mix(winHash(i + vec2(0.0, 1.0), seed), winHash(i + vec2(1.0, 1.0), seed), u.x),
            u.y
          );
        }
        // 1 inside a window pane of the facade grid, 0 on masonry;
        // ~10% of cells stay blank so facades don't look like graph paper
        float windowMask(vec2 win, float eaveH, float seed) {
          vec2 cell = floor((win - vec2(0.0, 0.9)) / vec2(2.7, 3.1));
          vec2 cuv = fract((win - vec2(0.0, 0.9)) / vec2(2.7, 3.1));
          float inWin = step(0.26, cuv.x) * step(cuv.x, 0.74) * step(0.3, cuv.y) * step(cuv.y, 0.78);
          float validRow = step(0.9, win.y) * step(win.y, eaveH - 0.8);
          float exists = step(0.1, winHash(cell + 23.0, seed));
          return inWin * validRow * exists;
        }
        #ifdef USE_BAYS
        // which facade bay a cell shows (texture array layer):
        // 0 plain · 1 shutters · 2 baroque · 3 red sandstone · 4 modern · 5 shop · 6 door
        // storey: floor height · foot/eaveH: where this facade starts and ends
        float bayLayer(vec2 cell, float seed, float style, float storey, float foot, float eaveH) {
          if (cell.y < 0.0 || 0.9 + (cell.y + 1.0) * storey > eaveH + 0.25 || 0.9 + cell.y * storey < foot - 0.4) return 0.0;
          float b = fract(seed * 7.77);
          float upper;
          if (style < 0.5) upper = b < 0.4 ? 1.0 : (b < 0.66 ? 3.0 : (b < 0.84 ? 2.0 : 4.0));
          else if (style < 1.5) upper = b < 0.7 ? 4.0 : 1.0;
          else upper = 2.0;
          if (cell.y < 0.5) {
            if (winHash(cell + 51.0, seed) > 0.72) return 6.0;
            if (style < 0.5 && fract(seed * 3.31) < 0.62) return 5.0;
          }
          return step(0.04, winHash(cell + 23.0, seed)) * upper;
        }
        #endif
        // coursed stone: joint shadow and a tone per block
        float masonry(vec2 p, vec2 size, float seed, float px) {
          float row = floor(p.y / size.y);
          float x = p.x / size.x + 0.5 * mod(row, 2.0) + 0.2 * winHash(vec2(row, 3.0), seed);
          vec2 f = vec2(fract(x) * size.x, fract(p.y / size.y) * size.y);
          float joint = min(min(f.x, size.x - f.x), min(f.y, size.y - f.y));
          float near = 1.0 - smoothstep(size.y * 0.12, size.y * 0.5, px);
          float tone = 0.87 + 0.26 * winHash(vec2(floor(x), row) + 7.0, seed);
          return mix(0.95, tone * mix(0.55, 1.0, smoothstep(0.004, 0.022, joint)), near);
        }`
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        // facade frame: face normal (faces the camera) + wall uv. The wall uv
        // is baked per vertex in a building-local frame — deriving it per
        // pixel from world coordinates (~2 km from the origin) amplified
        // derivative noise into flickering, speckled window edges.
        vec3 wbFaceN = normalize(cross(dFdx(vWPos), dFdy(vWPos)));
        vec2 wbWinUv = vWin;
        float bayGlass = 0.0;
        vec3 bayRefl = vec3(0.0);
        float bayOn = 0.0;
        vec4 bayNrm = vec4(0.5, 0.5, 0.5, 1.0);
        mat3 bayTbn = mat3(1.0);
        vec2 bayCell = vec2(0.0);
        vec2 bayUv = vec2(0.0);
        float bayLayerId = 0.0;
        float roofOn = 0.0;
        vec4 roofNrm = vec4(0.5, 0.5, 0.5, 1.0);
        mat3 roofTbn = mat3(1.0);
        {
          float wall = vExtra.y;
          // grounded base keeps facades from looking sterile
          float baseShade = 0.74 + 0.26 * smoothstep(0.0, 5.5, vWin.y);
          #ifdef USE_BAYS
          if (wall > 0.5) {
            float px = max(length(dFdx(wbWinUv)), length(dFdy(wbWinUv))); // pixel size on the wall
            #ifdef USE_GND
            // grid of this facade (layoutFacades in lod2.js)
            float wallLen = vEdge.x;
            vec2 bay = vec2(vEdge.y, vEdge.z);
            float eave = vEdge.w;
            float foot = vExtra.w - 1.0;
            float bays = max(1.0, floor((wallLen - 0.3) / bay.x + 0.02));
            float margin = 0.5 * (wallLen - bays * bay.x);
            #else
            float wallLen = 1e5;
            vec2 bay = vec2(2.7, 3.1);
            float eave = vExtra.w;
            float foot = 0.0;
            float bays = 1e5;
            float margin = 0.0;
            #endif
            vec2 g = (wbWinUv - vec2(margin, 0.9)) / bay;
            bayCell = floor(g);
            float layer = vExtra.w > 0.5 && bayCell.x > -0.5 && bayCell.x < bays - 0.5 ? bayLayer(bayCell, vExtra.x, vStyle, bay.y, foot, eave) : 0.0;
            bayLayerId = layer;
            // tile space in meters, y up: windows keep their size, wider bays get
            // more wall around them. Shops fill the bay, doors and shops stand on its floor.
            vec2 pm = (fract(g) - 0.5) * bay + vec2(1.35, 1.55);
            if (layer > 4.5) pm.y = fract(g.y) * bay.y;
            if (layer > 4.5 && layer < 5.5) pm.x = fract(g.x) * 2.7;
            pm = clamp(pm, vec2(0.0), vec2(2.7, 3.1));
            bayTbn = cotangentFrame(wbFaceN, vWPos, wbWinUv);
            vec3 V = normalize(cameraPosition - vWPos);
            vec3 Vt = vec3(dot(V, bayTbn[0]), dot(V, bayTbn[1]), dot(V, bayTbn[2]));
            // mip gradients from the continuous grid coordinate: fract() jumps at
            // every cell border and would pick the coarsest mip there (dark seams)
            vec2 gx = dFdx(wbWinUv) / vec2(2.7, 3.1);
            vec2 gy = dFdy(wbWinUv) / vec2(2.7, 3.1);
            float dist = length(cameraPosition - vWPos);
            if (layer > 0.5 && dist < 70.0) {
              const float STEPS = 14.0;
              vec2 slope = Vt.xy / max(Vt.z, 0.4);
              vec2 p = pm + slope * 0.2; // ray enters at the top of the 0.4 m relief
              vec2 stepUv = -slope * (0.4 / STEPS);
              float rayH = 1.0;
              float prevH = 1.0;
              float prevS = 1.0;
              for (float i = 0.0; i < STEPS; i += 1.0) {
                vec2 tc = clamp(p / vec2(2.7, 3.1), 0.002, 0.998);
                float h = textureGrad(uBayN, vec3(tc.x, 1.0 - tc.y, layer), gx, gy).b;
                if (h >= rayH) {
                  // refine between the last two steps
                  float a = (prevS - prevH) / max(1e-4, (prevS - prevH) - (rayH - h));
                  p -= stepUv * (1.0 - a);
                  break;
                }
                prevH = h;
                prevS = rayH;
                p += stepUv;
                rayH -= 1.0 / STEPS;
              }
              pm = p;
            }
            vec2 tc = clamp(pm / vec2(2.7, 3.1), 0.002, 0.998);
            vec3 tuv = vec3(tc.x, 1.0 - tc.y, layer);
            bayUv = tc;
            vec4 ta = textureGrad(uBayA, tuv, gx, gy);
            bayNrm = textureGrad(uBayN, tuv, gx, gy);
            vec4 tm = textureGrad(uBayM, tuv, gx, gy);
            bayGlass = tm.g;
            // plaster takes the building's color, frames/stone/glass/doors keep theirs.
            // Weathering: broad patches plus faint vertical runs, a little per building.
            float patchy = 0.94 + 0.1 * winNoise(wbWinUv * vec2(0.22, 0.16), vExtra.x + 5.0);
            float runs = 0.97 + 0.05 * winNoise(wbWinUv * vec2(2.3, 0.18), vExtra.x + 9.0);
            vec3 plaster = diffuseColor.rgb * ta.rgb * baseShade * 1.06 * patchy * runs;
            vec3 wallCol = diffuseColor.rgb;
            #ifdef USE_GND
            // free-standing walls and churches show their stone
            if (vExtra.w < -0.5) plaster *= masonry(wbWinUv, vec2(0.62, 0.27), vExtra.x, px) * 0.95;
            else if (vExtra.w < 0.5 && vExtra.z > 0.35) plaster *= masonry(wbWinUv, vec2(0.95, 0.42), vExtra.x, px);
            // roughcast up close
            if (dist < 30.0 && vExtra.w > 0.5) {
              float rc = winNoise(wbWinUv * 34.0, 0.3) - 0.5;
              plaster *= 1.0 + rc * 0.16 * (1.0 - smoothstep(8.0, 30.0, dist));
            }
            // shutters in the color of the house
            if (layer > 0.5 && layer < 2.5 && tm.r < 0.5 && tm.g < 0.5 && abs(tc.x - 0.5) > 0.255 && abs(tc.y - 0.54) < 0.262) {
              float sc = fract(vExtra.x * 13.7) * 6.0;
              vec3 shutter = sc < 1.6 ? vec3(0.055, 0.125, 0.075) : sc < 2.7 ? vec3(0.15, 0.085, 0.045) : sc < 3.7 ? vec3(0.24, 0.24, 0.23)
                : sc < 4.5 ? vec3(0.11, 0.16, 0.2) : sc < 5.2 ? vec3(0.17, 0.045, 0.04) : vec3(0.46, 0.45, 0.42);
              // slats
              float slat = 1.0 - 0.28 * step(0.62, fract(pm.y / 0.07)) * (1.0 - smoothstep(0.015, 0.05, px));
              ta.rgb = shutter * slat * (0.75 + 0.5 * dot(ta.rgb, vec3(0.9)));
            }
            #endif
            diffuseColor.rgb = mix(ta.rgb, plaster, tm.r);

            // ---- what is behind the glass: curtains, blinds or a dark room ----
            if (bayGlass > 0.3 && layer < 4.5) {
              float hc = winHash(bayCell + 37.0, vExtra.x);
              float hx = abs(tc.x - 0.5);
              vec3 room = vec3(0.055, 0.06, 0.07) * (0.7 + 0.6 * tc.y);
              float folds = 0.86 + 0.14 * sin(tc.x * 150.0 + hc * 40.0);
              vec3 sheer = vec3(0.4, 0.395, 0.37) * folds;
              vec3 inside = room;
              if (hc < 0.16) inside = sheer;                                  // drawn sheer curtain
              else if (hc < 0.5) inside = mix(room, sheer * 0.9, smoothstep(0.1, 0.13, hx)); // curtains at the sides
              else if (hc < 0.64) inside = mix(room, vec3(0.5, 0.49, 0.46) * (0.9 + 0.1 * step(0.5, fract(tc.y * 46.0))), step(0.78 - fract(hc * 17.0) * 0.4, tc.y)); // blind half down
              diffuseColor.rgb = mix(diffuseColor.rgb, inside, bayGlass);
            }
            // the panes mirror the sky, stronger at a glancing angle
            {
              float fres = pow(1.0 - clamp(dot(V, wbFaceN * sign(dot(V, wbFaceN))), 0.0, 1.0), 2.5);
              float tilt = 0.9 + 0.2 * winHash(bayCell + 5.0, vExtra.x); // no two panes sit perfectly flush
              bayRefl = u_skyRefl * (0.035 + 0.05 * tc.y + 0.55 * fres) * tilt * bayGlass;
            }

            // ---- masonry articulation the bay tiles do not carry ----
            if (vExtra.w > 0.5) {
              float y = vWin.y;
              float stoneGrain = 0.92 + 0.12 * winNoise(wbWinUv * vec2(1.4, 3.0), vExtra.x + 3.0);
              // plinth: a darker stone base with a lighter capping course
              // (linear values: sandstone, grey render, pale ashlar)
              vec3 plinthCol = (vStyle < 0.5 ? vec3(0.19, 0.145, 0.115) : (vStyle < 1.5 ? vec3(0.15, 0.15, 0.145) : vec3(0.24, 0.2, 0.155))) * stoneGrain;
              // height above the street: the plinth steps along with a sloping street
              #ifdef USE_GND
              float hy = vWPos.y - vGnd - 0.14;
              #else
              float hy = y - 0.5;
              #endif
              float plinth = 1.0 - step(0.62, hy);
              float joint = 1.0 - 0.18 * step(0.94, fract(wbWinUv.x / 1.35 + 0.5 * step(0.31, hy)));
              float course = 1.0 - 0.18 * (step(0.3, hy) - step(0.325, hy));
              float keepDoor = step(5.5, layer) * (1.0 - tm.r); // doors reach the ground
              float plinthOn = plinth * (1.0 - keepDoor);
              diffuseColor.rgb = mix(diffuseColor.rgb, plinthCol * joint * course, plinthOn);
              // a window that would sit in the plinth is walled up
              bayGlass *= 1.0 - plinthOn;
              bayRefl *= 1.0 - plinthOn;
              float cap = step(0.62, hy) - step(0.71, hy);
              diffuseColor.rgb = mix(diffuseColor.rgb, plinthCol * 1.4, cap * (1.0 - keepDoor));
              diffuseColor.rgb *= 1.0 - 0.22 * (step(0.71, hy) - step(0.76, hy)) * (1.0 - keepDoor); // its shadow

              // string course above the ground floor (old town and palaces, most houses)
              float hasBand = step(vStyle, 0.5) * step(fract(vExtra.x * 5.3), 0.75) + step(1.5, vStyle);
              hasBand *= step(7.5, eave);
              float bandY = 0.9 + bay.y - 0.1;
              float band = (step(bandY, y) - step(bandY + 0.2, y)) * hasBand;
              vec3 trim = mix(wallCol * 1.18 + 0.02, vec3(0.42, 0.33, 0.25), step(0.6, fract(vExtra.x * 9.1)) * step(vStyle, 0.5));
              diffuseColor.rgb = mix(diffuseColor.rgb, trim * stoneGrain, band);
              diffuseColor.rgb *= 1.0 - 0.3 * (step(bandY - 0.08, y) - step(bandY, y)) * hasBand;

              #ifdef USE_GND
              if (foot < 1.0) {
                float end = min(wbWinUv.x, wallLen - wbWinUv.x); // distance to the corner
                // corner stones on some of the old houses
                float quoin = step(fract(vExtra.x * 17.3), 0.3) * step(vStyle, 0.5) + step(1.5, vStyle);
                float qRow = floor(hy / 0.4);
                float qLen = 0.24 + 0.14 * mod(qRow, 2.0);
                float qOn = quoin * step(end, qLen) * step(y, eave - 0.42) * step(0.71, hy);
                float qJoint = 1.0 - 0.3 * step(0.95, fract(hy / 0.4)) * (1.0 - smoothstep(0.02, 0.1, px));
                diffuseColor.rgb = mix(diffuseColor.rgb, plinthCol * 1.75 * qJoint * (0.88 + 0.24 * winHash(vec2(qRow, 1.0), vExtra.x)), qOn);
                // downpipe with its shadow
                float pipeAt = fract(vExtra.x * 23.1) < 0.5 ? wbWinUv.x - 0.13 : wallLen - 0.13 - wbWinUv.x;
                float pipeOn = step(4.2, eave) * step(5.0, wallLen) * (1.0 - quoin) * step(y, eave - 0.3) * step(0.0, hy);
                diffuseColor.rgb *= 1.0 - 0.35 * pipeOn * smoothstep(0.11, 0.06, abs(pipeAt - 0.07));
                float pipe = pipeOn * roofLine(abs(pipeAt), 0.05, px);
                diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.2, 0.195, 0.185) * (1.15 - 5.0 * abs(pipeAt + 0.015)), pipe);
              }
              #endif

              // eaves cornice, its shadow, and the wall darkening up under the roof
              float cor = step(eave - 0.42, y) * step(y, eave + 0.05);
              diffuseColor.rgb = mix(diffuseColor.rgb, trim * stoneGrain * 1.03, cor * 0.95);
              diffuseColor.rgb *= 1.0 - 0.34 * (step(eave - 0.56, y) - step(eave - 0.42, y));
              diffuseColor.rgb *= 0.86 + 0.14 * (1.0 - smoothstep(eave - 2.2, eave - 0.56, y) * step(y, eave - 0.56));
            }
            bayOn = 1.0;
          }
          #else
          float fy = fract((vWin.y - 0.9) / 3.1);
          float ledge = 1.0 - 0.08 * smoothstep(0.08, 0.0, min(fy, 1.0 - fy));
          float grain = 0.93 +
            0.09 * winNoise(wbWinUv * vec2(0.35, 0.6), vExtra.x + 5.0) +
            0.05 * winNoise(wbWinUv * vec2(1.7, 2.6), vExtra.x + 9.0);
          diffuseColor.rgb *= mix(1.0, baseShade * ledge * grain, wall);
          if (wall > 0.5) {
            vec2 g = (wbWinUv - vec2(0.0, 0.9)) / vec2(2.7, 3.1);
            vec2 cell = floor(g);
            vec2 f = fract(g);
            float validRow = step(0.9, vWin.y) * step(vWin.y, vExtra.w - 0.8);
            float exists = step(0.1, winHash(cell + 23.0, vExtra.x)) * validRow;
            float groundFloor = step(-0.5, cell.y) * step(cell.y, 0.5);
            float isDoor = groundFloor * step(0.72, winHash(cell + 51.0, vExtra.x));
            float pane = step(0.26, f.x) * step(f.x, 0.74) * step(0.3, f.y) * step(f.y, 0.78) * exists * (1.0 - isDoor);
            float frame = step(0.22, f.x) * step(f.x, 0.78) * step(0.26, f.y) * step(f.y, 0.82) * exists * (1.0 - isDoor) - pane;
            float sill = step(0.2, f.x) * step(f.x, 0.8) * step(0.21, f.y) * step(f.y, 0.255) * exists * (1.0 - isDoor);
            diffuseColor.rgb *= 1.0 - frame * 0.32;
            float paneTint = 0.85 + 0.3 * winHash(cell + 77.0, vExtra.x);
            vec3 glass = (diffuseColor.rgb * vec3(0.3, 0.34, 0.4) + vec3(0.02, 0.03, 0.05)) * paneTint;
            glass *= 0.8 + 0.5 * smoothstep(0.3, 0.78, f.y);
            diffuseColor.rgb = mix(diffuseColor.rgb, glass, pane * 0.88);
            diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 1.35 + vec3(0.035), sill * 0.8);
            float door = isDoor * step(0.3, f.x) * step(f.x, 0.7) * step(0.0, f.y) * step(f.y, 0.8) * exists;
            vec3 doorCol = mix(vec3(0.16, 0.11, 0.07), vec3(0.2, 0.2, 0.22), step(0.5, winHash(cell + 91.0, vExtra.x)));
            diffuseColor.rgb = mix(diffuseColor.rgb, doorCol, door * 0.92);
          }
          #endif

          if (wall < 0.5) {
            // size of a pixel on the roof: detail finer than that would only flicker
            float px = max(length(dFdx(vWPos)), length(dFdy(vWPos)));
            float up = abs(wbFaceN.y);
            float broad = winNoise(vWPos.xz * 0.23, vExtra.x);
            #ifdef USE_GND
            // distance to the nearest ridge (1), valley (2) and free edge (3) of this face
            vec3 kinds = mod(floor(vExtra.w / vec3(1.0, 4.0, 16.0) + 0.001), 4.0);
            vec3 dRidge = mix(vec3(99.0), vEdge.xyz, step(abs(kinds - 1.0), vec3(0.5)));
            vec3 dValley = mix(vec3(99.0), vEdge.xyz, step(abs(kinds - 2.0), vec3(0.5)));
            vec3 dFree = mix(vec3(99.0), vEdge.xyz, step(abs(kinds - 3.0), vec3(0.5)));
            float ridge = min(dRidge.x, min(dRidge.y, dRidge.z));
            float valley = min(dValley.x, min(dValley.y, dValley.z));
            float rim = min(dFree.x, min(dFree.y, dFree.z));
            #endif
            if (up > 0.97) {
              // flat roof: gravel or felt sheets, stains where water stands, a metal parapet
              float felt = step(0.45, fract(vExtra.x * 6.37));
              float stain = winNoise(vWPos.xz * 0.6 + 7.0, vExtra.x);
              diffuseColor.rgb *= 0.86 + 0.2 * broad + 0.12 * smoothstep(0.35, 0.75, stain);
              float grainF = 1.0 - smoothstep(0.02, 0.09, px);
              if (grainF > 0.0) {
                float grain = winNoise(vWPos.xz * mix(14.0, 40.0, felt), vExtra.x) - 0.5;
                diffuseColor.rgb *= 1.0 + grain * grainF * mix(0.42, 0.14, felt);
              }
              #ifdef USE_GND
              float seam = abs(fract(vWin.x) - 0.5);
              diffuseColor.rgb *= 1.0 - 0.3 * felt * roofLine(0.5 - seam, 0.025, px);
              float cap = roofLine(rim, 0.32, px);
              diffuseColor.rgb *= 1.0 - 0.4 * (roofLine(rim, 0.55, px) - cap);
              diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.3, 0.31, 0.32), cap * 0.85);
              #endif
            } else {
              // pitched roof: tile rows along the eaves, darker towards the bottom where moss grows
              diffuseColor.rgb *= 0.9 + 0.18 * broad;
              if (up > 0.2) {
                vec2 dir2 = normalize(wbFaceN.xz + vec2(1e-5, 0.0));
                vec2 along = vec2(dot(vWPos.xz, vec2(-dir2.y, dir2.x)), -dot(vWPos.xz, dir2) / max(0.3, up));
                #ifdef USE_ROOFTEX
                vec2 ruv = along / 2.2;
                vec4 ra = texture2D(uRoofA, ruv);
                roofNrm = texture2D(uRoofN, ruv);
                roofTbn = cotangentFrame(wbFaceN, vWPos, ruv);
                // keep the building's roof color, take the tile relief from the texture
                float lum = dot(ra.rgb, vec3(0.2126, 0.7152, 0.0722)) / 0.26;
                float tileF = 1.0 - smoothstep(0.02, 0.075, px); // a tile is 27 cm
                diffuseColor.rgb *= 1.0 + (clamp(lum, 0.4, 1.4) - 1.0) * 0.12 * tileF;
                float row = fract(ruv.y * 8.0);
                diffuseColor.rgb *= 1.0 - 0.34 * tileF * (1.0 - smoothstep(0.04, 0.2, min(row, 1.0 - row)));
                roofOn = 1.0;
                #else
                float row = fract(dot(vWPos.xz, dir2) / 0.42);
                float tile = 0.93 + 0.07 * smoothstep(0.1, 0.45, abs(row - 0.5) * 2.0);
                float col = 0.97 + 0.05 * winHash(floor(vec2(dot(vWPos.xz, vec2(-dir2.y, dir2.x)) / 0.55, dot(vWPos.xz, dir2) / 0.42)), vExtra.x);
                diffuseColor.rgb *= tile * col;
                #endif
              }
              #ifdef USE_GND
              float cap = roofLine(ridge, 0.17, px);
              diffuseColor.rgb *= 1.0 - 0.45 * (roofLine(ridge, 0.23, px) - cap);
              diffuseColor.rgb *= 1.0 + 0.16 * cap;
              diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.13, 0.135, 0.14), 0.85 * roofLine(valley, 0.16, px));
              diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.16, 0.155, 0.15), 0.8 * roofLine(rim, 0.13, px));
              #endif
            }
          }
        }`
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        roughnessFactor = mix(roughnessFactor, 0.14, bayGlass); // panes mirror the sky, softly`
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
        metalnessFactor = mix(metalnessFactor, 0.1, bayGlass);`
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        if (bayOn > 0.5) {
          float nearF = 1.0 - smoothstep(40.0, 160.0, length(vViewPosition));
          vec3 nw = normalize(bayTbn * unpackNormalRG(bayNrm, 1.2 * nearF));
          normal = normalize((viewMatrix * vec4(nw, 0.0)).xyz);
        } else if (roofOn > 0.5) {
          float nearF = 1.0 - smoothstep(20.0, 80.0, length(vViewPosition));
          vec3 nw = normalize(roofTbn * unpackNormalRG(roofNrm, nearF));
          normal = normalize((viewMatrix * vec4(nw, 0.0)).xyz);
        }`
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        {
          float isWall = vExtra.y;
          float eaveH = vExtra.w;
          #ifdef USE_BAYS
          vec2 cell = bayCell;
          float pane = bayGlass * isWall;
          #else
          vec2 cell = floor((wbWinUv - vec2(0.0, 0.9)) / vec2(2.7, 3.1));
          float pane = windowMask(wbWinUv, eaveH, vExtra.x);
          #endif
          float h = winHash(cell, vExtra.x);
          float lit = step(1.0 - u_litRatio, h);
          float coolMix = step(0.92, fract(h * 13.0));
          vec3 winCol = mix(vec3(1.0, 0.62, 0.30), vec3(0.72, 0.80, 1.0), coolMix);
          // rooms differ: reading lamp, TV glow, ceiling light
          float flicker = 0.4 + 0.6 * fract(h * 31.0);
          #ifdef USE_BAYS
          // shop windows: dimmer display lighting, brighter under the lintel
          float shop = step(4.5, bayLayerId) * step(bayLayerId, 5.5);
          vec2 shopF = bayUv;
          float shopGrad = mix(0.45, 1.0, smoothstep(0.05, 0.95, shopF.y));
          // shelves and goods behind the pane: thin dark bands, blocks of varying brightness
          float shelf = 0.7 + 0.3 * step(0.1, fract(shopF.y * 4.0));
          float goods = mix(0.5, 1.0, step(0.4, winHash(floor(vec2(shopF.x * 6.0, shopF.y * 4.0)) + cell * 7.0, vExtra.x)));
          flicker *= mix(1.0, 0.45 * shopGrad * shelf * goods, shop);
          #endif
          totalEmissiveRadiance += winCol * (pane * lit * isWall * flicker) * u_windowGlow;
          totalEmissiveRadiance += bayRefl;
          float falloff = mix(0.4, exp(-max(vWin.y, 0.0) * 0.06), isWall);
          totalEmissiveRadiance += vec3(1.0, 0.74, 0.42) * vExtra.z * falloff * u_floodGlow;
        }`
      );
    mat.userData.shader = shader;
  };
  mat.customProgramCacheKey = () => `buildings-${bays ? 'bays' : 'proc'}-${roofTex ? 'roof' : ''}-${groundAttr ? 'gnd' : ''}-v10`;
  return weatherize(mat, { snow: true, wet: true });
}

// ---------------------------------------------------------------------------
// Roof shapes
// ---------------------------------------------------------------------------

// Oriented bounding box via the footprint's principal axis
function orientedBox(ring) {
  let cx = 0;
  let cy = 0;
  for (const p of ring) {
    cx += p.x;
    cy += p.y;
  }
  cx /= ring.length;
  cy /= ring.length;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const p of ring) {
    const dx = p.x - cx;
    const dy = p.y - cy;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  let axis = new THREE.Vector2(Math.cos(theta), Math.sin(theta));
  let perp = new THREE.Vector2(-axis.y, axis.x);
  let minA = Infinity, maxA = -Infinity, minB = Infinity, maxB = -Infinity;
  for (const p of ring) {
    const dx = p.x - cx;
    const dy = p.y - cy;
    const a = dx * axis.x + dy * axis.y;
    const b = dx * perp.x + dy * perp.y;
    minA = Math.min(minA, a); maxA = Math.max(maxA, a);
    minB = Math.min(minB, b); maxB = Math.max(maxB, b);
  }
  if (maxA - minA < maxB - minB) {
    [axis, perp] = [perp, axis];
    [minA, minB] = [minB, minA];
    [maxA, maxB] = [maxB, maxA];
  }
  const c = new THREE.Vector2(
    cx + axis.x * (minA + maxA) / 2 + perp.x * (minB + maxB) / 2,
    cy + axis.y * (minA + maxA) / 2 + perp.y * (minB + maxB) / 2
  );
  return {
    c,
    axis,
    perp,
    halfLen: Math.max(0.5, (maxA - minA) / 2),
    halfWidth: Math.max(0.5, (maxB - minB) / 2),
  };
}

const GABLE_DEFAULT_TYPES = new Set([
  'yes', 'house', 'detached', 'semidetached_house', 'terrace', 'residential', 'apartments',
]);

// Hip roof over arbitrary footprints (incl. courtyards): height rises with the
// distance to the nearest footprint edge — a cheap straight-skeleton stand-in.
function edgeDistanceFn(outer, holes) {
  const edges = [];
  for (const ring of [outer, ...holes]) {
    for (let i = 0; i < ring.length; i++) {
      edges.push([ring[i], ring[(i + 1) % ring.length]]);
    }
  }
  return (p) => {
    let min = Infinity;
    for (const [a, b] of edges) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const lenSq = dx * dx + dy * dy || 1e-9;
      const t = THREE.MathUtils.clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq, 0, 1);
      const ex = a.x + dx * t - p.x;
      const ey = a.y + dy * t - p.y;
      const d = ex * ex + ey * ey;
      if (d < min) min = d;
    }
    return Math.sqrt(min);
  };
}

function resolveRoof(b, outer, holes, ctx) {
  let shape = b.roof?.shape ?? null;
  if (shape === 'flat') return null;
  const area = Math.abs(ringArea(outer));
  if (!shape) {
    // German old towns are gabled by default; keep big/complex footprints flat
    const gableOk =
      holes.length === 0 &&
      outer.length <= 12 &&
      area < 700 &&
      (b.minHeight ?? 0) === 0 &&
      GABLE_DEFAULT_TYPES.has(b.type);
    // large historic/landmark buildings (Residenz & Co.) get hip/mansard roofs
    const hipOk =
      !gableOk &&
      area > 600 &&
      (b.minHeight ?? 0) === 0 &&
      (ctx.stone || ctx.flood > 0.25) &&
      b.height > 9;
    if (gableOk) shape = 'gabled';
    else if (hipOk) shape = 'hip-edge';
    else return null;
  }

  // courtyard footprints can't use the box-based shapes — fall back to edge distance
  if (holes.length > 0 && (shape === 'hipped' || shape === 'gabled' || shape === 'mansard')) {
    shape = 'hip-edge';
  }
  if (shape === 'hip-edge') {
    const obb = orientedBox(outer);
    const run = Math.min(obb.halfWidth, 9);
    const roofH = b.roof?.height ?? Math.min(5.5, run * 0.7);
    const dist = edgeDistanceFn(outer, holes);
    return {
      shape,
      height: roofH,
      maxEdge: 4,
      t: (p) => THREE.MathUtils.clamp(dist(p) / run, 0, 1),
      isDome: false,
    };
  }
  const obb = orientedBox(outer);
  const defaultH = {
    gabled: Math.min(4.5, obb.halfWidth * 0.8),
    hipped: Math.min(4.5, obb.halfWidth * 0.8),
    pyramidal: Math.min(8, obb.halfWidth * 1.1),
    dome: obb.halfWidth * 0.9,
    onion: obb.halfWidth * 1.1,
    skillion: Math.min(3, obb.halfWidth * 0.4),
    gambrel: Math.min(5, obb.halfWidth * 0.9),
    round: Math.min(4, obb.halfWidth * 0.7),
  };
  const roofH = b.roof?.height ?? defaultH[shape] ?? Math.min(4, obb.halfWidth * 0.7);
  if (!(roofH > 0.3)) return null;

  const { c, axis, perp, halfLen, halfWidth } = obb;
  const axDist = (p) => Math.abs((p.x - c.x) * axis.x + (p.y - c.y) * axis.y);
  const perpDist = (p) => Math.abs((p.x - c.x) * perp.x + (p.y - c.y) * perp.y);
  let tFn;
  switch (shape) {
    case 'hipped': {
      const ridgeHalf = Math.max(0, halfLen - halfWidth);
      tFn = (p) => 1 - Math.hypot(Math.max(0, axDist(p) - ridgeHalf), perpDist(p)) / halfWidth;
      break;
    }
    case 'pyramidal':
      tFn = (p) => 1 - Math.max(axDist(p) / halfLen, perpDist(p) / halfWidth);
      break;
    case 'dome':
    case 'onion':
    case 'round': {
      tFn = (p) => {
        const r = Math.max(axDist(p) / halfLen, perpDist(p) / halfWidth);
        return Math.sqrt(Math.max(0, 1 - r * r));
      };
      break;
    }
    case 'skillion':
      tFn = (p) => (((p.x - c.x) * perp.x + (p.y - c.y) * perp.y) / halfWidth + 1) / 2;
      break;
    case 'gambrel':
    case 'gabled':
    default:
      tFn = (p) => 1 - perpDist(p) / halfWidth;
      break;
  }
  const isDome = shape === 'dome' || shape === 'onion' || shape === 'round';
  return {
    shape,
    height: roofH,
    maxEdge: THREE.MathUtils.clamp(halfWidth / (isDome ? 4 : 2.5), 2, 10),
    t: (p) => THREE.MathUtils.clamp(tFn(p), 0, 1),
    isDome,
  };
}

/**
 * Builds one merged mesh for buildings and building parts.
 * Attributes: position, normal, color, aWin (u along wall, v above base),
 * aExtra (seed, isWall, flood, eave height above base)
 */
export async function buildBuildings(buildings, onProgress = () => {}, tex = null) {
  const pos = [];
  const col = [];
  const win = [];
  const extra = [];

  const pushTri = (ax, ay, az, bx, by, bz, cx, cy, cz, c, uvs, seed, isWall, flood, eaveH) => {
    pos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    for (let k = 0; k < 3; k++) col.push(c.r, c.g, c.b);
    win.push(uvs[0], uvs[1], uvs[2], uvs[3], uvs[4], uvs[5]);
    for (let k = 0; k < 3; k++) extra.push(seed, isWall, flood, eaveH);
  };

  let processed = 0;
  for (const b of buildings) {
    processed++;
    if (processed % 800 === 0) {
      onProgress(processed / buildings.length);
      await new Promise((r) => requestAnimationFrame(r));
    }

    const outer = projectRing(b.outer);
    if (outer.length < 3) continue;
    const area = Math.abs(ringArea(outer));
    if (area < 4) continue;
    const holes = b.holes.map(projectRing).filter((h) => h.length >= 3);

    // base/top elevation from terrain under the footprint
    let ground = Infinity;
    let crest = -Infinity;
    for (const p of outer) {
      const g = groundY(p.x, p.y);
      ground = Math.min(ground, g);
      crest = Math.max(crest, g);
    }
    if (!Number.isFinite(ground)) continue;
    const minHeight = b.minHeight ?? 0;
    const height = Math.max(3, b.height);
    // on steep slopes keep the uphill side visible too
    const top = Math.max(ground + height, crest + Math.min(height, 10));
    const baseY = ground + minHeight;
    const bottom = minHeight > 0 ? baseY : ground - 6; // skirt into slopes

    const seed = hash01(b.id);
    const stone = isStone(b.type);
    const centroid = ringCentroid(outer);
    const flood = floodFactor(centroid);

    const roof = resolveRoof(b, outer, holes, { stone, flood });
    const roofH = roof ? Math.min(roof.height, (top - baseY) * 0.7) : 0;
    const eave = top - roofH;
    const eaveH = windowsAllowed(b.type, eave - baseY) ? eave - baseY : 0;
    const roofYAt = roof ? (p) => eave + roofH * roof.t(p) : () => top;

    const taggedWall = colorFromTag(b.wallColor);
    if (taggedWall) tameColor(taggedWall);
    const taggedRoof = colorFromTag(b.roofColor);
    if (taggedRoof) tameColor(taggedRoof);
    const wallC = (taggedWall ?? (stone ? STONE : WALL_PALETTE[Math.floor(seed * WALL_PALETTE.length)]))
      .clone()
      .multiplyScalar(taggedWall ? 0.95 + hash01(b.id + 7) * 0.1 : 0.85 + hash01(b.id + 7) * 0.3);
    const roofC = (taggedRoof ?? (stone
      ? roof?.isDome ? COPPER : STONE_ROOF
      : ROOF_PALETTE[Math.floor(hash01(b.id + 13) * ROOF_PALETTE.length)]
    ))
      .clone()
      .multiplyScalar(taggedRoof ? 0.95 + hash01(b.id + 31) * 0.1 : 0.85 + hash01(b.id + 31) * 0.3);

    // --- walls ---
    // In (x, z) with z = south, outward-facing walls need the outer ring clockwise
    // (negative ringArea); holes the opposite.
    const rings = [ringArea(outer) > 0 ? outer.slice().reverse() : outer].concat(
      holes.map((h) => (ringArea(h) < 0 ? h.slice().reverse() : h))
    );
    for (const ring of rings) {
      let u = 0;
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i];
        const c = ring[(i + 1) % ring.length];
        const segLen = a.distanceTo(c);
        if (segLen < 0.01) continue;
        const u2 = u + segLen;
        const topA = roofYAt(a);
        const topC = roofYAt(c);
        pushTri(a.x, bottom, a.y, c.x, bottom, c.y, c.x, topC, c.y, wallC, [u, bottom - baseY, u2, bottom - baseY, u2, topC - baseY], seed, 1, flood, eaveH);
        pushTri(a.x, bottom, a.y, c.x, topC, c.y, a.x, topA, a.y, wallC, [u, bottom - baseY, u2, topC - baseY, u, topA - baseY], seed, 1, flood, eaveH);
        u = u2;
      }
    }

    // --- roof cap ---
    const tri = triangulatePolygon(outer, holes);
    if (tri) {
      let verts = tri.points;
      let tris = tri.triangles;
      if (roof) {
        ({ verts, tris } = subdivideTriangles(verts, tris, roof.maxEdge));
      }
      for (const [i, j, k] of tris) {
        const p1 = verts[i];
        const p2 = verts[j];
        const p3 = verts[k];
        // ensure upward-facing winding (y-up, ring in xz with z = south)
        const cross = (p2.x - p1.x) * (p3.y - p1.y) - (p2.y - p1.y) * (p3.x - p1.x);
        const [q2, q3] = cross > 0 ? [p3, p2] : [p2, p3];
        pushTri(
          p1.x, roofYAt(p1), p1.y,
          q2.x, roofYAt(q2), q2.y,
          q3.x, roofYAt(q3), q3.y,
          roofC, [0, 0, 0, 0, 0, 0], seed, 0, flood * 0.7, eaveH
        );
      }
      // floating parts get a bottom cap (visible from below)
      if (minHeight > 0) {
        for (const [i, j, k] of tri.triangles) {
          const p1 = tri.points[i];
          const p2 = tri.points[j];
          const p3 = tri.points[k];
          const cross = (p2.x - p1.x) * (p3.y - p1.y) - (p2.y - p1.y) * (p3.x - p1.x);
          const [q2, q3] = cross > 0 ? [p2, p3] : [p3, p2]; // downward
          pushTri(p1.x, baseY, p1.y, q2.x, baseY, q2.y, q3.x, baseY, q3.y, wallC, [0, 0, 0, 0, 0, 0], seed, 0, flood * 0.5, eaveH);
        }
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.setAttribute('aWin', new THREE.Float32BufferAttribute(win, 2));
  geo.setAttribute('aExtra', new THREE.Float32BufferAttribute(extra, 4));
  geo.computeVertexNormals();

  // degenerate triangles yield NaN normals, which poison the post-processing chain
  const nor = geo.attributes.normal.array;
  for (let i = 0; i < nor.length; i += 3) {
    if (!Number.isFinite(nor[i]) || !Number.isFinite(nor[i + 1]) || !Number.isFinite(nor[i + 2])) {
      nor[i] = 0;
      nor[i + 1] = 1;
      nor[i + 2] = 0;
    }
  }

  // OSM fallback: old-town style near the Marktplatz, modern elsewhere
  const markt = project(9.9289, 49.7941);
  const pa = geo.attributes.position.array;
  const style = new Float32Array(pa.length / 3);
  for (let i = 0; i < style.length; i++) style[i] = Math.hypot(pa[i * 3] - markt.x, pa[i * 3 + 2] - markt.z) < 950 ? 0 : 1;
  geo.setAttribute('aStyle', new THREE.BufferAttribute(style, 1));
  const mesh = new THREE.Mesh(geo, createBuildingMaterial(THREE.FrontSide, tex));
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.name = 'buildings';
  onProgress(1);
  return mesh;
}
