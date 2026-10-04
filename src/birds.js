import * as THREE from 'three';

// ---------------------------------------------------------------------------
// Bird flocks: instanced swifts wheeling over the river and the old town.
// Not a full boid sim — each flock follows a drifting lissajous leader with
// per-bird phase offsets, which reads as flocking from any city distance.
// Wing flap happens in the vertex shader.
// ---------------------------------------------------------------------------

const FLOCKS = [
  { cx: 0, cz: 100, r: 420, h: 150, count: 46, speed: 0.09 },
  { cx: -350, cz: -350, r: 300, h: 190, count: 30, speed: 0.11 },
  { cx: 420, cz: 420, r: 260, h: 130, count: 24, speed: 0.13 },
];

function birdGeometry() {
  // two wing triangles meeting at the body; aWing marks flap-animated verts
  const pos = new Float32Array([
    // left wing: tip, body-front, body-back
    -1.4, 0, 0.35, 0, 0, -0.45, 0, 0, 0.45,
    // right wing
    1.4, 0, 0.35, 0, 0, 0.45, 0, 0, -0.45,
  ]);
  const wing = new Float32Array([1, 0, 0, 1, 0, 0]);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aWing', new THREE.BufferAttribute(wing, 1));
  return geo;
}

export class Birds {
  constructor(scene) {
    this.total = FLOCKS.reduce((s, f) => s + f.count, 0);
    this.uniforms = {
      uTime: { value: 0 },
      uOpacity: { value: 1 },
    };
    const mat = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: false,
      vertexShader: /* glsl */ `
        attribute float aWing;
        attribute float aPhase;
        uniform float uTime;
        void main() {
          vec3 p = position;
          // wing flap: rotate tips up/down, folded shape via abs()
          float flap = sin(uTime * 9.0 + aPhase * 17.0);
          p.y += aWing * (flap * 0.55 + abs(flap) * 0.2);
          vec4 mv = modelViewMatrix * instanceMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uOpacity;
        void main() {
          if (uOpacity < 0.01) discard;
          gl_FragColor = vec4(vec3(0.08, 0.09, 0.11), uOpacity);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });
    this.mesh = new THREE.InstancedMesh(birdGeometry(), mat, this.total);
    this.mesh.frustumCulled = false;
    this.mesh.name = 'birds';

    const iPhase = new Float32Array(this.total);
    for (let i = 0; i < this.total; i++) iPhase[i] = Math.random();
    this.mesh.geometry.setAttribute('aPhase', new THREE.InstancedBufferAttribute(iPhase, 1));

    // per-flock bird lists with stable formation offsets
    this.flockBirds = FLOCKS.map((f) =>
      Array.from({ length: f.count }, () => ({
        ox: (Math.random() - 0.5) * 90,
        oy: (Math.random() - 0.5) * 26,
        oz: (Math.random() - 0.5) * 90,
        jitter: Math.random() * Math.PI * 2,
        scale: 0.8 + Math.random() * 0.5,
      }))
    );
    this.dummy = new THREE.Object3D();
    scene.add(this.mesh);
  }

  /** dayness 1 = full day … 0 = night (birds roost) */
  update(elapsed, dayness) {
    this.uniforms.uTime.value = elapsed;
    this.uniforms.uOpacity.value = THREE.MathUtils.clamp(dayness * 1.4 - 0.15, 0, 0.85);
    if (this.uniforms.uOpacity.value <= 0.01) {
      this.mesh.visible = false;
      return;
    }
    this.mesh.visible = true;

    let i = 0;
    for (let fi = 0; fi < FLOCKS.length; fi++) {
      const f = FLOCKS[fi];
      // wheeling leader path: circling with slow figure-eight drift
      const a = elapsed * f.speed;
      const lx = f.cx + Math.cos(a) * f.r + Math.sin(a * 0.37) * f.r * 0.35;
      const lz = f.cz + Math.sin(a) * f.r * 0.8 + Math.cos(a * 0.23) * f.r * 0.3;
      const ly = f.h + Math.sin(a * 0.61) * 28;
      // heading from the analytic derivative
      const dx = -Math.sin(a) * f.r + Math.cos(a * 0.37) * 0.37 * f.r * 0.35;
      const dz = Math.cos(a) * f.r * 0.8 - Math.sin(a * 0.23) * 0.23 * f.r * 0.3;
      const heading = Math.atan2(dx, dz);

      for (const b of this.flockBirds[fi]) {
        const wob = Math.sin(elapsed * 0.8 + b.jitter);
        this.dummy.position.set(
          lx + b.ox * (1 + wob * 0.18),
          ly + b.oy + Math.sin(elapsed * 1.7 + b.jitter * 3.0) * 4,
          lz + b.oz * (1 + wob * 0.18)
        );
        this.dummy.rotation.set(0, heading, Math.sin(elapsed * 0.9 + b.jitter) * 0.25);
        this.dummy.scale.setScalar(b.scale);
        this.dummy.updateMatrix();
        this.mesh.setMatrixAt(i++, this.dummy.matrix);
      }
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }
}
