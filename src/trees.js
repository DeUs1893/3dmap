// Trees from the Blender-built models (tools/blender/build_trees.py): real
// OSM tree positions plus the scattered park and forest trees. Detailed models
// near the camera, coarse ones beyond — both instanced, re-sorted only when
// the camera has moved a few meters.
import * as THREE from 'three';
import { weatherize } from './weather.js';
import { treeUniforms } from './greenery.js';
import { hash01 } from './geo.js';

export const TREE_KINDS = ['tree_round', 'tree_tall', 'tree_wide', 'tree_conifer'];
// trunk radius at bumper height per kind (m, unscaled) — for collisions
const TRUNK_R = [0.34, 0.36, 0.46, 0.28];
const NEAR = 170;
const CELL = 40;

const FOLIAGE = [0x4a6a36, 0x557a3c, 0x3f5c30, 0x5f7f3f, 0x496b3a].map((c) => new THREE.Color(c));
const CONIFER = [0x2f4a30, 0x35523a, 0x2a4330].map((c) => new THREE.Color(c));

const dir = new THREE.Vector3();

function treeMaterial() {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0 });
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, treeUniforms);
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uTime;
        attribute float aPaint;`
      )
      .replace(
        '#include <color_vertex>',
        `vColor = vec3(1.0);
        #ifdef USE_COLOR
          vColor *= color;
        #endif
        #ifdef USE_INSTANCING_COLOR
          vColor = mix(vColor, vColor * instanceColor.rgb, aPaint); // tint the foliage, not the bark
        #endif`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        #ifdef USE_INSTANCING
        {
          // wind: the crown sways as a whole, the leaf clusters shiver on top
          vec3 ipos = vec3(instanceMatrix[3]);
          float h = smoothstep(2.5, 12.0, transformed.y);
          float ph = ipos.x * 0.21 + ipos.z * 0.17;
          transformed.x += sin(uTime * 1.1 + ph) * h * 0.16 + sin(uTime * 3.1 + position.y * 1.7 + ph) * aPaint * 0.035;
          transformed.z += cos(uTime * 0.9 + ph * 1.3) * h * 0.13 + cos(uTime * 2.7 + position.x * 1.9 + ph) * aPaint * 0.035;
        }
        #endif`
      );
  };
  mat.customProgramCacheKey = () => 'trees-v1';
  return weatherize(mat, { snow: true });
}

export class Forest {
  /**
   * @param models geometries by name (loadAssets on trees.glb)
   * @param spots  [{ x, y, z, kind (index into TREE_KINDS), scale }]
   */
  constructor(scene, models, spots) {
    this.material = treeMaterial();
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
        dummy.scale.set(sc * (0.92 + hash01(i * 7 + 3) * 0.16), sc, sc * (0.92 + hash01(i * 11 + 5) * 0.16));
        dummy.updateMatrix();
        dummy.matrix.toArray(matrices, i * 16);
        const pal = k === 3 ? CONIFER : FOLIAGE;
        c.copy(pal[Math.floor(seed * pal.length) % pal.length]).multiplyScalar(0.86 + hash01(i * 13 + 1) * 0.28);
        c.toArray(colors, i * 3);
      });
      const make = (geo, cap, label) => {
        const mesh = new THREE.InstancedMesh(geo, this.material, Math.max(1, cap));
        mesh.setColorAt(0, c.set(1, 1, 1));
        mesh.count = 0;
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
      cell.push({ x: s.x, z: s.z, yaw: 0, hl: 0, r: TRUNK_R[s.kind] * s.scale });
    }
  }

  setVisible(v) {
    for (const k of this.kinds) k.near.visible = k.far.visible = v;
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
    for (const k of this.kinds) {
      let a = 0;
      let b = 0;
      const nearM = k.near.instanceMatrix.array;
      const farM = k.far.instanceMatrix.array;
      const nearC = k.near.instanceColor.array;
      const farC = k.far.instanceColor.array;
      const cap = k.near.instanceMatrix.count;
      for (let i = 0; i < k.n; i++) {
        const s = k.list[i];
        const dx = s.x - cam.x;
        const dz = s.z - cam.z;
        // margin: long shadows, and the few degrees until the next update
        if (!view.sees(s.x, s.y + 6, s.z, 60 + (Math.abs(dx) + Math.abs(dz)) * 0.09)) continue;
        const isNear = a < cap && dx * dx + dz * dz < r2;
        const dstM = isNear ? nearM : farM;
        const dstC = isNear ? nearC : farC;
        const j = isNear ? a++ : b++;
        for (let e = 0; e < 16; e++) dstM[j * 16 + e] = k.matrices[i * 16 + e];
        dstC[j * 3] = k.colors[i * 3];
        dstC[j * 3 + 1] = k.colors[i * 3 + 1];
        dstC[j * 3 + 2] = k.colors[i * 3 + 2];
      }
      k.near.count = a;
      k.far.count = b;
      k.near.instanceMatrix.needsUpdate = true;
      k.far.instanceMatrix.needsUpdate = true;
      k.near.instanceColor.needsUpdate = true;
      k.far.instanceColor.needsUpdate = true;
    }
  }
}
