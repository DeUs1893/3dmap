// The player's car: arcade driving physics on the real terrain, collisions
// with building footprints and with the simulated traffic, and a chase camera.
// Coordinates as everywhere: x = east, z = south, yaw = atan2(dx, dz).
import * as THREE from 'three';

export const CAR_LEN = 4.5;
export const CAR_WID = 1.8;
const WHEELBASE = 2.7;
const TRACK = 1.5;
const VMAX = 50; // m/s
const VREV = 9;

// footprint samples (side → right, forward) tested against buildings
const HULL = [
  [-0.82, 2.12], [0.82, 2.12], [0, 2.22],
  [-0.88, 0.7], [0.88, 0.7], [-0.88, -0.7], [0.88, -0.7],
  [-0.82, -2.12], [0.82, -2.12], [0, -2.22],
];
// circles along the car's axis for car-to-car contact
const DISCS = [1.3, 0, -1.3];
const DISC_R = 0.95;

const clamp = THREE.MathUtils.clamp;
const angDiff = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));

// wheel hubs of the player model (x = left, z = forward) and their radius
const WHEELS = [[0.8, 1.395], [-0.8, 1.395], [0.8, -1.44], [-0.8, -1.44]];
const WHEEL_R = 0.33;
const tmpW = new THREE.Matrix4();
const tmpWQ = new THREE.Quaternion();
const tmpWE = new THREE.Euler(0, 0, 0, 'YXZ');
const tmpWP = new THREE.Vector3();
const tmpM = new THREE.Matrix4();
const tmpQ = new THREE.Quaternion();
const tmpE = new THREE.Euler(0, 0, 0, 'YXZ');
const ONE = new THREE.Vector3(1, 1, 1);

export class PlayerCar {
  /**
   * @param geometry  a vehicle geometry carrying color/aPaint/aLight (+z forward)
   * @param material  the shared vehicle material (brake lights, headlights, weather)
   * @param world     DriveWorld
   * @param isBlocked (x, z) → inside a building footprint
   * @param wheelGeo  optional single wheel (axis = x, outer face +x): the body
   *                  geometry then has no wheels and four of these spin and steer
   */
  constructor(scene, geometry, material, world, isBlocked, wheelGeo = null) {
    this.world = world;
    this.isBlocked = isBlocked;
    this.exists = false;

    this.pos = new THREE.Vector3();
    this.yaw = 0;
    this.pitch = 0;
    this.roll = 0;
    this.vx = 0;
    this.vz = 0;
    this.vl = 0; // along the car
    this.vs = 0; // sideways (+ = to the right)
    this.steer = 0;
    this.braking = false;
    this.throttle = 0;
    this.slip = 0;
    this.offroad = false;
    this.inWater = 0;
    this.airborne = 0;
    this.vy = 0;
    this.lean = 0;
    this.squat = 0;
    this.shake = 0;
    this.odometer = 0;

    this.onCrash = () => {};
    this.onSplash = () => {};

    const geo = geometry.clone();
    const st = new THREE.InstancedBufferAttribute(new Float32Array([0, 1]), 2);
    st.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iState', st);
    this.mesh = new THREE.InstancedMesh(geo, material, 1);
    this.mesh.setColorAt(0, new THREE.Color(0xc4321a));
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
    this.mesh.name = 'player-car';
    this.mesh.visible = false;
    scene.add(this.mesh);

    this.wheels = null;
    this.spin = 0;
    if (wheelGeo) {
      const wg = wheelGeo.clone();
      const ws = new THREE.InstancedBufferAttribute(new Float32Array([0, 1, 0, 1, 0, 1, 0, 1]), 2);
      wg.setAttribute('iState', ws);
      this.wheels = new THREE.InstancedMesh(wg, material, 4);
      this.wheels.setColorAt(0, new THREE.Color(1, 1, 1));
      this.wheels.castShadow = true;
      this.wheels.receiveShadow = true;
      this.wheels.frustumCulled = false;
      this.wheels.name = 'player-wheels';
      this.wheels.visible = false;
      scene.add(this.wheels);
    }

    // one headlight cone for both lamps; lives in the scene from the start so
    // switching it on at dusk doesn't recompile every material
    this.lamp = new THREE.SpotLight(0xfff1d6, 0, 80, 0.5, 0.8, 1.3);
    this.lamp.castShadow = false;
    scene.add(this.lamp);
    scene.add(this.lamp.target);

    // camera
    this.camMode = 0;
    this.camYaw = 0;
    this.camDist = 8;
    this.lookYaw = 0;
    this.lookPitch = 0;
    this.lookHold = 0;
    this.fov = 55;
    this.camPos = new THREE.Vector3();
    this.camSnap = true;
  }

