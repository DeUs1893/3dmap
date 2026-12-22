// Streetscape built on the traffic network geometry: raised sidewalks with
// granite curbs along the real streets (sides from the OSM sidewalk tags),
// rounded corners joining them around every junction, plus road markings
// that match the simulation: zebra crossings, pedestrian lights (Furt) and
// stop lines at the signalized approaches.
import * as THREE from 'three';
import { samplePose } from './sim/geom.js';
import { CURB_H, SIDEWALK_WIDTH, hasSidewalk } from './roadlayout.js';
import { weatherize } from './weather.js';
import { COTANGENT_GLSL } from './textures.js';

const SKIRT = 0.5;

/** has this link a car-road sidewalk at all? */
function eligible(L) {
  if (L.internal || L.tunnel || L.bridge) return false;
  if (!hasSidewalk({ highway: L.hw })) return false;
  return L.pl && L.pl.len > 2;
}

/** setbacks of a link at its a/b ends (from its dirlinks) */
function setbacks(net, L) {
  if (L.dl[0] >= 0) {
    const d = net.dirlinks[L.dl[0]];
    return [d.sStart, L.pl.len - d.sEnd];
  }
  const d = net.dirlinks[L.dl[1]];
  return [L.pl.len - d.sEnd, d.sStart];
}

class Builder {
  /** @param groundY the outer edge follows the ground wherever that is nearly level with the curb */
  constructor(groundY) {
    this.groundY = groundY;
    this.pos = [];
    this.nor = [];
    this.uv = [];
    this.kind = []; // 0 slab top, 1 curb face, 2 skirt
    this.idx = [];
  }
  vert(x, y, z, nx, ny, nz, u, v, k) {
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    this.uv.push(u, v);
    this.kind.push(k);
    return this.pos.length / 3 - 1;
  }
  quad(a, b, c, d) {
    this.idx.push(a, b, c, a, c, d);
  }
  /**
   * band along a sequence of points: each sample { x, z, y, px, pz } with
   * (px, pz) the unit direction from the curb edge outward, plus u (meters)
   */
  band(samples, width) {
    const outer = (s, ox, oz) => {
      const top = s.y + CURB_H;
      return Math.max(top - 0.12, Math.min(top + 0.2, this.groundY(ox, oz) + 0.015));
    };
    // close both ends: a band that stops at a side street shows its cross-section
    for (const [s, sgn] of [[samples[0], -1], [samples[samples.length - 1], 1]]) {
      const o = samples.length > 1 ? (sgn < 0 ? samples[1] : samples[samples.length - 2]) : s;
      let nx = s.x - o.x;
      let nz = s.z - o.z;
      const nl = Math.hypot(nx, nz) || 1;
      nx /= nl;
      nz /= nl;
      const top = s.y + CURB_H;
      const ox = s.x + s.px * width;
      const oz = s.z + s.pz * width;
      const a = this.vert(s.x, s.y - 0.12, s.z, nx, 0, nz, s.u, -0.2, 1);
      const b = this.vert(s.x, top, s.z, nx, 0, nz, s.u, 0, 1);
      const oy = outer(s, ox, oz);
      const c = this.vert(ox, oy, oz, nx, 0, nz, s.u, 0, 1);
      const d = this.vert(ox, oy - SKIRT, oz, nx, 0, nz, s.u, -0.2, 1);
      this.idx.push(a, b, c, a, c, d, a, c, b, a, d, c);
    }
    // on the left side of a road the band runs the other way round: turn the
    // faces, or its slabs are culled and only the inside of the skirt shows
    const f = samples[0];
    const l = samples[samples.length - 1];
    const flip = (l.x - f.x) * f.pz - (l.z - f.z) * f.px < 0;
    const quad = (a, b, c, d) => (flip ? this.quad(a, d, c, b) : this.quad(a, b, c, d));
    let prev = null;
    for (const s of samples) {
      const ix = s.x;
      const iz = s.z;
      const ox = s.x + s.px * width;
      const oz = s.z + s.pz * width;
      const top = s.y + CURB_H;
      const oy = outer(s, ox, oz);
      const v = {
        curbBot: this.vert(ix, s.y - 0.12, iz, -s.px, 0, -s.pz, s.u, -0.2, 1),
        curbTop: this.vert(ix, top, iz, -s.px, 0, -s.pz, s.u, 0, 1),
        in: this.vert(ix, top, iz, 0, 1, 0, s.u, 0, 0),
        out: this.vert(ox, oy, oz, 0, 1, 0, s.u, width, 0),
        skTop: this.vert(ox, oy, oz, s.px, 0, s.pz, s.u, width, 2),
        skBot: this.vert(ox, oy - SKIRT, oz, s.px, 0, s.pz, s.u, width + SKIRT, 2),
      };
      if (prev) {
        quad(prev.in, prev.out, v.out, v.in);
        quad(prev.curbBot, prev.curbTop, v.curbTop, v.curbBot);
        quad(prev.skTop, prev.skBot, v.skBot, v.skTop);
      }
      prev = v;
    }
  }
  build() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('aSw', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('aKind', new THREE.Float32BufferAttribute(this.kind, 1));
    g.setIndex(this.idx);
    return g;
  }
}

