// Does the traffic react to the player's car? Park it 35 m ahead of a moving
// car on that car's route and watch the gap. Also: night + seat camera shots.
import { createRequire } from 'module';
const require = createRequire(new URL('../../package.json', import.meta.url));
const puppeteer = require('puppeteer');

const out = process.argv[2];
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
await page.evaluate(() => {
  const s = document.querySelector('#time-slider');
  s.value = '1020'; // 17:00 — plenty of traffic
  s.dispatchEvent(new Event('input'));
  s.dispatchEvent(new Event('change'));
});
await sleep(4000);

for (let attempt = 0; attempt < 4; attempt++) {
  const setup = await page.evaluate(async () => {
    const sim = window.__sim;
    const ids = [...sim.vehicles.byId.keys()];
    for (let k = 0; k < 60; k++) {
      const id = ids[Math.floor(Math.random() * ids.length)];
      const info = await sim.client.inspect('car', id);
      if (!info || info.speed < 25 || !info.route || info.route.length < 12) continue;
      // route: flat [x, y, z, …] or array of points — walk 35 m along it
      const pts = Array.isArray(info.route[0]) || typeof info.route[0] === 'object'
        ? info.route.map((p) => (Array.isArray(p) ? { x: p[0], z: p[2] } : { x: p.x, z: p.z }))
        : Array.from({ length: info.route.length / 3 }, (_, i) => ({ x: info.route[i * 3], z: info.route[i * 3 + 2] }));
      let acc = 0;
      for (let i = 1; i < pts.length; i++) {
        const seg = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
        if (acc + seg >= 35) {
          const t = (35 - acc) / seg;
          const x = pts[i - 1].x + (pts[i].x - pts[i - 1].x) * t;
          const z = pts[i - 1].z + (pts[i].z - pts[i - 1].z) * t;
          const yaw = Math.atan2(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
          window.__drive.player.place(x, z, yaw);
          window.__drive.enter({ x, z });
          window.__watch = id;
          return { id, speed: info.speed, street: info.street };
        }
        acc += seg;
      }
    }
    return null;
  });
  if (!setup) {
    console.log('no candidate');
    continue;
  }
  const trace = [];
  for (let i = 0; i < 12; i++) {
    await sleep(1000);
    trace.push(
      await page.evaluate(async () => {
        const p = window.__drive.player;
        const o = window.__sim.vehicles.byId.get(window.__watch);
        if (!o) return 'gone';
        const info = await window.__sim.client.inspect('car', window.__watch);
        return `${Math.hypot(o.x - p.pos.x, o.z - p.pos.z).toFixed(1)}m@${info ? Math.round(info.speed) : '?'}`;
      })
    );
  }
  console.log(`car ${setup.id} on ${setup.street} (${Math.round(setup.speed)} km/h):`, trace.join(' '));
  if (attempt === 0) await page.screenshot({ path: `${out}/b1_follower.png` });
  await page.keyboard.press('Escape');
  await sleep(300);
}

// night drive + seat camera
await page.evaluate(() => {
  const s = document.querySelector('#time-slider');
  s.value = '1350';
  s.dispatchEvent(new Event('input'));
  s.dispatchEvent(new Event('change'));
  const net = window.__sim.net;
  let best = null;
  net.dirlinks.forEach((d) => {
    if (d.name !== 'Röntgenring' || d.tunnel) return;
    if (!best || d.sEnd - d.sStart > best.sEnd - best.sStart) best = d;
  });
  const pl = best.pl;
  window.__drive.player.place(pl.x[1] + pl.nx[1] * best.offs[0], pl.z[1] + pl.nz[1] * best.offs[0], Math.atan2(pl.x[2] - pl.x[1], pl.z[2] - pl.z[1]));
  window.__drive.enter({ x: pl.x[1], z: pl.z[1] });
});
await sleep(2500);
await page.keyboard.down('KeyW');
await sleep(2200);
await page.screenshot({ path: `${out}/b2_night.png` });
await page.keyboard.press('KeyC');
await page.keyboard.press('KeyC');
await sleep(500);
await page.screenshot({ path: `${out}/b3_seat.png` });
await page.keyboard.up('KeyW');
await page.keyboard.down('Space');
await sleep(2500);
await page.keyboard.up('Space');
await page.keyboard.press('KeyE');
await sleep(1000);
await page.screenshot({ path: `${out}/b4_on_foot.png` });
console.log('mode after E:', await page.evaluate(() => (document.querySelector('#help-walk').classList.contains('hidden') ? 'not walk' : 'walk')));
console.log('errors', JSON.stringify(errors.slice(0, 10)));
await browser.close();
