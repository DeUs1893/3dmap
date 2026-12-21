import * as THREE from 'three';
import { ORIGIN } from './config.js';
import { buildingUniforms } from './buildings.js';
import { waterUniforms } from './water.js';
import { sunPosition, dateAtMinutes } from './sun.js';

// Keyframes: 0 = Nachmittag, 0.5 = Dämmerung, 1 = Nacht
const KEYS = [
  {
    t: 0,
    lightAz: 205, lightEl: 46, lightColor: 0xfff0d4, lightIntensity: 3.0,
    hemiSky: 0xc2d3e4, hemiGround: 0x97836a, hemiIntensity: 0.75,
    zenith: 0x2a5ca8, horizon: 0xb9d2e8, fog: 0xa9c2d8, fogDensity: 0.00006,
    windowGlow: 0.0, litRatio: 0.1, floodGlow: 0.0, lampOpacity: 0.0,
    starAlpha: 0.0, exposure: 0.98, sunGlow: 0.6, clouds: 0.7, envIntensity: 0.55,
  },
  {
    t: 0.5,
    lightAz: 283, lightEl: 7, lightColor: 0xff9248, lightIntensity: 1.35,
    hemiSky: 0x55628e, hemiGround: 0x4a3c2c, hemiIntensity: 0.55,
    zenith: 0x1c2b4d, horizon: 0xff9d5c, fog: 0x3a3a55, fogDensity: 0.00012,
    windowGlow: 0.85, litRatio: 0.45, floodGlow: 0.2, lampOpacity: 0.85,
    starAlpha: 0.25, exposure: 1.05, sunGlow: 1.0, clouds: 0.3, envIntensity: 0.6,
  },
  {
    t: 1,
    lightAz: 115, lightEl: 40, lightColor: 0x93aadd, lightIntensity: 0.45,
    hemiSky: 0x222e52, hemiGround: 0x191713, hemiIntensity: 0.42,
    zenith: 0x05080f, horizon: 0x131c33, fog: 0x0a0e1a, fogDensity: 0.00013,
    windowGlow: 1.15, litRatio: 0.5, floodGlow: 0.32, lampOpacity: 1.0,
    starAlpha: 1.0, exposure: 1.12, sunGlow: 0.35, clouds: 0.08, envIntensity: 0.4,
  },
];

const COLOR_KEYS = new Set(['lightColor', 'hemiSky', 'hemiGround', 'zenith', 'horizon', 'fog']);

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

