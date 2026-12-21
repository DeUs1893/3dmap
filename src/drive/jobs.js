// Courier jobs: drive to a landmark, get paid by distance and speed. A light
// beacon marks the destination; the HUD shows the distance and a heading arrow.
import * as THREE from 'three';

const STORE = 'wue3d-drive';

export class Jobs {
  /**
   * @param spots [{ name, x, y, z }] destinations on the road network
   */
  constructor(scene, spots) {
    this.spots = spots;
    this.job = null;
    this.cash = 0;
    this.done = 0;
    this.pause = 0;
    try {
      const s = JSON.parse(localStorage.getItem(STORE) ?? '{}');
      this.cash = Number(s.cash) || 0;
      this.done = Number(s.done) || 0;
    } catch {
      /* private mode: start from zero */
    }
    this.onDone = () => {};

    const mat = new THREE.MeshBasicMaterial({
      color: 0xffb46b,
      transparent: true,
      opacity: 0.32,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
    });
    const beam = new THREE.Mesh(new THREE.CylinderGeometry(2.6, 2.6, 90, 24, 1, true).translate(0, 45, 0), mat);
    const ring = new THREE.Mesh(new THREE.RingGeometry(6.5, 8, 40).rotateX(-Math.PI / 2).translate(0, 0.35, 0), mat.clone());
    ring.material.opacity = 0.8;
    this.beacon = new THREE.Group();
    this.beacon.add(beam, ring);
    this.beacon.visible = false;
    this.ring = ring;
    scene.add(this.beacon);
  }

  save() {
    try {
      localStorage.setItem(STORE, JSON.stringify({ cash: this.cash, done: this.done }));
    } catch {
      /* ignore */
    }
  }

  /** a new destination at a sensible distance from (x, z) */
  next(x, z) {
    const cands = this.spots
      .filter((s) => s !== this.job?.spot)
      .map((s) => ({ s, d: Math.hypot(s.x - x, s.z - z) }))
      .filter((c) => c.d > 250);
    if (!cands.length) return;
    const pick = cands[Math.floor(Math.random() * cands.length)];
    const dist = pick.d;
    this.job = {
      spot: pick.s,
      dist,
      t: 0,
      par: 25 + dist / 9, // seconds for the full bonus (~32 km/h as the crow flies)
      base: Math.round((40 + dist * 0.09) / 5) * 5,
    };
    this.beacon.position.set(pick.s.x, pick.s.y, pick.s.z);
    this.beacon.visible = true;
  }

  setVisible(v) {
    this.beacon.visible = v && !!this.job;
  }

  /**
   * @returns { name, dist, bearing (rad, relative to the car's heading, + = left), time, par } | null
   */
  update(dt, car, time) {
    if (!this.job) {
      this.pause -= dt;
      if (this.pause <= 0) this.next(car.pos.x, car.pos.z);
      if (!this.job) return null;
    }
    const j = this.job;
    j.t += dt;
    const dx = j.spot.x - car.pos.x;
    const dz = j.spot.z - car.pos.z;
    const d = Math.hypot(dx, dz);
    this.ring.scale.setScalar(1 + 0.08 * Math.sin(time * 4));
    this.beacon.children[0].material.opacity = 0.2 + 0.14 * Math.min(1, d / 120);
    if (d < 8.5 && car.speed < 9) {
      const bonus = j.t <= j.par ? Math.round((j.base * 0.5) / 5) * 5 : 0;
      const pay = j.base + bonus;
      this.cash += pay;
      this.done++;
      this.save();
      this.onDone({ name: j.spot.name, pay, bonus, time: j.t });
      this.job = null;
      this.beacon.visible = false;
      this.pause = 3.5;
      return null;
    }
    const bearing = Math.atan2(Math.sin(Math.atan2(dx, dz) - car.yaw), Math.cos(Math.atan2(dx, dz) - car.yaw));
    return { name: j.spot.name, dist: d, bearing, time: j.t, par: j.par, pay: j.base };
  }
}
