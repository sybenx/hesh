// "On the map" on an open photo, and a rider tapped in the strip, on a real
// mountain at phone size: wherever the spot is, low or high, coming from
// anywhere, in 2D and 3D, it lands in the clear area between the top bar and
// the bottom card. In 3D the camera used to keep the ground height it set off
// from, so a spot higher up landed under the top bar or off the screen.
//   npm run build && node dev/check-on-the-map.mjs [out-dir for screenshots]
//   RESORT=<package dir>   # a real package with heights, default ~/corduroy-data/packages/vail
// Starts the mock and one headless Chromium, and always closes both.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = process.argv[2] ? resolve(process.argv[2]) : null;
if (OUT) mkdirSync(OUT, { recursive: true });
const RESORT = process.env.RESORT ?? join(homedir(), 'corduroy-data/packages/vail');
if (!existsSync(join(RESORT, 'terrain.pmtiles'))) { console.error(`no resort package with heights in ${RESORT} (set RESORT)`); process.exit(2); }
const PORT = 8790 + Math.floor(Math.random() * 100);
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US', timezoneId: 'America/Denver', serviceWorkers: 'block' };
const ok = (cond, what) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${what}`); if (!cond) process.exitCode = 1; };

/** Vail, from the village to the top. The riders are all at the last one. */
const SPOTS = { low: [-106.3738, 39.6409], middle: [-106.3668, 39.6178], high: [-106.3563, 39.6052] };
const RIDERS_AT = SPOTS.high;

let mock = null, browser = null;
async function cleanup() {
  try { await browser?.close(); } catch { /* gone */ }
  browser = null;
  if (mock && mock.exitCode === null) mock.kill('SIGTERM');
  mock = null;
}
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });
process.on('SIGTERM', async () => { await cleanup(); process.exit(143); });

const PIC = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#e5484d"/></svg>';

async function open(is3d) {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript((v) => localStorage.setItem('corduroy.3d', v), is3d ? '1' : '0');
  const page = await ctx.newPage();
  page.on('pageerror', (e) => ok(false, `page error: ${e.stack}`));
  await page.route('**/dev/check/*.svg', (r) => r.fulfill({ contentType: 'image/svg+xml', body: PIC }));
  // The mock's day at this resort has no photos: one at each spot, a few minutes ago.
  const now = Date.now();
  const photo = (day, id, [lon, lat], min) => ({
    id, rider_id: day.riders[0].id, trip_id: day.trip.id, kind: 'photo', taken_at: now - min * 60_000, lat, lon,
    position_source: 'exif', duration_ms: null, width: 400, height: 300, file_name: `${id}.svg`, public: true,
    preview_url: `/dev/check/${id}.svg`, original_url: `/dev/check/${id}.svg`,
  });
  let late = null;
  await page.route('**/api/trips/*/days/*', async (r) => {
    const res = await r.fetch();
    const day = await res.json();
    late = photo(day, 'late', SPOTS.middle, 5);
    // One more was added since: only in what's new since the day was loaded.
    day.media = r.request().url().includes('since=') ? [late] : Object.entries(SPOTS).map(([id, at], i) => photo(day, id, at, 30 - i));
    await r.fulfill({ response: res, json: day });
  });
  await page.route('**/api/trips/*/media*', (r) => r.fulfill({ json: { media: late ? [late] : [], zip_url: null } }));
  await page.goto(`http://localhost:${PORT}/#token=dev-token`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.corduroyStore?.state.media.size === 3 && window.corduroyMap.getSource('terrain'), null, { timeout: 60_000 });
  if (is3d) await page.waitForFunction(() => window.corduroyMap.getTerrain() && window.corduroyMap.getPitch() > 40, null, { timeout: 60_000 });
  await still(page);
  return { ctx, page };
}

/** The camera has stopped, every tile is in and nothing moves the picture any more. */
async function still(page) {
  await page.waitForTimeout(900);
  await page.waitForFunction(() => { const m = window.corduroyMap; return !m.isMoving() && m.areTilesLoaded(); }, null, { timeout: 60_000, polling: 200 });
  await page.waitForTimeout(500);
}

/** Where `sel` is, against the clear area; its foot is the spot itself. */
const where = (page, sel) => page.evaluate((sel) => {
  const el = typeof sel === 'string' ? document.querySelector(sel) : null;
  const top = document.querySelector('.topbar').getBoundingClientRect().bottom;
  const bottom = document.querySelector('.bottom').getBoundingClientRect().top;
  const r = el?.getBoundingClientRect();
  return { top, bottom, y0: r?.top ?? NaN, y1: r?.bottom ?? NaN, x0: r?.left ?? NaN, x1: r?.right ?? NaN, zoom: window.corduroyMap.getZoom() };
}, sel);