export class Atmosphere {
  constructor(scene, renderer) {
    this.renderer = renderer;
    this.scene = scene;

    this.sun = new THREE.DirectionalLight(0xffffff, 2);
    this.sun.castShadow = true;
    this.lightDir = new THREE.Vector3(0, 1, 0);
    const sc = this.sun.shadow.camera;
    sc.left = -1400; sc.right = 1400; sc.top = 1400; sc.bottom = -1400;
    sc.near = 100; sc.far = 9000;
    this.sun.shadow.mapSize.set(4096, 4096);
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 2.0;
    scene.add(this.sun, this.sun.target);

    this.hemi = new THREE.HemisphereLight(0xbcd6ff, 0x8a8474, 0.8);
    scene.add(this.hemi);

    scene.fog = new THREE.FogExp2(0x3a3a55, 0.00012);

    this.skyUniforms = {
      u_zenith: { value: new THREE.Color(0x1c2b4d) },
      u_horizon: { value: new THREE.Color(0xff9d5c) },
      u_fog: { value: new THREE.Color(0x3a3a55) },
      u_sunDir: { value: new THREE.Vector3(0, 1, 0) },
      u_sunColor: { value: new THREE.Color(0xff9248) },
      u_sunGlow: { value: 1 },
      u_starAlpha: { value: 0.3 },
      u_clouds: { value: 0.3 },
    };
    const skyGeo = new THREE.SphereGeometry(14000, 32, 16);
    const skyMat = new THREE.ShaderMaterial({
      uniforms: this.skyUniforms,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 u_zenith;
        uniform vec3 u_horizon;
        uniform vec3 u_fog;
        uniform vec3 u_sunDir;
        uniform vec3 u_sunColor;
        uniform float u_sunGlow;
        uniform float u_starAlpha;
        uniform float u_clouds;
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
          for (int i = 0; i < 4; i++) {
            s += a * vnoise(p);
            p = p * 2.13 + 19.7;
            a *= 0.5;
          }
          return s;
        }
        void main() {
          vec3 dir = normalize(vDir);
          float up = max(dir.y, 0.0);
          vec3 col = mix(u_horizon, u_zenith, pow(up, 0.55));
          // blend toward fog near and below the horizon so terrain silhouettes dissolve
          col = mix(u_fog, col, smoothstep(0.0, 0.18, dir.y));
          if (dir.y < 0.0) col = u_fog;

          // soft cloud layer, fading toward the horizon and at night
          if (dir.y > 0.02 && u_clouds > 0.01) {
            vec2 cuv = dir.xz / (dir.y + 0.14);
            float c = fbm(cuv * 0.5 + vec2(13.7, 7.1));
            float cl = smoothstep(0.5, 0.8, c) * u_clouds * smoothstep(0.02, 0.22, dir.y);
            vec3 cloudCol = mix(u_horizon, vec3(1.0), 0.55) + u_sunColor * 0.12;
            col = mix(col, cloudCol, cl * 0.8);
          }

          float sunDot = max(dot(dir, normalize(u_sunDir)), 0.0);
          col += u_sunColor * pow(sunDot, 6000.0) * 8.0 * u_sunGlow;  // disc
          col += u_sunColor * pow(sunDot, 180.0) * 0.5 * u_sunGlow;   // corona
          col += u_sunColor * pow(sunDot, 8.0) * 0.16 * u_sunGlow;    // haze

          // stars (point-like inside their hash cell)
          vec2 sp = vec2(atan(dir.z, dir.x) * 110.0, dir.y * 330.0);
          vec2 cell = floor(sp);
          vec2 cf = fract(sp) - vec2(hash(cell + 3.0), hash(cell + 11.0));
          float star = step(0.985, hash(cell)) * smoothstep(0.16, 0.02, length(cf));
          float tw = 0.5 + 0.5 * hash(cell + 7.0);
          col += vec3(0.9, 0.95, 1.0) * star * tw * u_starAlpha * smoothstep(0.0, 0.2, dir.y);

          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });
    this.skyMesh = new THREE.Mesh(skyGeo, skyMat);
    this.skyMesh.name = 'sky';
    this.skyMesh.frustumCulled = false;
    scene.add(this.skyMesh);

    // image-based lighting: a PMREM of the sky feeds scene.environment so
    // shaded facades pick up sky/horizon bounce instead of flat gray
    this.envScene = new THREE.Scene();
    this.envScene.add(new THREE.Mesh(new THREE.SphereGeometry(50, 24, 12), skyMat));
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.envRT = null;
    this.envDirty = true;
    this.lastEnvUpdate = 0;

    this.lampMaterials = [];
    // weather modifiers, updated by WeatherSystem each frame
    this.weather = { fogMul: 1, sunMul: 1, cloudAdd: 0, grayMix: 0 };
    this.setTime(0.5);
  }

