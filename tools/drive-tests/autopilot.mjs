// Autopilot test drive along the lane network (real GPU, running dev server).
// usage: node drive_test2.mjs <outDir> [lon lat] [minutes]
import { createRequire } from 'module';
const require = createRequire(new URL('../../package.json', import.meta.url));
const puppeteer = require('puppeteer');

const out = process.argv[2];
const lon = Number(process.argv[3] ?? 9.9300);
const lat = Number(process.argv[4] ?? 49.7990);
const minutes = process.argv[5] ?? '780';
const browser = await puppeteer.launch({
  headless: 'new',
  args: ['--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=d3d11', '--window-size=1600,900', '--autoplay-policy=no-user-gesture-required'],
  defaultViewport: { width: 1600, height: 900 },
});
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
await page.goto('http://localhost:5173/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('window.__APP_READY === true', { timeout: 180000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(5500);
const shot = (name) => page.screenshot({ path: `${out}/${name}.png` });
await page.evaluate((m) => {
  const s = document.querySelector('#time-slider');
  s.value = m;
  s.dispatchEvent(new Event('input'));
  s.dispatchEvent(new Event('change'));
}, minutes);
await page.evaluate(
  (lon, lat) => {
    const net = window.__sim.net;
    const want = window.__street ?? 'Röntgenring';
    let best = null;
    net.dirlinks.forEach((d) => {
      if (d.name !== want || d.tunnel) return;
      if (!best || d.sEnd - d.sStart > best.sEnd - best.sStart) best = d;
    });
    const pl = best.pl;
    const i = 1;
    const yaw = Math.atan2(pl.x[i + 1] - pl.x[i], pl.z[i + 1] - pl.z[i]);
    window.__drive.player.place(pl.x[i] + pl.nx[i] * best.offs[0], pl.z[i] + pl.nz[i] * best.offs[0], yaw);
    window.__drive.enter({ x: pl.x[i], z: pl.z[i] });
    window.__crashes = 0;
    const car = window.__drive.player;
    const old = car.onCrash;
    car.onCrash = (i, kind) => {
      window.__crashes++;
      (window.__crashLog ??= []).push(`${kind}:${i.toFixed(1)}`);
      old(i, kind);
    };
  },
  lon,
  lat
);
await sleep(1200);
await shot('a1_start');

// steer toward a point ahead on the nearest lane; target ~45 km/h
const pilot = () =>
  page.evaluate(() => {
    const d = window.__drive;
    const p = d.player;
    const net = window.__sim.net;
    const near = d.world.nearestLane(p.pos.x, p.pos.z, 40);
    let steer = window.__lastSteer ?? 0;
    if (near) {
      const dl = net.dirlinks[near.di];
      const look = Math.min(dl.pl.len, near.s + 9 + p.speed * 0.6);
      // sample the lane centre ahead
      const pl = dl.pl;
      let i = 0;
      while (i < pl.cum.length - 2 && pl.cum[i + 1] < look) i++;
      const t = (look - pl.cum[i]) / Math.max(1e-3, pl.cum[i + 1] - pl.cum[i]);
      const off = dl.offs[0];
      const tx = pl.x[i] + (pl.x[i + 1] - pl.x[i]) * t + pl.nx[i] * off;
      const tz = pl.z[i] + (pl.z[i + 1] - pl.z[i]) * t + pl.nz[i] * off;
      const want = Math.atan2(tx - p.pos.x, tz - p.pos.z);
      const diff = Math.atan2(Math.sin(want - p.yaw), Math.cos(want - p.yaw));
      steer = diff > 0.05 ? 1 : diff < -0.05 ? -1 : 0;
      window.__lastSteer = steer;
    }
    return { steer, kmh: p.speed * 3.6, x: p.pos.x, z: p.pos.z, y: p.pos.y, street: near?.name ?? null, slip: p.slip };
  });
let last = { a: false, d: false, w: false };
const set = async (key, on, cur) => {
  if (on === cur) return on;
  if (on) await page.keyboard.down(key);
  else await page.keyboard.up(key);
  return on;
};
const log = [];
let dist = 0;
let prev = null;
let maxKmh = 0;
for (let i = 0; i < 520; i++) {
  const s = await pilot();
  if (prev) dist += Math.hypot(s.x - prev.x, s.z - prev.z);
  prev = s;
  maxKmh = Math.max(maxKmh, s.kmh);
  last.a = await set('KeyA', s.steer > 0, last.a);
  last.d = await set('KeyD', s.steer < 0, last.d);
  last.w = await set('KeyW', s.kmh < 46, last.w);
  if (i % 65 === 0) log.push(`${s.street} ${s.kmh.toFixed(0)}km/h y=${s.y.toFixed(1)}`);
  if (i === 120) await shot('a2_driving');
  if (i === 300) await shot('a3_driving');
  await sleep(45);
}
await set('KeyA', false, last.a);
await set('KeyD', false, last.d);
await set('KeyW', false, last.w);
console.log('route', log.join(' | '));
console.log('distance', Math.round(dist), 'm, max', maxKmh.toFixed(0), 'km/h, crashes', await page.evaluate(() => `${window.__crashes} ${(window.__crashLog ?? []).slice(0, 12).join(' ')}`));
await page.keyboard.down('Space');
await sleep(2500);
await page.keyboard.up('Space');
await shot('a4_stopped');

// traffic reaction: stand on the lane, watch what queues up behind
await page.keyboard.press('KeyR');
await sleep(25000);
const queue = await page.evaluate(() => {
  const p = window.__drive.player;
  let near = 0;
  let minD = 1e9;
  let stopped = 0;
  for (const o of window.__sim.vehicles.byId.values()) {
    const d = Math.hypot(o.x - p.pos.x, o.z - p.pos.z);
    if (d < 30) near++;
    minD = Math.min(minD, d);
  }
  return { near, minD: +minD.toFixed(1), obst: window.__sim.client.frame.stats.waiting, street: p.near?.name };
});
console.log('standing on lane 25 s:', JSON.stringify(queue));
await shot('a5_queue');
await page.keyboard.press('KeyC');
await sleep(700);
await shot('a6_cam_far');
await page.keyboard.press('KeyC');
await sleep(700);
await shot('a7_cam_seat');
console.log('errors', JSON.stringify(errors.slice(0, 10)));
await browser.close();
