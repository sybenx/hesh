// Screenshots of lift cables in 3D over a real package, from the side, with
// the cables and with the old painted-on lines for comparison.
//   npm run build && [RESORT=Vail] MOCK_LOCAL_RESORT=~/corduroy-data/packages/vail node dev/look-cables.mjs [out-dir]
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(process.argv[2] ?? join(here, '..', 'docs', 'screenshots', 'cables'));
mkdirSync(OUT, { recursive: true });
const RESORT = process.env.RESORT ?? 'Vail';
const PORT = 8960 + Math.floor(Math.random() * 9);
let mock = null, browser = null;
const cleanup = async () => { try { await browser?.close(); } catch { /* gone */ } if (mock && mock.exitCode === null) mock.kill('SIGTERM'); };
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await cleanup(); process.exit(130); });

// [name, lon, lat, zoom, bearing, pitch]
const VIEWS = [
  ['riva', -106.3590, 39.6290, 14.2, 225, 70],
  ['gondola-one', -106.3710, 39.6270, 14.0, 100, 72],
  ['overview', -106.36, 39.615, 13.0, 160, 60],
  ['close', -106.3720, 39.6300, 15.6, 100, 70],
];

try {
  mock = spawn(process.execPath, [join(here, 'mock-server.mjs')], { env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => mock.stdout.on('data', (d) => String(d).includes('mock Corduroy') && r()));
  browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  await ctx.addInitScript((id) => { localStorage.setItem('corduroy.mapLook', 'snow'); localStorage.setItem('corduroy.3d', '1'); if (id) localStorage.setItem('corduroy.lookResort', id); }, process.env.RESORT_ID ?? '05cd6cc2-32a5-58a0-a2de-2250651e6503');
  const page = await ctx.newPage();
  // No trips: the app opens the package's resort to look around.
  await page.route(/\/api\/trips/, (r) => r.fulfill({ json: { trips: [] } }));
  await page.route(/\/api\/stream/, (r) => r.abort());
  page.on('pageerror', (e) => console.log('page error:', String(e)));
  page.on('console', (m) => { if (m.type() === 'warning' || m.type() === 'error') console.log('console', m.type(), m.text()); });
  const openResort = async () => {
    await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'load' });
    await page.waitForTimeout(8000);
    await page.waitForFunction(() => window.corduroyMap?.getLayer('lift-cables') && window.corduroyMap.getTerrain(), null, { timeout: 90_000 });
  };
  await openResort();
  const settle = async () => {
    await page.waitForTimeout(1500);
    await page.waitForFunction(() => window.corduroyMap.areTilesLoaded() && !window.corduroyMap.isMoving(), null, { timeout: 90_000, polling: 500 }).catch(() => {});
    await page.waitForTimeout(1500);
  };
  for (const [name, lon, lat, zoom, bearing, pitch] of VIEWS) {
    await page.evaluate(([lon, lat, zoom, bearing, pitch]) => window.corduroyMap.jumpTo({ center: [lon, lat], zoom, bearing, pitch }), [lon, lat, zoom, bearing, pitch]);
    await settle();
    await page.screenshot({ path: join(OUT, `${name}-cables.png`) });
    if (name === 'riva') {
      // A tap on the cable in the air picks the lift (the flat lines are hidden, so only the cable can answer).
      await page.evaluate(() => { for (const id of ['lifts', 'lifts-closed', 'lifts-label', 'lifts-casing']) window.corduroyMap.setLayoutProperty(id, 'visibility', 'none'); });
      await page.waitForTimeout(500);
      await page.mouse.click(225, 467);
      await page.waitForTimeout(1500);
      const txt = await page.evaluate(() => document.body.innerText);
      console.log(/Riva Bahn/i.test(txt) ? 'PASS tap on the cable opens Riva Bahn' : 'FAIL tap on the cable: ' + txt.replace(/\s+/g, ' ').slice(0, 160));
      await page.screenshot({ path: join(OUT, `${name}-tapped.png`) });
    }
    // The old look: lines painted on the ground.
    await page.evaluate(() => {
      const m = window.corduroyMap;
      m.setLayoutProperty('lift-cables', 'visibility', 'none');
      for (const [id, o] of [['lifts', 1], ['lifts-closed', 0.8], ['lifts-ticks', 1], ['lifts-casing', ['case', ['==', ['get', 'lstatus'], 'closed'], 0.4, 0.85]]]) m.setPaintProperty(id, 'line-opacity', o);
    });
    await settle();
    await page.screenshot({ path: join(OUT, `${name}-painted.png`) });
    await openResort();
  }
  console.log('saved to', OUT);
} finally {
  await cleanup();
}
