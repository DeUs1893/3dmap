import * as THREE from 'three';
import { ORIGIN } from './config.js';
import { buildingUniforms } from './buildings.js';
import { waterUniforms } from './water.js';
import { sunPosition, dateAtMinutes } from './sun.js';
import { aerialUniforms, CascadedSun } from './lighting.js';
import { fillSkyTable, sunTransmittance, LUT_W, LUT_H } from './skymodel.js';

// Everything the sky model does not deliver: the city's own lights, exposure,
// moonlight and the glow of the night sky. 0 = day, 0.5 = dusk, 1 = night
const KEYS = [
  {
    t: 0,
    hemiGround: 0x8f806c, hemiIntensity: 0.3,
    nightZenith: 0x000000, nightHorizon: 0x000000, fogDensity: 0.000032,
    windowGlow: 0.0, litRatio: 0.1, floodGlow: 0.0, lampOpacity: 0.0,
    starAlpha: 0.0, exposure: 1.0, clouds: 0.75, envIntensity: 0.62,
  },
  {
    t: 0.5,
    hemiGround: 0x4a4440, hemiIntensity: 0.62,
    nightZenith: 0x18243a, nightHorizon: 0x2b323f, fogDensity: 0.00004,
    windowGlow: 0.85, litRatio: 0.45, floodGlow: 0.2, lampOpacity: 0.85,
    starAlpha: 0.2, exposure: 1.08, clouds: 0.45, envIntensity: 1.2,
  },
  {
    t: 1,
    hemiGround: 0x1d1d20, hemiIntensity: 0.85,
    nightZenith: 0x0b111d, nightHorizon: 0x262a36, fogDensity: 0.00006,
    windowGlow: 1.15, litRatio: 0.5, floodGlow: 0.32, lampOpacity: 1.0,
    starAlpha: 1.0, exposure: 1.12, clouds: 0.1, envIntensity: 1.5,
  },
];
const MOON = { azimuth: 115, elevation: 40, color: new THREE.Color(0xa9b9dc), intensity: 0.85 };

const COLOR_KEYS = new Set(['hemiGround', 'nightZenith', 'nightHorizon']);

function lerpKeys(t) {
  const a = t <= 0.5 ? KEYS[0] : KEYS[1];
  const b = t <= 0.5 ? KEYS[1] : KEYS[2];
  const f = THREE.MathUtils.clamp((t - a.t) / (b.t - a.t), 0, 1);
  const s = f * f * (3 - 2 * f);
  const out = {};
  for (const k of Object.keys(a)) {
    if (k === 't') continue;
    if (COLOR_KEYS.has(k)) {
      out[k] = new THREE.Color(a[k]).lerp(new THREE.Color(b[k]), s);
    } else {
      out[k] = a[k] + (b[k] - a[k]) * s;
    }
  }
  return out;
}

const lum = (c) => c.r * 0.2126 + c.g * 0.7152 + c.b * 0.0722;
const direction = (azimuth, elevation, out) => {
  const az = THREE.MathUtils.degToRad(azimuth);
  const el = THREE.MathUtils.degToRad(elevation);
  return out.set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
};

// solar elevation → day/dusk/night blend: full daylight from 12° up, street
// lamps and windows come on around sunset
function dayPhase(elevation) {
  if (elevation >= 12) return 0;
  if (elevation >= 0) return ((12 - elevation) / 12) * 0.42;
  if (elevation >= -6) return 0.42 + (-elevation / 6) * 0.28;
  if (elevation >= -14) return 0.7 + ((-elevation - 6) / 8) * 0.3;
  return 1;
}

