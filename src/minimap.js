import * as THREE from 'three';
import { projectRing, clipPathToRect, clipRingToRect } from './polyutil.js';

// ---------------------------------------------------------------------------
// Minimap: the city footprint (water, greens, roads) prerendered once to an
// offscreen canvas; per-frame only the view cone and landmark dots are drawn.
// Click to fly anywhere. Plus a compass needle fed from the camera azimuth.
// ---------------------------------------------------------------------------

export class Minimap {
  constructor(canvas, data, bounds, landmarks, landmarkPos) {
    this.canvas = canvas;
    this.bounds = bounds;
    this.landmarks = landmarks;
    this.landmarkPos = landmarkPos;
    this.onNavigate = () => {};

    const spanX = bounds.maxX - bounds.minX;
    const spanZ = bounds.maxZ - bounds.minZ;
    const W = 220;
    const H = Math.round((W * spanZ) / spanX);
    canvas.width = W * 2; // 2x for crisp rendering
    canvas.height = H * 2;
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
    this.W = W * 2;
    this.H = H * 2;

    this.toMap = (x, z) => [
      ((x - bounds.minX) / spanX) * this.W,
      ((z - bounds.minZ) / spanZ) * this.H,
    ];
    this.toWorld = (mx, my) => [
      bounds.minX + (mx / this.W) * spanX,
      bounds.minZ + (my / this.H) * spanZ,
    ];

    this.static = document.createElement('canvas');
    this.static.width = this.W;
    this.static.height = this.H;
    this.renderStatic(data);

    canvas.addEventListener('click', (e) => {
      const r = canvas.getBoundingClientRect();
      const mx = ((e.clientX - r.left) / r.width) * this.W;
      const my = ((e.clientY - r.top) / r.height) * this.H;
      const [wx, wz] = this.toWorld(mx, my);
      this.onNavigate(wx, wz);
    });
  }

  renderStatic(data) {
    const g = this.static.getContext('2d');
    const rect = {
      minX: this.bounds.minX,
      maxX: this.bounds.maxX,
      minZ: this.bounds.minZ,
      maxZ: this.bounds.maxZ,
    };
    g.fillStyle = '#10141f';
    g.fillRect(0, 0, this.W, this.H);

    const tracePoly = (ring) => {
      ring.forEach((v, i) => {
        const [x, y] = this.toMap(v.x, v.y);
        i === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
      });
    };

    // greens
    g.fillStyle = '#1c2a1e';
    for (const gr of data.greens) {
      if (gr.kind === 'urban' || gr.kind === 'parking') continue;
      const ring = clipRingToRect(projectRing(gr.outer), rect);
      if (ring.length < 3) continue;
      g.beginPath();
      tracePoly(ring);
      g.closePath();
      g.fill();
    }

    // water
    g.fillStyle = '#16324a';
    for (const w of data.waterPolys) {
      const ring = clipRingToRect(projectRing(w.outer), rect);
      if (ring.length < 3) continue;
      g.beginPath();
      tracePoly(ring);
      g.closePath();
      g.fill();
    }
    // river fallback strokes
    g.strokeStyle = '#16324a';
    for (const line of data.riverLines ?? []) {
      g.lineWidth = Math.max(3, (line.width / (this.bounds.maxX - this.bounds.minX)) * this.W);
      for (const piece of clipPathToRect(projectRing(line.path), rect)) {
        if (piece.length < 2) continue;
        g.beginPath();
        piece.forEach((v, i) => {
          const [x, y] = this.toMap(v.x, v.y);
          i === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
        });
        g.stroke();
      }
    }

    // roads: major bright, minor faint
    g.lineCap = 'round';
    for (const pass of [
      { max: 7, min: 3, style: 'rgba(180,190,210,0.16)', width: 1.4 },
      { max: 2.5, min: -1, style: 'rgba(220,225,235,0.5)', width: 2.6 },
    ]) {
      g.strokeStyle = pass.style;
      g.lineWidth = pass.width;
      for (const road of data.roads) {
        if (road.rank > pass.max || road.rank <= pass.min || road.tunnel) continue;
        for (const piece of clipPathToRect(projectRing(road.path), rect)) {
          if (piece.length < 2) continue;
          g.beginPath();
          piece.forEach((v, i) => {
            const [x, y] = this.toMap(v.x, v.y);
            i === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
          });
          g.stroke();
        }
      }
    }
  }

  update(camera, target) {
    const g = this.canvas.getContext('2d');
    g.clearRect(0, 0, this.W, this.H);
    g.drawImage(this.static, 0, 0);

    // landmarks
    g.fillStyle = 'rgba(255,180,107,0.85)';
    for (const lm of this.landmarks) {
      const p = this.landmarkPos(lm);
      const [x, y] = this.toMap(p.x, p.z);
      g.beginPath();
      g.arc(x, y, 3, 0, Math.PI * 2);
      g.fill();
    }

    // view cone from camera position toward the orbit target
    const [cx, cy] = this.toMap(camera.position.x, camera.position.z);
    const dx = target.x - camera.position.x;
    const dz = target.z - camera.position.z;
    const ang = Math.atan2(dz, dx);
    const spread = 0.5;
    const len = 46;
    const grad = g.createRadialGradient(cx, cy, 2, cx, cy, len);
    grad.addColorStop(0, 'rgba(255,220,160,0.55)');
    grad.addColorStop(1, 'rgba(255,220,160,0)');
    g.fillStyle = grad;
    g.beginPath();
    g.moveTo(cx, cy);
    g.arc(cx, cy, len, ang - spread, ang + spread);
    g.closePath();
    g.fill();

    // extra markers (drive mode): parked car, job destination
    for (const m of this.markers ?? []) {
      const [mx, my] = this.toMap(m.x, m.z);
      g.fillStyle = m.color;
      g.strokeStyle = 'rgba(0,0,0,0.55)';
      g.lineWidth = 1.5;
      g.beginPath();
      if (m.ring) g.arc(mx, my, 6, 0, Math.PI * 2);
      else g.rect(mx - 3.5, my - 3.5, 7, 7);
      g.fill();
      g.stroke();
    }

    g.fillStyle = '#fff';
    g.beginPath();
    g.arc(cx, cy, 4, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = 'rgba(255,255,255,0.6)';
    g.lineWidth = 1.5;
    g.stroke();
  }
}

/** Camera azimuth in degrees for the compass needle (0 = looking north). */
export function cameraAzimuthDeg(camera, target) {
  const dx = target.x - camera.position.x;
  const dz = target.z - camera.position.z;
  // scene: -z is north
  return (Math.atan2(dx, -dz) * 180) / Math.PI;
}

/** Repositions the camera so the view faces north, keeping distance + height. */
export function faceNorth(rig, camera) {
  const t = rig.orbit.target.clone();
  const off = camera.position.clone().sub(t);
  const horiz = Math.hypot(off.x, off.z);
  const pos = new THREE.Vector3(t.x, camera.position.y, t.z + horiz); // south of target → looks north
  rig.flyTo(pos, t, 1.2);
}
