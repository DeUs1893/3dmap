import * as THREE from 'three';

// ---------------------------------------------------------------------------
// Weather system: presets (clear / rain / snow / mist), GPU particle field
// around the camera, wet-surface and snow-cover shader injection, lightning.
// ---------------------------------------------------------------------------

export const weatherUniforms = {
  u_wetness: { value: 0 }, // 0 dry … 1 soaked (dark, glossy ground)
  u_snow: { value: 0 },    // 0 none … 1 closed snow cover on up-facing surfaces
};

export const WEATHER_PRESETS = {
  clear:   { wetness: 0, snow: 0, rain: 0, flakes: 0, fogMul: 1.0, sunMul: 1.0, cloudAdd: 0.0, grayMix: 0.0, lightning: false },
  rain:    { wetness: 1, snow: 0, rain: 1, flakes: 0, fogMul: 2.1, sunMul: 0.35, cloudAdd: 0.85, grayMix: 0.55, lightning: false },
  storm:   { wetness: 1, snow: 0, rain: 1.6, flakes: 0, fogMul: 2.6, sunMul: 0.22, cloudAdd: 1.0, grayMix: 0.7, lightning: true },
  snow:    { wetness: 0.25, snow: 1, rain: 0, flakes: 1, fogMul: 2.4, sunMul: 0.55, cloudAdd: 0.75, grayMix: 0.5, lightning: false },
  mist:    { wetness: 0.35, snow: 0, rain: 0, flakes: 0, fogMul: 11, sunMul: 0.45, cloudAdd: 0.55, grayMix: 0.7, lightning: false },
};

/**
 * Chains weather shading onto an existing material (which may already have its
 * own onBeforeCompile). Anchors survive earlier patches because those retain
 * the original #include lines.
 *  opts.snow  — up-facing surfaces receive snow cover
 *  opts.wet   — surface darkens and turns glossy with u_wetness
 */
export function weatherize(mat, opts = {}) {
  const prev = mat.onBeforeCompile;
  // three caches programs by onBeforeCompile.toString() — identical for every
  // wrapped material, so key on the wrapped hook + options instead
  const prevKey = mat.customProgramCacheKey.call(mat);
  mat.customProgramCacheKey = () => `wx|${JSON.stringify(opts)}|${prevKey}`;
  mat.onBeforeCompile = (shader, renderer) => {
    prev?.call(mat, shader, renderer);
    Object.assign(shader.uniforms, weatherUniforms);
    if (!shader.vertexShader.includes('vWeatherPos')) {
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          varying vec3 vWeatherPos;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          {
            vec3 wxp = transformed;
            #ifdef USE_INSTANCING
            wxp = (instanceMatrix * vec4(wxp, 1.0)).xyz;
            #endif
            vWeatherPos = (modelMatrix * vec4(wxp, 1.0)).xyz;
          }`
        );
    }
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float u_wetness;
        uniform float u_snow;
        varying vec3 vWeatherPos;
        float wxHash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
        }
        float wxNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(wxHash(i), wxHash(i + vec2(1.0, 0.0)), u.x),
            mix(wxHash(i + vec2(0.0, 1.0)), wxHash(i + vec2(1.0, 1.0)), u.x),
            u.y
          );
        }`
      )
      .replace(
        '#include <roughnessmap_fragment>',
        // NOTE: the include must stay at function scope — roughnessFactor is
        // declared inside it and read by later chunks.
        `// face normal from world-position derivatives — independent of any
        // preceding shader patches and correct for flat-shaded geometry
        vec3 wxN = normalize(cross(dFdx(vWeatherPos), dFdy(vWeatherPos)));
        float wxUp = smoothstep(${opts.snow === 'ground' ? '0.15' : '0.35'}, 0.75, wxN.y);
        ${opts.snow
          ? `if (u_snow > 0.001) {
              // snow cover: up-facing surfaces, broken by soft noise so edges
              // and ridges peek through
              float cover = u_snow * wxUp * ${(opts.snowMul ?? 1).toFixed(2)};
              cover *= 0.75 + 0.25 * wxNoise(vWeatherPos.xz * 0.35);
              cover = smoothstep(0.12, 0.55, cover);
              vec3 snowCol = vec3(0.86, 0.885, 0.93) * (0.94 + 0.06 * wxNoise(vWeatherPos.xz * 1.7));
              diffuseColor.rgb = mix(diffuseColor.rgb, snowCol, cover * 0.96);
            }`
          : ''}
        ${opts.wet
          ? `if (u_wetness > 0.001) {
              float wetMask = u_wetness * mix(0.35, 1.0, wxUp);
              diffuseColor.rgb *= 1.0 - 0.42 * wetMask;
            }`
          : ''}
        #include <roughnessmap_fragment>
        ${opts.wet
          ? `roughnessFactor = mix(roughnessFactor, 0.3, u_wetness * wxUp * (1.0 - u_snow));`
          : ''}
        ${opts.snow ? `roughnessFactor = mix(roughnessFactor, 0.55, u_snow * wxUp * 0.8);` : ''}`
      );
  };
  // force re-compile if the material was already used
  mat.needsUpdate = true;
  return mat;
}

