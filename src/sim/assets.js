// Loads the Blender-built models (tools/blender/build_assets.py) and turns each
// top-level node into one merged geometry with the attributes the instanced
// shaders expect: color (material color × baked AO), aPaint (instance color
// applies) and aLight (light semantics from the material name), plus uv if the
// model has any.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const LIGHT_CODES = { Tail: 1, Head: 2, IndL: 3, IndR: 4, SigR: 5, SigY: 6, SigG: 7, Display: 9, GlassLit: 10, Lamp: 11 };

export async function loadAssets(url) {
  const gltf = await new GLTFLoader().loadAsync(url);
  gltf.scene.updateMatrixWorld(true);
  const out = {};
  for (const node of gltf.scene.children) {
    const parts = [];
    node.traverse((o) => {
      if (!o.isMesh) return;
      const src = o.geometry;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', src.attributes.position.clone());
      if (src.attributes.normal) g.setAttribute('normal', src.attributes.normal.clone());
      if (src.attributes.uv) g.setAttribute('uv', src.attributes.uv.clone());
      if (src.index) g.setIndex(src.index.clone());
      g.applyMatrix4(o.matrixWorld);
      const name = (o.material?.name ?? '').replace(/\.\d+$/, '');
      const base = o.material?.color ?? new THREE.Color(1, 1, 1);
      const ao = src.attributes.color;
      const n = g.attributes.position.count;
      const col = new Float32Array(n * 3);
      const paint = new Float32Array(n).fill(name === 'Paint' ? 1 : 0);
      const light = new Float32Array(n).fill(LIGHT_CODES[name] ?? 0);
      for (let i = 0; i < n; i++) {
        // soften the baked occlusion a little: it multiplies with GTAO at runtime
        const a = ao ? 0.25 + 0.75 * ao.getX(i) : 1;
        col[i * 3] = base.r * a;
        col[i * 3 + 1] = base.g * a;
        col[i * 3 + 2] = base.b * a;
      }
      g.setAttribute('color', new THREE.BufferAttribute(col, 3));
      g.setAttribute('aPaint', new THREE.BufferAttribute(paint, 1));
      g.setAttribute('aLight', new THREE.BufferAttribute(light, 1));
      parts.push(g);
    });
    if (!parts.length) continue;
    if (parts.some((p) => p.attributes.uv)) {
      for (const p of parts) {
        if (!p.attributes.uv) p.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(p.attributes.position.count * 2), 2));
      }
    }
    // all parts indexed (glTF) — merge as is
    const merged = mergeGeometries(parts.every((p) => p.index) ? parts : parts.map((p) => (p.index ? p.toNonIndexed() : p)));
    if (merged) {
      merged.computeBoundingSphere();
      out[node.name] = merged;
    }
  }
  return out;
}
