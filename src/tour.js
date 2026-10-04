import * as THREE from 'three';
import { LANDMARKS } from './config.js';
import { project } from './geo.js';
import { groundY } from './terrain.js';

// ---------------------------------------------------------------------------
// Cinematic tour: flies from landmark to landmark, then slowly orbits each
// one while a caption fades in. Letterboxed; any input hands control back.
// ---------------------------------------------------------------------------

const APPROACH_S = 4.2; // flight between stations
const DWELL_S = 9.0;    // slow orbit at each station
const ORBIT_RATE = 0.055; // rad/s while dwelling

export class Tour {
  constructor(rig, camera, ui) {
    this.rig = rig;
    this.camera = camera;
    this.ui = ui; // { bars, caption, onEnd }
    this.active = false;
    this.idx = 0;
    this.phase = 'approach';
    this.t = 0;
    this.angle = 0;

    // any user intent ends the tour
    const stop = () => this.active && this.stop();
    window.addEventListener('keydown', (e) => {
      if (this.active && (e.code === 'Escape' || e.code === 'Space')) stop();
    });
    window.addEventListener('pointerdown', stop);
    window.addEventListener('wheel', stop, { passive: true });
  }

  stationPos(lm) {
    const p = project(lm.lon, lm.lat);
    return new THREE.Vector3(p.x, groundY(p.x, p.z) + lm.labelHeight * 0.55, p.z);
  }

  camFor(lm, target, angle) {
    const el = THREE.MathUtils.degToRad(24);
    const d = lm.viewDistance;
    const pos = new THREE.Vector3(
      target.x + Math.cos(angle) * d * Math.cos(el),
      target.y + d * Math.sin(el),
      target.z + Math.sin(angle) * d * Math.cos(el)
    );
    pos.y = Math.max(pos.y, groundY(pos.x, pos.z) + 22);
    return pos;
  }

  start(startIdx = 0) {
    this.active = true;
    this.idx = startIdx;
    this.phase = 'approach';
    this.t = 0;
    document.body.classList.add('touring');
    this.beginStation(true);
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    document.body.classList.remove('touring');
    this.ui.caption.classList.remove('show');
    // hand the current view back to the orbit rig
    this.rig.flight = null;
    const lm = LANDMARKS[this.idx % LANDMARKS.length];
    this.rig.orbit.target.copy(this.stationPos(lm));
    this.ui.onEnd?.();
  }

  beginStation(first = false) {
    const lm = LANDMARKS[this.idx % LANDMARKS.length];
    const target = this.stationPos(lm);
    // approach from the direction the camera already is, offset a bit so
    // consecutive stations produce varied angles
    const from = this.camera.position.clone().sub(target);
    this.angle = Math.atan2(from.z, from.x) + 0.55;
    const camPos = this.camFor(lm, target, this.angle);
    this.rig.flyTo(camPos, target, first ? 3.2 : APPROACH_S);
    this.phase = 'approach';
    this.t = 0;

    this.ui.caption.querySelector('.tour-name').textContent = lm.name;
    this.ui.caption.querySelector('.tour-desc').textContent = lm.desc;
    this.ui.caption.classList.remove('show');
    this.ui.progress.textContent = `${(this.idx % LANDMARKS.length) + 1} / ${LANDMARKS.length}`;
  }

  update(dt) {
    if (!this.active) return;
    this.t += dt;
    const lm = LANDMARKS[this.idx % LANDMARKS.length];
    if (this.phase === 'approach') {
      if (!this.rig.flight) {
        this.phase = 'dwell';
        this.t = 0;
        this.ui.caption.classList.add('show');
      }
    } else {
      // slow orbit around the station target
      this.angle += dt * ORBIT_RATE;
      const target = this.stationPos(lm);
      this.camera.position.copy(this.camFor(lm, target, this.angle));
      this.rig.orbit.target.copy(target);
      this.camera.lookAt(target);
      if (this.t > DWELL_S) {
        this.ui.caption.classList.remove('show');
        this.idx++;
        this.beginStation();
      }
    }
  }
}
