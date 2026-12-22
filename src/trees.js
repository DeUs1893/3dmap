// Trees from the Blender-built models (tools/blender/build_trees.py): real
// OSM tree positions plus the scattered park and forest trees. Detailed models
// near the camera, two coarser ones beyond — all instanced, re-sorted only when
// the camera has moved a few meters.
import * as THREE from 'three';
import { weatherize } from './weather.js';
import { treeUniforms } from './greenery.js';
import { hash01 } from './geo.js';
import { dop } from './dop.js';

export const TREE_KINDS = ['tree_round', 'tree_tall', 'tree_wide', 'tree_conifer', 'tree_column', 'tree_small'];
// trunk radius at bumper height per kind (m, unscaled) — for collisions
const TRUNK_R = [0.27, 0.3, 0.4, 0.22, 0.27, 0.1];
const NEAR = 170;
const FAR = 650;
const CELL = 40;

const FOLIAGE = [0x4a6a36, 0x557a3c, 0x3f5c30, 0x5f7f3f, 0x496b3a].map((c) => new THREE.Color(c));
const CONIFER = [0x3b5638, 0x415f3f, 0x354e36].map((c) => new THREE.Color(c));

const dir = new THREE.Vector3();

// model heights in meters (SPECS in tools/blender/build_trees.py)
const HEIGHTS = [11.5, 15.5, 10.5, 14, 17, 5.4];
const CROWNS = [8.8, 7.4, 11.4, 6, 3.5, 3.8]; // widths
const TREE_SHAPES = {
  1: ['Fraxinus', 'Carpinus', 'Betula', 'Alnus', 'Robinia', 'Ulmus', 'Gleditsia', 'Liquidambar', 'Ginkgo', 'Corylus'],
  2: ['Quercus', 'Aesculus', 'Juglans', 'Platanus', 'Fagus', 'Castanea', 'Salix', 'Paulownia', 'Catalpa'],
  3: ['Pinus', 'Picea', 'Abies', 'Thuja', 'Larix', 'Taxus', 'Metasequoia', 'Taxodium', 'Sequoiadendron', 'Pseudotsuga', 'Cedrus', 'Chamaecyparis'],
  4: ['Populus'],
  5: ['Magnolia', 'Sorbus', 'Prunus', 'Malus', 'Pyrus', 'Crataegus', 'Cercis', 'Amelanchier', 'Cornus', 'Ficus', 'Morus'],
};
const GENUS_KIND = new Map(Object.entries(TREE_SHAPES).flatMap(([k, list]) => list.map((g) => [g.toLowerCase(), Number(k)])));

/**
 * model and size for a surveyed tree. `h` 0..1 decides what the data leaves open.
 * @param tree { genus, needles, height, crown } in meters, 0 = unknown
 * @returns { kind, scale (height), wide (width) }
 */
export function treeModel({ genus = '', needles = false, height = 0, crown = 0 }, h) {
  const g = genus.trim().split(/\s+/)[0].toLowerCase();
  let kind = GENUS_KIND.get(g) ?? (needles ? 3 : g ? 0 : h < 0.55 ? 0 : h < 0.8 ? 1 : 2);
  if (kind !== 3 && height && crown) {
    // the survey knows better than the species: columnar cultivars, young and wide trees
    if (height < 6.5) kind = 5;
    else if (crown < height * 0.34) kind = 4;
    else if (kind === 4 || (kind === 5 && height > 8)) kind = crown > height * 0.62 ? 0 : 1;
  }
  const free = (0.62 + ((h * 7.13) % 1) * 0.4) * (kind === 5 ? 1.15 : 1);
  const scale = height ? height / HEIGHTS[kind] : crown ? crown / CROWNS[kind] : free;
  // the cadastre rounds to meters; keep the proportions plausible
  const wide = crown ? Math.min(scale * 1.6, Math.max(scale * 0.6, crown / CROWNS[kind])) : scale;
  return { kind, scale, wide };
}

