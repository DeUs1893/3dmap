// Street-level looks: node look.mjs <outDir> <prefix> [street …]
import { createRequire } from 'module';
const require = createRequire(new URL('../../package.json', import.meta.url));
const puppeteer = require('puppeteer');

const out = process.argv[2];
const prefix = process.argv[3] ?? 'look';
const streets = process.argv.slice(4);
if (!streets.length) streets.push('Röntgenring', 'Ludwigkai', 'Domstraße');
const browser = await puppeteer.launch({
  headless: 'new',
  args: ['--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=d3d11', '--window-size=1600,900'],
  defaultViewport: { width: 1600, height: 900 },
});
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => {
  if (/\[trees\]|\[street\]/.test(m.text())) console.log(m.text());
});
await page.goto('http://localhost:5173/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction('window.__APP_READY === true', { timeout: 180000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(5500);
await page.evaluate(() => {
  const s = document.querySelector('#time-slider');
  s.value = '900';
  s.dispatchEvent(new Event('input'));
  s.dispatchEvent(new Event('change'));
});
await page.screenshot({ path: `${out}/${prefix}_0_overview.png` });
const fps = () =>
  page.evaluate(
    () =>
      new Promise((res) => {
        let n = 0;
        const t0 = performance.now();
        const f = () => {
          n++;
          if (performance.now() - t0 > 1500) res(Math.round(n / 1.5));
          else requestAnimationFrame(f);
        };
        requestAnimationFrame(f);
      })
  );
console.log('fps overview', await fps());
let k = 1;
for (const street of streets) {
  const ok = await page.evaluate((want) => {
    const net = window.__sim.net;
    let best = null;
    net.dirlinks.forEach((d) => {
      if (d.name !== want || d.tunnel) return;
      if (!best || d.sEnd - d.sStart > best.sEnd - best.sStart) best = d;
    });
    if (!best) return false;
    const pl = best.pl;
    const i = Math.min(pl.x.length - 2, 2);
    window.__drive.player.place(pl.x[i] + pl.nx[i] * best.offs[0], pl.z[i] + pl.nz[i] * best.offs[0], Math.atan2(pl.x[i + 1] - pl.x[i], pl.z[i + 1] - pl.z[i]));
    window.__drive.enter({ x: pl.x[i], z: pl.z[i] });
    return true;
  }, street);
  if (!ok) {
    console.log('street not found', street);
    continue;
  }
  await sleep(1800);
  await page.screenshot({ path: `${out}/${prefix}_${k}_${street}.png` });
  console.log(street, 'fps', await fps());
  await page.keyboard.press('KeyC');
  await sleep(500);
  await page.screenshot({ path: `${out}/${prefix}_${k}_${street}_far.png` });
  await page.keyboard.press('KeyC');
  await page.keyboard.press('KeyC');
  await page.keyboard.press('Escape');
  await sleep(300);
  k++;
}
console.log('errors', JSON.stringify(errors.slice(0, 8)));
await browser.close();
