// ---------------------------------------------------------------------------
// Adaptive resolution: watches the frame-time EMA and scales the render
// resolution between 55% and 100% so the city stays smooth on weaker GPUs.
// ---------------------------------------------------------------------------

export class AdaptiveResolution {
  constructor(renderer, composer, basePixelRatio, onChange = () => {}) {
    this.renderer = renderer;
    this.composer = composer;
    this.base = basePixelRatio;
    this.scale = 1;
    this.ema = 16;
    this.cooldown = 0;
    this.enabled = true;
    this.onChange = onChange;
  }

  update(dt) {
    if (!this.enabled) return;
    // ignore hitches (tab switches, shader compiles)
    const ms = Math.min(dt * 1000, 100);
    this.ema += (ms - this.ema) * 0.05;
    this.cooldown -= dt;
    if (this.cooldown > 0) return;

    let next = this.scale;
    if (this.ema > 26 && this.scale > 0.55) next = Math.max(0.55, this.scale - 0.1);
    else if (this.ema < 13.5 && this.scale < 1) next = Math.min(1, this.scale + 0.1);
    if (next === this.scale) return;

    this.scale = next;
    this.cooldown = 2.5; // let the EMA settle before judging again
    this.apply();
  }

  apply() {
    const pr = this.base * (this.enabled ? this.scale : 1);
    this.renderer.setPixelRatio(pr);
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setSize(w, h);
    this.composer.setPixelRatio(pr);
    this.composer.setSize(w, h);
    this.onChange(this.scale);
  }

  setEnabled(on) {
    this.enabled = on;
    this.scale = 1;
    this.ema = 16;
    this.apply();
  }
}
