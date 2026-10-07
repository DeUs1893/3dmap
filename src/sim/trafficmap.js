// "Verkehrslage" overlay: every car dirlink (rank ≤ 3) as a ribbon on its own
// side of the road, colored by the simulated mean speed ratio the worker
// keeps per dirlink (green free flow → yellow → orange → dark red jam). The
// ribbon keeps a minimum on-screen width so the map reads from far above.
import * as THREE from 'three';
import { samplePose } from './geom.js';

const TEX_W = 1024;

export class TrafficMap {
  constructor(scene, net) {
    const D = net.dirlinks.length;
    const texH = Math.ceil(D / TEX_W);
    this.data = new Uint8Array(TEX_W * texH).fill(255);
    this.tex = new THREE.DataTexture(this.data, TEX_W, texH, THREE.RedFormat, THREE.UnsignedByteType);
    this.tex.needsUpdate = true;

    const pos = [];
    const side = [];
    const nrm = [];
    const dlA = [];
    const half = [];
    const idx = [];
    const p = {};
    net.dirlinks.forEach((d, i) => {
      if (d.rank > 3 || d.sEnd - d.sStart < 2) return;
      const off = (d.offs[0] + d.offs[d.lanes - 1]) / 2;
      const hw = Math.max(0.9, d.lanes * 1.25);
      const n = Math.max(2, Math.ceil((d.sEnd - d.sStart) / 4) + 1);
      const base = pos.length / 3;
      for (let k = 0; k < n; k++) {
        const s = d.sStart + ((d.sEnd - d.sStart) * k) / (n - 1);
        samplePose(d.pl, s, off, p);
        for (const sd of [-1, 1]) {
          pos.push(p.x, p.y, p.z);
          side.push(sd);
          nrm.push(-p.hz, p.hx);
          dlA.push(i);
          half.push(hw);
        }
        if (k < n - 1) {
          const a = base + k * 2;
          idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
        }
      }
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('aSide', new THREE.Float32BufferAttribute(side, 1));
    geo.setAttribute('aNrm', new THREE.Float32BufferAttribute(nrm, 2));
    geo.setAttribute('aDl', new THREE.Float32BufferAttribute(dlA, 1));
    geo.setAttribute('aHalf', new THREE.Float32BufferAttribute(half, 1));
    geo.setIndex(idx);

    const mat = new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      uniforms: { uLvl: { value: this.tex }, uTexSize: { value: new THREE.Vector2(TEX_W, texH) } },
      vertexShader: /* glsl */ `
        attribute float aSide;
        attribute vec2 aNrm;
        attribute float aDl;
        attribute float aHalf;
        uniform sampler2D uLvl;
        uniform vec2 uTexSize;
        varying float vLvl;
        varying float vEdge;
        void main() {
          vec3 p = position;
          float dist = length(cameraPosition - p);
          // at least ~2.5 px wide however far away; lifted off the asphalt
          p.xz += aNrm * aSide * max(aHalf, dist * 0.0021);
          p.y += 0.3 + dist * 0.0012;
          vec2 uv = vec2((mod(aDl, uTexSize.x) + 0.5) / uTexSize.x, (floor(aDl / uTexSize.x) + 0.5) / uTexSize.y);
          vLvl = texture2D(uLvl, uv).r;
          vEdge = aSide;
          gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        varying float vLvl;
        varying float vEdge;
        vec3 ramp(float x) {
          vec3 red = vec3(0.55, 0.05, 0.08);
          vec3 orange = vec3(0.95, 0.4, 0.08);
          vec3 yellow = vec3(0.98, 0.8, 0.18);
          vec3 green = vec3(0.22, 0.78, 0.4);
          if (x < 0.3) return mix(red, orange, x / 0.3);
          if (x < 0.55) return mix(orange, yellow, (x - 0.3) / 0.25);
          return mix(yellow, green, smoothstep(0.55, 0.8, x));
        }
        void main() {
          vec3 c = ramp(vLvl);
          c *= mix(0.5, 1.0, smoothstep(1.0, 0.7, abs(vEdge))); // dark rim
          gl_FragColor = vec4(pow(c, vec3(2.2)) * 0.85, 1.0); // sRGB ramp → linear
        }`,
    });
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 2;
    this.mesh.name = 'traffic-map';
    scene.add(this.mesh);
  }

  /** levels 0..255 per dirlink (worker frame) */
  update(levels) {
    this.data.set(levels.subarray(0, Math.min(levels.length, this.data.length)));
    this.tex.needsUpdate = true;
  }

  setVisible(v) {
    this.mesh.visible = v;
  }
}