/** sample a link side: inner (curb) edge at offset `off` (+ = right of a→b) */
function sideSamples(pl, from, to, off) {
  const out = [];
  const p = {};
  const step = 4;
  const n = Math.max(1, Math.ceil((to - from) / step));
  const sgn = Math.sign(off) || 1;
  for (let k = 0; k <= n; k++) {
    const s = from + ((to - from) * k) / n;
    samplePose(pl, s, off, p);
    // outward = away from the road center (right normal × side sign)
    out.push({ x: p.x, z: p.z, y: p.y, px: -p.hz * sgn, pz: p.hx * sgn, u: s });
  }
  return out;
}

export function buildSidewalks(net, groundY) {
  const B = new Builder(groundY);
  const nodeEnds = new Map(); // node → [{ ang, right: end|null, left: end|null }]
  const pushEnd = (node, entry) => {
    if (!nodeEnds.has(node)) nodeEnds.set(node, []);
    nodeEnds.get(node).push(entry);
  };
  const p = {};
  for (const L of net.links) {
    if (!eligible(L)) continue;
    const pl = L.pl;
    const half = L.width / 2;
    const sw = SIDEWALK_WIDTH(L.rank);
    const [sa, sb] = setbacks(net, L);
    const from = Math.min(sa, pl.len / 2 - 0.5);
    const to = Math.max(pl.len - sb, pl.len / 2 + 0.5);
    const sides = [];
    if (L.sidewalk.right) sides.push(1);
    if (L.sidewalk.left) sides.push(-1);
    const endInfo = { a: { right: null, left: null }, b: { right: null, left: null } };
    for (const side of sides) {
      const samples = sideSamples(pl, from, to, side * half);
      B.band(samples, sw);
      // remember the ends for the junction corners (direction pointing into the junction)
      const s0 = samples[0];
      const s1 = samples[samples.length - 1];
      const endA = { x: s0.x + s0.px * sw * 0.5, z: s0.z + s0.pz * sw * 0.5, y: s0.y, ix: s0.x, iz: s0.z, px: s0.px, pz: s0.pz, sw };
      const endB = { x: s1.x + s1.px * sw * 0.5, z: s1.z + s1.pz * sw * 0.5, y: s1.y, ix: s1.x, iz: s1.z, px: s1.px, pz: s1.pz, sw };
      // outward-from-node frames: at a we look along a→b (right side = way right),
      // at b we look along b→a (right side = way left)
      if (side > 0) {
        endInfo.a.right = endA;
        endInfo.b.left = endB;
      } else {
        endInfo.a.left = endA;
        endInfo.b.right = endB;
      }
    }
    samplePose(pl, Math.min(pl.len, 8), 0, p);
    const na = net.nodes[L.a];
    pushEnd(L.a, { ang: Math.atan2(p.z - na.z, p.x - na.x), ...endInfo.a, dir: { x: p.hx, z: p.hz } });
    samplePose(pl, Math.max(0, pl.len - 8), 0, p);
    const nb = net.nodes[L.b];
    pushEnd(L.b, { ang: Math.atan2(p.z - nb.z, p.x - nb.x), ...endInfo.b, dir: { x: -p.hx, z: -p.hz } });
  }

  // rounded corners: right sidewalk of one arm → left sidewalk of the next arm clockwise
  let corners = 0;
  for (const [ni, ends] of nodeEnds) {
    const node = net.nodes[ni];
    if (node.boundary || ends.length < 2) continue;
    ends.sort((a, b) => a.ang - b.ang);
    for (let i = 0; i < ends.length; i++) {
      const e1 = ends[i];
      const e2 = ends[(i + 1) % ends.length];
      const A = e1.right;
      const C = e2.left;
      if (!A || !C) continue;
      // tangent lines into the junction: A moves against e1.dir, C against e2.dir
      const ax = -e1.dir.x, az = -e1.dir.z;
      const cx = -e2.dir.x, cz = -e2.dir.z;
      const den = ax * cz - az * cx;
      let ctrl;
      if (Math.abs(den) < 0.15) {
        ctrl = { x: (A.x + C.x) / 2, z: (A.z + C.z) / 2 }; // nearly straight on
      } else {
        const t = ((C.x - A.x) * cz - (C.z - A.z) * cx) / den;
        ctrl = { x: A.x + ax * t, z: A.z + az * t };
        if (t < -1 || t > 28) continue;
      }
      const span = Math.hypot(C.x - A.x, C.z - A.z);
      if (span > 45 || span < 0.3) continue;
      const sw = Math.min(A.sw, C.sw);
      const n = 10;
      const pts = [];
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        const u = 1 - t;
        pts.push({
          x: u * u * A.x + 2 * u * t * ctrl.x + t * t * C.x,
          z: u * u * A.z + 2 * u * t * ctrl.z + t * t * C.z,
          y: A.y + (C.y - A.y) * t,
        });
      }
      // samples: inner edge = center line shifted toward the junction center
      let acc = 0;
      const samples = pts.map((q, k) => {
        const a = pts[Math.max(0, k - 1)];
        const b = pts[Math.min(n, k + 1)];
        let tx = b.x - a.x;
        let tz = b.z - a.z;
        const tl = Math.hypot(tx, tz) || 1;
        tx /= tl;
        tz /= tl;
        let px = -tz;
        let pz = tx;
        if (px * (node.x - q.x) + pz * (node.z - q.z) > 0) {
          px = -px;
          pz = -pz; // outward points away from the junction
        }
        if (k > 0) acc += Math.hypot(q.x - pts[k - 1].x, q.z - pts[k - 1].z);
        return { x: q.x - px * sw * 0.5, z: q.z - pz * sw * 0.5, y: q.y, px, pz, u: acc };
      });
      B.band(samples, sw);
      corners++;
    }
  }
  const geo = B.build();
  return { geo, corners };
}