  /** puts the car on the road at a pose, standing still */
  place(x, z, yaw) {
    this.pos.set(x, this.world.surfaceY(x, z), z);
    this.yaw = yaw;
    this.vx = this.vz = this.vl = this.vs = this.vy = 0;
    this.pitch = this.roll = this.steer = 0;
    this.inWater = 0;
    this.airborne = 0;
    this.exists = true;
    this.mesh.visible = true;
    if (this.wheels) this.wheels.visible = true;
    this.camYaw = yaw;
    this.camSnap = true;
    this.syncMesh(0);
  }

  get speed() {
    return Math.hypot(this.vx, this.vz);
  }

  hullBlocked(x, z, yaw, out = null) {
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    let n = 0;
    let ax = 0;
    let az = 0;
    for (const [sx, sf] of HULL) {
      const px = x - fz * sx + fx * sf;
      const pz = z + fx * sx + fz * sf;
      if (this.isBlocked(px, pz)) {
        n++;
        ax += px;
        az += pz;
      }
    }
    if (n && out) {
      out.x = ax / n;
      out.z = az / n;
    }
    return n > 0;
  }

  /**
   * @param input     { throttle 0..1, brake 0..1, steer -1..1 (+ = left), handbrake }
   * @param obstacles [{ x, z, yaw, hl, r }] other vehicles as capsules
   * @param grip      1 dry … ~0.45 snow
   */
  update(dt, input, obstacles, grip = 1) {
    if (!this.exists) return;
    const n = Math.max(1, Math.ceil(dt / 0.012));
    const h = dt / n;
    for (let i = 0; i < n; i++) this.step(h, input, obstacles, grip);
    this.settle(dt);
    this.syncMesh(dt);
  }

