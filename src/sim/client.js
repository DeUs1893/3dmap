// Main-thread handle on the simulation worker. The render loop calls tick()
// every frame; at most one advance request is in flight, so a slow worker
// degrades into bigger steps instead of a growing backlog.
export class SimClient {
  constructor(net, opts) {
    this.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    this.timeScale = 1;
    this.paused = false;
    this.acc = 0;
    this.pending = true;
    this.frame = null;
    this.fresh = false;
    this.minutes = opts.minutes;
    this.req = 0;
    this.waiters = new Map();
    this.onError = (m) => console.error('[sim]', m);
    this.ready = new Promise((resolve) => {
      this.worker.onmessage = (e) => {
        const msg = e.data;
        if (msg.type === 'frame') {
          this.frame = msg;
          this.fresh = true;
          this.pending = false;
          this.minutes = msg.minutes;
        } else if (msg.type === 'ready') {
          console.info(`[sim] bereit in ${msg.ms.toFixed(0)} ms (${msg.signals} Ampelsteuerungen)`);
          resolve(msg);
        } else if (msg.type === 'inspect') {
          this.waiters.get(msg.req)?.(msg.info);
          this.waiters.delete(msg.req);
        } else if (msg.type === 'error') {
          this.onError(`${msg.message}\n${msg.stack}`);
          this.pending = false;
        }
      };
    });
    this.worker.onerror = (e) => this.onError(e.message);
    this.worker.postMessage({ type: 'init', net, opts });
  }

  tick(realDt) {
    if (!this.paused) this.acc += realDt * this.timeScale;
    if (!this.pending && this.acc > 0) {
      this.worker.postMessage({ type: 'advance', dt: this.acc });
      this.acc = 0;
      this.pending = true;
    }
  }

  /** latest frame if it hasn't been consumed yet */
  takeFrame() {
    if (!this.fresh) return null;
    this.fresh = false;
    return this.frame;
  }

  setClock(minutes) {
    this.minutes = minutes;
    this.acc = 0;
    this.worker.postMessage({ type: 'setClock', minutes });
  }

  /** change a signal controller (max green of a phase, fixed-time mode) */
  setSignal(si, patch) {
    this.worker.postMessage({ type: 'signal', si, patch });
  }

  /** close / reopen a street link (both directions) */
  setClosure(link, on) {
    this.worker.postMessage({ type: 'closure', link, on });
  }

  /** stream the per-dirlink congestion levels with every frame */
  setCongestion(on) {
    this.worker.postMessage({ type: 'config', congestion: on });
  }

  setPeak(peakVehicles, peakPeds) {
    this.worker.postMessage({ type: 'config', peakVehicles, peakPeds });
  }

  /** the player's car (drive mode) as an obstacle for the traffic: { x, z, yaw, v, len, width } | null */
  setPlayer(p) {
    this.worker.postMessage({ type: 'player', p });
  }

  inspect(kind, id) {
    const req = ++this.req;
    return new Promise((resolve) => {
      this.waiters.set(req, resolve);
      this.worker.postMessage({ type: 'inspect', kind, id, req });
    });
  }
}