/** the city's tree cadastre (tools/bake-trees.mjs) → [{ lon, lat, genus, height, crown, girth }] */
export async function loadCadastre(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { origin, genera, trees } = await res.json();
  const out = [];
  for (let i = 0; i < trees.length; i += 6) {
    out.push({
      lon: origin[0] + trees[i] / 1e6,
      lat: origin[1] + trees[i + 1] / 1e6,
      genus: genera[trees[i + 2]],
      height: trees[i + 3],
      crown: trees[i + 4],
      girth: trees[i + 5],
    });
  }
  return out;
}

/**
 * what the calendar does to deciduous trees
 *  leaf   share of the leaves on the tree, 0 bare … 1 full
 *  autumn how far the leaves have turned
 *  fresh  bright young green in spring
 */
export function treeSeason(day) {
  const ramp = THREE.MathUtils.smoothstep;
  return {
    leaf: ramp(day, 92, 128) * (1 - ramp(day, 290, 330)),
    autumn: ramp(day, 262, 305),
    fresh: ramp(day, 88, 105) * (1 - ramp(day, 125, 165)),
  };
}

export const seasonUniforms = {
  uFoliage: { value: null },
  uLeaf: { value: 1 },
  uAutumn: { value: 0 },
  uFresh: { value: 0 },
};

/** snow strips the trees: a green lime tree under a snow cover looks wrong */
export function updateSeason(day, snow = 0) {
  const s = treeSeason(day);
  seasonUniforms.uLeaf.value = s.leaf * (1 - snow);
  seasonUniforms.uAutumn.value = s.autumn;
  dop.uniforms.uDopWinter.value = 1 - s.leaf; // the photo was taken in summer
  seasonUniforms.uFresh.value = s.fresh;
}

/** the leaf atlas (tools/blender/build_foliage.py): R brightness, G coverage, B wood */
export async function loadFoliage(url) {
  const tex = await new THREE.TextureLoader().loadAsync(url);
  tex.flipY = false; // uv as in the glTF file
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 4;
  return tex;
}

const VERTEX_HEAD = /* glsl */ `
attribute vec3 aCard; // atlas uv, 1 = leaf card; zero on meshes that are no trees
uniform float uTime;
varying vec3 vLeaf;
varying float vTree; // random number per tree`;

const WIND = /* glsl */ `
vLeaf = aCard;
vTree = 0.0;
#ifdef USE_INSTANCING
{
  // wind: the crown sways as a whole, the leaf cards shiver on top
  vec3 ipos = vec3( instanceMatrix[ 3 ] );
  vTree = fract( sin( dot( floor( ipos.xz * 4.0 ), vec2( 12.9898, 78.233 ) ) * 0.01 ) * 43758.5453 );
  float h = smoothstep( 2.5, 12.0, transformed.y );
  float ph = ipos.x * 0.21 + ipos.z * 0.17;
  transformed.x += sin( uTime * 1.1 + ph ) * h * 0.16 * aCard.z + sin( uTime * 3.1 + position.y * 1.7 + ph ) * aCard.z * 0.035;
  transformed.z += cos( uTime * 0.9 + ph * 1.3 ) * h * 0.13 * aCard.z + cos( uTime * 2.7 + position.x * 1.9 + ph ) * aCard.z * 0.035;
}
#endif`;

const LEAF_GLSL = /* glsl */ `
uniform sampler2D uFoliage;
uniform float uLeaf;
varying vec3 vLeaf;
varying float vTree;
// R brightness, G coverage, B wood
vec4 leafTexel() {
  vec2 uv = vLeaf.xy;
  vec2 px = uv * vec2( 2048.0, 1024.0 );
  float lod = 0.5 * log2( max( max( dot( dFdx( px ), dFdx( px ) ), dot( dFdy( px ), dFdy( px ) ) ), 1.0 ) );
  vec4 t = texture2D( uFoliage, uv );
  bool evergreen = uv.x > 0.5 && uv.x < 0.75;
  if ( uLeaf < 0.999 && ! evergreen ) {
    // leaves go one by one: patches of the card about a leaf in size
    vec2 cell = floor( uv * vec2( 88.0, 44.0 ) );
    float keep = step( fract( sin( dot( cell, vec2( 127.1, 311.7 ) ) + vTree * 61.0 ) * 43758.5453 ), uLeaf * 1.02 - 0.01 );
    vec4 bare = texture2D( uFoliage, uv + vec2( 0.0, 0.5 ) );
    t = keep * t.g > bare.g ? t : bare;
  }
  // coverage fades out in the small mip levels; without this distant crowns go thin
  t.g *= 1.0 + lod * 0.14;
  return t;
}`;

