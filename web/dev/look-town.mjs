// Screenshots of the town map (contract 0.9.5) around a real package.
//   npm run build && MOCK_LOCAL_RESORT=~/corduroy-data/packages/vail node dev/look-town.mjs [out-dir]
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(process.argv[2] ?? join(here, '..', 'docs', 'screenshots', 'town'));
mkdirSync(OUT, { recursive: true });
const PORT = 8960 + Math.floor(Math.random() * 9);
let mock = null, browser = null;
const cleanup = async () => { try { await browser?.close(); } catch { /* gone */ } if (mock && mock.exitCode === null) mock.kill('SIGTERM'); };
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await cleanup(); process.exit(130); });

// [name, lon, lat, zoom] (Vail: the village, Lionshead, West Vail, Minturn)
const VIEWS = [
  ['vail-village', -106.3742, 39.6408, 16],
  ['lionshead', -106.3895, 39.6430, 15.4],
  ['west-vail', -106.4190, 39.6390, 14.5],
  ['valley', -106.40, 39.62, 12.2],
];

try {
  mock = spawn(process.execPath, [join(here, 'mock-server.mjs')], { env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => mock.stdout.on('data', (d) => String(d).includes('mock Corduroy') && r()));
  browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  await ctx.addInitScript((id) => { localStorage.setItem('corduroy.3d', '0'); localStorage.setItem('corduroy.lookResort', id); }, '05cd6cc2-32a5-58a0-a2de-2250651e6503');
  const page = await ctx.newPage();
  await page.route(/\/api\/trips/, (r) => r.fulfill({ json: { trips: [] } }));
  await page.route(/\/api\/stream/, (r) => r.abort());
  page.on('pageerror', (e) => console.log('page error:', String(e)));
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.corduroyMap?.getLayer('town-roads'), null, { timeout: 90_000 });
  for (const [name, lon, lat, zoom] of VIEWS) {
    await page.evaluate(([lon, lat, zoom]) => window.corduroyMap.jumpTo({ center: [lon, lat], zoom, bearing: 0, pitch: 0 }), [lon, lat, zoom]);
    await page.waitForTimeout(1500);
    await page.waitForFunction(() => window.corduroyMap.areTilesLoaded() && !window.corduroyMap.isMoving(), null, { timeout: 60_000, polling: 500 }).catch(() => {});
    await page.waitForTimeout(1200);
    await page.screenshot({ path: join(OUT, `${name}.png`) });
    console.log('shot', name);
  }
} finally {
  await cleanup();
}
