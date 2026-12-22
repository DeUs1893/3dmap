import * as THREE from 'three';
import { getMapRect } from './geo.js';
import { groundY } from './terrain.js';
import { aerialUniforms } from './lighting.js';
import { projectRing, clipRingToRect, clipPathToRect, ringArea } from './polyutil.js';

export const NO_MIRROR = 1;

export const waterUniforms = {
  u_time: { value: 0 },
  u_sunDir: { value: new THREE.Vector3(0.3, 0.4, -0.6).normalize() },
  u_sunColor: { value: new THREE.Color(0xffb070) },
  u_skyZenith: { value: new THREE.Color(0x1c2b4d) },
  u_skyHorizon: { value: new THREE.Color(0xff9d5c) },
  u_deepColor: { value: new THREE.Color(0x121d18) }, // muddy river green
  u_bodyLight: { value: new THREE.Color(1, 1, 1) }, // daylight reaching the water body (sky.js)
  u_reflMap: { value: null },
  u_textureMatrix: { value: new THREE.Matrix4() },
  u_reflStrength: { value: 1 },
  // haze (lighting.js); three fills in the scene's fog
  fogColor: { value: new THREE.Color() },
  fogDensity: { value: 0 },
  ...aerialUniforms,
  u_rain: { value: 0 }, // raindrop ripples + dulled glints while it pours
};

/**
 * Prepares water geometry data. Returns:
 *  - level: water surface y
 *  - mask(x, z): water level if the point is inside a water polygon, else null
 *  - shore(x, z): { d, level } with d = signed distance to the waterline in
 *    meters (negative in the water), or null when no water is near
 *  - build(): THREE.Mesh of the animated, planar-reflecting water surface
 */
