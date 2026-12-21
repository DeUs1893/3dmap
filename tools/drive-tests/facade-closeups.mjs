// Facade close-ups from eye height: node facade.mjs <outDir> <prefix> [minutes] [street …]
import { createRequire } from 'module';
const require = createRequire(new URL('../../package.json', import.meta.url));
const puppeteer = require('puppeteer');
const out = process.argv[2];
const prefix = process.argv[3] ?? 'f';
const minutes = process.argv[4] ?? '720';
const streets = process.argv.slice(5);
if (!streets.length) streets.push('Theaterstraße', 'Sanderstraße', 'Röntgenring', 'Zeppelinstraße');
const browser = await puppeteer.launch({ headless: 'new', args: ['--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=d3d11', '--window-size=1600,900'], defaultViewport: { width: 1600, height: 900 } });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error' || /WebGL|shader/i.test(m.text())) errors.push(m.text().slice(0, 300)); });
await page.goto('http://localhost:5173/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('window.__APP_READY === true', { timeout: 180000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(5500);
await page.evaluate((m) => { const s = document.querySelector('#time-slider'); s.value = m; s.dispatchEvent(new Event('input')); s.dispatchEvent(new Event('change')); document.querySelector('#hud').style.display = 'none'; }, minutes);
let k = 1;
for (const street of streets) {
  for (const [tag, side, fwd, up] of [['a', 1, 0.9, 0.35], ['b', -1, 0.5, 0.2]]) {
    const ok = await page.evaluate((want, side, fwd, up) => {
      const net = window.__sim.net;
      let best = null;
      net.dirlinks.forEach((d) => { if (d.name === want && !d.tunnel && (!best || d.sEnd - d.sStart > best.sEnd - best.sStart)) best = d; });
      if (!best) return false;
      const pl = best.pl;
      const i = Math.floor(pl.x.length / 2);
      const j = Math.min(pl.x.length - 1, i + 1);
      const hx = pl.x[j] - pl.x[i], hz = pl.z[j] - pl.z[i];
      const l = Math.hypot(hx, hz) || 1;
      const fx = hx / l, fz = hz / l;
      const rx = -fz, rz = fx;
      const x = pl.x[i], z = pl.z[i], y = pl.y[i] + 1.7;
      window.__teleport(x, y, z, x + (fx * fwd + rx * side) * 10, y + up * 10, z + (fz * fwd + rz * side) * 10);
      return true;
    }, street, side, fwd, up);
    if (!ok) { console.log('not found', street); break; }
    await sleep(1300);
    await page.screenshot({ path: `${out}/${prefix}_${k}${tag}_${street}.png` });
  }
  k++;
}
console.log('errors', JSON.stringify(errors.slice(0, 6)));
await browser.close();