function sharedVertex(shader) {
  Object.assign(shader.uniforms, treeUniforms, seasonUniforms);
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>\n${VERTEX_HEAD}`)
    .replace('#include <begin_vertex>', `#include <begin_vertex>\n${WIND}`);
}

function treeMaterial() {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0, side: THREE.DoubleSide });
  // smooth leaf edges through the MSAA of the composer target
  mat.alphaToCoverage = true;
  mat.onBeforeCompile = (shader) => {
    sharedVertex(shader);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vTint;\nvarying vec3 vBark;')
      .replace(
        '#include <color_vertex>',
        `vColor = color;
        vTint = vec3(1.0);
        vBark = position * vec3(9.0, 1.6, 9.0);
        #ifdef USE_INSTANCING_COLOR
          vTint = instanceColor.rgb; // for the foliage, not the bark
        #endif`
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        ${LEAF_GLSL}
        uniform float uAutumn;
        uniform float uFresh;
        varying vec3 vTint;
        varying vec3 vBark;`
      )
      .replace(
        '#include <color_fragment>',
        `vec3 leafThrough = vec3(0.0);
        if (vLeaf.z > 0.5) {
          vec4 leaf = leafTexel();
          // cards seen edge-on would show as streaks
          vec3 cardN = normalize(cross(dFdx(vViewPosition), dFdy(vViewPosition)));
          leaf.g *= smoothstep(0.08, 0.32, abs(dot(cardN, normalize(vViewPosition))));
          float edge = max(fwidth(leaf.g), 0.02);
          diffuseColor.a = clamp((leaf.g - 0.45) / edge + 0.5, 0.0, 1.0);
          if (diffuseColor.a < 0.05) discard;
          bool evergreen = vLeaf.x > 0.5 && vLeaf.x < 0.75;
          vec3 tint = vTint;
          if (!evergreen) {
            tint = mix(tint, tint * vec3(1.55, 1.5, 0.75), uFresh);
            // yellow limes, orange maples, brown oaks; not all at the same time
            vec3 fall = mix(vec3(0.46, 0.27, 0.035), vec3(0.36, 0.1, 0.025), smoothstep(0.35, 0.8, vTree));
            fall = mix(fall, vec3(0.17, 0.085, 0.035), smoothstep(0.82, 0.95, vTree));
            tint = mix(tint, fall, clamp(uAutumn * 2.0 - fract(vTree * 7.0) * 0.9 - (1.0 - leaf.r) * 0.4, 0.0, 1.0) * 0.92);
          }
          vec3 leafCol = tint * (0.34 + 1.35 * leaf.r) * vColor.r;
          diffuseColor.rgb = mix(leafCol, vec3(0.105, 0.082, 0.062) * (0.4 + 0.6 * vColor.r), leaf.b);
          leafThrough = leafCol * vec3(1.35, 1.25, 0.45) * (1.0 - leaf.b);
        } else {
          diffuseColor.a = 1.0;
          float ridge = sin(vBark.x + sin(vBark.y) * 1.3) * sin(vBark.z + cos(vBark.y * 1.3) * 1.3);
          diffuseColor.rgb = vColor * (0.82 + 0.26 * ridge);
        }`
      )
      .replace(
        '#include <normal_fragment_begin>',
        // both sides of a card carry the normal of the crown
        `float faceDirection = 1.0;
        vec3 normal = normalize(vNormal);
        vec3 nonPerturbedNormal = normal;`
      )
      .replace(
        '#include <lights_fragment_begin>',
        `#include <lights_fragment_begin>
        #if NUM_DIR_LIGHTS > 0
        {
          // sunlight through the leaves, strongest when looking towards the sun
          float behind = saturate(dot(-directLight.direction, geometryViewDir));
          float thru = 0.22 * saturate(0.4 - dot(geometryNormal, directLight.direction)) + 0.6 * pow(behind, 4.0);
          reflectedLight.directDiffuse += directLight.color * leafThrough * RECIPROCAL_PI * thru;
          // light scattered from leaf to leaf also reaches the shaded ones
          float scatter = 0.34 * vColor.r * (0.65 + 0.35 * dot(geometryNormal, directLight.direction));
          reflectedLight.directDiffuse += directionalLights[0].color * leafThrough * RECIPROCAL_PI * scatter;
        }
        #endif`
      );
  };
  mat.customProgramCacheKey = () => 'trees-v2';
  return weatherize(mat, { snow: true });
}

