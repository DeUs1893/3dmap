// Polyline helpers shared by the network builders (main thread) and the
// simulation core (worker). Pure math — no THREE, no DOM.

/**
 * Builds a sampled polyline: x/z/y arrays, cumulative length and per-vertex
 * right-hand normals (miter-averaged, so lane offsets stay parallel in bends).
 * Coordinates: x = east, z = south; "right" of heading (dx, dz) is (-dz, dx).
 */
export function makePolyline(xs, zs, ys) {
  const n = xs.length;
  const x = Float32Array.from(xs);
  const z = Float32Array.from(zs);
  const y = Float32Array.from(ys);
  const cum = new Float32Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(x[i] - x[i - 1], z[i] - z[i - 1]);
  const nx = new Float32Array(n);
  const nz = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 1);
    const b = Math.min(n - 1, i + 1);
    // average of adjacent segment directions
    let dx0 = x[i] - x[a];
    let dz0 = z[i] - z[a];
    let dx1 = x[b] - x[i];
    let dz1 = z[b] - z[i];
    const l0 = Math.hypot(dx0, dz0);
    const l1 = Math.hypot(dx1, dz1);
    if (l0 > 1e-6) { dx0 /= l0; dz0 /= l0; } else { dx0 = 0; dz0 = 0; }
    if (l1 > 1e-6) { dx1 /= l1; dz1 /= l1; } else { dx1 = 0; dz1 = 0; }
    let dx = dx0 + dx1;
    let dz = dz0 + dz1;
    let l = Math.hypot(dx, dz);
    if (l < 1e-6) {
      dx = dx1 || dx0 || 1;
      dz = dz1 || dz0;
      l = Math.hypot(dx, dz) || 1;
    }
    dx /= l;
    dz /= l;
    // miter: scale so offset lines stay parallel (clamped in sharp bends)
    let miter = 1;
    if (l0 > 1e-6 && l1 > 1e-6) {
      const cos = dx * dx1 + dz * dz1;
      miter = 1 / Math.max(0.6, cos);
    }
    nx[i] = -dz * miter;
    nz[i] = dx * miter;
  }
  return { x, z, y, cum, nx, nz, len: cum[n - 1] };
}

/** reversed copy (travel direction b → a) */
export function reversePolyline(pl) {
  const n = pl.x.length;
  const xs = new Array(n);
  const zs = new Array(n);
  const ys = new Array(n);
  for (let i = 0; i < n; i++) {
    xs[i] = pl.x[n - 1 - i];
    zs[i] = pl.z[n - 1 - i];
    ys[i] = pl.y[n - 1 - i];
  }
  return makePolyline(xs, zs, ys);
}

/** index of the segment containing s (hint speeds up monotone walks) */
export function segIndex(pl, s, hint = 0) {
  const cum = pl.cum;
  const last = cum.length - 2;
  if (last < 0) return 0;
  let i = Math.min(Math.max(hint, 0), last);
  if (cum[i] <= s) {
    while (i < last && cum[i + 1] < s) i++;
  } else {
    // binary search backwards jump
    let lo = 0;
    let hi = i;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cum[mid] <= s) lo = mid;
      else hi = mid - 1;
    }
    i = lo;
  }
  return i;
}

/**
 * Pose at arc length s with lateral offset (m, to the right).
 * Writes into out = { x, y, z, hx, hz, seg } and returns it.
 */
export function samplePose(pl, s, offset, out, hint = 0) {
  const i = segIndex(pl, s, hint);
  const j = Math.min(i + 1, pl.x.length - 1);
  const segLen = pl.cum[j] - pl.cum[i];
  const t = segLen > 1e-6 ? Math.min(1, Math.max(0, (s - pl.cum[i]) / segLen)) : 0;
  const nx = pl.nx[i] + (pl.nx[j] - pl.nx[i]) * t;
  const nz = pl.nz[i] + (pl.nz[j] - pl.nz[i]) * t;
  out.x = pl.x[i] + (pl.x[j] - pl.x[i]) * t + nx * offset;
  out.z = pl.z[i] + (pl.z[j] - pl.z[i]) * t + nz * offset;
  out.y = pl.y[i] + (pl.y[j] - pl.y[i]) * t;
  let hx = pl.x[j] - pl.x[i];
  let hz = pl.z[j] - pl.z[i];
  const hl = Math.hypot(hx, hz) || 1;
  out.hx = hx / hl;
  out.hz = hz / hl;
  out.slope = segLen > 1e-6 ? (pl.y[j] - pl.y[i]) / segLen : 0;
  out.seg = i;
  return out;
}

