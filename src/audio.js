// ---------------------------------------------------------------------------
// Ambient soundscape, fully synthesized with WebAudio — no audio assets.
// Layers: wind (altitude-driven), city hum, day birdsong, night crickets,
// rain noise and thunder. Everything hangs off one master gain; opt-in.
// ---------------------------------------------------------------------------

function noiseBuffer(ctx, seconds = 2, pink = false) {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < len; i++) {
    const w = Math.random() * 2 - 1;
    if (pink) {
      // Paul Kellet's economy pink filter
      b0 = 0.99765 * b0 + w * 0.099046;
      b1 = 0.963 * b1 + w * 0.2965164;
      b2 = 0.57 * b2 + w * 1.0526913;
      d[i] = (b0 + b1 + b2 + w * 0.1848) * 0.18;
    } else {
      d[i] = w;
    }
  }
  return buf;
}

function noiseLayer(ctx, dest, { pink = true, type = 'lowpass', freq = 400, q = 0.7 }) {
  const src = ctx.createBufferSource();
  src.buffer = noiseBuffer(ctx, 3, pink);
  src.loop = true;
  const filter = ctx.createBiquadFilter();
  filter.type = type;
  filter.frequency.value = freq;
  filter.Q.value = q;
  const gain = ctx.createGain();
  gain.gain.value = 0;
  src.connect(filter).connect(gain).connect(dest);
  src.start();
  return { gain, filter };
}

export class Ambience {
  constructor() {
    this.ctx = null;
    this.enabled = false;
    this.nextChirp = 2;
    this.nextCricket = 0.5;
  }

  _init() {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = 0;
    this.master.connect(ctx.destination);

    this.wind = noiseLayer(ctx, this.master, { freq: 320, q: 0.4 });
    this.hum = noiseLayer(ctx, this.master, { freq: 130, q: 0.8 }); // distant city
    this.rain = noiseLayer(ctx, this.master, { pink: false, type: 'highpass', freq: 900, q: 0.3 });
    this.rainBody = noiseLayer(ctx, this.master, { pink: false, type: 'bandpass', freq: 2600, q: 0.4 });
  }

  setEnabled(on) {
    this.enabled = on;
    if (on && !this.ctx) this._init();
    if (!this.ctx) return;
    if (on && this.ctx.state === 'suspended') this.ctx.resume();
    const t = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(t);
    this.master.gain.setTargetAtTime(on ? 0.55 : 0, t, 0.8);
  }

  /** Short frequency-glide blip — reads as a distant bird. */
  _chirp(when, base) {
    const ctx = this.ctx;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'sine';
    const f0 = base * (0.9 + Math.random() * 0.3);
    o.frequency.setValueAtTime(f0, when);
    const hops = 2 + Math.floor(Math.random() * 3);
    for (let i = 0; i < hops; i++) {
      const t = when + i * 0.09;
      o.frequency.linearRampToValueAtTime(f0 * (1 + Math.random() * 0.4), t + 0.05);
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.028 + Math.random() * 0.02, t + 0.02);
      g.gain.linearRampToValueAtTime(0, t + 0.07);
    }
    o.connect(g).connect(this.master);
    o.start(when);
    o.stop(when + hops * 0.09 + 0.2);
  }

  /** Regular high pulses — crickets after dark. */
  _cricket(when) {
    const ctx = this.ctx;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'triangle';
    o.frequency.value = 4100 + Math.random() * 500;
    const pulses = 5 + Math.floor(Math.random() * 6);
    for (let i = 0; i < pulses; i++) {
      const t = when + i * 0.055;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.008, t + 0.01);
      g.gain.linearRampToValueAtTime(0, t + 0.045);
    }
    o.connect(g).connect(this.master);
    o.start(when);
    o.stop(when + pulses * 0.055 + 0.1);
  }

  /** Rolling rumble after a lightning flash. */
  thunder() {
    if (!this.ctx || !this.enabled) return;
    const ctx = this.ctx;
    const delay = 0.8 + Math.random() * 2.2; // strike distance
    const when = ctx.currentTime + delay;
    const src = ctx.createBufferSource();
    src.buffer = noiseBuffer(ctx, 4, true);
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(120, when);
    filter.frequency.exponentialRampToValueAtTime(45, when + 3.5);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, when);
    g.gain.linearRampToValueAtTime(0.5, when + 0.15);
    g.gain.exponentialRampToValueAtTime(0.001, when + 3.8);
    src.connect(filter).connect(g).connect(this.master);
    src.start(when);
    src.stop(when + 4);
  }

  /**
   * dayness 1 = day … 0 = night; rain/snow 0…1; camY = camera height (m).
   */
  update(dt, { dayness, rain, camY }) {
    if (!this.ctx || !this.enabled) return;
    const t = this.ctx.currentTime;
    const alt = Math.min(1, Math.max(0, (camY - 60) / 900));

    // wind swells with altitude; city hum fades with it
    this.wind.gain.gain.setTargetAtTime(0.12 + alt * 0.5, t, 0.6);
    this.wind.filter.frequency.setTargetAtTime(260 + alt * 480, t, 0.6);
    this.hum.gain.gain.setTargetAtTime(0.1 * (1 - alt) * (0.4 + 0.6 * dayness), t, 0.9);

    this.rain.gain.gain.setTargetAtTime(rain * 0.16, t, 0.7);
    this.rainBody.gain.gain.setTargetAtTime(rain * 0.05, t, 0.7);

    // sparse birdsong by day (silent in rain), crickets by night
    this.nextChirp -= dt;
    if (this.nextChirp <= 0) {
      if (dayness > 0.55 && rain < 0.3 && alt < 0.4) this._chirp(t + 0.05, 2300 + Math.random() * 1500);
      this.nextChirp = 1.5 + Math.random() * 5;
    }
    this.nextCricket -= dt;
    if (this.nextCricket <= 0) {
      if (dayness < 0.25 && rain < 0.3 && alt < 0.35) this._cricket(t + 0.05);
      this.nextCricket = 0.8 + Math.random() * 2.5;
    }
  }
}