/** leaf-shaped shadows */
function treeDepthMaterial() {
  const mat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  mat.onBeforeCompile = (shader) => {
    sharedVertex(shader);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${LEAF_GLSL}`)
      .replace('#include <map_fragment>', 'if ( vLeaf.z > 0.5 && leafTexel().g < 0.45 ) discard;');
  };
  mat.customProgramCacheKey = () => 'trees-depth-v2';
  return mat;
}

/**
 * The GTAO pass draws the scene with one override material. Teach it the leaf
 * cut-outs, or every card darkens its surroundings as a full square. Other
 * meshes lack the attributes and read zero, which leaves them untouched.
 */
export function patchNormalPass(mat) {
  mat.onBeforeCompile = (shader) => {
    sharedVertex(shader);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <packing>', `#include <packing>\n${LEAF_GLSL}`)
      .replace('#include <logdepthbuf_fragment>', 'if ( vLeaf.z > 0.5 && leafTexel().g < 0.45 ) discard;\n#include <logdepthbuf_fragment>');
  };
  // walls of the city model are not all wound the same way; left out here, whatever stands behind them would shade them
  mat.side = THREE.DoubleSide;
  mat.customProgramCacheKey = () => 'normal-pass-leaves';
  mat.needsUpdate = true;
}

/** atlas uv and leaf flag in one attribute that no other mesh has: the normal pass relies on it */
function cardGeometry(geo) {
  const g = geo.clone();
  const { uv, aPaint } = g.attributes;
  const card = new Float32Array(uv.count * 3);
  for (let i = 0; i < uv.count; i++) card.set([uv.getX(i), uv.getY(i), aPaint.getX(i)], i * 3);
  g.setAttribute('aCard', new THREE.BufferAttribute(card, 3));
  g.deleteAttribute('aPaint');
  g.deleteAttribute('uv');
  g.deleteAttribute('aLight');
  return g;
}

export class Forest {
  /**
   * @param models geometries by name (loadAssets on trees.glb)
   * @param foliage leaf atlas (loadFoliage)
   * @param spots  [{ x, y, z, kind (index into TREE_KINDS), scale, wide?, trunk? (radius) }]
   */
  constructor(scene, models, foliage, spots) {
    seasonUniforms.uFoliage.value = foliage;
    this.material = treeMaterial();
    const depthMaterial = treeDepthMaterial();
    this.kinds = TREE_KINDS.map((name, k) => {
      const list = spots.filter((s) => s.kind === k);
      const n = list.length;
      const matrices = new Float32Array(n * 16);
      const colors = new Float32Array(n * 3);
      const dummy = new THREE.Object3D();
      const c = new THREE.Color();
      list.forEach((s, i) => {
        const seed = hash01(Math.round(s.x * 31 + s.z * 17));
        dummy.position.set(s.x, s.y - 0.05, s.z);
        dummy.rotation.y = seed * Math.PI * 2;
        const sc = s.scale;
        const w = s.wide ?? sc;
        dummy.scale.set(w * (0.92 + hash01(i * 7 + 3) * 0.16), sc, w * (0.92 + hash01(i * 11 + 5) * 0.16));
        dummy.updateMatrix();
        dummy.matrix.toArray(matrices, i * 16);
        const pal = k === 3 ? CONIFER : FOLIAGE;
        c.copy(pal[Math.floor(seed * pal.length) % pal.length]).multiplyScalar(0.86 + hash01(i * 13 + 1) * 0.28);
        c.toArray(colors, i * 3);
      });
      const make = (geo, cap, label) => {
        const mesh = new THREE.InstancedMesh(cardGeometry(geo), this.material, Math.max(1, cap));
        mesh.setColorAt(0, c.set(1, 1, 1));
        mesh.count = 0;
        mesh.customDepthMaterial = depthMaterial;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.frustumCulled = false;
        mesh.name = `${name}-${label}`;
        scene.add(mesh);
        return mesh;
      };
      return {
        list,
        n,
        matrices,
        colors,
        near: make(models[name], Math.min(n, 1400), 'near'),
        far: make(models[`${name}_lod1`], n, 'far'),
        speck: make(models[`${name}_lod2`], n, 'speck'),
      };
    });
    this.count = spots.length;
    this.last = new THREE.Vector3(1e9, 0, 0);
    this.lastDir = new THREE.Vector3();

    // trunks for collisions
    this.grid = new Map();
    for (const s of spots) {
      const key = Math.floor(s.x / CELL) * 4096 + Math.floor(s.z / CELL);
      let cell = this.grid.get(key);
      if (!cell) this.grid.set(key, (cell = []));
      cell.push({ x: s.x, z: s.z, yaw: 0, hl: 0, r: s.trunk ?? TRUNK_R[s.kind] * s.scale });
    }
  }

