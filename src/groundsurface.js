// Textured ground for the terrain and the landuse layers: Blender-baked lawn,
// stony soil, setts, slabs and asphalt picked per surface kind, with
// anti-tiling, vineyard rows and close-range normal mapping.
import * as THREE from 'three';
import { COTANGENT_GLSL } from './textures.js';
import { project } from './geo.js';
import { dop, DOP_GLSL, useDop } from './dop.js';

const MARKT = project(9.9289, 49.7941);
const TOWN = new THREE.Vector3(MARKT.x, MARKT.z, 0);

export const GROUND_KIND = {
  meadow: 0, // bare terrain outside any landuse polygon
  green: 1,
  forest: 2,
  vineyard: 3,
  cemetery: 4,
  plaza: 5,
  parking: 6,
  urban: 7,
  bed: 8, // riverbed under the water surface
};

/**
 * Patches a MeshStandardMaterial for the terrain tiles, whose geometry carries
 *   aGround = (riverbed, dryness, bare stony soil on steep slopes, paved share)
 * The surface kind comes from the landuse raster. The paved share only counts
 * where no landuse polygon covers the ground (squares, lanes, yards).
 * The vertex color stays the riverbed color.
 * With the aerial photo loaded, the photo sets the color and the tiles only add
 * the close-up structure: grass where it is green, paving or soil elsewhere.
 */