/** sidewalk material: paving slabs on top, granite curb stones on the edge */
export function sidewalkMaterial(tex) {
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0 });
  const slabs = tex?.ground?.slabs;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uSlabA = { value: slabs?.albedo ?? null };
    shader.uniforms.uSlabN = { value: slabs?.normal ?? null };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 aSw;\nattribute float aKind;\nvarying vec2 vSw;\nvarying float vKind;\nvarying vec3 vSwPos;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSw = aSw;\nvKind = aKind;\nvSwPos = (modelMatrix * vec4(position, 1.0)).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform sampler2D uSlabA;
        uniform sampler2D uSlabN;
        varying vec2 vSw;
        varying float vKind;
        varying vec3 vSwPos;
        ${COTANGENT_GLSL}`
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        vec2 swUv = vec2(vSw.x, vSw.y) / 1.8;
        float curbTop = step(vKind, 0.5) * (1.0 - step(0.17, vSw.y));
        ${slabs ? 'vec3 slab = texture2D(uSlabA, swUv).rgb * 0.6; // the baked slabs are almost white' : 'vec3 slab = vec3(0.3, 0.29, 0.27);'}
        vec3 granite = vec3(0.3, 0.3, 0.295) * (0.9 + 0.2 * fract(sin(floor(vSw.x / 0.9) * 12.9898) * 43758.5));
        vec3 swCol = mix(slab, granite, max(curbTop, step(0.5, vKind) * (1.0 - step(1.5, vKind))));
        swCol = mix(swCol, vec3(0.2, 0.19, 0.18), step(1.5, vKind)); // skirt
        diffuseColor.rgb *= swCol;`
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        ${slabs ? `if (vKind < 0.5 && curbTop < 0.5) {
          mat3 tbn = cotangentFrame(normal, -vViewPosition, swUv);
          normal = normalize(tbn * unpackNormalRG(texture2D(uSlabN, swUv), 1.0));
        }` : ''}`
      );
  };
  mat.customProgramCacheKey = () => `sidewalk-v2-${slabs ? 1 : 0}`;
  return weatherize(mat, { wet: true, snow: true, snowMul: 0.7 });
}

// ---------------------------------------------------------------------------
// road markings
// ---------------------------------------------------------------------------
export function buildMarkings(net) {
  const pos = [];
  const idx = [];
  const p = {};
  const q = {};
  // rectangle on the road: centered at arc length s, lateral offset off (+right),
  // length along the road `len`, width across `w`
  const rect = (pl, s, off, len, w, lift = 0.025) => {
    samplePose(pl, Math.max(0, Math.min(pl.len, s)), off, p);
    const hx = p.hx;
    const hz = p.hz;
    const rx = -hz;
    const rz = hx;
    const y = p.y + lift;
    const base = pos.length / 3;
    const c = [
      [-len / 2, -w / 2],
      [len / 2, -w / 2],
      [len / 2, w / 2],
      [-len / 2, w / 2],
    ];
    for (const [a, b] of c) pos.push(p.x + hx * a + rx * b, y, p.z + hz * a + rz * b);
    idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
  };
  void q;
  const doneCross = new Set();
  let zebras = 0;
  let stops = 0;
  for (const d of net.dirlinks) {
    const L = net.links[d.link];
    if (L.tunnel) continue;
    const half = L.width / 2 - 0.3;
    // zebra crossings: bars along the road, 0.5 m wide, 0.5 m apart, 3.5 m long
    for (const cr of d.crossings) {
      if (!cr.zebra) continue;
      const key = `${cr.node}_${d.link}`;
      if (doneCross.has(key)) continue;
      doneCross.add(key);
      for (let o = -half + 0.25; o <= half - 0.25; o += 1.0) rect(d.pl, cr.s, o, 3.5, 0.5);
      zebras++;
    }
    // stop line (0.5 m) across this direction's lanes + a pedestrian "Furt" ahead
    const sEnd = d.ctrl >= 0 ? d.sEnd : null;
    const lines = [];
    if (sEnd !== null) lines.push({ s: sEnd - 0.4, furt: sEnd + 2.6 < d.pl.len - 0.5 ? sEnd + 2.6 : null });
    for (const st of d.stops) lines.push({ s: st.s - 0.4, furt: st.s + 2.4 });
    for (const ln of lines) {
      const lw = Math.max(...d.offs) + 1.7;
      const lo = Math.min(...d.offs) - 1.5;
      rect(d.pl, ln.s, (lw + lo) / 2, 0.5, lw - lo);
      stops++;
      if (ln.furt !== null) {
        // two broken lines 4 m apart across the whole road
        for (const ds of [-0.1, 4.0]) {
          for (let o = -half; o <= half; o += 0.75) rect(d.pl, ln.furt + ds, o + 0.25, 0.14, 0.5);
        }
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  const mat = weatherize(
    new THREE.MeshStandardMaterial({ color: 0xd9d9d2, roughness: 0.55, metalness: 0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }),
    { wet: true, snow: true, snowMul: 0.5 }
  );
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.name = 'markings';
  return { mesh, zebras, stops };
}