  step(h, inp, obstacles, grip) {
    const off = this.offroad ? 0.72 : 1;
    const g = grip * off * (this.airborne > 0 ? 0.05 : 1);
    let fx = Math.sin(this.yaw);
    let fz = Math.cos(this.yaw);
    let vl = this.vx * fx + this.vz * fz;
    const sp = Math.abs(vl);

    // ---- steering: quick to turn in, limited by what the tires can hold ----
    const rate = inp.steer === 0 ? 5.5 : 3.4;
    this.steer += clamp(inp.steer - this.steer, -rate * h, rate * h);
    const maxAngle = 0.62 / (1 + Math.pow(sp / 13, 1.5));
    let yawRate = (vl * Math.tan(this.steer * maxAngle)) / WHEELBASE;
    const latGrip = (inp.handbrake ? 5 : 16) * g;
    const yawLimit = ((16 * g * 0.85) / Math.max(sp, 3)) * (inp.handbrake && sp > 5 ? 1.5 : 1);
    yawRate = clamp(yawRate, -yawLimit, yawLimit);
    const prevYaw = this.yaw;
    this.yaw += yawRate * h;
    fx = Math.sin(this.yaw);
    fz = Math.cos(this.yaw);
    const rx = -fz;
    const rz = fx;
    vl = this.vx * fx + this.vz * fz;
    let vs = this.vx * rx + this.vz * rz;

    // ---- engine, brakes, resistance ----
    let drive = 0;
    let resist = 0.3 + 0.0007 * vl * vl + (this.offroad ? 0.25 * Math.abs(vl) : 0);
    this.braking = false;
    if (inp.throttle > 0) {
      if (vl < -0.6) {
        resist += 11 * g;
        this.braking = true;
      } else drive = 7.6 * Math.sqrt(g) * inp.throttle * (1 - Math.pow(Math.min(1, Math.max(0, vl) / VMAX), 1.3));
    } else resist += 0.7; // engine braking
    if (inp.brake > 0) {
      if (vl > 0.6) {
        resist += 12.5 * g * inp.brake;
        this.braking = true;
      } else if (inp.throttle === 0) drive = -4.2 * inp.brake * (1 - Math.min(1, -vl / VREV));
    }
    if (inp.handbrake) {
      resist += 6.5 * g;
      this.braking = true;
    }
    drive -= 9.81 * Math.sin(this.pitch); // slopes
    if (this.airborne > 0) {
      drive = 0;
      resist = 0.05;
    }
    vl += drive * h;
    const dec = resist * h;
    vl = Math.abs(vl) <= dec ? 0 : vl - Math.sign(vl) * dec;

    // ---- tires: sideways speed is scrubbed off as far as grip allows ----
    const scrub = clamp(vs, -latGrip * h, latGrip * h);
    vs -= scrub;
    this.slip = Math.abs(vs);
    if (this.slip > 1) vl -= Math.sign(vl) * Math.min(Math.abs(vl), this.slip * 0.5 * h);

    this.vx = fx * vl + rx * vs;
    this.vz = fz * vl + rz * vs;
    this.vl = vl;
    this.vs = vs;
    this.throttle = inp.throttle;

    // ---- other vehicles ----
    for (const o of obstacles) {
      const dx0 = o.x - this.pos.x;
      const dz0 = o.z - this.pos.z;
      const reach = o.hl + o.r + 3.4;
      if (dx0 * dx0 + dz0 * dz0 > reach * reach) continue;
      const ox = Math.sin(o.yaw);
      const oz = Math.cos(o.yaw);
      for (const dOff of DISCS) {
        const cx = this.pos.x + fx * dOff;
        const cz = this.pos.z + fz * dOff;
        const t = clamp((cx - o.x) * ox + (cz - o.z) * oz, -o.hl, o.hl);
        let nx = cx - (o.x + ox * t);
        let nz = cz - (o.z + oz * t);
        const d = Math.hypot(nx, nz);
        const pen = DISC_R + o.r - d;
        if (pen <= 0) continue;
        if (d < 1e-4) {
          nx = -fx;
          nz = -fz;
        } else {
          nx /= d;
          nz /= d;
        }
        this.pos.x += nx * pen;
        this.pos.z += nz * pen;
        const vn = this.vx * nx + this.vz * nz;
        if (vn < 0) {
          this.vx -= 1.3 * vn * nx;
          this.vz -= 1.3 * vn * nz;
          this.vx *= 0.97;
          this.vz *= 0.97;
          if (-vn > 1.2) this.onCrash(-vn, 'car');
        }
      }
    }

    // ---- buildings ----
    const nxp = this.pos.x + this.vx * h;
    const nzp = this.pos.z + this.vz * h;
    const hit = (this.hit ??= { x: 0, z: 0 });
    if (!this.hullBlocked(nxp, nzp, this.yaw, hit)) {
      this.pos.x = nxp;
      this.pos.z = nzp;
    } else {
      // wall normal: from the samples inside the footprint back to the car
      let nx = nxp - hit.x;
      let nz = nzp - hit.z;
      const l = Math.hypot(nx, nz) || 1;
      nx /= l;
      nz /= l;
      const vn = this.vx * nx + this.vz * nz;
      if (vn < 0) {
        this.vx -= 1.25 * vn * nx;
        this.vz -= 1.25 * vn * nz;
        this.vx *= 0.94;
        this.vz *= 0.94;
        if (-vn > 1.2) this.onCrash(-vn, 'wall');
      }
      const sx = this.pos.x + this.vx * h;
      const sz = this.pos.z + this.vz * h;
      if (!this.hullBlocked(sx, sz, this.yaw)) {
        this.pos.x = sx;
        this.pos.z = sz;
      } else if (!this.hullBlocked(this.pos.x, this.pos.z, prevYaw)) {
        this.yaw = prevYaw; // the turn itself swung a corner into the wall
      } else {
        // wedged: ease out along the normal
        this.pos.x += nx * 2.5 * h;
        this.pos.z += nz * 2.5 * h;
      }
    }
    this.odometer += Math.abs(vl) * h;
  }

