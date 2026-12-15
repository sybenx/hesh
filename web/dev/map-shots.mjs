// Phone-size screenshots of the map side of the Hesh redesign, against the
// mock, headless: a watcher's live map, every recording card inside the app
// (window.CorduroyApp faked), a rider, a group, chat, replay, the map menu,
// a run's card, runs and lifts, and a photo.
//   npm run build && node dev/map-shots.mjs [out-dir] [only...]
// Starts the mock and one headless Chromium, and always closes both.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(process.argv[2] ?? join(here, '..', 'docs', 'screenshots', 'redesign'));
const ONLY = process.argv.slice(3);
const want = (g) => !ONLY.length || ONLY.includes(g);
const PORT = 8790 + Math.floor(Math.random() * 100);
const BASE = `http://localhost:${PORT}`;
mkdirSync(OUT, { recursive: true });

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

const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US', timezoneId: 'America/Denver' };
const ok = (cond, what) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${what}`); if (!cond) process.exitCode = 1; };

/** A fake Android app: the tracker state, and a log of what the page asked for. */
function fakeApp(tracker) {
  return `
    window.__calls = [];
    window.__tracker = ${JSON.stringify(tracker)};
    window.CorduroyApp = {
      trackerState: () => JSON.stringify(window.__tracker),
      start: () => window.__calls.push('start'),
      stop: () => window.__calls.push('stop'),
      startAnyway: () => window.__calls.push('startAnyway'),
      openLocationSettings: () => window.__calls.push('openLocationSettings'),
      openSetup: () => window.__calls.push('openSetup'),
      openStatus: (id) => window.__calls.push('openStatus:' + id),
    };`;
}
const T0 = { v: 1, state: 'idle', resort_id: null, since_ms: null, stop_reason: null, stopped_at_ms: null, battery_pct: 64, charging: false, low_power: false, day_ends_at_ms: null, setup_needed: false };

async function session(name, { app, token = true, path = '/' } = {}, fn = async () => {}) {
  const ctx = await browser.newContext(PHONE);
  if (app) await ctx.addInitScript(fakeApp({ ...T0, ...app }));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  const shot = async (label, wait = 700) => {
    await page.waitForTimeout(wait);
    const file = join(OUT, `${name}${label ? '-' + label : ''}.png`);
    await page.screenshot({ path: file });
    console.log('saved', file);
  };
  try {
    await page.goto(BASE + path + (token ? '#token=dev-token' : ''), { waitUntil: 'load' });
    await page.waitForSelector('.rdot, .rgroup', { timeout: 20_000 }).catch(() => {});
    await page.waitForTimeout(2500);
    await fn(page, shot);
    ok(!errors.length, `${name}: no page errors${errors.length ? '\n  ' + errors.join('\n  ') : ''}`);
  } finally {
    await ctx.close();
  }
}
const setState = (page, patch) => page.evaluate((p) => window.corduroyStore.update(p), patch);
const tracker = (page, t) => page.evaluate((t) => window.Corduroy.onTrackerState(JSON.stringify({ ...window.__tracker, ...t })), t);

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

  if (want('watch')) await session('watch-live', { token: false }, async (page, shot) => {
    await shot('');
    ok(await page.locator('.start-btn').count() === 0, 'browser: no Start card');
    ok(await page.locator('button[aria-label="More"]').count() === 1, 'watcher: More in the top bar');
  });

  if (want('start')) await session('app-start', { app: {} }, async (page, shot) => {
    await shot('');
    // Today stays reachable under Start skiing: rewind opens the full timeline, LIVE brings Start back.
    ok(await page.locator('.rec-card .tl-mini .slider').count() === 1, 'Start card: the slider for today is under it');
    await page.locator('.tl-mini button[aria-label="Rewind 15 minutes"]').click();
    await page.waitForSelector('button[aria-label="Back 15 minutes"]', { timeout: 5000 }).catch(() => {});
    ok(await page.locator('.start-btn').count() === 0 && await page.locator('button[aria-label="Play the replay"]').count() === 1, 'rewinding from the Start card opens the full timeline');
    await shot('rewound');
    await page.locator('.live-btn').click();
    await page.waitForSelector('.start-btn', { timeout: 5000 }).catch(() => {});
    ok(await page.locator('.start-btn').count() === 1, 'LIVE brings Start skiing back');
    await page.locator('.start-btn').click();
    ok((await page.evaluate(() => window.__calls)).includes('start'), 'Start skiing calls CorduroyApp.start');
    await tracker(page, { state: 'waiting', since_ms: Date.now() });
    await page.waitForSelector('.wait-dot');
    await shot('waiting');
    await page.locator('.rec-row .btn', { hasText: 'Cancel' }).click();
    ok((await page.evaluate(() => window.__calls)).includes('stop'), 'Cancel calls CorduroyApp.stop');
  });

  if (want('cards')) await session('app-cards', { app: { state: 'recording', since_ms: Date.now() - 3 * 3600_000, battery_pct: 18, low_power: true } }, async (page, shot) => {
    await page.waitForSelector('.top-card');
    await shot('battery-saver');
    await tracker(page, { state: 'stopped', stop_reason: 'low_battery', stopped_at_ms: Date.now(), battery_pct: 9, low_power: false });
    await shot('battery-stop');
    const firstChip = () => page.evaluate(() => { const c = document.querySelector('.strip .chip'); const r = c?.getBoundingClientRect(); return r && r.left >= 0 ? c.textContent : null; });
    ok((await firstChip())?.includes('battery'), 'my own news shows first in the strip');
    await page.locator('.top-card .btn', { hasText: 'Start anyway' }).click();
    ok((await page.evaluate(() => window.__calls)).includes('startAnyway'), 'Start anyway calls CorduroyApp.startAnyway');
    await tracker(page, { state: 'stopped', stop_reason: 'location_off', stopped_at_ms: Date.now() - 20 * 60_000, battery_pct: 52 });
    await shot('location-off');
    ok((await firstChip())?.includes('location off'), 'strip: my chip says location off');
    await tracker(page, { state: 'stopped', stop_reason: 'day_over', since_ms: Date.now() - 6 * 3600_000, stopped_at_ms: Date.now() - 5 * 60_000, battery_pct: 40 });
    await shot('auto-stopped');
    ok(await page.locator('.rec-card', { hasText: 'Recording stopped' }).count() === 1, 'a real end-of-day stop says Recording stopped');
    ok(await page.locator('.rec-card .tl-mini .slider').count() === 1, 'stopped card: the slider for today is under it');
    await tracker(page, { state: 'recording', stop_reason: null, stopped_at_ms: null, low_power: false });
    await setState(page, { panel: 'stop' });
    await shot('stop-confirm');
  });

  if (want('limits')) await session('app-limits', { app: { state: 'recording', since_ms: Date.now() - 3600_000, battery_pct: 71, limited: true, alerts_off: true } }, async (page, shot) => {
    await page.waitForSelector('.top-card');
    await shot('limited');
    ok(await page.locator('.top-card', { hasText: 'Your phone may stop Hesh recording' }).count() === 1, 'limited: its card shows while recording');
    await page.locator('.top-card .btn', { hasText: 'Not now' }).click();
    await page.waitForTimeout(300);
    await shot('alerts-off');
    ok(await page.locator('.top-card', { hasText: 'Turn on notifications' }).count() === 1, 'no notifications: asked next');
    await page.locator('.top-card .btn', { hasText: 'Allow notifications' }).click();
    ok((await page.evaluate(() => window.__calls)).includes('openSetup'), 'Allow notifications opens the app setup');
    await tracker(page, { state: 'idle', limited: true, alerts_off: false });
    ok(await page.locator('.top-card', { hasText: 'may stop Hesh' }).count() === 0, 'limited: nothing while not recording');
    await tracker(page, { state: 'idle', limited: false, alerts_off: false, only_open: true });
    await shot('only-open');
    // Android 0.6.0 sends no only_open: worked out from what it does send, and only when notifications and battery are fine.
    const old = (o) => page.evaluate((x) => window.Corduroy.onTrackerState(JSON.stringify({ v: 1, state: 'idle', ...x })), o);
    const card = page.locator('.top-card', { hasText: "Hesh can't start by itself" });
    await old({ setup_needed: true, alerts_off: true, limited: false });
    await page.waitForTimeout(200);
    ok(await card.count() === 0, 'old app, notifications missing: not blamed on location');
    await old({ setup_needed: true });
    await page.waitForTimeout(200);
    ok(await card.count() === 0, 'older app that says too little: no guess');
    await old({ setup_needed: true, alerts_off: false, limited: false });
    await page.waitForTimeout(200);
    ok(await card.count() === 1, 'old app, only location missing: the card shows');
    ok(await page.locator('.top-card', { hasText: "Hesh can't start by itself" }).count() === 1, 'location only while open: says so before the day, not after');
    await page.locator('.top-card .btn', { hasText: 'Fix it' }).click();
    ok((await page.evaluate(() => window.__calls)).filter((c) => c === 'openSetup').length === 2, 'Fix it opens the app setup');
  });

  if (want('live')) await session('live', { app: { state: 'recording', since_ms: Date.now() - 3600_000 } }, async (page, shot) => {
    await shot('');
    // A rider's card from the strip.
    const meName = await page.evaluate(() => window.corduroyStore.state.me?.rider.name);
    const chip = page.locator('.strip .chip').filter({ hasNotText: 'You' }).filter({ hasNotText: meName ?? '\u0000' }).first();
    await chip.click();
    await page.waitForSelector('.card.sheet');
    await shot('rider');
    await page.locator('.card.sheet .icon-btn[aria-label="Close"]').click();
    // Chat over the map.
    await page.locator('.ctl[aria-label^="Chat"]').click();
    await page.waitForSelector('.composer');
    await shot('chat');
    // Tapping the map beside the messages closes the chat.
    await page.locator('.chat-close').click({ position: { x: 360, y: 560 } });
    await page.waitForTimeout(300);
    ok(await page.locator('.composer').count() === 0, 'tapping the map closes the chat');
    // The map menu.
    await setState(page, { panel: 'menu' });
    await shot('map-menu');
    await setState(page, { panel: 'status' });
    await shot('runs-lifts');
    await setState(page, { panel: null });
  });

  if (want('together')) await session('together', { app: { state: 'recording', since_ms: Date.now() - 3600_000 } }, async (page, shot) => {
    // Zoom out until riders merge into a bubble.
    for (let z = 0; z < 6 && !(await page.locator('.rgroup').count()); z++) {
      await page.evaluate(() => window.corduroyMap.setZoom(window.corduroyMap.getZoom() - 1));
      await page.waitForTimeout(700);
    }
    ok(await page.locator('.rgroup').count() > 0, 'riders close together merge into one bubble');
    await shot('merged');
    if (await page.locator('.rgroup').count()) {
      // The bubble moves with every ping; don't wait for it to hold still.
      await page.locator('.rgroup').first().click({ force: true });
      await page.waitForSelector('.follow-banner');
      await shot('following');
    }
  });

  if (want('trail')) await session('trail', { app: { state: 'recording', since_ms: Date.now() - 3600_000 } }, async (page, shot) => {
    // Tap the middle of a named run.
    const pt = await page.evaluate(() => {
      const m = window.corduroyMap;
      const fs = m.queryRenderedFeatures(undefined, { layers: ['runs', 'lifts'] }).filter((f) => f.properties.name && f.geometry.type === 'LineString');
      // The point farthest from dots, photo pins and their labels.
      const busy = [...document.querySelectorAll('.rdot, .rgroup, .mpin')].map((e) => e.getBoundingClientRect());
      const gap = (p) => Math.min(999, ...busy.map((r) => Math.hypot(Math.max(r.left - p.x, 0, p.x - r.right), Math.max(r.top - p.y, 0, p.y - r.bottom))));
      let best = null;
      for (const f of fs) {
        for (const c of f.geometry.coordinates) {
          const p = m.project(c);
          if (p.x < 30 || p.x > 320 || p.y < 170 || p.y > 620) continue;
          const g = gap(p);
          if (!best || g > best.g) best = { x: p.x, y: p.y, g };
        }
      }
      return best && best.g > 10 ? best : null;
    });
    ok(!!pt, 'a run or lift is on screen to tap');
    if (pt) {
      await page.mouse.click(pt.x, pt.y);
      await page.waitForSelector('.trail-card', { timeout: 3000 }).catch(() => {});
      ok(await page.locator('.trail-card').count() === 1, 'tapping a run or lift opens its card');
      await shot('');
    }
  });

  if (want('replay')) await session('replay', { app: { state: 'recording', since_ms: Date.now() - 3600_000 } }, async (page, shot) => {
    await page.locator('button[aria-label="Rewind 15 minutes"]').click();
    await page.locator('button[aria-label="Back 15 minutes"]').click();
    await page.locator('button[aria-label="Back 15 minutes"]').click();
    await shot('');
    const before = await page.evaluate(() => window.corduroyStore.state.viewTime);
    await page.locator('button[aria-label="Play the replay"]').click();
    await page.waitForTimeout(1200);
    const after = await page.evaluate(() => window.corduroyStore.state.viewTime);
    ok(after === null || after > before, 'play moves the replay forward');
    await page.locator('button[aria-label="Pause the replay"]').click().catch(() => {});
    await shot('playing', 200);
    const pin = page.locator('.mpin').first();
    if (await pin.count()) { await pin.click(); await page.waitForSelector('.viewer'); await shot('photo'); }
  });
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(cleanup);