/** heading (unit vector) averaged over the last/first `span` meters */
export function endHeading(pl, atEnd, span = 8) {
  const n = pl.x.length;
  if (atEnd) {
    const sFrom = Math.max(0, pl.len - span);
    const i = segIndex(pl, sFrom);
    const dx = pl.x[n - 1] - pl.x[i];
    const dz = pl.z[n - 1] - pl.z[i];
    const l = Math.hypot(dx, dz) || 1;
    return { x: dx / l, z: dz / l };
  }
  const i = Math.min(n - 1, segIndex(pl, Math.min(pl.len, span)) + 1);
  const dx = pl.x[i] - pl.x[0];
  const dz = pl.z[i] - pl.z[0];
  const l = Math.hypot(dx, dz) || 1;
  return { x: dx / l, z: dz / l };
}

/** first intersection of two polylines → { s1, s2 } or null */
export function polylineIntersection(a, b) {
  for (let i = 0; i < a.x.length - 1; i++) {
    const ax0 = a.x[i], az0 = a.z[i], ax1 = a.x[i + 1], az1 = a.z[i + 1];
    const minAx = Math.min(ax0, ax1), maxAx = Math.max(ax0, ax1);
    const minAz = Math.min(az0, az1), maxAz = Math.max(az0, az1);
    for (let j = 0; j < b.x.length - 1; j++) {
      const bx0 = b.x[j], bz0 = b.z[j], bx1 = b.x[j + 1], bz1 = b.z[j + 1];
      if (Math.max(bx0, bx1) < minAx || Math.min(bx0, bx1) > maxAx) continue;
      if (Math.max(bz0, bz1) < minAz || Math.min(bz0, bz1) > maxAz) continue;
      const rx = ax1 - ax0, rz = az1 - az0;
      const sx = bx1 - bx0, sz = bz1 - bz0;
      const den = rx * sz - rz * sx;
      if (Math.abs(den) < 1e-9) continue;
      const qx = bx0 - ax0, qz = bz0 - az0;
      const t = (qx * sz - qz * sx) / den;
      const u = (qx * rz - qz * rx) / den;
      if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
        return {
          s1: a.cum[i] + t * (a.cum[i + 1] - a.cum[i]),
          s2: b.cum[j] + u * (b.cum[j + 1] - b.cum[j]),
        };
      }
    }
  }
  return null;
}

/** minimum distance between two polylines' vertices (cheap proximity test) */
export function polylineMinDist(a, b, stride = 1) {
  let best = Infinity;
  for (let i = 0; i < a.x.length; i += stride) {
    for (let j = 0; j < b.x.length; j += stride) {
      const d = (a.x[i] - b.x[j]) ** 2 + (a.z[i] - b.z[j]) ** 2;
      if (d < best) best = d;
    }
  }
  return Math.sqrt(best);
}

/** cubic Bezier sampled to a polyline every ~step meters */
export function bezierPolyline(p0, p1, p2, p3, y0, y3, step = 1) {
  const approx = Math.hypot(p3.x - p0.x, p3.z - p0.z) + 0.5 * (Math.hypot(p1.x - p0.x, p1.z - p0.z) + Math.hypot(p3.x - p2.x, p3.z - p2.z));
  const n = Math.max(3, Math.ceil(approx / step));
  const xs = [];
  const zs = [];
  const ys = [];
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    const u = 1 - t;
    const b0 = u * u * u;
    const b1 = 3 * u * u * t;
    const b2 = 3 * u * t * t;
    const b3 = t * t * t;
    xs.push(b0 * p0.x + b1 * p1.x + b2 * p2.x + b3 * p3.x);
    zs.push(b0 * p0.z + b1 * p1.z + b2 * p2.z + b3 * p3.z);
    ys.push(y0 + (y3 - y0) * t);
  }
  return makePolyline(xs, zs, ys);
}

/** mulberry32 — small, fast, seedable PRNG */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