export function prepareWater(waterPolys, riverLines = []) {
  // rivers extend far beyond the map; clip everything to the rendered extent
  const rect = getMapRect(500);
  const polys = waterPolys
    .map((p) => ({
      outer: clipRingToRect(projectRing(p.outer), rect),
      holes: p.holes
        .map((h) => clipRingToRect(projectRing(h), rect))
        .filter((h) => h.length >= 3),
    }))
    .filter((p) => p.outer.length >= 3);

  // Fallback: if the bank polygons are missing/broken, draw the river from its
  // centerline (waterway=river) buffered by its width.
  const polyArea = polys.reduce((s, p) => s + Math.abs(ringArea(p.outer)), 0);
  const strokes = [];
  if (polyArea < 60000) {
    for (const line of riverLines) {
      for (const piece of clipPathToRect(projectRing(line.path), rect)) {
        if (piece.length >= 2) strokes.push({ pts: piece, width: line.width });
      }
    }
    console.info(
      `[water] bank polygons cover only ${Math.round(polyArea)} m² — falling back to ${strokes.length} centerline strokes`
    );
  }

  if (!polys.length && !strokes.length) {
    return { level: 0, mask: () => null, shore: () => null, build: () => new THREE.Group() };
  }

  // Per-polygon water level: a pond in a hillside park sits many meters above
  // the Main — one global level would carve craters (or drown the park).
  const levelOf = (ring) => {
    const samples = [];
    for (let i = 0; i < ring.length; i += 2) samples.push(groundY(ring[i].x, ring[i].y));
    samples.sort((a, b) => a - b);
    return samples[Math.floor(samples.length * 0.12)] - 0.3;
  };
  const levels = [];
  for (const p of polys) p.level = levels[levels.push(levelOf(p.outer)) - 1];
  // the river fallback strokes share one level sampled along the centerlines
  let strokeLevel = null;
  if (strokes.length) {
    const samples = [];
    for (const st of strokes) for (const v of st.pts) samples.push(groundY(v.x, v.y));
    samples.sort((a, b) => a - b);
    strokeLevel = samples[Math.floor(samples.length * 0.12)] - 0.3;
    levels.push(strokeLevel);
  }
  // dominant surface (the Main) anchors the planar reflection
  let level = strokeLevel ?? -0.5;
  let bestArea = 0;
  for (const p of polys) {
    const a = Math.abs(ringArea(p.outer));
    if (a > bestArea) {
      bestArea = a;
      level = p.level;
    }
  }

  // Rasterized index mask. Canvas fills are anti-aliased, so blended edge
  // pixels would decode as a *different* water body's level (hello 90 m water
  // spikes). Each shape is therefore rasterized separately in black/white and
  // thresholded into an integer index grid.
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const p of polys) {
    for (const v of p.outer) {
      minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x);
      minZ = Math.min(minZ, v.y); maxZ = Math.max(maxZ, v.y);
    }
  }
  for (const st of strokes) {
    for (const v of st.pts) {
      minX = Math.min(minX, v.x - st.width); maxX = Math.max(maxX, v.x + st.width);
      minZ = Math.min(minZ, v.y - st.width); maxZ = Math.max(maxZ, v.y + st.width);
    }
  }
  const res = 2; // meters per cell
  const gw = Math.max(2, Math.ceil((maxX - minX) / res));
  const gh = Math.max(2, Math.ceil((maxZ - minZ) / res));
  const indexGrid = new Uint16Array(gw * gh); // 0 = dry, i+1 = levels[i]
  const coverage = new Uint8Array(gw * gh); // anti-aliased fill, for a sub-cell waterline
  const canvas = document.createElement('canvas');
  canvas.width = gw;
  canvas.height = gh;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const rasterizeInto = (levelIndex, draw) => {
    ctx.clearRect(0, 0, gw, gh);
    draw();
    const px = ctx.getImageData(0, 0, gw, gh).data;
    for (let i = 0; i < gw * gh; i++) {
      const a = px[i * 4 + 3];
      if (a > 127) indexGrid[i] = levelIndex + 1;
      if (a > coverage[i]) coverage[i] = a;
    }
  };

  polys.forEach((p, pi) => {
    rasterizeInto(pi, () => {
      ctx.fillStyle = '#fff';
      ctx.beginPath();
      p.outer.forEach((v, i) => {
        const cx = (v.x - minX) / res;
        const cy = (v.y - minZ) / res;
        i === 0 ? ctx.moveTo(cx, cy) : ctx.lineTo(cx, cy);
      });
      ctx.closePath();
      for (const h of p.holes) {
        h.forEach((v, i) => {
          const cx = (v.x - minX) / res;
          const cy = (v.y - minZ) / res;
          i === 0 ? ctx.moveTo(cx, cy) : ctx.lineTo(cx, cy);
        });
        ctx.closePath();
      }
      ctx.fill('evenodd');
    });
  });
  if (strokes.length) {
    rasterizeInto(levels.length - 1, () => {
      ctx.strokeStyle = '#fff';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const st of strokes) {
        ctx.lineWidth = Math.max(2, st.width / res);
        ctx.beginPath();
        st.pts.forEach((v, i) => {
          const cx = (v.x - minX) / res;
          const cy = (v.y - minZ) / res;
          i === 0 ? ctx.moveTo(cx, cy) : ctx.lineTo(cx, cy);
        });
        ctx.stroke();
      }
    });
  }
  const levelAtCell = (cx, cy) => {
    const v = indexGrid[cy * gw + cx];
    return v > 0 ? levels[Math.min(v - 1, levels.length - 1)] : null;
  };

  const mask = (x, z) => {
    if (x < minX || x > maxX || z < minZ || z > maxZ) return null;
    const cx = Math.min(gw - 1, Math.floor((x - minX) / res));
    const cy = Math.min(gh - 1, Math.floor((z - minZ) / res));
    return levelAtCell(cx, cy);
  };

  // Signed distance to the waterline (chamfer transform, seeded with the
  // sub-cell position from the fill coverage) plus the nearest water body.
  const REACH = 14; // meters
  const dist = new Float32Array(gw * gh).fill(REACH);
  const nearest = Uint16Array.from(indexGrid);
  for (let cy = 1; cy < gh - 1; cy++) {
    for (let cx = 1; cx < gw - 1; cx++) {
      const i = cy * gw + cx;
      const wet = indexGrid[i] > 0;
      let n = 0;
      for (const j of [i - 1, i + 1, i - gw, i + gw]) if (indexGrid[j] > 0 !== wet) n = Math.max(n, indexGrid[j], indexGrid[i]);
      if (!n) continue;
      dist[i] = Math.min(res, Math.max(0.05, Math.abs(0.5 - coverage[i] / 255) * res));
      nearest[i] = n;
    }
  }
  const relax = (i, j, step) => {
    if (dist[j] + step < dist[i]) {
      dist[i] = dist[j] + step;
      if (!indexGrid[i]) nearest[i] = nearest[j];
    }
  };
  const diag = res * Math.SQRT2;
  for (let cy = 1; cy < gh - 1; cy++) {
    for (let cx = 1; cx < gw - 1; cx++) {
      const i = cy * gw + cx;
      relax(i, i - 1, res);
      relax(i, i - gw, res);
      relax(i, i - gw - 1, diag);
      relax(i, i - gw + 1, diag);
    }
  }
  for (let cy = gh - 2; cy > 0; cy--) {
    for (let cx = gw - 2; cx > 0; cx--) {
      const i = cy * gw + cx;
      relax(i, i + 1, res);
      relax(i, i + gw, res);
      relax(i, i + gw + 1, diag);
      relax(i, i + gw - 1, diag);
    }
  }
  for (let i = 0; i < dist.length; i++) if (indexGrid[i]) dist[i] = -dist[i];

  const shore = (x, z) => {
    const fx = (x - minX) / res - 0.5;
    const fz = (z - minZ) / res - 0.5;
    const ix = Math.floor(fx);
    const iz = Math.floor(fz);
    if (ix < 0 || iz < 0 || ix >= gw - 1 || iz >= gh - 1) return null;
    const i = iz * gw + ix;
    const n = nearest[i] || nearest[i + 1] || nearest[i + gw] || nearest[i + gw + 1];
    if (!n) return null;
    const ax = fx - ix;
    const az = fz - iz;
    const d = (dist[i] * (1 - ax) + dist[i + 1] * ax) * (1 - az) + (dist[i + gw] * (1 - ax) + dist[i + gw + 1] * ax) * az;
    return d < REACH ? { d, level: levels[Math.min(n - 1, levels.length - 1)] } : null;
  };

  // The surface mesh is generated from the raster mask instead of triangulating
  // the (often fragmented) OSM multipolygons — guarantees full river coverage.
  const build = () => {
    const pos = [];
    const idx = [];
    const cornerIndex = new Map();
    // corners take the local water level of the cell that first references them
    const corner = (cx, cy, lvl) => {
      const key = `${cy * (gw + 1) + cx}_${Math.round(lvl * 2)}`;
      let i = cornerIndex.get(key);
      if (i === undefined) {
        i = pos.length / 3;
        pos.push(minX + cx * res, lvl, minZ + cy * res);
        cornerIndex.set(key, i);
      }
      return i;
    };
    for (let cy = 0; cy < gh; cy++) {
      for (let cx = 0; cx < gw; cx++) {
        // the surface reaches a few meters under the rising bank, so the
        // waterline is where the terrain cuts it and not a stair of cells
        const cell = cy * gw + cx;
        if (dist[cell] > 6 || !nearest[cell]) continue;
        const lvl = levels[Math.min(nearest[cell] - 1, levels.length - 1)];
        const a = corner(cx, cy, lvl);
        const b = corner(cx + 1, cy, lvl);
        const c = corner(cx + 1, cy + 1, lvl);
        const d = corner(cx, cy + 1, lvl);
        idx.push(a, c, b, a, d, c); // upward-facing in (x, z)
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();

    const mat = new THREE.ShaderMaterial({
      uniforms: waterUniforms,
      side: THREE.DoubleSide,
      fog: true,
      vertexShader: /* glsl */ `
        uniform mat4 u_textureMatrix;
        varying vec3 vWorldPos;
        varying vec4 vReflCoord;
        #include <fog_pars_vertex>
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          vReflCoord = u_textureMatrix * wp;
          vec4 mvPosition = viewMatrix * wp;
          gl_Position = projectionMatrix * mvPosition;
          #include <fog_vertex>
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float u_time;
        uniform vec3 u_sunDir;
        uniform vec3 u_sunColor;
        uniform vec3 u_skyZenith;
        uniform vec3 u_skyHorizon;
        uniform vec3 u_deepColor;
        uniform vec3 u_bodyLight;
        uniform sampler2D u_reflMap;
        uniform float u_reflStrength;
        uniform float u_rain;
        varying vec3 vWorldPos;
        varying vec4 vReflCoord;
        #include <fog_pars_fragment>

        float hash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
        }
        float noise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
            mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
            u.y
          );
        }
        float waveHeight(vec2 p) {
          // Main flows roughly northward (-z); waves drift with it
          vec2 flow = vec2(0.12, -0.65) * u_time;
          float h = 0.0;
          h += noise(p * 0.08 + flow) * 0.55;
          h += noise(p * 0.22 - flow * 1.4 + 17.0) * 0.3;
          h += noise(p * 0.6 + flow * 2.2 + 43.0) * 0.15;
          // rain: fast, fine chop riddles the surface
          h += noise(p * 1.9 + vec2(u_time * 2.7, -u_time * 3.1)) * 0.35 * u_rain;
          return h;
        }
        void main() {
          vec2 p = vWorldPos.xz;
          float e = 0.55;
          float h0 = waveHeight(p);
          float hx = waveHeight(p + vec2(e, 0.0));
          float hz = waveHeight(p + vec2(0.0, e));
          vec3 normal = normalize(vec3((h0 - hx) * 1.6, 1.0, (h0 - hz) * 1.6));

          vec3 viewDir = normalize(cameraPosition - vWorldPos);
          float fresnel = pow(1.0 - max(dot(viewDir, normal), 0.0), 3.0);
          fresnel = mix(0.12, 1.0, fresnel);

          vec3 reflDir = reflect(-viewDir, normal);
          float horizonness = 1.0 - max(reflDir.y, 0.0);
          vec3 skyRefl = mix(u_skyZenith, u_skyHorizon, pow(horizonness, 2.2));

          // planar reflection of the actual scene, wave-distorted and softly
          // blurred so the rasterized bank edge doesn't mirror as hard jaggies
          vec3 reflection = skyRefl;
          if (u_reflStrength > 0.01) {
            vec2 reflUv = vReflCoord.xy / vReflCoord.w + normal.xz * 0.13;
            vec2 px = vec2(2.5) / vec2(1024.0);
            vec3 tex = vec3(0.0);
            tex += texture2D(u_reflMap, clamp(reflUv + vec2(px.x, 0.0), 0.001, 0.999)).rgb;
            tex += texture2D(u_reflMap, clamp(reflUv - vec2(px.x, 0.0), 0.001, 0.999)).rgb;
            tex += texture2D(u_reflMap, clamp(reflUv + vec2(0.0, px.y), 0.001, 0.999)).rgb;
            tex += texture2D(u_reflMap, clamp(reflUv - vec2(0.0, px.y), 0.001, 0.999)).rgb;
            reflection = mix(skyRefl, tex * 0.25, u_reflStrength * 0.85);
          }

          vec3 color = mix(u_deepColor * u_bodyLight, reflection, fresnel);

          // sun / moon glint (drowned out while it rains)
          float glintMul = 1.0 - 0.85 * u_rain;
          float spec = pow(max(dot(reflDir, normalize(u_sunDir)), 0.0), 220.0);
          color += u_sunColor * spec * 2.4 * glintMul;
          // broad glitter path
          float glitter = pow(max(dot(reflDir, normalize(u_sunDir)), 0.0), 18.0);
          color += u_sunColor * glitter * 0.18 * glintMul;

          gl_FragColor = vec4(color, 1.0);
          #include <fog_fragment>
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'water';
    mesh.renderOrder = 2;
    attachReflector(mesh, level);
    return mesh;
  };

  return { level, mask, shore, build };
}

// ---------------------------------------------------------------------------
// Planar reflection pass (adapted from three.js Reflector). Street-level
// clutter sits on layer NO_MIRROR, which the mirror camera does not see.
// ---------------------------------------------------------------------------
function attachReflector(mesh, level) {
  const renderTarget = new THREE.WebGLRenderTarget(1024, 1024);
  waterUniforms.u_reflMap.value = renderTarget.texture;

  const clipBias = 0.003;
  const planePoint = new THREE.Vector3(0, level, 0);
  const normal = new THREE.Vector3(0, 1, 0);
  const reflectorPlane = new THREE.Plane();
  const cameraWorldPosition = new THREE.Vector3();
  const rotationMatrix = new THREE.Matrix4();
  const lookAtPosition = new THREE.Vector3();
  const clipPlane = new THREE.Vector4();
  const view = new THREE.Vector3();
  const target = new THREE.Vector3();
  const q = new THREE.Vector4();
  const virtualCamera = new THREE.PerspectiveCamera();
  let rendering = false;

  mesh.onBeforeRender = (renderer, scene, camera) => {
    if (rendering || !camera.isPerspectiveCamera) return;
    // the GTAO normal pass draws the scene again with an override material and
    // never looks at the reflection
    if (scene.overrideMaterial) return;
    if (waterUniforms.u_reflStrength.value < 0.01) return;

    cameraWorldPosition.setFromMatrixPosition(camera.matrixWorld);
    if (cameraWorldPosition.y < level) return; // camera under water

    rendering = true;

    view.subVectors(planePoint, cameraWorldPosition);
    view.reflect(normal).negate();
    view.add(planePoint);

    rotationMatrix.extractRotation(camera.matrixWorld);
    lookAtPosition.set(0, 0, -1).applyMatrix4(rotationMatrix).add(cameraWorldPosition);
    target.subVectors(planePoint, lookAtPosition);
    target.reflect(normal).negate();
    target.add(planePoint);

    virtualCamera.position.copy(view);
    virtualCamera.up.set(0, 1, 0).applyMatrix4(rotationMatrix).reflect(normal);
    virtualCamera.lookAt(target);
    virtualCamera.near = camera.near;
    virtualCamera.far = camera.far;
    virtualCamera.updateMatrixWorld();
    virtualCamera.projectionMatrix.copy(camera.projectionMatrix);

    // texture matrix: world → reflection texture coordinates
    waterUniforms.u_textureMatrix.value
      .set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1)
      .multiply(virtualCamera.projectionMatrix)
      .multiply(virtualCamera.matrixWorldInverse);

    // oblique near-plane clipping at the water surface
    reflectorPlane.setFromNormalAndCoplanarPoint(normal, planePoint);
    reflectorPlane.applyMatrix4(virtualCamera.matrixWorldInverse);
    clipPlane.set(
      reflectorPlane.normal.x,
      reflectorPlane.normal.y,
      reflectorPlane.normal.z,
      reflectorPlane.constant
    );
    const proj = virtualCamera.projectionMatrix;
    q.x = (Math.sign(clipPlane.x) + proj.elements[8]) / proj.elements[0];
    q.y = (Math.sign(clipPlane.y) + proj.elements[9]) / proj.elements[5];
    q.z = -1.0;
    q.w = (1.0 + proj.elements[10]) / proj.elements[14];
    clipPlane.multiplyScalar(2.0 / clipPlane.dot(q));
    proj.elements[2] = clipPlane.x;
    proj.elements[6] = clipPlane.y;
    proj.elements[10] = clipPlane.z + 1.0 - clipBias;
    proj.elements[14] = clipPlane.w;

    mesh.visible = false;
    const currentRenderTarget = renderer.getRenderTarget();
    const currentXrEnabled = renderer.xr.enabled;
    const currentShadowAutoUpdate = renderer.shadowMap.autoUpdate;
    renderer.xr.enabled = false;
    renderer.shadowMap.autoUpdate = false;
    renderer.setRenderTarget(renderTarget);
    renderer.state.buffers.depth.setMask(true);
    if (renderer.autoClear === false) renderer.clear();
    renderer.render(scene, virtualCamera);
    renderer.xr.enabled = currentXrEnabled;
    renderer.shadowMap.autoUpdate = currentShadowAutoUpdate;
    renderer.setRenderTarget(currentRenderTarget);
    mesh.visible = true;

    rendering = false;
  };
}
