// The map following people, with a real finger (CDP touches) at phone size,
// headless, against the mock. Dragging the map lets go of whoever it follows. MapLibre drops a
// finger's whole gesture when the app moves the camera under it, so a rider's
// new position landing just before the drag got going used to swallow it.
// And Keep skiers in view, switched off live, keeps its place: Chat used to
// slide up under the finger, so a second tap opened it.
//   npm run build && node dev/check-follow.mjs [out-dir for screenshots]
// Starts the mock and one headless Chromium, and always closes both.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = process.argv[2] ? resolve(process.argv[2]) : null;
if (OUT) mkdirSync(OUT, { recursive: true });
const PORT = 8790 + Math.floor(Math.random() * 100);
const BASE = `http://localhost:${PORT}`;
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US', timezoneId: 'America/Denver' };
const ok = (cond, what) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${what}`); if (!cond) process.exitCode = 1; };

let mock = null;
let browser = null;
async function cleanup() {
  try { await browser?.close(); } catch { /* gone */ }
  browser = null;
  if (mock && mock.exitCode === null) mock.kill('SIGTERM');
  mock = null;
}
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });
process.on('SIGTERM', async () => { await cleanup(); process.exit(143); });

const FAKE_APP = `window.CorduroyApp = { trackerState: () => JSON.stringify({ v: 1, state: 'recording', resort_id: null, since_ms: Date.now() - 3600000, stop_reason: null, stopped_at_ms: null, battery_pct: 64, charging: false, low_power: false, day_ends_at_ms: null, setup_needed: false }), start() {}, stop() {}, startAnyway() {}, openLocationSettings() {}, openSetup() {}, openStatus() {} };`;

async function session(fn, { autoCamera = false } = {}) {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(FAKE_APP);
  if (autoCamera) await ctx.addInitScript(() => localStorage.setItem('corduroy.autoCamera', '1'));
  const page = await ctx.newPage();
  page.on('pageerror', (e) => ok(false, `page error: ${e.stack}`));
  const cdp = await ctx.newCDPSession(page);
  const shot = async (name) => { if (OUT) { await page.screenshot({ path: join(OUT, `${name}.png`) }); console.log('saved', name); } };
  try {
    await page.goto(BASE + '/#token=dev-token', { waitUntil: 'load' });
    await page.waitForSelector('.rdot, .rgroup', { timeout: 90_000, state: 'attached' });
    await page.waitForTimeout(3500);
    await fn(page, cdp, shot);
  } finally { await ctx.close().catch(() => {}); }
}

const st = (page) => page.evaluate(() => {
  const c = window.corduroyMap.getCenter();
  return { following: window.corduroyStore.state.following, lng: c.lng, lat: c.lat };
});
/** Follow me, tapped afresh, with the first move there done. */
async function followMe(page) {
  if ((await st(page)).following) await page.locator('.follow-banner button').dispatchEvent('click');
  await page.locator('.ctl[aria-label="Follow me"][aria-pressed="false"]').dispatchEvent('click');
  await page.waitForFunction(() => window.corduroyStore.state.following);
  await page.waitForTimeout(1200);
}
/** One finger across the map: `rest` ms still first, then `ms` of moving. */
async function drag(page, cdp, { ms, rest = 60, dx = 110, dy = 130 }) {
  const x = 130, y = 300, steps = Math.max(4, Math.round(ms / 40));
  const touch = (type, px, py) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: px, y: py, id: 1 }] });
  await touch('touchStart', x, y);
  if (rest) await page.waitForTimeout(rest);
  for (let i = 1; i <= steps; i++) { await touch('touchMove', x + (dx * i) / steps, y + (dy * i) / steps); await page.waitForTimeout(ms / steps); }
  await touch('touchEnd');
}

async function main() {
  mock = spawn(process.execPath, [join(here, 'mock-server.mjs')], {
    env: { ...process.env, PORT: String(PORT), MOCK_PING_MS: '1500', MOCK_DAY_UPDATED_MS: '4000', MOCK_LIVE_MEDIA_MS: '600000' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('mock did not start')), 30_000);
    mock.stdout.on('data', (d) => { if (String(d).includes('mock Corduroy')) { clearTimeout(t); res(); } });
    mock.on('exit', (c) => rej(new Error('mock exited ' + c)));
  });
  browser = await chromium.launch({ headless: true });

  await session(async (page, cdp, shot) => {
    // `rest`: the finger lies still first. 1800 ms is longer than between two
    // positions from the phones (MOCK_PING_MS), so one always lands under it.
    for (const [name, d, N] of [
      ['a rider moving under a resting finger, then a slow drag', { ms: 1000, rest: 1800 }, 3],
      ['a slow drag', { ms: 1000 }, 4],
      ['a normal drag', { ms: 350 }, 4],
      ['a quick flick', { ms: 100, rest: 0 }, 4],
    ]) {
      let free = 0;
      for (let i = 0; i < N; i++) {
        await followMe(page);
        if (d.rest === 1800 && !i) await shot('1-following');
        await drag(page, cdp, d);
        // The map acts on the last touch a frame or two later.
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        if (!(await st(page)).following) free++;
        if (d.rest === 1800 && !i) { await page.waitForTimeout(1500); await shot('2-after-drag'); }
      }
      ok(free === N, `${name}: the map lets go of me ${free} of ${N} times`);
    }
    // Let go, it stays where it was put.
    const a = await st(page);
    await page.waitForTimeout(4000);
    const b = await st(page);
    ok(!b.following && b.lng === a.lng && b.lat === a.lat, 'after a drag the map stays where it was put');
    // A finger that only taps doesn't end it, and the map goes on with them.
    await followMe(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 60, y: 260, id: 1 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const c = await st(page);
    const went = await page.waitForFunction((c) => { const m = window.corduroyMap.getCenter(); return m.lng !== c.lng || m.lat !== c.lat; }, c, { timeout: 20_000 }).then(() => true, () => false);
    ok((await st(page)).following && went, 'a tap on the map keeps following, and the map still moves along');
  });

  // Keep skiers in view on (remembered from before), live and signed in.
  await session(async (page, cdp, shot) => {
    const at = async (label) => { const l = page.locator(`.ctl[aria-label^="${label}"]`); return (await l.count()) ? l.boundingBox() : null; };
    // Keeping everyone in view moves the map with every new position: a drag still lets go.
    await page.waitForFunction(() => window.corduroyStore.state.following, null, { timeout: 20_000 }).catch(() => {});
    const was = (await st(page)).following;
    await drag(page, cdp, { ms: 1000, rest: 1800 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    ok(was && !(await st(page)).following, 'Keep skiers in view on: a drag after a resting finger lets go');
    const keep = await at('Keep skiers in view');
    const chat = await at('Chat');
    await shot('3-on');
    ok(!!keep, 'live: Keep skiers in view shows while it is on');
    if (!keep) return;
    await page.touchscreen.tap(keep.x + keep.width / 2, keep.y + keep.height / 2);
    await page.waitForTimeout(600);
    await shot('3-off');
    const off = await page.evaluate(() => window.corduroyStore.state.autoCamera);
    const keep2 = await at('Keep skiers in view');
    const chat2 = await at('Chat');
    ok(!off && !!keep2 && keep2.y === keep.y && chat2?.y === chat.y, 'switched off, it stays in its place and Chat stays put');
    await page.touchscreen.tap(keep.x + keep.width / 2, keep.y + keep.height / 2);
    await page.waitForTimeout(800);
    await shot('3-second-tap');
    ok(await page.evaluate(() => window.corduroyStore.state.panel) !== 'chat', 'a second tap in the same place does not open Chat');
  }, { autoCamera: true });
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(cleanup);