// ---------------------------------------------------------------------------
// Particles: one Points cloud each for rain and snow, wrapped around the
// camera in the vertex shader — zero per-frame CPU work.
// ---------------------------------------------------------------------------

function streakTexture() {
  const c = document.createElement('canvas');
  c.width = 8;
  c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0, 0, 0, 64);
  grad.addColorStop(0, 'rgba(200,215,235,0)');
  grad.addColorStop(0.45, 'rgba(200,215,235,0.85)');
  grad.addColorStop(1, 'rgba(200,215,235,0)');
  g.fillStyle = grad;
  g.fillRect(2.6, 0, 2.8, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function flakeTexture() {
  const c = document.createElement('canvas');
  c.width = 32;
  c.height = 32;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(16, 16, 0, 16, 16, 16);
  grad.addColorStop(0, 'rgba(255,255,255,0.95)');
  grad.addColorStop(0.5, 'rgba(255,255,255,0.5)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 32, 32);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeParticles({ count, box, tex, size, fallSpeed, drift, opacity }) {
  const geo = new THREE.BufferGeometry();
  const seeds = new Float32Array(count * 3);
  for (let i = 0; i < count * 3; i++) seeds[i] = Math.random();
  geo.setAttribute('position', new THREE.BufferAttribute(seeds, 3));
  const uniforms = {
    u_ptime: { value: 0 },
    u_cam: { value: new THREE.Vector3() },
    u_box: { value: new THREE.Vector3(box, box * 0.6, box) },
    u_tex: { value: tex },
    u_opacity: { value: 0 },
    u_size: { value: size },
    u_fall: { value: fallSpeed },
    u_drift: { value: drift },
  };
  const mat = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
    vertexShader: /* glsl */ `
      uniform float u_ptime;
      uniform vec3 u_cam;
      uniform vec3 u_box;
      uniform float u_size;
      uniform float u_fall;
      uniform float u_drift;
      varying float vFade;
      void main() {
        vec3 seed = position;
        // every particle falls forever; fract() wraps it inside a camera-
        // centered box, so the field follows the viewer seamlessly
        vec3 p;
        p.x = seed.x + u_ptime * u_drift * (0.4 + seed.z * 0.6);
        p.y = seed.y - u_ptime * u_fall * (0.75 + 0.25 * seed.x);
        p.z = seed.z + u_ptime * u_drift * 0.35 * (seed.x - 0.5);
        p = fract(p) * u_box;
        vec3 world = p + u_cam - u_box * 0.5;
        vec4 mv = modelViewMatrix * vec4(world, 1.0);
        float dist = -mv.z;
        // fade both very near (fills the lens) and far (fog swallows it)
        vFade = smoothstep(2.0, 12.0, dist) * (1.0 - smoothstep(u_box.x * 0.28, u_box.x * 0.5, dist));
        gl_PointSize = min(u_size * 320.0 / max(dist, 1.0), 30.0);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D u_tex;
      uniform float u_opacity;
      varying float vFade;
      void main() {
        vec4 tex = texture2D(u_tex, gl_PointCoord);
        float a = tex.a * u_opacity * vFade;
        if (a < 0.01) discard;
        gl_FragColor = vec4(tex.rgb, a);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  points.visible = false;
  return { points, uniforms };
}

export class WeatherSystem {
  constructor(scene, atmosphere, isMobile = false) {
    this.atmosphere = atmosphere;
    this.mode = 'clear';
    this.current = { ...WEATHER_PRESETS.clear }; // smoothed state
    this.target = { ...WEATHER_PRESETS.clear };

    const factor = isMobile ? 0.4 : 1;
    this.rain = makeParticles({
      count: Math.round(7000 * factor),
      box: 240,
      tex: streakTexture(),
      size: 2.2,
      fallSpeed: 0.55,
      drift: 0.02,
    });
    this.snowP = makeParticles({
      count: Math.round(5200 * factor),
      box: 260,
      tex: flakeTexture(),
      size: 1.6,
      fallSpeed: 0.045,
      drift: 0.05,
    });
    scene.add(this.rain.points, this.snowP.points);

    // lightning: a huge dim point light + exposure kick, fired at random
    this.flashLight = new THREE.PointLight(0xdfe8ff, 0, 6500, 0.4);
    this.flashLight.position.set(0, 1400, 0);
    scene.add(this.flashLight);
    this.flash = 0;
    this.nextFlash = 0;
    this.onFlash = () => {}; // audio hook
  }

  setMode(mode) {
    if (!WEATHER_PRESETS[mode]) return;
    this.mode = mode;
    this.target = { ...WEATHER_PRESETS[mode] };
  }

  update(dt, camPos, elapsed) {
    // ease toward the target preset so weather rolls in instead of snapping
    const k = 1 - Math.exp(-dt * 0.55);
    const c = this.current;
    const t = this.target;
    for (const key of ['wetness', 'snow', 'rain', 'flakes', 'fogMul', 'sunMul', 'cloudAdd', 'grayMix']) {
      c[key] += (t[key] - c[key]) * k;
    }

    weatherUniforms.u_wetness.value = c.wetness;
    weatherUniforms.u_snow.value = c.snow;

    this.rain.uniforms.u_ptime.value = elapsed * 1.0;
    this.rain.uniforms.u_cam.value.copy(camPos);
    this.rain.uniforms.u_opacity.value = Math.min(1, c.rain) * 0.75;
    this.rain.points.visible = c.rain > 0.02;

    this.snowP.uniforms.u_ptime.value = elapsed * 0.55;
    this.snowP.uniforms.u_cam.value.copy(camPos);
    this.snowP.uniforms.u_opacity.value = c.flakes * 0.95;
    this.snowP.points.visible = c.flakes > 0.02;

    // atmosphere hook (fog, sun, clouds, gray skies)
    this.atmosphere.setWeather({
      fogMul: c.fogMul,
      sunMul: c.sunMul,
      cloudAdd: c.cloudAdd,
      grayMix: c.grayMix,
    });

    // lightning
    if (t.lightning && c.rain > 0.8) {
      this.nextFlash -= dt;
      if (this.nextFlash <= 0) {
        this.flash = 1;
        this.nextFlash = 4 + Math.random() * 11;
        this.flashLight.position.set(
          camPos.x + (Math.random() - 0.5) * 3000,
          1200 + Math.random() * 600,
          camPos.z + (Math.random() - 0.5) * 3000
        );
        this.onFlash();
      }
    }
    if (this.flash > 0) {
      // double-strike decay curve
      const f = this.flash;
      const pulse = Math.max(0, Math.sin(f * Math.PI * 3.0)) * f;
      this.flashLight.intensity = pulse * 30000;
      this.flash = Math.max(0, f - dt * 2.2);
      if (this.flash === 0) this.flashLight.intensity = 0;
    }
  }
}