export function applyGroundSurface(mat, tex, landuse) {
  const [albedo, normal] = tex.groundArrays;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, {
      uGroundA: { value: albedo },
      uGroundN: { value: normal },
      uLanduse: { value: landuse.tex },
      uLanduseRect: { value: landuse.rect },
      uTown: { value: TOWN },
    });
    if (useDop(shader)) {
      shader.defines = shader.defines ?? {};
      shader.defines.USE_DOP = '';
    }
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec4 aGround;
        varying vec4 vGround;
        varying vec2 vGP;`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vGround = aGround;
        vGP = position.xz;`
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec4 vGround;
        varying vec2 vGP;
        uniform highp sampler2DArray uGroundA;
        uniform highp sampler2DArray uGroundN;
        uniform sampler2D uLanduse;
        uniform vec4 uLanduseRect;
        uniform vec3 uTown;
        const float GRASS = 0.0;
        const float EARTH = 1.0;
        const float SETT = 2.0;
        const float SLABS = 3.0;
        const float ASPHALT = 4.0;
        ${COTANGENT_GLSL}
        #ifdef USE_DOP
        ${DOP_GLSL}
        // a tile relative to its own mean: structure without color
        vec3 gRelief(vec3 alb, float layer) {
          float mean = dot(textureLod(uGroundA, vec3(0.5, 0.5, layer), 12.0).rgb, vec3(0.333));
          return mix(vec3(dot(alb, vec3(0.333))), alb, 0.2) / max(mean, 0.01);
        }
        #endif
        float gHash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
        }
        float gvNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(mix(gHash(i), gHash(i + vec2(1.0, 0.0)), u.x),
                     mix(gHash(i + vec2(0.0, 1.0)), gHash(i + vec2(1.0, 1.0)), u.x), u.y);
        }
        // explicit gradients: the kind branches are non-uniform at polygon edges
        vec2 gDx, gDy;
        // the code with the most weight among the four nearest cells: straighter than the raster
        float landuseAt(vec2 p) {
          vec2 size = vec2(textureSize(uLanduse, 0));
          vec2 g = (p - uLanduseRect.xy) / uLanduseRect.zw * size - 0.5;
          ivec2 i = ivec2(floor(g));
          vec2 f = g - vec2(i);
          ivec2 hi = ivec2(size) - 1;
          vec4 c = vec4(texelFetch(uLanduse, clamp(i, ivec2(0), hi), 0).r, texelFetch(uLanduse, clamp(i + ivec2(1, 0), ivec2(0), hi), 0).r,
                        texelFetch(uLanduse, clamp(i + ivec2(0, 1), ivec2(0), hi), 0).r, texelFetch(uLanduse, clamp(i + ivec2(1, 1), ivec2(0), hi), 0).r);
          vec4 w = vec4((1.0 - f.x) * (1.0 - f.y), f.x * (1.0 - f.y), (1.0 - f.x) * f.y, f.x * f.y);
          vec4 s = vec4(dot(w, vec4(equal(c, c.xxxx))), dot(w, vec4(equal(c, c.yyyy))), dot(w, vec4(equal(c, c.zzzz))), dot(w, vec4(equal(c, c.wwww))));
          float best = max(max(s.x, s.y), max(s.z, s.w));
          float v = s.x == best ? c.x : (s.y == best ? c.y : (s.z == best ? c.z : c.w));
          return floor(v * 255.0 + 0.5);
        }
        // a tile sampled twice (scaled + rotated) and blended by a low-frequency
        // mask so lawns and soil don't show their 1–2 m repeat
        void gTile(float layer, vec2 p, float period, out vec3 alb, out vec4 nrm) {
          const mat2 R = mat2(0.8, 0.6, -0.6, 0.8);
          float k2 = 1.0 / (period * 2.31);
          vec2 u1 = p / period;
          vec2 u2 = R * p * k2 + vec2(0.31, 0.77);
          vec3 a1 = textureGrad(uGroundA, vec3(u1, layer), gDx / period, gDy / period).rgb;
          vec3 a2 = textureGrad(uGroundA, vec3(u2, layer), R * gDx * k2, R * gDy * k2).rgb;
          vec4 n1 = textureGrad(uGroundN, vec3(u1, layer), gDx / period, gDy / period);
          vec4 n2 = textureGrad(uGroundN, vec3(u2, layer), R * gDx * k2, R * gDy * k2);
          // rotate the second normal back into the ground frame
          n2.rg = (transpose(R) * (n2.rg * 2.0 - 1.0)) * 0.5 + 0.5;
          float m = smoothstep(0.3, 0.7, gvNoise(p / (period * 5.3)));
          alb = mix(a1, a2, m);
          nrm = mix(n1, n2, m);
        }
        void gPlain(float layer, vec2 p, float period, out vec3 alb, out vec4 nrm) {
          alb = textureGrad(uGroundA, vec3(p / period, layer), gDx / period, gDy / period).rgb;
          nrm = textureGrad(uGroundN, vec3(p / period, layer), gDx / period, gDy / period);
        }
        // the baked slabs are almost white; worn paving sits close to the setts
        void gSlabs(vec2 p, out vec3 alb, out vec4 nrm) {
          gPlain(SLABS, p, 1.8, alb, nrm);
          alb *= 0.52;
        }`
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        vec4 gNrm = vec4(0.5, 0.5, 1.0, 1.0);
        float gNrmK = 0.0;
        {
          vec2 p = vGP;
          gDx = dFdx(p);
          gDy = dFdy(p);
          // landuse under this pixel, its raster edge roughened like a real border
          vec2 rough = vec2(gvNoise(p * 1.3), gvNoise(p * 1.3 + 17.0)) - 0.5;
          float code = landuseAt(p + rough * 1.6);
          if (mod(code, 8.0) > 4.5) code = landuseAt(p + rough * 0.2); // paving ends in a straight edge
          float detail = floor(code / 8.0);
          float kind = vGround.x > 0.5 ? 8.0 : code - detail * 8.0;
          float rowA = detail * 0.0981747704; // π / 32
          float rowW = dot(p, vec2(cos(rowA), sin(rowA))) / 1.8;
          float rowAA = max(length(gDx), length(gDy)) / 1.8;
          float settPlaza = detail;
          float big = gvNoise(p / 41.0);
          float mid = gvNoise(p / 6.7 + 13.1);
          vec3 lawnTint = vec3(1.32, 1.24, 0.98) * (0.84 + 0.32 * big);
          vec3 alb = diffuseColor.rgb;
          #ifdef USE_DOP
          vec2 dUv = dopUv(p);
          vec3 photo = dopGrade(texture2D(uDop, dUv).rgb);
          if (kind < 7.5) {
            // up close the photo is a blurred base, its cars and crowns fade out
            vec3 soft = dopGrade(textureLod(uDop, dUv, 2.8).rgb);
            vec3 mix3 = mix(soft, photo, 0.3);
            float dist = length(vViewPosition);
            float green = smoothstep(0.03, 0.13, (2.0 * mix3.g - mix3.r - mix3.b) / (mix3.r + mix3.g + mix3.b));
            float close = 1.0 - smoothstep(30.0, 150.0, dist);
            // squares and car parks: smear the parked cars completely
            float bare = 1.0 - green;
            mix3 = mix(mix3, dopGrade(textureLod(uDop, dUv, 4.4).rgb), 0.85 * bare);
            close = max(close, bare * (1.0 - smoothstep(180.0, 520.0, dist)));
            vec3 grA; vec4 grN;
            gTile(GRASS, p, 1.0, grA, grN);
            vec3 ba; vec4 bn;
            bool town = kind > 4.5 || (kind < 0.5 && vGround.w > 0.12);
            if (town && kind > 5.5 && kind < 6.5) {
              gPlain(ASPHALT, p, 4.0, ba, bn);
              ba = gRelief(ba, ASPHALT);
            } else if (town && (kind < 5.5 ? (kind < 0.5 ? gvNoise(p / 29.0 + 3.0) < 0.7 : settPlaza > 0.5) : gvNoise(p / 29.0 + 3.0) > 0.45)) {
              gPlain(SETT, p, 2.0, ba, bn);
              ba = gRelief(ba, SETT);
            } else if (town) {
              gPlain(SLABS, p, 1.8, ba, bn);
              ba = gRelief(ba, SLABS);
            } else {
              gTile(EARTH, p, 2.0, ba, bn);
              ba = gRelief(ba, EARTH);
            }
            if (kind > 2.5 && kind < 3.5) {
              // vine rows
              float rw = abs(fract(rowW) - 0.5) * 2.0;
              green = mix(1.0 - smoothstep(0.34 - rowAA, 0.34 + rowAA, rw), green, smoothstep(0.2, 0.55, rowAA));
              mix3 *= mix(1.0, mix(1.18, 0.72, green), close);
            }
            vec3 relief = mix(ba, gRelief(grA, GRASS), green);
            alb = mix(photo, mix3 * mix(vec3(1.0), relief, 0.85), close);
            gNrm = mix(bn, grN, green);
            gNrmK = 0.9;
          }
          #else
          if (kind < 4.5) {
            // vegetated kinds share the lawn sample
            vec3 grA; vec4 grN;
            gTile(GRASS, p, 1.0, grA, grN);
            grA = grA * 1.3 + vec3(0.013, 0.012, 0.008); // the baked blades have almost no red and blue
            vec3 eaA; vec4 eaN;
            gTile(EARTH, p, 2.0, eaA, eaN);
            if (kind < 0.5) {
              // meadow: dry, yellowish patches; stony where the slope is steep
              vec3 dryTint = vec3(1.6, 1.36, 0.84);
              float dry = clamp(vGround.y + (gvNoise(p / 90.0) - 0.5) * 0.7 + (mid - 0.5) * 0.3, 0.0, 1.0);
              alb = grA * mix(lawnTint, dryTint, dry);
              float rock = smoothstep(0.2, 0.8, vGround.z + (mid - 0.5) * 0.4);
              alb = mix(alb, eaA * vec3(0.95, 0.9, 0.82), rock);
              gNrm = mix(grN, eaN, rock);
              float pf = vGround.w;
              if (pf > 0.01) {
                float n = gvNoise(p / 13.0) * 0.7 + gvNoise(p / 3.7 + 7.0) * 0.3;
                float paved = smoothstep(1.0 - pf - 0.04, 1.0 - pf + 0.04, n);
                vec3 pa; vec4 pn;
                // old town: setts almost everywhere; slabs creep in further out
                float settShare = mix(0.4, 0.92, smoothstep(0.6, 1.0, pf));
                if (gvNoise(p / 29.0 + 3.0) < settShare) gPlain(SETT, p, 2.0, pa, pn);
                else gSlabs(p, pa, pn);
                alb = mix(alb, pa * (0.8 + 0.14 * big), paved);
                gNrm = mix(gNrm, pn, paved);
              }
            } else if (kind < 1.5) {
              alb = grA * lawnTint * 1.06;
              gNrm = grN;
            } else if (kind < 2.5) {
              // forest floor: dark grass, leaf litter and soil
              float soil = smoothstep(0.35, 0.75, mid);
              alb = mix(grA * vec3(0.8, 0.82, 0.66), eaA * vec3(0.62, 0.5, 0.38), soil) * (0.8 + 0.2 * big);
              gNrm = mix(grN, eaN, soil);
            } else if (kind < 3.5) {
              // vineyard: light stony Muschelkalk soil with green vine rows
              float aa = rowAA;
              float rw = abs(fract(rowW) - 0.5) * 2.0;
              float vine = 1.0 - smoothstep(0.34 - aa, 0.34 + aa, rw);
              vine = mix(vine, 0.34, smoothstep(0.2, 0.55, aa));
              vec3 leaves = grA * vec3(1.05, 1.15, 0.7) * (0.75 + 0.5 * gvNoise(p * 2.3));
              vec3 soilC = mix(eaA * vec3(1.08, 1.02, 0.92), grA * lawnTint, 0.25 * mid);
              alb = mix(soilC, leaves, vine);
              gNrm = mix(eaN, grN, vine);
            } else {
              alb = grA * lawnTint * 0.92;
              gNrm = grN;
            }
            gNrmK = 1.0;
          } else if (kind < 5.5) {
            vec3 a; vec4 n;
            if (settPlaza > 0.5) gPlain(SETT, p, 2.0, a, n);
            else gSlabs(p, a, n);
            alb = a * (0.92 + 0.12 * big);
            gNrm = n;
            gNrmK = 0.9;
          } else if (kind < 6.5) {
            vec3 a; vec4 n;
            gPlain(ASPHALT, p, 4.0, a, n);
            alb = a * (0.9 + 0.2 * big);
            gNrm = n;
            gNrmK = 0.7;
          } else if (kind < 7.5) {
            // block interiors: courtyards paved, gardens green — the paved
            // share grows towards the old town
            float n = gvNoise(p / 13.0) * 0.7 + gvNoise(p / 3.7 + 7.0) * 0.3;
            float pf = 0.8 - 0.6 * clamp((distance(p, uTown.xy) - 700.0) / 700.0, 0.0, 1.0);
            float paved = smoothstep(1.0 - pf - 0.04, 1.0 - pf + 0.04, n);
            vec3 grA; vec4 grN;
            gTile(GRASS, p, 1.0, grA, grN);
            grA = grA * 1.3 + vec3(0.013, 0.012, 0.008); // the baked blades have almost no red and blue
            vec3 pa; vec4 pn;
            if (gvNoise(p / 29.0 + 3.0) > 0.55) gPlain(SETT, p, 2.0, pa, pn);
            else gSlabs(p, pa, pn);
            alb = mix(grA * lawnTint * 0.95, pa * (0.78 + 0.14 * big), paved);
            gNrm = mix(grN, pn, paved);
            gNrmK = 0.9;
          }
          #endif
          diffuseColor.rgb = alb;
        }`
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        {
          // unconditional: the frame uses derivatives (strength 0 keeps the normal)
          mat3 gTbn = cotangentFrame(normal, -vViewPosition, vGP);
          float gNear = 1.0 - smoothstep(25.0, 150.0, length(vViewPosition));
          normal = normalize(gTbn * unpackNormalRG(gNrm, gNrmK * gNear));
        }`
      );
  };
  mat.customProgramCacheKey = () => `ground-tex-v7${dop.ready ? '-dop' : ''}`;
  return mat;
}

/**
 * Built-up density from building footprints: share of occupied 10 m cells in
 * a ~90 m window, bilinear. Returns (x, z) → 0..1.
 */
export function builtUpField(buildings) {
  const CELL = 10;
  const R = 4; // window radius in cells
  const xs = [];
  const zs = [];
  for (const b of buildings) {
    const ring = b.outer;
    for (let i = 0; i < ring.length; i++) {
      const a = project(ring[i][0], ring[i][1]);
      const c = project(ring[(i + 1) % ring.length][0], ring[(i + 1) % ring.length][1]);
      const n = Math.max(1, Math.ceil(Math.hypot(c.x - a.x, c.z - a.z) / 5));
      for (let k = 0; k < n; k++) {
        xs.push(a.x + ((c.x - a.x) * k) / n);
        zs.push(a.z + ((c.z - a.z) * k) / n);
      }
    }
  }
  if (!xs.length) return () => 0;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < xs.length; i++) {
    minX = Math.min(minX, xs[i]); maxX = Math.max(maxX, xs[i]);
    minZ = Math.min(minZ, zs[i]); maxZ = Math.max(maxZ, zs[i]);
  }
  minX -= R * CELL;
  minZ -= R * CELL;
  const W = Math.ceil((maxX - minX) / CELL) + R + 2;
  const H = Math.ceil((maxZ - minZ) / CELL) + R + 2;
  const occ = new Uint8Array(W * H);
  for (let i = 0; i < xs.length; i++) {
    occ[Math.floor((zs[i] - minZ) / CELL) * W + Math.floor((xs[i] - minX) / CELL)] = 1;
  }
  // summed-area table → box filter
  const sat = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let row = 0;
    for (let x = 0; x < W; x++) {
      row += occ[y * W + x];
      sat[(y + 1) * (W + 1) + x + 1] = sat[y * (W + 1) + x + 1] + row;
    }
  }
  const dens = new Float32Array(W * H);
  const box = (2 * R + 1) ** 2;
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - R);
    const y1 = Math.min(H, y + R + 1);
    for (let x = 0; x < W; x++) {
      const x0 = Math.max(0, x - R);
      const x1 = Math.min(W, x + R + 1);
      const s = sat[y1 * (W + 1) + x1] - sat[y0 * (W + 1) + x1] - sat[y1 * (W + 1) + x0] + sat[y0 * (W + 1) + x0];
      dens[y * W + x] = s / box;
    }
  }
  return (x, z) => {
    const fx = (x - minX) / CELL - 0.5;
    const fz = (z - minZ) / CELL - 0.5;
    if (fx < 0 || fz < 0 || fx >= W - 1 || fz >= H - 1) return 0;
    const ix = Math.floor(fx);
    const iz = Math.floor(fz);
    const ax = fx - ix;
    const az = fz - iz;
    const i = iz * W + ix;
    return (dens[i] * (1 - ax) + dens[i + 1] * ax) * (1 - az) + (dens[i + W] * (1 - ax) + dens[i + W + 1] * ax) * az;
  };
}

// paved share of open ground: all of it in the old town, about half outside
export function pavedShare(x, z, builtUp) {
  const d = Math.hypot(x - MARKT.x, z - MARKT.z);
  const town = 1 - 0.65 * Math.min(1, Math.max(0, (d - 900) / 700));
  const dense = Math.min(1, Math.max(0, (builtUp - 0.14) / 0.22));
  return town * dense * dense * (3 - 2 * dense);
}
