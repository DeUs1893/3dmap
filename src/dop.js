// The official aerial photo (tools/bake-dop.mjs) as a map-wide color layer for
// the ground. Optional: without the files the materials keep their
// procedural colors. Load it before the materials are created.
import * as THREE from 'three';
import { project } from './geo.js';
import { utmToLonLat } from './utm.js';

export const dop = {
  ready: false,
  uniforms: {
    uDop: { value: null },
    uDopU: { value: new THREE.Vector3() }, // u = dot(uDopU, (x, z, 1))
    uDopV: { value: new THREE.Vector3() },
    uDopWinter: { value: 0 }, // 1 = leaves are off, greens turn dull
  },
};

/** affine map from the local x/z meters to the photo's 0..1 (v runs south) */
export function dopTransform(meta) {
  const w = meta.width * meta.cellSize;
  const h = meta.height * meta.cellSize;
  const at = (u, v) => {
    const { lon, lat } = utmToLonLat(meta.minE + u * w, meta.maxN - v * h);
    const p = project(lon, lat);
    return new THREE.Vector3(p.x, p.z, 1);
  };
  // best plane through four points; the grid's slight twist leaves about a meter at the map edge
  const q = [at(0.15, 0.15), at(0.85, 0.15), at(0.15, 0.85), at(0.85, 0.85)];
  const mid = (a, b) => a.clone().add(b).multiplyScalar(0.5);
  const pts = [mid(q[0], q[2]), mid(q[1], q[3]), mid(q[0], q[1])];
  const m = new THREE.Matrix3().set(...pts[0].toArray(), ...pts[1].toArray(), ...pts[2].toArray()).invert();
  return {
    u: new THREE.Vector3(0.15, 0.85, 0.5).applyMatrix3(m),
    v: new THREE.Vector3(0.5, 0.5, 0.15).applyMatrix3(m),
  };
}

export async function loadDop(baseUrl, maxSize) {
  try {
    const [meta, blob] = await Promise.all([
      fetch(`${baseUrl}data/dop.json`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))),
      fetch(`${baseUrl}data/dop.webp`).then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`)))),
    ]);
    const k = Math.min(1, maxSize / Math.max(meta.width, meta.height));
    const img = await createImageBitmap(blob, {
      resizeWidth: Math.round(meta.width * k),
      resizeHeight: Math.round(meta.height * k),
      resizeQuality: 'high',
    });
    const tex = new THREE.Texture(img);
    tex.flipY = false;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    tex.needsUpdate = true;
    const t = dopTransform(meta);
    dop.uniforms.uDop.value = tex;
    dop.uniforms.uDopU.value.copy(t.u);
    dop.uniforms.uDopV.value.copy(t.v);
    dop.ready = true;
    console.info(`[dop] Luftbild geladen (${img.width}×${img.height})`);
  } catch (err) {
    console.warn('[dop] Luftbild fehlt — prozedurale Bodenfarben', err);
  }
}

/** adds the photo to a shader; false if there is none */
export function useDop(shader) {
  if (!dop.ready) return false;
  Object.assign(shader.uniforms, dop.uniforms);
  return true;
}

/** albedo of a roof from its baked photo color (sRGB bytes), which shows it in full sun */
export function dopAlbedo(target, bytes, at) {
  target.setRGB(bytes[at] / 255, bytes[at + 1] / 255, bytes[at + 2] / 255, THREE.SRGBColorSpace);
  const l = 0.2126 * target.r + 0.7152 * target.g + 0.0722 * target.b;
  const warm = THREE.MathUtils.smoothstep((target.r - target.g) / (l + 0.02), 0.05, 0.6);
  const sat = 1.3 + 0.45 * warm;
  const k = 0.4 / (0.5 + 1.5 * l);
  const f = (c) => Math.max(0, l + (c - l) * sat) * k;
  return target.setRGB(f(target.r), f(target.g), f(target.b));
}

export const DOP_GLSL = /* glsl */ `
uniform sampler2D uDop;
uniform vec3 uDopU;
uniform vec3 uDopV;
uniform float uDopWinter;
// the photo already contains sun and shade: compress it into the albedo range of
// the other materials (asphalt 0.1, plaster 0.3) and bring back some color
vec3 dopGrade( vec3 c ) {
  float l = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
  float warm = smoothstep( 0.05, 0.6, ( c.r - c.g ) / ( l + 0.02 ) ); // tiles look washed out from the air
  c = max( mix( vec3( l ), c, 1.36 + 0.4 * warm ), 0.0 );
  float leafy = smoothstep( 0.02, 0.16, ( 2.0 * c.g - c.r - c.b ) / ( c.r + c.g + c.b + 0.01 ) );
  c = mix( c, ( l + 0.012 ) * vec3( 1.2, 1.0, 0.66 ), uDopWinter * leafy * 0.62 );
  return c * 0.52 / ( 0.5 + 1.5 * l );
}
vec2 dopUv( vec2 p ) {
  return vec2( dot( uDopU, vec3( p, 1.0 ) ), dot( uDopV, vec3( p, 1.0 ) ) );
}`;
