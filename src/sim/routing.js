// Next-hop routing tables: for every destination (set of target dirlinks) a
// backward Dijkstra over the movement graph yields, per dirlink, the local
// index of the movement to take at its end. Two variants per destination with
// perturbed costs keep everybody from piling onto the same street.

class MinHeap {
  constructor() {
    this.k = [];
    this.v = [];
  }
  push(key, val) {
    const k = this.k;
    const v = this.v;
    let i = k.length;
    k.push(key);
    v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p];
      v[i] = v[p];
      i = p;
    }
    k[i] = key;
    v[i] = val;
  }
  pop() {
    const k = this.k;
    const v = this.v;
    const topV = v[0];
    const lastK = k.pop();
    const lastV = v.pop();
    if (k.length) {
      let i = 0;
      const n = k.length;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= lastK) break;
        k[i] = k[c];
        v[i] = v[c];
        i = c;
      }
      k[i] = lastK;
      v[i] = lastV;
    }
    return topV;
  }
  get size() {
    return this.k.length;
  }
}

const TURN_PENALTY = { S: 1, R: 4, L: 8, U: 30 };
const RANK_FACTOR = [0.85, 0.9, 1.0, 1.25, 1.6, 2.6, 4];

/** closed (optional): Uint8Array per dirlink — no route passes through a
 *  closed dirlink, but vehicles still on one get a way out of it */
export function buildRouting(net, destinations, rand, closed = null) {
  const D = net.dirlinks.length;
  const into = Array.from({ length: D }, () => []); // movements entering each dirlink
  net.movements.forEach((m, mi) => into[m.out].push(mi));
  const localIdx = new Int32Array(net.movements.length);
  for (const d of net.dirlinks) d.movements.forEach((mi, k) => (localIdx[mi] = k));

  const baseTrav = new Float32Array(D);
  net.dirlinks.forEach((d, i) => {
    const len = Math.max(1, d.pl.len);
    baseTrav[i] = (len / Math.max(2, d.speed)) * (RANK_FACTOR[d.rank] ?? 2);
  });
  const pen = new Float32Array(net.movements.length);
  net.movements.forEach((m, mi) => {
    const din = net.dirlinks[m.in];
    // service roads / parking aisles are destinations, not short cuts (no
    // turning around in a parking lot to continue on the main road)
    const service = net.dirlinks[m.out].rank >= 5 ? 90 : 0;
    pen[mi] = TURN_PENALTY[m.turn] + (din.ctrl >= 0 ? 7 : 0) + service;
  });

  const VARIANTS = 2;
  const tables = []; // [variant][dest] → Int8Array(D): local movement idx, -1 none, -2 arrived
  const dist = new Float32Array(D);
  const isTarget = new Uint8Array(D);
  for (let v = 0; v < VARIANTS; v++) {
    const trav = new Float32Array(D);
    for (let i = 0; i < D; i++) trav[i] = baseTrav[i] * (v === 0 ? 1 : 0.75 + rand() * 0.6);
    const perDest = [];
    for (const dest of destinations) {
      const next = new Int8Array(D).fill(-1);
      dist.fill(Infinity);
      isTarget.fill(0);
      const heap = new MinHeap();
      for (const t of dest.dls) {
        if (closed && closed[t]) continue;
        dist[t] = 0;
        isTarget[t] = 1;
        next[t] = -2;
        heap.push(0, t);
      }
      while (heap.size) {
        const d = heap.pop();
        if (closed && closed[d]) continue; // reachable from here, but not through
        const base = dist[d] + (isTarget[d] ? trav[d] * 0.5 : trav[d]);
        for (const mi of into[d]) {
          const m = net.movements[mi];
          const cand = base + pen[mi];
          if (cand < dist[m.in]) {
            dist[m.in] = cand;
            next[m.in] = localIdx[mi];
            heap.push(cand, m.in);
          }
        }
      }
      // heap may pop stale entries; that's fine (lazy deletion)
      perDest.push(next);
    }
    tables.push(perDest);
  }
  return tables;
}
