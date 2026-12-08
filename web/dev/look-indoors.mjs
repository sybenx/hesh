// Screenshots of "how high is everyone inside a building" (contract 0.9.15):
// the family at lunch in one building of a real package, flat and tilted in
// 3D, and the frame rate with 3D buildings on and off while the map turns.
//   npm run build && MOCK_LOCAL_RESORT=<package dir> node dev/look-indoors.mjs [out-dir]
//   MOCK_INDOORS=<lon>,<lat>   the building (default: Eagle's Nest, Vail)
//   FPS=0                      skip the frame rate runs
// Starts the mock and one headless Chromium, and always closes both.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(process.argv[2] ?? join(here, '..', 'docs', 'screenshots', 'indoors'));
mkdirSync(OUT, { recursive: true });
if (!process.env.MOCK_LOCAL_RESORT) { console.error('Set MOCK_LOCAL_RESORT to a package folder (with town.pmtiles).'); process.exit(2); }
const AT = (process.env.MOCK_INDOORS ?? '-106.38624,39.6183').split(',').map(Number);
const PORT = 8970 + Math.floor(Math.random() * 9);
let mock = null, browser = null;
const cleanup = async () => { try { await browser?.close(); } catch { /* gone */ } browser = null; if (mock && mock.exitCode === null) mock.kill('SIGTERM'); mock = null; };
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await cleanup(); process.exit(130); });
const ok = (cond, what) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${what}`); if (!cond) process.exitCode = 1; };

const settle = (page) => page.waitForFunction(() => window.corduroyMap.areTilesLoaded() && !window.corduroyMap.isMoving(), null, { timeout: 60_000, polling: 300 }).catch(() => {});
const tags = (page) => page.$$eval('.rdot', (els) => els.map((e) => e.querySelector('.rdot-label')?.textContent ?? ''));

try {
  mock = spawn(process.execPath, [join(here, 'mock-server.mjs')], {
    env: { ...process.env, PORT: String(PORT), MOCK_INDOORS: AT.join(',') }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((r) => mock.stdout.on('data', (d) => String(d).includes('mock Corduroy') && r()));
  browser = await chromium.launch({ headless: true, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US', timezoneId: 'America/Denver', serviceWorkers: 'block' });
  await ctx.addInitScript(() => { localStorage.setItem('corduroy.3d', '1'); localStorage.setItem('corduroy.mapLook', 'satellite'); });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`http://localhost:${PORT}/#token=dev-token`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.corduroyMap?.getLayer('town-buildings-3d') && window.corduroyMap.getTerrain(), null, { timeout: 90_000 });
  await page.waitForSelector('.rdot', { timeout: 30_000 });
  // The map tilts into 3D by itself once the heights are in: let it, first.
  await page.waitForFunction(() => window.corduroyMap.getPitch() > 40 && !window.corduroyMap.isMoving(), null, { timeout: 30_000 }).catch(() => {});
  await settle(page);
  const cam = (c) => page.evaluate((c) => window.corduroyMap.jumpTo(c), c);

  // Flat, close in: the tags say how much higher or lower than you.
  await cam({ center: AT, zoom: 18.6, bearing: 0, pitch: 0 });
  await page.waitForTimeout(1500); await settle(page); await page.waitForTimeout(800);
  await page.screenshot({ path: join(OUT, 'flat.png') });
  const flat = await tags(page);
  console.log('flat tags:', flat);
  ok(flat.some((t) => /Theo.*23 ft above you/.test(t)), 'Theo: 23 ft above you');
  ok(flat.some((t) => /Jun.*12 ft below you/.test(t)), 'Jun: 12 ft below you');
  ok(!flat.some((t) => /Leo.*(above|below)/.test(t)), 'Leo, skiing past: no height');
  ok(!flat.some((t) => /Ava.*(above|below)/.test(t)), 'Ava, outside on the snow: no height');
  ok(!flat.some((t) => /^You.*(above|below)/.test(t)), 'your own dot: no height');

  // Tilted, 3D: the buildings stand up and everyone is at their height in one.
  for (const [name, bearing, zoom, pitch] of [['3d', 200, 18.4, 62], ['3d-side', 290, 18.6, 70]]) {
    await cam({ center: AT, zoom, bearing, pitch });
    await page.waitForTimeout(1500); await settle(page); await page.waitForTimeout(1200);
    await page.screenshot({ path: join(OUT, `${name}.png`) });
    const lifted = await page.$$eval('.maplibregl-marker', (els) => els.map((e) => e.style.transform).filter((t) => t));
    console.log(name, 'buildings shown:', await page.evaluate(() => window.corduroyMap.getLayoutProperty('town-buildings-3d', 'visibility')));
    ok(await page.evaluate(() => window.corduroyMap.getLayoutProperty('town-buildings-3d', 'visibility') === 'visible'), `${name}: buildings stand up`);
    ok(lifted.length > 0, `${name}: markers placed`);
  }
  // Flat again: the buildings lie down with the ground.
  await page.evaluate(() => window.corduroyMap.easeTo({ pitch: 0, duration: 0 }));
  await page.waitForTimeout(800);
  ok(await page.evaluate(() => window.corduroyMap.getLayoutProperty('town-buildings-3d', 'visibility') === 'none'), 'flat: no 3D buildings');

  if (process.env.FPS !== '0') {
    // Frame rate on a throttled phone profile (CPU 4x slower), turning the
    // map over Vail Village, the most buildings in one view, then over the
    // lunch building, with the 3D buildings on and off.
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    const turn = () => page.evaluate(() => new Promise((done) => {
      const m = window.corduroyMap;
      let frames = 0;
      const t0 = performance.now();
      const tick = () => { frames++; if (performance.now() - t0 < 4000) requestAnimationFrame(tick); else done(Math.round((frames / (performance.now() - t0)) * 1000)); };
      // Keep the buildings on through the turn (groundForPitch runs at the end of a move).
      m.easeTo({ bearing: m.getBearing() + 120, duration: 4000, easing: (t) => t });
      requestAnimationFrame(tick);
    }));
    const show = (on) => page.evaluate((on) => window.corduroyMap.setLayoutProperty('town-buildings-3d', 'visibility', on ? 'visible' : 'none'), on);
    for (const [name, center, zoom] of [['Vail Village', [-106.3742, 39.6408], 15.3], ['Vail Village', [-106.3742, 39.6408], 16.2], ['the lunch building', AT, 16.5], ['the lunch building', AT, 17.5]]) {
      await cam({ center, zoom, bearing: 0, pitch: 60 });
      await show(true);
      // Once all the way round first, so every tile is in and both runs draw the same.
      for (let i = 0; i < 3; i++) await turn();
      await settle(page);
      const runs = { off: [], on: [] };
      for (const on of [false, true, false, true]) { await show(on); await page.waitForTimeout(300); runs[on ? 'on' : 'off'].push(await turn()); }
      console.log(`fps over ${name} (zoom ${zoom}, tilted 60, CPU 4x slower), turning: buildings off ${runs.off.join(', ')}; on ${runs.on.join(', ')}`);
    }
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  }
  ok(!errors.length, `no page errors${errors.length ? '\n  ' + errors.join('\n  ') : ''}`);
} finally {
  await cleanup();
}