function judge(w, what) {
  const clear = w.y0 >= w.top && w.y1 <= w.bottom && w.x0 >= 0 && w.x1 <= 390;
  const mid = (w.top + w.bottom) / 2, off = Math.round(w.y1 - mid);
  ok(clear && Math.abs(off) <= 60, `${what}: ${clear ? 'in the clear' : 'HIDDEN'}, ${off} px from the middle (${Math.round(w.y0)}..${Math.round(w.y1)} in ${Math.round(w.top)}..${Math.round(w.bottom)}, zoom ${w.zoom.toFixed(1)})`);
}

async function onTheMap(page, id) {
  await page.evaluate((id) => window.corduroyStore.update({ viewer: id }), id);
  await page.locator('.vbtn', { hasText: 'On the map' }).click();
  await still(page);
}
const pin = (id) => `.mpin:has(img[src*="/${id}.svg"])`;

async function startMock(extra) {
  mock = spawn(process.execPath, [join(here, 'mock-server.mjs')], {
    env: { ...process.env, PORT: String(PORT), ...extra },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('mock did not start')), 30_000);
    mock.stdout.on('data', (d) => { if (String(d).includes('mock Corduroy')) { clearTimeout(t); res(); } });
    mock.on('exit', (c) => rej(new Error('mock exited ' + c)));
  });
}

/** While the map follows someone: On the map lets go of them and stays on the photo. */
async function whileFollowing(what, start, autoCamera = false) {
  const ctx = await browser.newContext(PHONE);
  if (autoCamera) await ctx.addInitScript(() => localStorage.setItem('corduroy.autoCamera', '1'));
  const page = await ctx.newPage();
  page.on('pageerror', (e) => ok(false, `page error: ${e.stack}`));
  try {
    await page.goto(`http://localhost:${PORT}/#token=dev-token`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.corduroyStore?.state.media.size > 0 && window.corduroyMap.getTerrain() && window.corduroyMap.getPitch() > 40, null, { timeout: 60_000 });
    await still(page);
    await start(page);
    await page.waitForFunction(() => window.corduroyStore.state.following, null, { timeout: 10_000 });
    await page.waitForTimeout(400);
    // The photo furthest from where the map is.
    const id = await page.evaluate(() => {
      const c = window.corduroyMap.getCenter();
      const l = [...window.corduroyStore.state.media.values()].filter((m) => m.lat != null && m.preview_url);
      const far = (m) => Math.hypot(m.lon - c.lng, m.lat - c.lat);
      return l.sort((a, b) => far(b) - far(a))[0].id;
    });
    await page.evaluate((id) => window.corduroyStore.update({ viewer: id }), id);
    await page.locator('.vbtn', { hasText: 'On the map' }).click();
    await page.waitForTimeout(6000);
    judge(await where(page, `.mpin:has(img[src*="${id}"])`), `On the map ${what}, six seconds later`);
    if (OUT) await page.screenshot({ path: join(OUT, `following-${what.replaceAll(' ', '-')}.png`) });
  } finally { await ctx.close().catch(() => {}); }
}

