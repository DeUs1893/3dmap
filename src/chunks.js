// Splits large static layers into square blocks and culls instances on the
// CPU, so every pass (main view, shadow cascades, water mirror, ambient
// occlusion) only draws what it can see.
import * as THREE from 'three';

/**
 * Splits a mesh into a group of blocks of `cell` meters. The blocks share the
 * vertex buffers and the material and differ only in their index.
 */
export function chunkMesh(mesh, cell = 400) {
  const geo = mesh.geometry;
  const pos = geo.attributes.position.array;
  const src = geo.index?.array;
  const total = src ? src.length : geo.attributes.position.count;
  const vert = src ? (i) => src[i] : (i) => i;

  // count per block first, so the index arrays are allocated once
  const blockOf = new Int32Array(total / 3);
  const blocks = new Map();
  for (let t = 0; t < total; t += 3) {
    const a = vert(t) * 3;
    const b = vert(t + 1) * 3;
    const c = vert(t + 2) * 3;
    // collapsed triangles (dropped source surfaces) are never visible
    if (pos[a] === pos[b] && pos[a] === pos[c] && pos[a + 2] === pos[b + 2] && pos[a + 2] === pos[c + 2]) {
      blockOf[t / 3] = -1;
      continue;
    }
    const cx = Math.floor((pos[a] + pos[b] + pos[c]) / 3 / cell);
    const cz = Math.floor((pos[a + 2] + pos[b + 2] + pos[c + 2]) / 3 / cell);
    const key = (cx + 2048) * 4096 + cz + 2048;
    let block = blocks.get(key);
    if (!block) blocks.set(key, (block = { n: 0, id: blocks.size, box: new THREE.Box3() }));
    block.n += 3;
    blockOf[t / 3] = block.id;
  }
  const list = [...blocks.values()];
  for (const b of list) {
    b.index = new Uint32Array(b.n);
    b.k = 0;
  }
  const p = new THREE.Vector3();
  for (let t = 0; t < total; t += 3) {
    const id = blockOf[t / 3];
    if (id < 0) continue;
    const b = list[id];
    for (let k = 0; k < 3; k++) {
      const v = vert(t + k);
      b.index[b.k++] = v;
      b.box.expandByPoint(p.fromArray(pos, v * 3));
    }
  }

  const group = new THREE.Group();
  group.name = mesh.name;
  for (const b of list) {
    const g = new THREE.BufferGeometry();
    for (const [name, attr] of Object.entries(geo.attributes)) g.setAttribute(name, attr);
    g.setIndex(new THREE.BufferAttribute(b.index, 1));
    g.boundingBox = b.box;
    g.boundingSphere = b.box.getBoundingSphere(new THREE.Sphere());
    const m = new THREE.Mesh(g, mesh.material);
    m.castShadow = mesh.castShadow;
    m.receiveShadow = mesh.receiveShadow;
    m.renderOrder = mesh.renderOrder;
    m.name = mesh.name;
    m.matrixAutoUpdate = false;
    group.add(m);
  }
  return group;
}

/**
 * What the current frame can show: the camera frustum widened by a margin for
 * shadows and reflections falling into the picture from outside.
 */
export class ViewCull {
  constructor() {
    this.planes = new Float32Array(20);
    this.frustum = new THREE.Frustum();
    this.m = new THREE.Matrix4();
    this.camera = new THREE.Vector3();
  }

  update(camera) {
    camera.updateMatrixWorld();
    this.m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.m);
    this.camera.copy(camera.position);
    // left, right, top, bottom and near; the far plane never matters here
    let i = 0;
    for (const k of [0, 1, 2, 3, 5]) {
      const pl = this.frustum.planes[k];
      this.planes[i++] = pl.normal.x;
      this.planes[i++] = pl.normal.y;
      this.planes[i++] = pl.normal.z;
      this.planes[i++] = pl.constant;
    }
  }

  /** is a sphere of radius r around (x, y, z) inside the widened view? */
  sees(x, y, z, r) {
    const p = this.planes;
    for (let i = 0; i < 20; i += 4) if (p[i] * x + p[i + 1] * y + p[i + 2] * z + p[i + 3] < -r) return false;
    return true;
  }
}
