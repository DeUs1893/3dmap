// "Verkehrslage" overlay: every car dirlink (rank ≤ 3) as a ribbon on its own
// side of the road, colored by the simulated mean speed ratio the worker
// keeps per dirlink (green free flow → yellow → orange → dark red jam);
// closed streets show dashed violet. The ribbon keeps a minimum on-screen
// width so the map reads from far above. Also owns the street pick (nearest
// segment to a ground point) and the barrier boards at closed streets.
import * as THREE from 'three';
import { samplePose } from './geom.js';

const TEX_W = 1024;
const CELL = 25;

export class TrafficMap {
  constructor(scene, net) {
    this.net = net;
    const D = net.dirlinks.length;
    const texH = Math.ceil(D / TEX_W);
    this.data = new Uint8Array(TEX_W * texH * 2);
    for (let i = 0; i < D; i++) this.data[i * 2] = 255;
    this.tex = new THREE.DataTexture(this.data, TEX_W, texH, THREE.RGFormat, THREE.UnsignedByteType);
    this.tex.needsUpdate = true;
    this.grid = new Map(); // cell → [dl, x, z, …] samples for picking

    const pos = [];
    const side = [];
    const nrm = [];
    const dlA = [];
    const half = [];
    const along = [];
    const idx = [];
    const p = {};
    net.dirlinks.forEach((d, i) => {
      if (d.rank > 3 || d.sEnd - d.sStart < 2) return;
      const off = (d.offs[0] + d.offs[d.lanes - 1]) / 2;
      const hw = 0.35 + d.lanes * 0.55; // a band within the lanes, not over the whole road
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
          along.push(s);
        }
        if (k < n - 1) {
          const a = base + k * 2;
          idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
        }
        const key = `${Math.floor(p.x / CELL)}_${Math.floor(p.z / CELL)}`;
        if (!this.grid.has(key)) this.grid.set(key, []);
        this.grid.get(key).push(i, p.x, p.z);
      }
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('aSide', new THREE.Float32BufferAttribute(side, 1));
    geo.setAttribute('aNrm', new THREE.Float32BufferAttribute(nrm, 2));
    geo.setAttribute('aDl', new THREE.Float32BufferAttribute(dlA, 1));
    geo.setAttribute('aHalf', new THREE.Float32BufferAttribute(half, 1));
    geo.setAttribute('aS', new THREE.Float32BufferAttribute(along, 1));
    geo.setIndex(idx);

    const mat = new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      uniforms: { uLvl: { value: this.tex }, uTexSize: { value: new THREE.Vector2(TEX_W, texH) } },
      vertexShader: /* glsl */ `
        attribute float aSide;
        attribute vec2 aNrm;
        attribute float aDl;
        attribute float aHalf;
        attribute float aS;
        uniform sampler2D uLvl;
        uniform vec2 uTexSize;
        varying float vLvl;
        varying float vClosed;
        varying float vEdge;
        varying float vS;
        varying float vScale;
        void main() {
          vec3 p = position;
          float dist = length(cameraPosition - p);
          // at least ~2.5 px wide however far away; lifted off the asphalt
          float w = max(aHalf, dist * 0.0021);
          p.xz += aNrm * aSide * w;
          p.y += 0.3 + dist * 0.0012;
          vec2 uv = vec2((mod(aDl, uTexSize.x) + 0.5) / uTexSize.x, (floor(aDl / uTexSize.x) + 0.5) / uTexSize.y);
          vec2 t = texture2D(uLvl, uv).rg;
          vLvl = t.r;
          vClosed = t.g;
          vEdge = aSide;
          vS = aS;
          vScale = w;
          gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        varying float vLvl;
        varying float vClosed;
        varying float vEdge;
        varying float vS;
        varying float vScale;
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
          if (vClosed > 0.5) {
            // closed: violet dashes, dash length grows with the ribbon width
            float dash = step(0.5, fract(vS / (vScale * 2.4)));
            c = mix(vec3(0.16, 0.12, 0.22), vec3(0.72, 0.35, 0.95), dash);
          }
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

    // barrier boards (red/white) across closed streets: always visible
    const c = document.createElement('canvas');
    c.width = 64;
    c.height = 16;
    const g = c.getContext('2d');
    g.fillStyle = '#f4f4f0';
    g.fillRect(0, 0, 64, 16);
    g.fillStyle = '#d0202a';
    for (let x = -16; x < 64; x += 16) {
      g.beginPath();
      g.moveTo(x, 16);
      g.lineTo(x + 8, 0);
      g.lineTo(x + 16, 0);
      g.lineTo(x + 8, 16);
      g.fill();
    }
    const stripes = new THREE.CanvasTexture(c);
    stripes.colorSpace = THREE.SRGBColorSpace;
    stripes.wrapS = THREE.RepeatWrapping;
    const board = new THREE.BoxGeometry(1, 0.32, 0.08).translate(0, 1.0, 0); // long side = local x
    this.barriers = new THREE.InstancedMesh(board, new THREE.MeshStandardMaterial({ map: stripes, roughness: 0.6 }), 256);
    this.barrierLegs = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.06, 1.0, 0.06).translate(0, 0.5, 0),
      new THREE.MeshStandardMaterial({ color: 0x3a3c40, roughness: 0.7 }),
      512
    );
    for (const m of [this.barriers, this.barrierLegs]) {
      m.count = 0;
      m.castShadow = true;
      m.frustumCulled = false;
      m.name = 'barriers';
      scene.add(m);
    }
  }

  /** frame from the worker: [level, closed] × dirlinks */
  update(levels) {
    this.data.set(levels.subarray(0, Math.min(levels.length, this.data.length)));
    this.tex.needsUpdate = true;
  }

  setVisible(v) {
    this.mesh.visible = v;
  }

  /** nearest car street segment to a ground point → dirlink index (or -1) */
  pickAt(x, z, maxDist) {
    let best = -1;
    let bestD = maxDist;
    const cx = Math.floor(x / CELL);
    const cz = Math.floor(z / CELL);
    const r = Math.ceil(maxDist / CELL);
    for (let ox = -r; ox <= r; ox++) {
      for (let oz = -r; oz <= r; oz++) {
        const arr = this.grid.get(`${cx + ox}_${cz + oz}`);
        if (!arr) continue;
        for (let i = 0; i < arr.length; i += 3) {
          const d = Math.hypot(arr[i + 1] - x, arr[i + 2] - z);
          if (d < bestD) {
            bestD = d;
            best = arr[i];
          }
        }
      }
    }
    return best;
  }

  /** barrier boards at both ends of every closed link */
  setClosedLinks(links) {
    const net = this.net;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    const p = {};
    let nb = 0;
    let nl = 0;
    const up = new THREE.Vector3(0, 1, 0);
    for (const li of links) {
      const L = net.links[li];
      for (const dl of L.dl) {
        if (dl < 0) continue;
        const d = net.dirlinks[dl];
        // across the carriageway right after the junction, facing traffic
        const width = Math.max(2.6, d.lanes * 3.0);
        const off = (d.offs[0] + d.offs[d.lanes - 1]) / 2;
        samplePose(d.pl, Math.min(d.sEnd, d.sStart + 1.5), off, p);
        // local +z along the road → local x (the board's long side) across it
        const yaw = Math.atan2(p.hx, p.hz);
        q.setFromAxisAngle(up, yaw);
        if (nb < 256) {
          s.set(width, 1, 1);
          m.compose(new THREE.Vector3(p.x, p.y, p.z), q, s);
          this.barriers.setMatrixAt(nb++, m);
        }
        for (const t of [-0.45, 0.45]) {
          const lx = p.x + Math.cos(yaw) * t * width;
          const lz = p.z - Math.sin(yaw) * t * width;
          m.compose(new THREE.Vector3(lx, p.y, lz), q, new THREE.Vector3(1, 1, 1));
          if (nl < 512) this.barrierLegs.setMatrixAt(nl++, m);
        }
      }
    }
    this.barriers.count = nb;
    this.barrierLegs.count = nl;
    this.barriers.instanceMatrix.needsUpdate = true;
    this.barrierLegs.instanceMatrix.needsUpdate = true;
  }
}