  setVisible(v) {
    for (const k of this.kinds) k.near.visible = k.far.visible = k.speck.visible = v;
  }

  /** trunks around (x, z) as collision discs, appended to `out` */
  trunksNear(x, z, out) {
    const cx = Math.floor(x / CELL);
    const cz = Math.floor(z / CELL);
    for (let ix = cx - 1; ix <= cx + 1; ix++) {
      for (let iz = cz - 1; iz <= cz + 1; iz++) {
        const cell = this.grid.get(ix * 4096 + iz);
        if (!cell) continue;
        for (const t of cell) if (Math.abs(t.x - x) < 12 && Math.abs(t.z - z) < 12) out.push(t);
      }
    }
    return out;
  }

  /**
   * sorts the trees in view into the detailed and the coarse meshes
   * @param view ViewCull of the current camera
   */
  update(camera, view) {
    const cam = camera.position;
    camera.getWorldDirection(dir);
    if (this.last.distanceToSquared(cam) < 100 && this.lastDir.dot(dir) > 0.997) return;
    this.last.copy(cam);
    this.lastDir.copy(dir);
    // from high up nothing needs the detailed models
    const r2 = cam.y > 450 ? 0 : NEAR * NEAR;
    const levels = ['near', 'far', 'speck'];
    for (const k of this.kinds) {
      const count = [0, 0, 0];
      const mats = levels.map((l) => k[l].instanceMatrix.array);
      const cols = levels.map((l) => k[l].instanceColor.array);
      const cap = k.near.instanceMatrix.count;
      for (let i = 0; i < k.n; i++) {
        const s = k.list[i];
        const dx = s.x - cam.x;
        const dz = s.z - cam.z;
        // margin: long shadows, and the few degrees until the next update
        if (!view.sees(s.x, s.y + 6, s.z, 60 + (Math.abs(dx) + Math.abs(dz)) * 0.09)) continue;
        const d2 = dx * dx + dz * dz;
        const dy = s.y - cam.y;
        const level = d2 < r2 && count[0] < cap ? 0 : d2 + dy * dy < FAR * FAR ? 1 : 2;
        const j = count[level]++;
        const dstM = mats[level];
        const dstC = cols[level];
        for (let e = 0; e < 16; e++) dstM[j * 16 + e] = k.matrices[i * 16 + e];
        dstC[j * 3] = k.colors[i * 3];
        dstC[j * 3 + 1] = k.colors[i * 3 + 1];
        dstC[j * 3 + 2] = k.colors[i * 3 + 2];
      }
      levels.forEach((l, i) => {
        k[l].count = count[i];
        k[l].instanceMatrix.needsUpdate = true;
        k[l].instanceColor.needsUpdate = true;
      });
    }
  }
}
