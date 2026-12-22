// Clear-sky color from the physics of the air: sunlight scattered once by
// molecules (Rayleigh) and haze particles (Mie), filtered by ozone, plus an
// approximate share of multiply scattered light. Evaluated on the CPU into a
// small table that the sky dome samples.
const EARTH = 6360e3;
const TOP = 6460e3;
const BETA_R = [6.2e-6, 12.7e-6, 31.5e-6]; // per meter at sea level, r/g/b
const H_R = 8000;
const BETA_M = 5e-6;
const H_M = 1200;
const OZONE = [0.65e-6, 1.6e-6, 0.085e-6];
const G = 0.76;
const SUN = 6.5; // sets the overall brightness of the table

export const LUT_W = 32; // azimuth from the sun, 0 … 180°
export const LUT_H = 32; // elevation 0 … 90°, denser at the horizon

const VIEW_STEPS = 22;
const SUN_STEPS = 6;

function rayTop(r, mu) {
  return -r * mu + Math.sqrt(Math.max(0, r * r * (mu * mu - 1) + TOP * TOP));
}
const ozoneAt = (h) => Math.max(0, 1 - Math.abs(h - 25000) / 15000);

// optical depth towards the sun, or null inside the earth's shadow
function sunDepth(r, mu, haze, out) {
  if (mu < 0 && r * r * (1 - mu * mu) < EARTH * EARTH) return null;
  const len = rayTop(r, mu);
  let dR = 0;
  let dM = 0;
  let dO = 0;
  let prev = 0;
  for (let i = 0; i < SUN_STEPS; i++) {
    const next = len * ((i + 1) / SUN_STEPS) ** 2;
    const s = (prev + next) / 2;
    const h = Math.sqrt(r * r + s * s + 2 * r * s * mu) - EARTH;
    const ds = next - prev;
    dR += Math.exp(-h / H_R) * ds;
    dM += Math.exp(-h / H_M) * ds;
    dO += ozoneAt(h) * ds;
    prev = next;
  }
  for (let c = 0; c < 3; c++) out[c] = BETA_R[c] * dR + BETA_M * haze * 1.1 * dM + OZONE[c] * dO;
  return out;
}

const tmp = [0, 0, 0];

/** share of the sunlight that reaches the ground, per channel */
export function sunTransmittance(elevationDeg, haze = 1) {
  const mu = Math.sin((Math.max(elevationDeg, -0.3) * Math.PI) / 180);
  const d = sunDepth(EARTH + 200, Math.max(mu, 0), haze, tmp);
  return d.map((v) => Math.exp(-v));
}

/** radiance of the clear sky; angles in radians, writes r/g/b into out */
export function skyRadiance(elev, azFromSun, sunElev, haze, out) {
  const r0 = EARTH + 200;
  const vy = Math.sin(elev);
  const sy = Math.sin(sunElev);
  const cosT = vy * sy + Math.cos(elev) * Math.cos(sunElev) * Math.cos(azFromSun);
  const phR = (3 / (16 * Math.PI)) * (1 + cosT * cosT);
  const phM =
    ((3 / (8 * Math.PI)) * ((1 - G * G) * (1 + cosT * cosT))) /
    ((2 + G * G) * Math.pow(1 + G * G - 2 * G * cosT, 1.5));
  const len = rayTop(r0, vy);
  let vR = 0;
  let vM = 0;
  let vO = 0;
  let prev = 0;
  out[0] = out[1] = out[2] = 0;
  for (let i = 0; i < VIEW_STEPS; i++) {
    const next = len * ((i + 1) / VIEW_STEPS) ** 2;
    const s = (prev + next) / 2;
    const ds = next - prev;
    prev = next;
    const r = Math.sqrt(r0 * r0 + s * s + 2 * r0 * s * vy);
    const h = r - EARTH;
    const rhoR = Math.exp(-h / H_R) * ds;
    const rhoM = Math.exp(-h / H_M) * ds;
    const rhoO = ozoneAt(h) * ds;
    // cosine of the sun angle against the local vertical
    const mu = (r0 * sy + s * cosT) / r;
    const lit = sunDepth(r, mu, haze, tmp);
    for (let c = 0; c < 3; c++) {
      const view = BETA_R[c] * (vR + rhoR / 2) + BETA_M * haze * 1.1 * (vM + rhoM / 2) + OZONE[c] * (vO + rhoO / 2);
      const scR = BETA_R[c] * rhoR;
      const scM = BETA_M * haze * rhoM;
      const direct = lit ? Math.exp(-lit[c]) * (scR * phR + scM * phM) : 0;
      // light that has bounced more than once: nearly uniform in direction
      // and gone soon after sunset
      const bounced = lit ? 0.055 * Math.exp(-lit[c] * 0.35) * (scR + scM) * Math.max(0, Math.min(1, mu * 4 + 0.35)) : 0;
      out[c] += SUN * Math.exp(-view) * (direct + bounced);
    }
    vR += rhoR;
    vM += rhoM;
    vO += rhoO;
  }
  return out;
}

/**
 * Fills the table for one sun position.
 * @returns {{ zenith: number[], horizon: number[], sunward: number[], mean: number }}
 *          sky colors for haze, ambient light and water, and the mean luminance
 */
export function fillSkyTable(table, sunElevDeg, haze = 1) {
  const sunElev = (sunElevDeg * Math.PI) / 180;
  const c = [0, 0, 0];
  let sum = 0;
  let weight = 0;
  for (let y = 0; y < LUT_H; y++) {
    const elev = Math.max(0.002, (y / (LUT_H - 1)) ** 2 * (Math.PI / 2));
    for (let x = 0; x < LUT_W; x++) {
      skyRadiance(elev, (x / (LUT_W - 1)) * Math.PI, sunElev, haze, c);
      const i = (y * LUT_W + x) * 4;
      table[i] = c[0];
      table[i + 1] = c[1];
      table[i + 2] = c[2];
      table[i + 3] = 1;
      const w = Math.cos(elev) * (y + 0.5);
      sum += (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) * w;
      weight += w;
    }
  }
  const rowAverage = (y, x0, x1) => {
    const o = [0, 0, 0];
    for (let x = x0; x <= x1; x++) for (let k = 0; k < 3; k++) o[k] += table[(y * LUT_W + x) * 4 + k] / (x1 - x0 + 1);
    return o;
  };
  const row = 5; // a little above the horizon, where distant hills meet the sky
  return {
    zenith: rowAverage(LUT_H - 1, 0, LUT_W - 1),
    horizon: rowAverage(row, Math.round(LUT_W * 0.45), LUT_W - 1),
    sunward: rowAverage(row, 0, 2),
    mean: sum / weight,
  };
}
