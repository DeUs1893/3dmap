// Synthesized car sounds (WebAudio, no assets): engine with gears, tire
// squeal, horn, impacts. Starts on the first drive — a key press or click.

const GEARS = [0, 9, 17, 26, 36, 51]; // m/s where each gear ends

/** gear for a forward speed (m/s) */
export function gearFor(v) {
  let gear = 1;
  while (gear < GEARS.length - 1 && v > GEARS[gear]) gear++;
  return gear;
}

function noise(ctx, seconds) {
  const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * seconds), ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return buf;
}

export class CarAudio {
  constructor() {
    this.ctx = null;
    this.muted = false;
    this.rpm = 0.2;
    this.gear = 1;
  }

  start() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume();
      return;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = (this.ctx = new Ctx());
    this.master = ctx.createGain();
    this.master.gain.value = 0;
    this.master.connect(ctx.destination);

    // engine: two detuned saws and a sub square through a low-pass that opens with revs
    this.engFilter = ctx.createBiquadFilter();
    this.engFilter.type = 'lowpass';
    this.engFilter.Q.value = 1.2;
    this.engGain = ctx.createGain();
    this.engGain.gain.value = 0;
    this.engFilter.connect(this.engGain).connect(this.master);
    this.oscs = [
      ['sawtooth', 1, 0.5],
      ['sawtooth', 1.506, 0.22],
      ['square', 0.5, 0.42],
    ].map(([type, mul, gain]) => {
      const o = ctx.createOscillator();
      o.type = type;
      const g = ctx.createGain();
      g.gain.value = gain;
      o.connect(g).connect(this.engFilter);
      o.start();
      return { o, mul };
    });

    // tires
    const src = ctx.createBufferSource();
    src.buffer = noise(ctx, 2);
    src.loop = true;
    this.tireFilter = ctx.createBiquadFilter();
    this.tireFilter.type = 'bandpass';
    this.tireFilter.frequency.value = 1500;
    this.tireFilter.Q.value = 5;
    this.tireGain = ctx.createGain();
    this.tireGain.gain.value = 0;
    src.connect(this.tireFilter).connect(this.tireGain).connect(this.master);
    // rolling / wind
    this.rollFilter = ctx.createBiquadFilter();
    this.rollFilter.type = 'lowpass';
    this.rollFilter.frequency.value = 500;
    this.rollGain = ctx.createGain();
    this.rollGain.gain.value = 0;
    src.connect(this.rollFilter).connect(this.rollGain).connect(this.master);
    src.start();

    // horn: two-tone
    this.hornGain = ctx.createGain();
    this.hornGain.gain.value = 0;
    this.hornGain.connect(this.master);
    for (const f of [415, 520]) {
      const o = ctx.createOscillator();
      o.type = 'square';
      o.frequency.value = f;
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 2200;
      o.connect(lp).connect(this.hornGain);
      o.start();
    }
  }

  setMuted(m) {
    this.muted = m;
  }

  /** active: someone sits in the car */
  update(dt, { active, speed, vl, throttle, slip, airborne }) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.master.gain.setTargetAtTime(active && !this.muted ? 0.5 : 0, t, 0.15);
    if (!active) return;
    const v = Math.abs(vl);
    let gear = 1;
    while (gear < GEARS.length - 1 && v > GEARS[gear]) gear++;
    // hold a gear a little beyond its range before shifting down again
    if (gear < this.gear && v > GEARS[this.gear - 1] * 0.86) gear = this.gear;
    this.gear = gear;
    const lo = GEARS[gear - 1] * 0.7;
    const hi = GEARS[gear];
    let rpm = 0.18 + 0.82 * Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
    if (airborne || (v < 2 && throttle > 0)) rpm = Math.max(rpm, 0.2 + throttle * 0.55);
    this.rpm += (rpm - this.rpm) * (1 - Math.exp(-dt * 7));
    const f = 34 + this.rpm * 118;
    for (const { o, mul } of this.oscs) o.frequency.setTargetAtTime(f * mul, t, 0.03);
    this.engFilter.frequency.setTargetAtTime(240 + this.rpm * 900 + throttle * 1100, t, 0.05);
    this.engGain.gain.setTargetAtTime(0.1 + throttle * 0.13 + this.rpm * 0.05, t, 0.06);

    const squeal = Math.min(1, Math.max(0, (slip - 2.2) / 5)) * Math.min(1, speed / 6);
    this.tireGain.gain.setTargetAtTime(squeal * 0.22, t, 0.05);
    this.tireFilter.frequency.setTargetAtTime(1250 + squeal * 500, t, 0.1);
    this.rollGain.gain.setTargetAtTime(Math.min(0.2, speed * 0.005), t, 0.2);
    this.rollFilter.frequency.setTargetAtTime(300 + speed * 22, t, 0.2);
  }

  horn(on) {
    if (!this.ctx) return;
    this.hornGain.gain.setTargetAtTime(on ? 0.16 : 0, this.ctx.currentTime, 0.015);
  }

  /** dull thud + crunch, louder with the impact speed (m/s) */
  crash(impact) {
    if (!this.ctx || this.muted) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const a = Math.min(1, impact / 14);
    const src = ctx.createBufferSource();
    src.buffer = noise(ctx, 0.5);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(900 + a * 2600, t);
    lp.frequency.exponentialRampToValueAtTime(140, t + 0.35);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.25 + a * 0.75, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.4);
    src.connect(lp).connect(g).connect(this.master);
    src.start(t);
    src.stop(t + 0.5);
    const o = ctx.createOscillator();
    o.frequency.setValueAtTime(110, t);
    o.frequency.exponentialRampToValueAtTime(38, t + 0.25);
    const og = ctx.createGain();
    og.gain.setValueAtTime(0.3 + a * 0.6, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
    o.connect(og).connect(this.master);
    o.start(t);
    o.stop(t + 0.32);
  }

  splash() {
    if (!this.ctx || this.muted) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = noise(ctx, 1.2);
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(2400, t);
    bp.frequency.exponentialRampToValueAtTime(500, t + 1);
    bp.Q.value = 0.6;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.9, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 1.1);
    src.connect(bp).connect(g).connect(this.master);
    src.start(t);
    src.stop(t + 1.2);
  }

  /** two rising notes: job done */
  chime() {
    if (!this.ctx || this.muted) return;
    const ctx = this.ctx;
    [660, 990].forEach((f, i) => {
      const t = ctx.currentTime + i * 0.13;
      const o = ctx.createOscillator();
      o.type = 'triangle';
      o.frequency.value = f;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.3, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.5);
      o.connect(g).connect(this.master);
      o.start(t);
      o.stop(t + 0.55);
    });
  }
}