export class Atmosphere {
  /**
   * @param {object} shadows options for the shadow cascades (lighting.js)
   */
  constructor(scene, renderer, shadows = {}) {
    this.renderer = renderer;
    this.scene = scene;
    this.shadows = new CascadedSun(scene, shadows);
    this.sun = this.shadows.key;
    this.lightDir = new THREE.Vector3(0, 1, 0);

    this.hemi = new THREE.HemisphereLight(0xbcd6ff, 0x8a8474, 0.8);
    scene.add(this.hemi);

    scene.fog = new THREE.FogExp2(0xa9c2d8, 0.00004);

    this.table = new Float32Array(LUT_W * LUT_H * 4);
    this.tableHalf = new Uint16Array(LUT_W * LUT_H * 4);
    this.tableTex = new THREE.DataTexture(this.tableHalf, LUT_W, LUT_H, THREE.RGBAFormat, THREE.HalfFloatType);
    this.tableTex.minFilter = this.tableTex.magFilter = THREE.LinearFilter;
    this.tableElev = 1e9;
    this.sky = null; // summary colors of the table

    this.skyUniforms = {
      u_table: { value: this.tableTex },
      u_gain: { value: 1 }, // the eye adapts to the fading light after sunset
      u_sunAz: { value: new THREE.Vector2(0, 1) },
      u_nightZenith: { value: new THREE.Color() },
      u_nightHorizon: { value: new THREE.Color() },
      u_gray: { value: 0 },
      u_fog: { value: new THREE.Color() },
      u_fogSun: { value: new THREE.Color() },
      u_aerialDir: { value: new THREE.Vector3(0, 1, 0) },
      u_discDir: { value: new THREE.Vector3(0, 1, 0) },
      u_discColor: { value: new THREE.Color() },
      u_discGlow: { value: 1 },
      u_starAlpha: { value: 0 },
      u_clouds: { value: 0.3 },
      u_cloudSun: { value: new THREE.Color() },
      u_cloudSky: { value: new THREE.Color() },
    };
    const skyMat = new THREE.ShaderMaterial({
      uniforms: this.skyUniforms,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = position;
          // centered on the camera, at the far plane
          gl_Position = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0);
          gl_Position.z = gl_Position.w * 0.9999999;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D u_table;
        uniform float u_gain;
        uniform vec2 u_sunAz;
        uniform vec3 u_nightZenith;
        uniform vec3 u_nightHorizon;
        uniform float u_gray;
        uniform vec3 u_fog;
        uniform vec3 u_fogSun;
        uniform vec3 u_aerialDir;
        uniform vec3 u_discDir;
        uniform vec3 u_discColor;
        uniform float u_discGlow;
        uniform float u_starAlpha;
        uniform float u_clouds;
        uniform vec3 u_cloudSun;
        uniform vec3 u_cloudSky;
        varying vec3 vDir;

        float hash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
        }
        float vnoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
            mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
            u.y
          );
        }
        float fbm(vec2 p) {
          float s = 0.0;
          float a = 0.5;
          for (int i = 0; i < 5; i++) {
            s += a * vnoise(p);
            p = mat2(0.8, 0.6, -0.6, 0.8) * p * 2.13 + 19.7;
            a *= 0.5;
          }
          return s;
        }
        // cloud thickness: large fields broken up by finer billows
        float cloud(vec2 p) {
          float cover = mix(0.6, 0.3, u_clouds);
          return smoothstep(cover, cover + 0.34, fbm(p) * 0.82 + vnoise(p * 0.31 + 5.0) * 0.22);
        }
        vec3 grayed(vec3 c) {
          float l = dot(c, vec3(0.299, 0.587, 0.114));
          return mix(c, l * vec3(0.92, 0.96, 1.04), u_gray);
        }
        void main() {
          vec3 dir = normalize(vDir);
          float up = max(dir.y, 0.0);

          // table lookup: azimuth away from the sun, elevation
          vec2 flat2 = dir.xz / max(length(dir.xz), 1e-4);
          float az = acos(clamp(dot(flat2, u_sunAz), -1.0, 1.0)) / 3.14159265;
          float el = sqrt(asin(clamp(up, 0.0, 1.0)) / 1.57079633);
          const vec2 N = vec2(${LUT_W}.0, ${LUT_H}.0);
          vec3 col = texture2D(u_table, (vec2(az, el) * (N - 1.0) + 0.5) / N).rgb * u_gain;
          col += mix(u_nightHorizon, u_nightZenith, pow(up, 0.45));
          col = grayed(col);

          // the last degrees dissolve into the same haze that covers the hills
          float toSun = max(dot(dir, u_aerialDir), 0.0);
          vec3 haze = u_fog + u_fogSun * pow(toSun, 5.0);
          col = mix(haze, col, smoothstep(-0.005, 0.07, dir.y));

          float open = 1.0; // share of the sky not covered by clouds
          if (dir.y > 0.015 && u_clouds > 0.01) {
            vec2 cuv = dir.xz / (dir.y + 0.1) * 0.62 + vec2(13.7, 7.1);
            float c = cloud(cuv);
            if (c > 0.004) {
              // one step towards the sun: thick parts shade themselves
              float ahead = cloud(cuv + u_sunAz * 0.09);
              float shade = exp(-1.5 * ahead - 0.7 * c);
              float rim = pow(toSun, 12.0) * (1.0 - c);
              vec3 cloudCol = u_cloudSky + u_cloudSun * (0.22 + 0.78 * shade + 1.2 * rim);
              cloudCol = mix(cloudCol, vec3(dot(cloudCol, vec3(0.299, 0.587, 0.114))) * mix(1.0, 0.72, c), u_gray);
              float a = c * smoothstep(0.015, 0.16, dir.y) * 0.92;
              col = mix(col, cloudCol, a);
              open = 1.0 - a;
            }
          }

          float d = max(dot(dir, u_discDir), 0.0);
          float above = smoothstep(-0.012, 0.004, dir.y);
          col += u_discColor * (smoothstep(0.999955, 0.999975, d) * 14.0 + pow(d, 900.0) * 0.5 + pow(d, 90.0) * 0.1) * u_discGlow * above * open;

          // stars (point-like inside their hash cell)
          vec2 sp = vec2(atan(dir.z, dir.x) * 110.0, dir.y * 330.0);
          vec2 cell = floor(sp);
          vec2 cf = fract(sp) - vec2(hash(cell + 3.0), hash(cell + 11.0));
          float star = step(0.985, hash(cell)) * smoothstep(0.16, 0.02, length(cf));
          float tw = 0.5 + 0.5 * hash(cell + 7.0);
          col += vec3(0.9, 0.95, 1.0) * star * tw * u_starAlpha * open * smoothstep(0.0, 0.2, dir.y);

          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });
    this.skyMesh = new THREE.Mesh(new THREE.SphereGeometry(40000, 48, 24), skyMat);
    this.skyMesh.name = 'sky';
    this.skyMesh.frustumCulled = false;
    this.skyMesh.renderOrder = 1; // after the city, so covered sky is not shaded
    scene.add(this.skyMesh);

    // image-based lighting: a PMREM of the sky feeds scene.environment so
    // shaded facades pick up sky/horizon bounce instead of flat gray
    this.envScene = new THREE.Scene();
    this.envScene.add(new THREE.Mesh(new THREE.SphereGeometry(50, 48, 24), skyMat));
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.envRT = null;
    this.envDirty = true;
    this.lastEnvUpdate = 0;

    this.lampMaterials = [];
    // weather modifiers, updated by WeatherSystem each frame
    this.weather = { fogMul: 1, sunMul: 1, cloudAdd: 0, grayMix: 0 };
    this.time = 0;
  }

  /** Applied on top of the time of day; cheap enough to re-run per frame. */
  setWeather(mod) {
    const w = this.weather;
    const changed =
      Math.abs(w.fogMul - mod.fogMul) > 0.002 ||
      Math.abs(w.sunMul - mod.sunMul) > 0.002 ||
      Math.abs(w.cloudAdd - mod.cloudAdd) > 0.002 ||
      Math.abs(w.grayMix - mod.grayMix) > 0.002;
    if (!changed) return;
    Object.assign(this.weather, mod);
    if (this.minutes !== undefined) this.setClock(this.minutes);
  }

  /** Regenerates the sky environment map (throttled; call from the render loop). */
  updateEnvironment() {
    const now = performance.now();
    if (!this.envDirty || now - this.lastEnvUpdate < 250) return;
    this.envDirty = false;
    this.lastEnvUpdate = now;
    const old = this.envRT;
    // the disc is the sun light's job; in the small map it would only flicker
    const glow = this.skyUniforms.u_discGlow.value;
    this.skyUniforms.u_discGlow.value = 0;
    this.envRT = this.pmrem.fromScene(this.envScene, 0.035);
    this.skyUniforms.u_discGlow.value = glow;
    this.scene.environment = this.envRT.texture;
    old?.dispose();
  }

  registerLampMaterial(mat, baseOpacity = 1) {
    this.lampMaterials.push({ mat, baseOpacity });
  }

  /** Fits shadows and sky dome to the camera. */
  track(camera) {
    this.skyMesh.position.copy(camera.position);
    this.shadows.update(camera, this.lightDir);
  }

  updateTable(elevation) {
    const e = Math.max(elevation, -12);
    if (Math.abs(e - this.tableElev) < 0.15) return;
    this.tableElev = e;
    this.sky = fillSkyTable(this.table, e);
    for (let i = 0; i < this.table.length; i++) {
      this.tableHalf[i] = THREE.DataUtils.toHalfFloat(Math.min(this.table[i], 60000));
    }
    this.tableTex.needsUpdate = true;
  }

  /** Sets the scene to the solar position at N minutes on the chosen day. */
  setClock(minutes) {
    this.minutes = minutes;
    const { azimuth, elevation } = sunPosition(dateAtMinutes(minutes), ORIGIN.lat, ORIGIN.lon);
    this.time = dayPhase(elevation);
    const v = lerpKeys(this.time);
    const w = this.weather;
    const { smoothstep, clamp } = THREE.MathUtils;
    const u = this.skyUniforms;

    // ---- sky ----
    this.updateTable(elevation);
    const gain = clamp((0.1 / Math.max(this.sky.mean, 1e-5)) ** 0.6, 1, 14);
    const gray = (c, m) => {
      const l = c.r * 0.299 + c.g * 0.587 + c.b * 0.114;
      c.r += (l * 0.92 - c.r) * m;
      c.g += (l * 0.96 - c.g) * m;
      c.b += (l * 1.04 - c.b) * m;
      return c;
    };
    const fromTable = (rgb) => new THREE.Color(rgb[0], rgb[1], rgb[2]).multiplyScalar(gain);
    const zenith = gray(fromTable(this.sky.zenith).add(v.nightZenith), w.grayMix);
    const horizon = gray(fromTable(this.sky.horizon).add(v.nightHorizon), w.grayMix);
    const sunward = gray(fromTable(this.sky.sunward).add(v.nightHorizon), w.grayMix);
    const fogSun = sunward.clone().sub(horizon).multiplyScalar(1 - 0.8 * w.grayMix);
    fogSun.setRGB(Math.max(0, fogSun.r), Math.max(0, fogSun.g), Math.max(0, fogSun.b));

    // ---- sun and moon ----
    const trans = sunTransmittance(elevation);
    const sunColor = new THREE.Color(trans[0], trans[1], trans[2]);
    const reach = Math.sqrt(lum(sunColor) / 0.86); // eased: the eye adapts
    sunColor.multiplyScalar(1 / Math.max(trans[0], trans[1], trans[2]));
    sunColor.lerp(new THREE.Color(1, 1, 1), 0.12);
    const sunUp = smoothstep(elevation, -2, 0.5);
    const moonUp = 1 - smoothstep(elevation, -9, -4);
    const isMoon = elevation < -3;
    const light = isMoon ? MOON : { azimuth, elevation: Math.max(elevation, 1.5) };
    direction(light.azimuth, light.elevation, this.lightDir);
    const lightColor = isMoon ? MOON.color.clone() : sunColor;
    gray(lightColor, w.grayMix * 0.6);
    this.sun.color.copy(lightColor);
    this.sun.intensity = (isMoon ? MOON.intensity * moonUp : 4.4 * reach * sunUp) * w.sunMul;

    const disc = isMoon ? this.lightDir.clone() : direction(azimuth, elevation, new THREE.Vector3());
    const discGlow = (isMoon ? 0.12 * moonUp : 1) * w.sunMul;

    // ---- ambient ----
    const ambient = horizon.clone().lerp(zenith, 0.55);
    this.hemi.color.copy(ambient).multiplyScalar(1 / Math.max(ambient.r, ambient.g, ambient.b, 1e-4));
    this.hemi.groundColor.copy(v.hemiGround);
    // the dome gets darker faster than the lamps come on
    this.hemi.intensity = v.hemiIntensity * (1 - 0.25 * w.grayMix) * (1 - 0.15 * smoothstep(-elevation, -2, 6));
    this.scene.environmentIntensity = v.envIntensity;
    this.envDirty = true;

    // ---- haze ----
    this.scene.fog.color.copy(horizon);
    this.scene.fog.density = v.fogDensity * w.fogMul;
    const sunDir = direction(azimuth, Math.max(elevation, 0), new THREE.Vector3());
    Object.assign(aerialUniforms.aerialSun.value, { x: fogSun.r, y: fogSun.g, z: fogSun.b });
    Object.assign(aerialUniforms.aerialDir.value, { x: sunDir.x, y: sunDir.y, z: sunDir.z });

    u.u_gain.value = gain;
    u.u_sunAz.value.set(sunDir.x, sunDir.z).normalize();
    u.u_nightZenith.value.copy(v.nightZenith);
    u.u_nightHorizon.value.copy(v.nightHorizon);
    u.u_gray.value = w.grayMix;
    u.u_fog.value.copy(horizon);
    u.u_fogSun.value.copy(fogSun);
    u.u_aerialDir.value.copy(sunDir);
    u.u_discDir.value.copy(disc);
    u.u_discColor.value.copy(lightColor);
    u.u_discGlow.value = discGlow;
    u.u_starAlpha.value = v.starAlpha * (1 - Math.min(1, w.cloudAdd * 1.2));
    u.u_clouds.value = Math.min(1, v.clouds * 0.55 + w.cloudAdd);
    u.u_cloudSky.value.copy(ambient).multiplyScalar(0.85);
    u.u_cloudSun.value.copy(lightColor).multiplyScalar(this.sun.intensity * 0.2);

    // ---- what the city makes of it ----
    buildingUniforms.u_windowGlow.value = v.windowGlow;
    buildingUniforms.u_litRatio.value = v.litRatio;
    buildingUniforms.u_floodGlow.value = v.floodGlow;
    // window panes mirror the sky as it is right now (time of day, weather)
    buildingUniforms.u_skyRefl.value.copy(horizon).lerp(zenith, 0.45);

    waterUniforms.u_sunDir.value.copy(disc);
    waterUniforms.u_sunColor.value.copy(lightColor).multiplyScalar(Math.max(discGlow, isMoon ? 0.2 : 0) * sunColorLevel(this.sun.intensity));
    waterUniforms.u_skyZenith.value.copy(zenith);
    waterUniforms.u_skyHorizon.value.copy(horizon);
    waterUniforms.u_bodyLight.value.copy(ambient).multiplyScalar(2.2);
    const body = waterUniforms.u_bodyLight.value;
    body.multiplyScalar(Math.min(1, 1 / Math.max(body.r, body.g, body.b)));

    for (const { mat, baseOpacity } of this.lampMaterials) {
      mat.opacity = baseOpacity * v.lampOpacity;
      mat.visible = v.lampOpacity > 0.02;
    }

    this.renderer.toneMappingExposure = v.exposure * (1 - 0.06 * w.grayMix);
  }
}

// glints fade with the light that causes them
function sunColorLevel(intensity) {
  return Math.min(1, intensity / 1.5);
}