  /** Applied on top of the time-of-day keyframes; cheap enough to re-run per frame. */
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
    else this.setTime(this.time ?? 0.5);
  }

  /** Regenerates the sky environment map (throttled; call from the render loop). */
  updateEnvironment() {
    const now = performance.now();
    if (!this.envDirty || now - this.lastEnvUpdate < 250) return;
    this.envDirty = false;
    this.lastEnvUpdate = now;
    const old = this.envRT;
    this.envRT = this.pmrem.fromScene(this.envScene, 0.035);
    this.scene.environment = this.envRT.texture;
    old?.dispose();
  }

  registerLampMaterial(mat, baseOpacity = 1) {
    this.lampMaterials.push({ mat, baseOpacity });
  }

  /** Keeps the (smaller, sharper) shadow box centered on the view target. */
  track(target) {
    this.sun.target.position.set(target.x, 0, target.z);
    this.sun.position.copy(this.sun.target.position).addScaledVector(this.lightDir, 5000);
  }

  /** Sets the scene to the real solar position for "today at N minutes". */
  setClock(minutes) {
    this.minutes = minutes;
    const { azimuth, elevation } = sunPosition(dateAtMinutes(minutes), ORIGIN.lat, ORIGIN.lon);

    // map solar elevation to the day/dusk/night keyframe blend
    let t;
    if (elevation >= 30) t = 0;
    else if (elevation >= 0) t = ((30 - elevation) / 30) * 0.45;
    else if (elevation >= -6) t = 0.45 + (-elevation / 6) * 0.25;
    else if (elevation >= -14) t = 0.7 + ((-elevation - 6) / 8) * 0.3;
    else t = 1;

    this.setTime(t, { azimuth, elevation });
  }

  setTime(t, realSun = null) {
    this.time = t;
    const v = lerpKeys(t);

    // weather overlay: dim the sun, thicken fog, gray out the sky
    const w = this.weather;
    if (w) {
      const toGray = (c, m) => {
        const l = c.r * 0.299 + c.g * 0.587 + c.b * 0.114;
        return c.lerp(new THREE.Color(l * 0.92, l * 0.96, l * 1.04), m);
      };
      toGray(v.zenith, w.grayMix);
      toGray(v.horizon, w.grayMix);
      toGray(v.fog, w.grayMix * 0.85);
      toGray(v.lightColor, w.grayMix * 0.6);
      v.lightIntensity *= w.sunMul;
      v.hemiIntensity *= 1 - 0.25 * w.grayMix;
      v.fogDensity *= w.fogMul;
      v.clouds = Math.min(1, v.clouds + w.cloudAdd);
      v.sunGlow *= w.sunMul;
      v.starAlpha *= 1 - Math.min(1, w.cloudAdd * 1.2);
      v.exposure *= 1 - 0.06 * w.grayMix;
    }

    // while the sun is (nearly) up, use its true position for light + sky
    const sunUp = realSun && realSun.elevation > -4;
    const lightAzDeg = sunUp ? realSun.azimuth : v.lightAz;
    const lightElDeg = sunUp ? Math.max(realSun.elevation, 1.5) : v.lightEl;

    const az = (lightAzDeg * Math.PI) / 180;
    const el = (lightElDeg * Math.PI) / 180;
    const dir = new THREE.Vector3(
      Math.sin(az) * Math.cos(el),
      Math.sin(el),
      -Math.cos(az) * Math.cos(el)
    );
    // the visible sun disc may sink below the horizon even while light lingers
    let skyDir = dir;
    if (sunUp) {
      const sAz = (realSun.azimuth * Math.PI) / 180;
      const sEl = (realSun.elevation * Math.PI) / 180;
      skyDir = new THREE.Vector3(
        Math.sin(sAz) * Math.cos(sEl),
        Math.sin(sEl),
        -Math.cos(sAz) * Math.cos(sEl)
      );
    }
    this.lightDir.copy(dir);
    this.sun.position.copy(this.sun.target.position).addScaledVector(dir, 5000);
    this.sun.color.copy(v.lightColor);
    this.sun.intensity = v.lightIntensity;
    this.sun.castShadow = true;

    this.hemi.color.copy(v.hemiSky);
    this.hemi.groundColor.copy(v.hemiGround);
    this.hemi.intensity = v.hemiIntensity;

    this.scene.fog.color.copy(v.fog);
    this.scene.fog.density = v.fogDensity;

    this.skyUniforms.u_zenith.value.copy(v.zenith);
    this.skyUniforms.u_horizon.value.copy(v.horizon);
    this.skyUniforms.u_fog.value.copy(v.fog);
    this.skyUniforms.u_sunDir.value.copy(skyDir);
    this.skyUniforms.u_sunColor.value.copy(v.lightColor);
    this.skyUniforms.u_sunGlow.value = v.sunGlow;
    this.skyUniforms.u_starAlpha.value = v.starAlpha;
    this.skyUniforms.u_clouds.value = v.clouds;
    this.scene.environmentIntensity = v.envIntensity;
    this.envDirty = true;

    buildingUniforms.u_windowGlow.value = v.windowGlow;
    buildingUniforms.u_litRatio.value = v.litRatio;
    buildingUniforms.u_floodGlow.value = v.floodGlow;
    // window panes mirror the sky as it is right now (time of day, weather)
    buildingUniforms.u_skyRefl.value.copy(v.horizon).lerp(v.zenith, 0.45);

    waterUniforms.u_sunDir.value.copy(skyDir);
    waterUniforms.u_sunColor.value.copy(v.lightColor).multiplyScalar(Math.max(v.sunGlow, 0.3));
    waterUniforms.u_skyZenith.value.copy(v.zenith);
    waterUniforms.u_skyHorizon.value.copy(v.horizon);

    for (const { mat, baseOpacity } of this.lampMaterials) {
      mat.opacity = baseOpacity * v.lampOpacity;
      mat.visible = v.lampOpacity > 0.02;
    }

    this.renderer.toneMappingExposure = v.exposure;
  }
}
