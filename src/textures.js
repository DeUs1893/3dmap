// Surface textures baked in Blender (tools/blender/build_textures.py):
// tiling ground/roof materials and the facade bays as a texture array.
// Normal maps pack RG = tangent normal xy, B = height; facade masks R = plaster, G = glass.
import * as THREE from 'three';

export const GROUND_TILES = ['asphalt', 'sett', 'slabs', 'roof', 'grass', 'earth'];
// layers of the ground arrays, in the order the shader in groundsurface.js expects
export const GROUND_LAYERS = ['grass', 'earth', 'sett', 'slabs', 'asphalt'];
export const FACADE_BAYS = ['bay_plain', 'bay_shutters', 'bay_baroque', 'bay_redstone', 'bay_modern', 'bay_shop', 'bay_door'];

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`texture ${url}`));
    img.src = url;
  });
}

function tiled(img, srgb) {
  const t = new THREE.Texture(img);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = 8;
  t.needsUpdate = true;
  return t;
}

function arrayTexture(images, srgb, tiling = false) {
  const w = images[0].width;
  const h = images[0].height;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  // ground tiles use v = up like the single textures, the facade shader flips v itself
  if (tiling) ctx.setTransform(1, 0, 0, -1, 0, h);
  const data = new Uint8Array(w * h * 4 * images.length);
  images.forEach((img, i) => {
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    data.set(ctx.getImageData(0, 0, w, h).data, i * w * h * 4);
  });
  const t = new THREE.DataArrayTexture(data, w, h, images.length);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = tiling ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 8;
  t.flipY = false;
  t.needsUpdate = true;
  return t;
}

/** resolves to { ground: { name: { albedo, normal } }, groundArrays: [albedo, normal], bays } or null */
export async function loadSurfaceTextures(baseUrl) {
  try {
    const url = (n) => `${baseUrl}textures/${n}.png`;
    const ground = {};
    const images = {};
    await Promise.all(
      GROUND_TILES.map(async (n) => {
        const [a, nm] = await Promise.all([loadImage(url(`${n}_albedo`)), loadImage(url(`${n}_normal`))]);
        ground[n] = { albedo: tiled(a, true), normal: tiled(nm, false) };
        images[n] = [a, nm];
      })
    );
    const [albedos, normals, masks] = await Promise.all(
      ['albedo', 'normal', 'mask'].map((k) => Promise.all(FACADE_BAYS.map((n) => loadImage(url(`${n}_${k}`)))))
    );
    return {
      ground,
      groundArrays: [0, 1].map((k) => arrayTexture(GROUND_LAYERS.map((n) => images[n][k]), k === 0, true)),
      bays: { albedo: arrayTexture(albedos, true), normal: arrayTexture(normals, false), mask: arrayTexture(masks, false) },
    };
  } catch (err) {
    console.warn('[textures] Blender-Texturen fehlen — prozeduraler Look', err);
    return null;
  }
}

/** GLSL: tangent frame from screen-space derivatives of position + uv (no tangent attribute needed) */
export const COTANGENT_GLSL = /* glsl */ `
mat3 cotangentFrame(vec3 N, vec3 p, vec2 uv) {
  vec3 dp1 = dFdx(p);
  vec3 dp2 = dFdy(p);
  vec2 duv1 = dFdx(uv);
  vec2 duv2 = dFdy(uv);
  vec3 dp2perp = cross(dp2, N);
  vec3 dp1perp = cross(N, dp1);
  vec3 T = dp2perp * duv1.x + dp1perp * duv2.x;
  vec3 B = dp2perp * duv1.y + dp1perp * duv2.y;
  float invmax = inversesqrt(max(dot(T, T), dot(B, B)) + 1e-12);
  return mat3(T * invmax, B * invmax, N);
}
vec3 unpackNormalRG(vec4 t, float strength) {
  vec2 xy = (t.rg * 2.0 - 1.0) * strength;
  return vec3(xy, sqrt(max(0.0, 1.0 - dot(xy, xy))));
}
`;