  /** ride height, pitch and roll from the surface under the four wheels */
  settle(dt) {
    const w = this.world;
    const fx = Math.sin(this.yaw);
    const fz = Math.cos(this.yaw);
    const rx = -fz;
    const rz = fx;
    const a = WHEELBASE / 2;
    const b = TRACK / 2;
    const y = this.pos.y;
    const at = (sf, sx) => w.surfaceY(this.pos.x + fx * sf + rx * sx, this.pos.z + fz * sf + rz * sx, y);
    const fl = at(a, -b);
    const fr = at(a, b);
    const rl = at(-a, -b);
    const rr = at(-a, b);
    const ground = (fl + fr + rl + rr) / 4;
    const k = 1 - Math.exp(-dt * 12);

    if (this.pos.y > ground + 0.25) {
      // off a kerb, a bridge or a hilltop: fall
      this.airborne += dt;
      this.vy -= 9.81 * dt;
      this.pos.y += this.vy * dt;
      if (this.pos.y <= ground) {
        if (this.vy < -5) this.onCrash(-this.vy * 0.6, 'land');
        this.pos.y = ground;
        this.vy = 0;
        this.airborne = 0;
      }
    } else {
      const prev = this.pos.y;
      this.pos.y += (ground - this.pos.y) * (1 - Math.exp(-dt * 22));
      this.vy = dt > 0 ? Math.min(6, Math.max(0, (this.pos.y - prev) / dt)) : 0; // carry upward speed over crests
      this.airborne = 0;
      const pitch = Math.atan2((fl + fr - rl - rr) / 2, WHEELBASE);
      const roll = Math.atan2((fl + rl - fr - rr) / 2, TRACK);
      this.pitch += (pitch - this.pitch) * k;
      this.roll += (roll - this.roll) * k;
    }

    // body motion: lean in corners, dive under braking
    const latAcc = this.vl * (this.lastYaw !== undefined && dt > 0 ? angDiff(this.yaw, this.lastYaw) / dt : 0);
    this.lastYaw = this.yaw;
    this.lean += (clamp(latAcc * 0.004, -0.06, 0.06) - this.lean) * k;
    const lonAcc = dt > 0 && this.lastVl !== undefined ? (this.vl - this.lastVl) / dt : 0;
    this.lastVl = this.vl;
    this.squat += (clamp(lonAcc * 0.0035, -0.04, 0.035) - this.squat) * (1 - Math.exp(-dt * 7));

    this.offroad = false;
    this.offT = (this.offT ?? 0) - dt;
    if (this.offT <= 0) {
      this.offT = 0.2;
      const near = w.nearestLane(this.pos.x, this.pos.z, 14);
      this.near = near;
    }
    // "off road" only matters out on the meadows, not on squares and alleys
    this.offroad = !this.near && w.deckY(this.pos.x, this.pos.z) === null && !!this.meadow?.(this.pos.x, this.pos.z);

    if (w.isWater(this.pos.x, this.pos.z, this.pos.y)) {
      if (this.inWater === 0) this.onSplash(false);
      this.inWater += dt;
      this.vx *= Math.exp(-dt * 2.5);
      this.vz *= Math.exp(-dt * 2.5);
      if (this.inWater > 1.6) this.onSplash(true);
    } else this.inWater = 0;
  }

  syncMesh(dt) {
    tmpE.set(-(this.pitch + this.squat), this.yaw, this.roll + this.lean);
    tmpQ.setFromEuler(tmpE);
    tmpM.compose(this.pos, tmpQ, ONE);
    this.mesh.setMatrixAt(0, tmpM);
    this.mesh.instanceMatrix.needsUpdate = true;
    const st = this.mesh.geometry.attributes.iState;
    st.array[0] = (this.braking ? 1 : 0) | (this.indicator < 0 ? 2 : 0) | (this.indicator > 0 ? 4 : 0);
    st.array[1] = 1;
    st.needsUpdate = true;

    if (this.wheels) {
      this.spin += (this.vl * dt) / WHEEL_R;
      const steer = this.steer * 0.62 / (1 + Math.pow(Math.abs(this.vl) / 13, 1.5));
      for (let i = 0; i < 4; i++) {
        const [wx, wz] = WHEELS[i];
        const right = wx < 0;
        tmpWE.set(right ? -this.spin : this.spin, (i < 2 ? steer : 0) + (right ? Math.PI : 0), 0);
        tmpWQ.setFromEuler(tmpWE);
        tmpW.compose(tmpWP.set(wx, WHEEL_R, wz), tmpWQ, ONE).premultiply(tmpM);
        this.wheels.setMatrixAt(i, tmpW);
      }
      this.wheels.instanceMatrix.needsUpdate = true;
    }

    const fx = Math.sin(this.yaw);
    const fz = Math.cos(this.yaw);
    // mounted high so the pool on the road is even instead of a hot spot at the bumper
    this.lamp.position.set(this.pos.x + fx * 1.2, this.pos.y + 2.4, this.pos.z + fz * 1.2);
    this.lamp.target.position.set(this.pos.x + fx * 22, this.pos.y - 0.4 + Math.sin(this.pitch) * 20, this.pos.z + fz * 22);
    this.shake = Math.max(0, this.shake - dt * 3);
  }

