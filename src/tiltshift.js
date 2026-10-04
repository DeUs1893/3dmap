import * as THREE from 'three';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';

// ---------------------------------------------------------------------------
// Tilt-shift pass: blur grows with distance from a horizontal focus band —
// the classic miniature-city look. Poisson-disk taps, radius scaled per pixel.
// ---------------------------------------------------------------------------

export function createTiltShiftPass(width, height) {
  const pass = new ShaderPass({
    uniforms: {
      tDiffuse: { value: null },
      uTexel: { value: new THREE.Vector2(1 / width, 1 / height) },
      uAmount: { value: 0 },     // 0 off … 1 full miniature
      uFocus: { value: 0.52 },   // focus line, screen v
      uBand: { value: 0.14 },    // half-height of the sharp band
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D tDiffuse;
      uniform vec2 uTexel;
      uniform float uAmount;
      uniform float uFocus;
      uniform float uBand;
      varying vec2 vUv;

      void main() {
        vec4 base = texture2D(tDiffuse, vUv);
        if (uAmount < 0.005) {
          gl_FragColor = base;
          return;
        }
        float d = abs(vUv.y - uFocus);
        float blur = smoothstep(uBand, uBand + 0.32, d) * uAmount;
        if (blur < 0.01) {
          gl_FragColor = base;
          return;
        }
        // 12-tap poisson disk, radius up to ~14 px at full blur
        vec2 r = uTexel * blur * 14.0;
        vec3 acc = base.rgb;
        acc += texture2D(tDiffuse, vUv + vec2(-0.326, -0.406) * r).rgb;
        acc += texture2D(tDiffuse, vUv + vec2(-0.840, -0.074) * r).rgb;
        acc += texture2D(tDiffuse, vUv + vec2(-0.696, 0.457) * r).rgb;
        acc += texture2D(tDiffuse, vUv + vec2(-0.203, 0.621) * r).rgb;
        acc += texture2D(tDiffuse, vUv + vec2(0.962, -0.195) * r).rgb;
        acc += texture2D(tDiffuse, vUv + vec2(0.473, -0.480) * r).rgb;
        acc += texture2D(tDiffuse, vUv + vec2(0.519, 0.767) * r).rgb;
        acc += texture2D(tDiffuse, vUv + vec2(0.185, -0.893) * r).rgb;
        acc += texture2D(tDiffuse, vUv + vec2(0.507, 0.064) * r).rgb;
        acc += texture2D(tDiffuse, vUv + vec2(0.896, 0.412) * r).rgb;
        acc += texture2D(tDiffuse, vUv + vec2(-0.322, -0.933) * r).rgb;
        acc += texture2D(tDiffuse, vUv + vec2(-0.792, -0.598) * r).rgb;
        vec3 col = acc / 13.0;
        // miniature dioramas read as slightly punchy
        col = mix(col, col * col * (3.0 - 2.0 * col), 0.18 * uAmount);
        gl_FragColor = vec4(mix(base.rgb, col, min(1.0, blur * 1.4)), base.a);
      }
    `,
  });
  return pass;
}