async function main() {
  // The real graphics chip: drawing a real mountain in software starves the page.
  browser = await chromium.launch({ headless: true, args: process.platform === 'darwin' ? ['--use-angle=metal'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });

  await startMock({ MOCK_SCENARIO: '3d', MOCK_PING_MS: '1500', MOCK_LIVE_MEDIA_MS: '600000' });
  await whileFollowing('while following me live', (p) => p.locator('.ctl[aria-label="Follow me"]').click());
  await whileFollowing('while keeping skiers in view', () => {}, true);
  await whileFollowing('on the run of a rider being looked back at', (p) => p.evaluate(() => {
    const { state, update } = window.corduroyStore;
    const [id, segs] = [...state.segments].find(([, l]) => l.some((g) => g.type === 'run'));
    update({ selected: id, viewTime: segs.find((g) => g.type === 'run').start + 1000, following: true, followIds: [id], followAuto: false });
  }));
  await whileFollowing('while the day plays', (p) => p.locator('[aria-label="Replay the day"]').first().click());
  mock.kill('SIGTERM');
  await new Promise((r) => mock.once('exit', r));

  await startMock({ MOCK_LOCAL_RESORT: RESORT, MOCK_INDOORS: RIDERS_AT.join(',') });
  for (const is3d of [false, true]) {
    const d = is3d ? '3D' : '2D';
    const { ctx, page } = await open(is3d);
    const shot = async (name) => { if (OUT) { await page.screenshot({ path: join(OUT, `${d}-${name}.png`) }); } };
    const whole = await page.evaluate(() => { const m = window.corduroyMap; return { center: m.getCenter().toArray(), zoom: m.getZoom(), pitch: m.getPitch(), bearing: m.getBearing() }; });
    try {
      // Each from the whole mountain, then hopping between them (the biggest climbs and drops).
      for (const id of ['low', 'middle', 'high']) {
await page.evaluate((c) => window.corduroyMap.jumpTo(c), whole);
        await still(page);
        await onTheMap(page, id);
        judge(await where(page, pin(id)), `${d}, ${id} photo from the whole mountain`);
        await shot(`${id}`);
      }
      for (const [a, b] of [['high', 'low'], ['low', 'high'], ['high', 'middle'], ['middle', 'low']]) {
        await onTheMap(page, b);
        judge(await where(page, pin(b)), `${d}, ${b} photo from the ${a} one`);
      }
      // From close in, tilted as far as it goes.
      if (is3d) {
        await page.evaluate((c) => window.corduroyMap.jumpTo({ center: c, zoom: 16.5, pitch: 75, bearing: 200 }), SPOTS.low);
        await still(page);
        await onTheMap(page, 'high');
        judge(await where(page, pin('high')), `${d}, high photo from close in and tilted`);
        await shot('high-tilted');
        await page.evaluate(() => window.corduroyMap.jumpTo({ pitch: 55 }));
      }
      // Dragged and zoomed afterwards, the camera is still over the snow.
      await page.evaluate(() => window.corduroyMap.panBy([0, 200], { duration: 300, freezeElevation: true }));
      await still(page);
      const over = await page.evaluate(() => { const m = window.corduroyMap; return { frozen: m._elevationFreeze, alt: m.transform.getCameraAltitude(), ground: m.queryTerrainElevation(m.getCenter()) ?? 0, z: m.getZoom() }; });
      ok(!over.frozen && over.alt > over.ground, `${d}: a move afterwards keeps the camera above the ground (${Math.round(over.alt)} over ${Math.round(over.ground)} m, zoom ${over.z.toFixed(1)})`);
      // A rider at the top, tapped in the strip from the village.
      await onTheMap(page, 'low');
      await page.locator('.chip').nth(3).click();
      await still(page);
      const r = await page.evaluate(() => {
        const s = window.corduroyStore.state, p = window.corduroyStore.riderNow(s.selected).pos;
        const q = window.corduroyMap.project([p.lon, p.lat]);
        return { x: q.x, y: q.y, top: document.querySelector('.topbar').getBoundingClientRect().bottom, bottom: document.querySelector('.bottom').getBoundingClientRect().top, zoom: window.corduroyMap.getZoom() };
      });
      judge({ ...r, y0: r.y - 20, y1: r.y, x0: r.x - 20, x1: r.x + 20 }, `${d}, a rider at the top, tapped from the village`);
      await shot('rider');
      // A photo on a rider's card that the map hasn't heard of yet (just added, or the phone was asleep).
      await page.locator('.card.sheet .icon-btn[aria-label="Close"]').click();
      await page.locator('.chip', { hasText: 'Maya' }).click();
      await page.locator('.rider-photos button').first().dispatchEvent('click', {}, { timeout: 10_000 });
      await page.locator('.vbtn', { hasText: 'On the map' }).click();
      await still(page);
      judge(await where(page, pin('late')), `${d}, a photo the map hadn't heard of`);
      // From the Photos page: it closes, and the map is on the photo.
      await onTheMap(page, 'low');
      await page.locator('.ctl[aria-label="Photos"]').click();
      await page.locator('.ph-page .rider-photos button').first().click({ timeout: 10_000 });
      await page.locator('.vbtn', { hasText: 'On the map' }).click();
      await still(page);
      ok(await page.evaluate(() => !window.corduroyStore.state.panel && !window.corduroyStore.state.viewer), `${d}, On the map closes Photos`);
      judge(await where(page, pin('late')), `${d}, a photo opened from Photos`);
      await shot('from-photos');
    } finally { await ctx.close().catch(() => {}); }
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(cleanup);