  /** headlights follow the night factor (0 day … 1 night) */
  setNight(n) {
    this.lamp.intensity = n * 520;
  }

  // -------------------------------------------------------------------------
  // camera
  // -------------------------------------------------------------------------
  nextCamera() {
    this.camMode = (this.camMode + 1) % 3;
    this.camSnap = true;
  }

  /** mouse drag looks around; the view swings back once the car moves on */
  look(dx, dy) {
    this.lookYaw = clamp(this.lookYaw - dx * 0.005, -Math.PI, Math.PI);
    this.lookPitch = clamp(this.lookPitch + dy * 0.003, -0.25, 0.7);
    this.lookHold = 1.4;
  }

  updateCamera(dt, camera) {
    const sp = this.speed;
    const k = (r) => (this.camSnap ? 1 : 1 - Math.exp(-dt * r));
    this.lookHold -= dt;
    if (this.lookHold <= 0) {
      this.lookYaw += (0 - this.lookYaw) * k(3);
      this.lookPitch += (0 - this.lookPitch) * k(3);
    }
    // look where the car is going: backwards when reversing for a while
    this.revT = this.vl < -1.5 ? (this.revT ?? 0) + dt : 0;
    const want = this.yaw + (this.revT > 0.7 ? Math.PI : 0);
    this.camYaw += angDiff(want, this.camYaw) * k(this.revT > 0.7 ? 2.2 : 4.2);
    const fov = (this.camMode === 2 ? 68 : 55) + Math.min(16, sp * 0.4);
    this.fov += (fov - this.fov) * k(3);
    if (Math.abs(camera.fov - this.fov) > 0.05) {
      camera.fov = this.fov;
      camera.updateProjectionMatrix();
    }
    const yaw = this.camYaw + this.lookYaw;
    const dx = Math.sin(yaw);
    const dz = Math.cos(yaw);
    const p = this.pos;
    const jx = (Math.random() - 0.5) * this.shake * 0.25;
    const jy = (Math.random() - 0.5) * this.shake * 0.25;

    if (this.camMode === 2) {
      // over the bonnet (the models have no interior to sit in)
      const fx = Math.sin(this.yaw);
      const fz = Math.cos(this.yaw);
      const up = 1.32 + Math.sin(this.pitch) * 1.3;
      camera.position.set(p.x + fx * 1.3 + jx, p.y + up + jy, p.z + fz * 1.3);
      const pitch = this.pitch - this.lookPitch * 0.8;
      camera.lookAt(camera.position.x + dx * 10, camera.position.y + Math.sin(pitch) * 10, camera.position.z + dz * 10);
      this.camSnap = false;
      return;
    }

    const far = this.camMode === 1;
    let dist = (far ? 13 : 7.2) + sp * (far ? 0.1 : 0.05);
    let height = (far ? 5.2 : 2.5) + sp * 0.012 + this.lookPitch * dist;
    // keep the camera out of buildings: pull it in as far as the view is free
    let free = dist;
    for (let s = 2.5; s <= dist; s += 1) {
      if (this.isBlocked(p.x - dx * s, p.z - dz * s)) {
        free = Math.max(2.2, s - 1.2);
        break;
      }
    }
    if (free < dist) height += (dist - free) * 0.35;
    this.camDist = free < this.camDist ? free : this.camDist + (free - this.camDist) * k(2.5);
    dist = this.camDist;
    const tx = p.x - dx * dist;
    const tz = p.z - dz * dist;
    const ty = Math.max(p.y + height, this.world.surfaceY(tx, tz, p.y + 3) + 0.9);
    const c = this.camPos;
    if (this.camSnap) c.set(tx, ty, tz);
    else {
      // the position is fixed to the car horizontally (no lag wobble), height eases
      c.x = tx;
      c.z = tz;
      c.y += (ty - c.y) * k(6);
    }
    camera.position.set(c.x + jx, c.y + jy, c.z);
    camera.lookAt(p.x + dx * 3.5, p.y + 1.25, p.z + dz * 3.5);
    this.camSnap = false;
  }
}
