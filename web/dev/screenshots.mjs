// Headless screenshots and behaviour checks of the built map against the mock.
//   npm run build && npm run shots          (all)
//   npm run shots -- replay chat            (only the named groups)
// Starts the mock (one at a time), drives headless Chromium, and always shuts
// both down, also on failure.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, '..', 'docs', 'screenshots');
const PORT = 8790 + Math.floor(Math.random() * 100);
const BASE = `http://localhost:${PORT}`;
const ONLY = process.argv.slice(2);
const want = (g) => !ONLY.length || ONLY.includes(g);
mkdirSync(OUT, { recursive: true });

let mock = null;
let browser = null;

async function startMock(scenario, extra = {}) {
  mock = spawn(process.execPath, [join(here, 'mock-server.mjs')], {
    env: { ...process.env, PORT: String(PORT), MOCK_SCENARIO: scenario, MOCK_PING_MS: '1500', MOCK_DAY_UPDATED_MS: '4000', MOCK_LIVE_MEDIA_MS: '600000', ...extra },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('mock did not start')), 30_000);
    mock.stdout.on('data', (d) => { if (String(d).includes('mock Corduroy')) { clearTimeout(t); resolve(); } });
    mock.on('exit', (c) => reject(new Error('mock exited ' + c)));
  });
}
function stopMock() {
  if (mock && mock.exitCode === null) mock.kill('SIGTERM');
  mock = null;
}
async function cleanup() {
  try { await browser?.close(); } catch { /* already gone */ }
  browser = null;
  stopMock();
}
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });
process.on('SIGTERM', async () => { await cleanup(); process.exit(143); });

const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const DESKTOP = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };
const ok = (cond, what) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${what}`); if (!cond) process.exitCode = 1; };

/** Open a page, run fn(page, shot), close the context. */
async function session(name, ctxOpts, path, fn, { map = true, setup } = {}) {
  const ctx = await browser.newContext({ ...ctxOpts, locale: 'en-US', timezoneId: 'America/Denver' });
  if (setup) await setup(ctx);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  const shot = async (label, wait = 700) => {
    await page.waitForTimeout(wait);
    const file = join(OUT, `${name}-${label}.png`);
    await page.screenshot({ path: file });
    console.log('saved', file);
  };
  try {
    await page.goto(BASE + path, { waitUntil: 'load' });
    if (map) {
      await page.waitForSelector('.rdot', { timeout: 20_000 }).catch(() => {});
      await page.waitForTimeout(2200);
    }
    await fn(page, shot, ctx);
    if (errors.length) console.log(`[${name}] page errors:\n  ` + errors.join('\n  '));
  } finally {
    await ctx.close();
  }
}

// A rider's card takes the strip's place (redesign): close it before the next chip.
async function tapChip(page, rider) {
  const close = page.locator('.card.sheet .icon-btn[aria-label="Close"]');
  if (await close.count()) { await close.click(); await page.waitForTimeout(300); }
  const chip = page.locator('.chip', { hasText: rider }).first();
  // The strip is always there; with a card open over it, tap the dot.
  if (await chip.waitFor({ timeout: 2000 }).then(() => true, () => false)) await chip.click();
  else await page.locator('.rdot', { has: page.locator('.rdot-label b', { hasText: rider }) }).first().dispatchEvent('click');
}
/** Drag the timeline to a fraction of the day. */
async function dragTo(page, frac) {
  // Live there's no slider (2026-12-07): Replay the day, paused, brings it.
  if (!(await page.locator('.slider').count())) {
    await page.locator('[aria-label="Replay the day"]').first().click();
    await page.locator('[aria-label="Pause the replay"]').first().click();
    await page.locator('.slider').waitFor({ timeout: 5000 });
  }
  // The slider covers one run; the rows under it cover the whole day.
  const rows = page.locator('.ev-rows.can-slide .ev-track').first();
  const box = await ((await rows.count()) ? rows : page.locator('.slider')).boundingBox();
  const y = box.y + box.height * 0.62;
  await page.mouse.move(box.x + box.width - 2, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * frac, y, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(300);
}

// Viewport units (vh, dvh, svh) can be 0 inside the Android app's WebView and
// collapsed every sheet there; the built CSS must not use them.
{
  const { readdirSync, readFileSync } = await import('node:fs');
  const dir = join(here, '..', 'dist', 'assets');
  const css = readdirSync(dir).filter((f) => f.endsWith('.css')).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
  const units = css.match(/[0-9.]+[ds]?v[hw]\b/g) ?? [];
  ok(units.length === 0, `no viewport units in the built CSS (${units.length})`);
}

try {
  browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  await startMock('full');

  if (want('live')) {
    // Keep skiers in view keeps everyone skiing in view together, not one at a time.
    await session('phone', PHONE, '/', async (page, shot) => {
      const btn = page.locator('.controls button[aria-label="Keep skiers in view"]');
      if ((await btn.getAttribute('aria-pressed')) !== 'true') await btn.click();
      await page.waitForTimeout(4000);
      const ids = await page.evaluate(() => window.corduroyStore.state.followIds.length);
      ok(ids >= 3, `Keep skiers in view keeps everyone skiing in view (${ids})`);
      ok(await page.locator('.follow-banner', { hasText: 'Keeping everyone skiing in view' }).count() === 1, 'the banner says it keeps everyone skiing');
      await page.waitForTimeout(8000);
      ok(await page.evaluate(() => window.corduroyStore.state.followIds.length) === ids, 'still everyone a few seconds later');
      await shot('keep-everyone', 300);
      await btn.click();
    });
    await session('phone', PHONE, '/', async (page, shot) => {
      await shot('live');
      await tapChip(page, 'Theo');
      await shot('rider', 1500);
      await page.locator('.sheet-body').evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await shot('rider-day', 400);
      await tapChip(page, 'Ava');
      await shot('stale', 1500);
    });
    // Photos: everyone's, every trip, from the button over Chat.
    await session('phone', PHONE, '/#token=dev-token', async (page, shot) => {
      const order = await page.locator('.controls .ctl').evaluateAll((e) => e.map((x) => x.getAttribute('aria-label')));
      ok(order[order.findIndex((x) => /^Chat/.test(x)) - 1] === 'Photos', 'Photos sits just over Chat');
      await page.locator('.ctl[aria-label="Photos"]').click();
      await page.locator('.ph-trip').nth(1).waitFor({ timeout: 15_000 });
      ok(JSON.stringify(await page.locator('.ph-trip h2').allInnerTexts()) === '["Juniper Ridge","Cedar Basin"]', 'every trip, newest first');
      ok((await page.locator('.ph-trip').first().locator('h3').allInnerTexts()).join() === 'Today,Yesterday', 'by day, newest first');
      const n = await page.locator('.ph-trip').first().locator('li').count();
      const save = page.locator('.ph-trip').first().locator('.save-all');
      ok(await save.innerText().then((t) => t.trim()) === `Save all ${n}` && !/rider=|days/.test(await save.getAttribute('href')), "Save all is the whole trip's, everyone's");
      await shot('photos', 600);
      const old = page.locator('.ph-trip').nth(1).locator('li button').first();
      await old.scrollIntoViewIfNeeded();
      const y = await page.locator('.en-scroll').evaluate((e) => e.scrollTop);
      await old.click();
      await page.waitForTimeout(500);
      ok(/, \d+:\d+/.test(await page.locator('.viewer-who small').innerText()), "an older trip's photo says its day");
      await shot('photos-open', 600);
      ok(/ of 5$/.test(await page.locator('.viewer-count').innerText()), 'and steps through its own trip, as many as Save all says');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      ok(await page.locator('.ph-page').count() === 1 && Math.abs(await page.locator('.en-scroll').evaluate((e) => e.scrollTop) - y) < 2, 'closing a photo goes back to the same place in Photos');
      await page.evaluate(() => { window.Corduroy.back(); });
      await page.waitForTimeout(300);
      ok(await page.locator('.ph-page').count() === 0, 'Back closes Photos');
      await page.locator('.en-me').click();
      ok(await page.locator('.yb-save, .am-block').count() === 0, 'Your day has no Add or Save');
    });
    // Someone just watching: the photos, and nothing to add.
    await session('phone', PHONE, '/', async (page) => {
      await page.locator('.ctl[aria-label="Photos"]').click();
      await page.locator('.ph-trip').first().waitFor({ timeout: 15_000 });
      ok(await page.locator('.ph-add').count() === 0 && await page.locator('.save-all').count() > 0, 'watching: Save all, no Add');
    });
    // A rider's photos from the whole trip: the first row peeks under the buttons, pull up for all.
    await session('phone', PHONE, '/', async (page, shot) => {
      await tapChip(page, 'Theo');
      await page.locator('.rider-photos img').first().waitFor({ timeout: 15000 }).catch(() => {});
      ok(await page.locator('.rider-photos li').count() >= 9, "Theo's card shows his photos from the whole trip");
      ok(await page.locator('.metrics .save-all').count() === 1, 'Save all sits on the battery line');
      const sheet = page.locator('.card.sheet');
      const restH = (await sheet.boundingBox()).height;
      const grid = await page.locator('.rider-photos').boundingBox();
      const card = await sheet.boundingBox();
      ok(grid.y < card.y + card.height && grid.y + 30 < card.y + card.height + 8, 'the first photos peek out under the buttons');
      ok(/^photos( and videos)? · \d+$/i.test(await page.locator('.rp-head').innerText()), 'the photos have a heading with how many');
      await shot('rider-photos', 600);
      await page.locator('.sheet-body').evaluate((el) => { el.scrollTop = 40; el.dispatchEvent(new Event('scroll')); });
      // A busy machine can take a moment to grow the card: wait for it rather than a fixed time.
      const grew = await page.waitForFunction((h) => (document.querySelector('.card.sheet')?.getBoundingClientRect().height ?? 0) > h + 100, restH, { timeout: 5000 }).then(() => true, () => false);
      ok(grew, 'scrolling into the photos pulls the card up');
      await page.locator('.sheet-body').evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await shot('rider-photos-up', 500);
      await page.locator('.rider-photos button').first().click();
      await shot('rider-photo-open', 800);
      ok(/of 9/.test(await page.locator('.viewer-count').innerText().catch(() => '')), 'the viewer steps through all of his photos');
      await page.keyboard.press('Escape');
      await page.locator('.sheet-body').evaluate((el) => { el.scrollTop = 0; });
      const b0 = await page.locator('.sheet-body').boundingBox();
      await page.mouse.move(b0.x + b0.width / 2, b0.y + 40);
      await page.mouse.wheel(0, -120);
      await page.waitForTimeout(600);
      ok(Math.abs((await sheet.boundingBox()).height - restH) < 4, 'back at the top the card settles again');
      // Only a few photos (Maya's 4): pulled up it all fits, and it must stay up, not bounce.
      await tapChip(page, 'Maya');
      await page.locator('.rider-photos img').first().waitFor({ timeout: 5000 }).catch(() => {});
      const body = await page.locator('.sheet-body').boundingBox();
      await page.mouse.move(body.x + body.width / 2, body.y + body.height - 30);
      for (let k = 0; k < 6; k++) { await page.mouse.wheel(0, 120); await page.waitForTimeout(60); }
      await page.waitForTimeout(1200);
      ok(await page.locator('.card.sheet.pulled').count() === 1, 'a few photos: pulled up, the card stays up');
      const last = await page.locator('.rider-photos li').last().boundingBox();
      const c2 = await sheet.boundingBox();
      ok(last && last.y + last.height <= c2.y + c2.height + 1, 'a few photos: the last one shows whole');
      const save = await page.locator('.save-all').boundingBox();
      ok(save && save.y >= c2.y && save.y + save.height <= c2.y + c2.height, 'pulled up, Save all stays in view');
      await shot('rider-photos-few', 400);
      for (let k = 0; k < 3; k++) { await page.mouse.wheel(0, -120); await page.waitForTimeout(60); }
      await page.waitForTimeout(600);
      ok(await page.locator('.card.sheet.pulled').count() === 0, 'a few photos: scrolling back down lets it settle');
    });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await shot('live');
      await tapChip(page, 'Maya');
      await shot('rider', 1500);
    });
  }

  // Around town (contract 0.9.24): a dot close by, a town's name, how far away.
  if (want('around')) {
    stopMock();
    await startMock('full', { MOCK_AROUND: '1' });
    await session('phone', PHONE, '/', async (page, shot) => {
      await shot('around', 1500);
      const strip = await page.locator('.strip, nav').first().innerText().catch(() => '');
      const text = strip || (await page.locator('body').innerText());
      ok(/In Avon/.test(text), 'around: a rider farther out shows the town\'s name');
      ok(/Heading back · 16 mi · about 25 min/.test(text), 'around: a rider driving back shows how far');
      await tapChip(page, 'Jun');
      await shot('around-dot', 1500);
    });
    // Phones still checking in, positions from a while ago: the time is the position's, not the check-in's.
    stopMock();
    await startMock('full', { MOCK_AROUND: 'old' });
    await session('phone', PHONE, '/', async (page, shot) => {
      await shot('around-old', 1500);
      const text = await page.locator('.strip').first().innerText();
      ok(/4 h 40 min ago/.test(text), 'around: an old spot says when they were there, not when the phone checked in');
      ok(!/\b1 min ago/.test(text), 'around: no check-in time passes for a position');
      ok(/Off the slopes · seen 12 min ago/.test(text), 'around: an older dot off the slopes says how old');
      ok(/In Avon · seen 14 min ago/.test(text), 'around: an older town says how old');
      const tags = (await page.locator('.rdot-label').allTextContents()).join(' | ');
      ok(/6 min ago/.test(tags), `around: an old spot on a break says how old (${tags})`);
      await tapChip(page, 'Jun');
      await shot('around-old-dot', 1500);
    });
    // Towns on the drive home (0.9.25).
    stopMock();
    await startMock('full', { MOCK_AROUND: 'drive' });
    await session('phone', PHONE, '/', async (page, shot) => {
      await shot('around-drive', 1200);
      const text = await page.locator('.strip').first().innerText();
      for (const w of ['In Frisco', 'Near Silverthorne', 'In Idaho Springs · seen 11 min ago', '87 mi from Juniper Ridge']) ok(text.includes(w), `around: the drive home says "${w}"`);
    });
    await session('phone', PHONE, '/#token=dev-token', async (page, shot) => {
      await page.waitForTimeout(1500);
      const away = () => page.evaluate(() => window.corduroyMap.getCenter().lng);
      ok(Math.abs(await away() + 113.1) < 0.2, 'road: the map still opens on the mountain');
      await page.locator('.chip', { hasText: 'Idaho Springs' }).click();
      await page.waitForFunction(() => window.corduroyMap.getLayer('far-roads') && window.corduroyMap.areTilesLoaded(), undefined, { timeout: 15000 });
      await page.waitForTimeout(1800);
      ok(Math.abs(await away() + 105.513) < 0.3, 'road: tapping someone driving goes to them');
      await shot('road', 500);
      await page.locator('[aria-label="Close"]').first().click();
      await page.waitForTimeout(1800);
      await shot('road-all', 300);
      ok(await page.locator('.rgroup').count() === 1, 'road: closing shows everyone on the road, a shared car as one');
      await page.getByRole('button', { name: 'Back to the mountain' }).click();
      await page.waitForTimeout(1800);
      ok(Math.abs(await away() + 113.1) < 0.2 && await page.getByRole('button', { name: 'Back to the mountain' }).count() === 0, 'road: one tap goes back to the mountain');
      await page.locator('.chip', { hasText: 'Leo' }).click();
      await page.waitForTimeout(2200);
      await shot('road-empty', 300);
      await page.mouse.click(60, 150);
      await page.locator('[aria-label="Close"]').first().click().catch(() => {});
      await page.waitForTimeout(1500);
      await page.locator('[role=slider], input[type=range]').first().focus();
      for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowLeft');
      await page.waitForTimeout(2200);
      ok(Math.abs(await away() + 113.1) < 0.2, 'road: looking back goes to the mountain');
    });
    // The group's places.
    stopMock();
    await startMock('full', { MOCK_AROUND: 'spots' });
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.waitForTimeout(2500);
      ok(await page.locator('.spin').count() === 0 && !/condo|clubhouse/i.test(await page.locator('body').innerText()), 'places: a watcher sees no pins and no names');
    });
    await session('phone', PHONE, '/#token=dev-token', async (page, shot) => {
      await shot('places', 1200);
      const text = await page.locator('.strip').first().innerText();
      ok(/At the condo since /.test(text), 'places: says who is at the condo and since when');
      ok(/Near the condo/.test(text), 'places: only near when the phone cannot tell');
      ok(/At the clubhouse/.test(text), 'places: says who is at the clubhouse');
      ok(await page.locator('.spin').count() === 2, 'places: both pins show');
      // A slow drag, on a phone too busy to notice at first, only moves the map.
      const cdp0 = await page.context().newCDPSession(page);
      const at = (type, x, y) => cdp0.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
      await at('touchStart', 200, 520);
      void page.evaluate(() => { const t = performance.now(); while (performance.now() - t < 900); });
      for (let i = 1; i <= 8; i++) await at('touchMove', 200, 520 - i * 8);
      await at('touchEnd');
      await page.waitForTimeout(900);
      ok(await page.locator('.spot-card').count() === 0, 'places: dragging the map never adds one');
      // Hold a finger on the map, name it, save.
      const cdp = await page.context().newCDPSession(page);
      const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
      await touch('touchStart', 60, 560);
      await page.waitForTimeout(1100);
      await touch('touchEnd');
      await page.locator('.spot-card input').waitFor({ timeout: 3000 });
      ok(await page.evaluate(() => document.activeElement?.matches('.spot-card input')), 'places: the name box is ready to type in');
      await page.locator('.spot-card input').fill('Car');
      await shot('places-new', 500);
      await page.getByRole('button', { name: 'Save' }).click();
      await page.waitForTimeout(400);
      ok(await page.locator('.spin', { hasText: 'Car' }).count() === 1 && await page.locator('.spot-card').count() === 0, 'places: holding the map adds one');
      await page.locator('.spin', { hasText: 'Car' }).click();
      await shot('places-edit', 400);
      await page.getByRole('button', { name: 'Delete' }).click();
      await page.getByRole('button', { name: 'Yes, delete for everyone' }).click();
      await page.waitForTimeout(400);
      ok(await page.locator('.spin', { hasText: 'Car' }).count() === 0, 'places: and deletes it');
      await page.locator('[aria-label="Map look, offline and runs"]').click();
      await shot('places-menu', 400);
      await page.getByRole('button', { name: 'Add a place' }).click();
      await page.waitForTimeout(400);
      ok(await page.locator('.spot-card').count() === 1, 'places: the map menu adds one too');
    });
    stopMock();
    await startMock('full');
  }

  if (want('tv')) {
    // Play on a TV: Lazy mode, or Highlights of a day or the whole trip.
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.locator('[aria-label="Map look, offline and runs"]').click();
      await page.getByRole('button', { name: 'Play on a TV' }).click();
      await page.locator('.tv-pick').waitFor({ timeout: 5000 });
      ok(await page.getByRole('button', { name: /Lazy mode/ }).count() === 1, 'Play on a TV offers Lazy mode');
      ok(await page.locator('.tv-pick-day', { hasText: 'Today' }).count() === 1, 'Highlights offers today');
      ok(await page.locator('.tv-pick-day', { hasText: 'Whole trip' }).count() === 1, 'Highlights offers the whole trip');
      await shot('tv-pick', 400);
    });
    const TV = { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 };
    await session('tv', TV, '/?tv=trip', async (page, shot) => {
      await page.locator('.tv-view').waitFor({ timeout: 15_000 });
      // The whole trip: catch a run from its first frame to its last, and a photo.
      const clocks = [];
      let photo = false, runSeen = false, moment = null, firstAt = 0, lastAt = 0, ended = false;
      const until = Date.now() + 240_000;
      while (Date.now() < until && !(photo && runSeen)) {
        const now = await page.evaluate(() => ({
          tag: document.querySelector('.tv-third .tv-tag')?.textContent ?? null,
          name: document.querySelector('.tv-third .tv-name span')?.textContent ?? null,
          clock: document.querySelector('.tv-clock')?.textContent ?? null,
        }));
        const key = now.name && now.clock && now.tag !== "Everyone's day" ? `${now.tag}|${now.name}` : null;
        if (key && moment === null) { moment = key; firstAt = Date.now(); await shot('tv-run-start', 0); }
        if (moment !== null && !runSeen) {
          if (key === moment) { clocks.push(now.clock); lastAt = Date.now(); }
          else { runSeen = true; ended = true; }
        }
        if (!photo && await page.locator('.tv-photo-img').count()) {
          await page.waitForTimeout(800);
          const fit = await page.locator('.tv-photo-img').first().evaluate((el) => getComputedStyle(el).objectFit);
          ok(fit === 'contain', 'a photo shows whole on the TV');
          await page.waitForTimeout(1500);
          const full = await page.locator('.tv-photo-full.is-shown').evaluate((el) => el.currentSrc || el.src).catch(() => '');
          ok(/original/.test(full), 'the TV shows the full-size photo or video, not the preview');
          await shot('tv-photo', 0);
          photo = true;
        }
        await page.waitForTimeout(250);
      }
      ok(photo, 'the day\'s highlights show a photo');
      ok(ended, `a run plays through (${moment})`);
      const secs = (lastAt - firstAt) / 1000;
      console.log(`run on screen ${secs.toFixed(1)} s; clock ${clocks[0]} to ${clocks[clocks.length - 1]}`);
      ok(secs >= 15, 'a run stays on screen long enough to watch');
      ok(new Set(clocks.slice(0, 3)).size === 1, 'the run waits for the camera before it rolls');
    });
    await session('tv', TV, '/?tv=highlights', async (page) => {
      // A day's highlights play once, then lazy mode: live while someone's out.
      await page.locator('.tv-view').waitFor({ timeout: 15_000 });
      await page.locator('.tv-progress').waitFor({ timeout: 15_000 });
      ok(await page.locator('.tv-live').waitFor({ timeout: 240_000 }).then(() => true, () => false), 'a day\'s highlights end in lazy mode');
    });
    await session('tv', TV, '/?tv', async (page, shot) => {
      await page.locator('.tv-view').waitFor({ timeout: 15_000 });
      await page.waitForTimeout(3000);
      ok(await page.locator('.tv-progress').count() === 0, 'lazy mode has no progress bar');
      await shot('tv-lazy', 0);
    });
  }

  if (want('moments')) {
    // 0.9.8: a moment card over the live map, one kind after another, and Watch.
    stopMock();
    await startMock('full', { MOCK_MOMENT_MS: '4000', MOCK_DAY_UPDATED_MS: '600000' });
    await session('phone', PHONE, '/', async (page, shot) => {
      // The mock sends each kind in turn every 4 s: catch each card as it shows.
      const labels = { 'Big air': 'air', 'First blue run': 'first', 'New top speed': 'top-speed', 'Made it down': 'made-it-down', 'Met up': 'met-up', 'downhill today': 'milestone' };
      const seen = [];
      const until = Date.now() + 45_000;
      while (Object.keys(labels).length > seen.length && Date.now() < until) {
        const card = page.locator('.moment-card');
        const text = (await card.count()) ? (await card.innerText()).replace(/\s+/g, ' ').trim() : '';
        const key = Object.keys(labels).find((k) => text.includes(k));
        if (key && !seen.some((x) => x.includes(key))) {
          seen.push(text);
          await page.screenshot({ path: join(OUT, `phone-moment-${labels[key]}.png`) });
        }
        await page.waitForTimeout(400);
      }
      console.log('moment cards:\n  ' + seen.join('\n  '));
      ok(seen.length === Object.keys(labels).length, 'each kind of moment shows its own card');
      await page.locator('.moment-card').waitFor({ timeout: 10_000 });
      await page.locator('.moment-watch').click();
      await page.waitForTimeout(800);
      // One rider: their card, playing; several: the timeline, looking back.
      ok(await page.getByRole('button', { name: 'Pause' }).count() > 0 || await page.locator('.live-btn.is-lit').count() === 1, 'Watch plays the moment back');
      ok(await page.locator('.moment-card').count() === 0, 'the card goes once Watch is tapped');
      await shot('moment-watch', 500);
    });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await page.locator('.moment-card').waitFor({ timeout: 10_000 });
      await shot('moment', 300);
      ok(true, 'card shows on a wide screen');
    });
    stopMock();
    await startMock('full');
  }

  if (want('wrecks')) {
    // Wrecks (0.9.23): a pin where each happened and a burst on the day slider, like photos; a tap plays it.
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.waitForTimeout(1500);
      ok(await page.locator('.wpin').count() === 2, `a pin for each wreck so far (${await page.locator('.wpin').count()})`);
      ok(await page.locator('.dot-mark.is-wreck').count() === 2, 'a burst on the day slider for each wreck');
      ok(await page.locator('.strip .chip').count() > 0, 'the rider strip still shows');
      ok((await page.locator('.wpin').first().getAttribute('aria-label') ?? '').startsWith('Wreck: '), 'a wreck pin says whose wreck and when');
      await shot('wrecks', 600);
      // The pin itself (one can sit under its rider's dot, like a photo's).
      await page.evaluate(() => document.querySelector('.wpin').click());
      await page.waitForTimeout(400);
      const st = await page.evaluate(() => ({ t: window.corduroyStore.state.viewTime, playing: window.corduroyStore.state.playing, starts: window.corduroyStore.state.moments.filter((x) => x.kind === 'wreck').map((x) => x.start) }));
      ok(st.playing && st.starts.some((t0) => st.t !== null && st.t >= t0 && st.t < t0 + 15_000), `tapping a wreck pin plays it from just before (${st.t}, ${st.starts})`);
      // Its pin shows once the replay reaches the moment it happened.
      const shown = await page.waitForFunction(() => document.querySelectorAll('.wpin').length >= 1, null, { timeout: 15_000 }).then(() => true, () => false);
      ok(shown, 'the wreck pin appears as the replay reaches it');
      ok(await page.evaluate(() => { const s = window.corduroyStore.state; return s.following && s.followIds.length === 1 && s.moments.some((x) => x.kind === 'wreck' && x.rider_ids[0] === s.followIds[0]); }), 'the camera follows whoever went down');
      await shot('wreck-playing', 300);
    });
  }

  if (want('replay')) {
    await session('phone', PHONE, '/', async (page, shot) => {
      ok(await page.locator('.strip .chip').count() > 0, 'the rider strip shows live');
      await dragTo(page, 0.55);
      ok(await page.locator('.strip .chip').count() > 0, 'the rider strip still shows after sliding back in time');
      ok(await page.locator('.live-btn.is-lit').count() === 1, 'LIVE lights up when looking back');
      ok(await page.locator('.riding-now').count() === 1, 'riding-now banner shows while looking back');
      const t1 = await page.locator('.tl-time b').textContent();
      await page.waitForTimeout(3000);
      ok(t1 === await page.locator('.tl-time b').textContent(), 'slider stays put until dragged');
      await shot('replay', 600);
      await page.locator('.live-btn').click();
      await page.waitForTimeout(500);
      ok(await page.locator('.live-word').count() === 1 && await page.locator('.riding-now').count() === 0, 'LIVE jumps back to now');
    });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await dragTo(page, 0.4);
      await tapChip(page, 'Theo');
      await shot('replay', 1500);
    });
    // The screen stays on while a replay plays, and only then (awake.ts):
    // in the apps through CorduroyApp.keepScreenOn, in a browser the Wake Lock.
    // (Inside the app with no token, Join covers the map, so this one has a token.)
    await session('phone-awake', PHONE, '/#token=dev-token', async (page) => {
      const calls = () => page.evaluate(() => window.__screen.join(','));
      await page.waitForTimeout(800);
      ok(await calls() === '', 'live map: the phone keeps its own sleep timer');
      await page.locator('[aria-label="Replay the day"]').first().click();
      await page.waitForTimeout(300);
      if (await page.locator('[aria-label="Play the replay"]').count()) await page.locator('[aria-label="Play the replay"]').first().click();
      await page.waitForFunction(() => window.__screen.at(-1) === 'true', null, { timeout: 5000 }).catch(() => {});
      ok(await page.evaluate(() => window.corduroyStore.state.playing) && (await calls()).endsWith('true'), `playing a replay keeps the screen on (${await calls()})`);
      await page.locator('[aria-label="Pause the replay"]').first().click();
      await page.waitForTimeout(500);
      await page.waitForFunction(() => window.__screen.at(-1) === 'false', null, { timeout: 5000 }).catch(() => {});
      ok((await calls()).endsWith('false'), `pausing lets it sleep again (${await calls()})`);
    }, { setup: (ctx) => ctx.addInitScript(() => { window.__screen = []; window.CorduroyApp = { keepScreenOn: (on) => { window.__screen.push(on); } }; }) });
    await session('phone-awake-browser', PHONE, '/', async (page) => {
      await page.locator('[aria-label="Replay the day"]').first().click();
      await page.waitForTimeout(300);
      if (await page.locator('[aria-label="Play the replay"]').count()) await page.locator('[aria-label="Play the replay"]').first().click();
      await page.waitForTimeout(500);
      ok(await page.evaluate(() => window.__locks === 1 && window.__released === 0), 'a browser holds a wake lock while the replay plays');
      await page.locator('[aria-label="Pause the replay"]').first().click();
      await page.waitForTimeout(500);
      ok(await page.evaluate(() => window.__released === 1), 'and lets go on pause');
    }, { setup: (ctx) => ctx.addInitScript(() => {
      window.__locks = 0; window.__released = 0;
      Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: async () => { window.__locks++; return { release: async () => { window.__released++; } }; } } });
    }) });
  }

  if (want('days')) {
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.locator('.topbar-text').click();
      await shot('days', 500);
      await page.locator('.en-day', { hasText: 'Yesterday' }).click();
      await page.waitForSelector('.live-btn.is-lit', { timeout: 10_000 });
      await page.waitForTimeout(1500);
      ok((await page.locator('.topbar-sub').textContent()).includes('Yesterday'), 'day picker opens yesterday');
      ok(await page.locator('.strip .chip').count() > 0, 'the rider strip shows on another day');
      await shot('yesterday', 800);
    });
    // Signed in: the bottom card is the timeline over the rider strip, every
    // day. Nothing takes the strip's place (CLAUDE.md, "The map's bottom card").
    await session('phone', PHONE, '/#token=dev-token', async (page, shot) => {
      ok(await page.locator('.bottom .strip .chip').count() > 0, 'signed in, live: the rider strip shows');
      ok(await page.locator('.controls button[aria-label^="Chat"]').count() === 1, 'chat is a map button');
      await page.locator('.topbar-text').click();
      await page.locator('.en-day', { hasText: 'Yesterday' }).click();
      await page.waitForSelector('.live-btn.is-lit', { timeout: 10_000 });
      await page.waitForTimeout(1500);
      ok(await page.locator('.bottom .strip .chip').count() > 0, 'signed in, another day: the rider strip shows');
      ok(await page.locator('.bottom .tl-ends').count() === 1, 'the day slider shows its start and end');
      await shot('member-yesterday', 600);
      // Sliding back opens the history: the card grows upward, so the knob stays under the finger.
      const bar = await page.locator('.day-slider').boundingBox();
      const y = bar.y + 21;
      await page.mouse.move(bar.x + bar.width * 0.9, y);
      await page.mouse.down();
      await page.mouse.move(bar.x + bar.width * 0.4, y, { steps: 8 });
      await page.waitForTimeout(400);
      const knob = await page.locator('.day-slider .slider-thumb').boundingBox();
      ok(await page.locator('.tl.is-open .ev-row').count() > 0, 'sliding the day slider back opens the history');
      ok(knob && Math.abs(knob.x + knob.width / 2 - (bar.x + bar.width * 0.4)) < 6 && Math.abs(knob.y + knob.height / 2 - y) < 24, 'the knob stays under the finger as the history opens');
      await page.mouse.up();
      await page.waitForTimeout(500);
      ok(await page.locator('.tl.is-open .ev-row').count() > 0 && await page.locator('.day-slider').isHidden(), 'once the finger lifts, the rows carry the day');
      ok(await page.locator('.bottom .strip .chip').count() > 0, 'with the history open, the rider strip still shows');
      await shot('member-history', 400);
      // Tapping the picked rider's chip again closes them, like the X.
      const chip = page.locator('.bottom .strip .chip').first();
      await chip.click();
      await page.waitForTimeout(400);
      const picked = await page.locator('.bottom .strip .chip.is-selected').count() === 1
        && await page.locator('[aria-label="Back to everyone"]').count() === 1;
      await page.locator('.bottom .strip .chip.is-selected').first().click();
      await page.waitForTimeout(400);
      ok(picked && await page.locator('.bottom .strip .chip.is-selected').count() === 0
        && await page.locator('[aria-label="Back to everyone"]').count() === 0, 'tapping the picked rider again closes them, like the X');
    });
  }

  if (want('chat')) {
    await session('phone', PHONE, '/#token=dev-token', async (page, shot) => {
      await page.locator('.controls button[aria-label^="Chat"]').click();
      await page.waitForSelector('.chat-float.open .cmsg');
      await page.locator('.composer-input').fill('Lift line is short right now');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => [...window.corduroyStore.state.messages.values()].some((m) => m.text === 'Lift line is short right now' && !m.pending && !m.failed), null, { timeout: 8000 }).then(() => ok(true, 'chat message sent and confirmed'), () => ok(false, 'chat message sent and confirmed'));
      await shot('chat', 400);
    });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await dragTo(page, 0.6);
      await page.locator('.chat-float .cmsg').first().click();
      await page.waitForSelector('.chat-float.open');
      const shown = await page.locator('.chat-float.open .cmsg:not(:has(.cmsg-photo))').count();
      ok(shown < await page.evaluate(() => window.corduroyStore.state.messages.size), 'chat in replay hides later messages');
      ok(await page.locator('.composer-join').count() === 1, 'viewers without joining are offered Join to chat');
      await shot('chat-replay', 600);
    });
  }

  if (want('media')) {
    await session('phone', PHONE, '/', async (page, shot) => {
      const pins = await page.locator('.mpin').count();
      ok(pins >= 3, `photo pins on the map (${pins})`);
      await page.locator('.mpin').first().click({ force: true });
      await page.waitForSelector('.viewer');
      const dl = await page.locator('.viewer a.vbtn', { hasText: 'Save' }).first().getAttribute('href');
      ok(!!dl && dl.includes('download=1'), 'save button uses the server URL with download=1');
      await shot('photo', 900);
      ok(await page.locator('.viewer-nav:visible').count() === 0, 'no arrows on a phone: you swipe');
      // A photo held upright fits whole between the name and the buttons.
      const tall = await page.evaluate(async () => {
        for (let n = 0; n < 12; n++) {
          const img = document.querySelector('.viewer-slot:not([style*="calc(-1"]):not([style*="calc(1"]) .viewer-img');
          if (img && img.complete && img.naturalHeight > img.naturalWidth) break;
          document.querySelector('.viewer-nav.next')?.click() ?? window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
          await new Promise((r) => setTimeout(r, 400));
        }
        const st = document.querySelector('.viewer-stage').getBoundingClientRect();
        const foot = document.querySelector('.viewer-foot').getBoundingClientRect();
        const img = document.querySelector('.viewer-zoom .viewer-img');
        const b = img.getBoundingClientRect();
        return { upright: img.naturalHeight > img.naturalWidth, inside: b.top >= st.top - 1 && b.bottom <= st.bottom + 1, clear: st.bottom <= foot.top + 1 };
      });
      ok(tall.upright, 'found the upright photo');
      ok(tall.inside && tall.clear, 'an upright photo fits inside the viewer, clear of the buttons');
      await shot('photo-tall', 900);
    });
    await session('desktop', DESKTOP, '/#token=dev-token', async (page, shot) => {
      await page.evaluate(() => {
        const btn = [...document.querySelectorAll('.mpin')].find((b) => b.querySelector('.mpin-play'));
        btn?.click();
      });
      await page.waitForSelector('.viewer video', { timeout: 8000 }).then(() => ok(true, 'video opens in the player'), () => ok(false, 'video opens in the player'));
      const playable = await page.evaluate(() => new Promise((r) => {
        const v = document.querySelector('.viewer video');
        if (!v) return r(false);
        if (v.readyState >= 1) return r(true);
        v.addEventListener('loadedmetadata', () => r(true), { once: true });
        v.addEventListener('error', () => r(false), { once: true });
        setTimeout(() => r(v.readyState >= 1), 6000);
      }));
      ok(playable, 'video loads (ranged)');
      await shot('video', 600);
      ok(await page.locator('.viewer-nav:visible').count() >= 1, 'arrows beside the photo on a computer');
    });
  }

  if (want('join')) {
    // Watching needs nothing; joining is tucked into the watcher's menu.
    await session('phone', PHONE, '/', async (page, shot) => {
      ok(await page.locator('.en-overlay').count() === 0 && await page.locator('button[aria-label="More"]').count() === 1, 'a shared link opens the live map with nothing to join');
      const pinsBefore = await page.locator('.mpin').count();
      await page.locator('button[aria-label="More"]').click();
      await page.locator('.en-menu-item', { hasText: 'Join' }).click();
      const join = page.locator('.en-overlay[aria-label="Join your group"]');
      await join.locator('.en-code').fill('wrong');
      await join.locator('.en-big.primary').click();
      await join.locator('.en-error').waitFor();
      ok(true, 'wrong code says so');
      await join.locator('.en-code').fill('powder');
      await shot('join-code', 300);
      await join.locator('.en-big.primary').click();
      await join.locator('.en-swatches').waitFor();
      ok(await join.locator('.en-swatch.taken').count() >= 4, 'taken colors are greyed out');
      ok((await join.locator('.en-preview').textContent()).includes('already in'), 'the name screen says who is already in');
      await join.locator('.en-field.grow input').fill('Sam');
      await shot('join-name', 400);
      await join.locator('.en-big.primary', { hasText: 'Join the group' }).click();
      ok(await join.waitFor({ state: 'detached', timeout: 8000 }).then(() => true, () => false), 'joining closes the join screens and shows the map');
      ok((await page.evaluate(() => localStorage.getItem('corduroy.token')))?.startsWith('dev-token-'), 'joining stores the token');
      ok(await page.locator('button.en-me').waitFor({ timeout: 5000 }).then(() => true, () => false), 'the top bar then shows you');
      const more = await page.waitForFunction((n) => document.querySelectorAll('.mpin').length > n, pinsBefore, { timeout: 10_000 }).then(() => true, () => false);
      ok(more, 'joining brings in photos shared with the group, no reload');
      await shot('joined', 400);
    });
  }

  if (want('join')) {
    // Review fix 3: a token handed over after load (the Android app) also reloads the day.
    await session('phone', PHONE, '/', async (page) => {
      await dragTo(page, 0.9);
      const before = await page.locator('.mpin').count();
      const tBefore = await page.locator('.tl-time b').textContent();
      await page.evaluate(() => window.Corduroy.setToken('dev-token'));
      const more = await page.waitForFunction((n) => document.querySelectorAll('.mpin').length > n, before, { timeout: 10_000 }).then(() => true, () => false);
      ok(more, 'Corduroy.setToken after load brings in the private photos');
      const tAfter = await page.locator('.tl-time b').textContent();
      ok(tAfter === tBefore, `the replay time stays where it was (${tBefore} → ${tAfter})`);
    });
  }

  if (want('welcome')) {
    await session('phone', PHONE, '/welcome', async (page, shot) => {
      const named = await page.evaluate(async () => [document.title, document.querySelector('h1')?.textContent, (await (await fetch('/manifest.webmanifest')).json()).short_name,
        document.querySelector('meta[name="apple-mobile-web-app-title"]')?.content ?? '', document.querySelector('a[href="/corduroy.apk"]')?.getAttribute('download')]);
      ok(JSON.stringify(named) === JSON.stringify(['Hesh Ski Tracker', 'Hesh', 'Hesh', 'Hesh', 'Hesh.apk']), 'the welcome page and manifest say Hesh; the app saves as Hesh.apk');
      await shot('welcome', 600);
    }, { map: false });
    await session('desktop', DESKTOP, '/welcome', async (page, shot) => { await shot('welcome', 600); }, { map: false });
  }

  if (want('retry')) {
    // Review fix 1: every first-load request fails once; the map still fills in.
    const failOnce = (ctx, glob, test = () => true) => {
      let n = 0;
      return ctx.route(glob, (route) => (test(route.request().url()) && n++ === 0 ? route.abort('connectionreset') : route.continue()));
    };
    await session('phone', PHONE, '/', async (page) => {
      const ready = await page.waitForFunction(() => {
        const m = window.corduroyMap;
        return document.querySelector('.topbar-title')?.textContent === 'Juniper Ridge'
          && m?.querySourceFeatures('runs').length > 0 && m?.querySourceFeatures('tracks').length > 0;
      }, null, { timeout: 30_000, polling: 500 }).then(() => true, () => false);
      ok(ready, 'first-load failures (trips, package, boundary, day, stream) retry until the map is full');
      const topUp = await page.waitForRequest((r) => /\/days\/\d{4}-\d{2}-\d{2}\?since=/.test(r.url()), { timeout: 20_000 }).catch(() => null);
      ok(!!topUp, 'top-ups run after a failed first day load');
    }, {
      map: false,
      setup: async (ctx) => {
        await failOnce(ctx, '**/api/trips');
        await failOnce(ctx, '**/api/stream*');
        await failOnce(ctx, '**/api/resorts/*/package');
        await failOnce(ctx, '**/boundary.geojson*');
        await failOnce(ctx, '**/api/trips/*/days/*', (u) => !u.includes('since='));
      },
    });
  }

  if (want('stream')) {
    // Review fix 5: a dead stream that still looks open is noticed, token or not.
    const control = (b) => fetch(BASE + '/dev/control', { method: 'POST', body: JSON.stringify(b) });
    const isStream = (r) => r.url().includes('/api/stream');
    await session('phone', PHONE, '/?silence_ms=5000', async (page) => {
      await page.waitForSelector('.live-word', { timeout: 15_000 });
      const reopened = page.waitForRequest(isStream, { timeout: 15_000 }).then(() => true, () => false);
      await control({ freeze: true });
      ok(await reopened, 'a silent stream is reopened (viewer without a token)');
      ok(await page.waitForSelector('.live-word', { timeout: 15_000 }).then(() => true, () => false), 'and the map is Live again');
      const setVis = (v) => page.evaluate((v) => {
        Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      }, v);
      await setVis('hidden');
      await page.waitForTimeout(21_000);
      const back = page.waitForRequest(isStream, { timeout: 2500 }).then(() => true, () => false);
      await setVis('visible');
      ok(await back, 'back after 20 s in the background: reconnects at once');
    });
  }

  if (want('sw')) {
    // Review fix 6: the saved copy wins over a hanging or failing network.
    const control = (b) => fetch(BASE + '/dev/control', { method: 'POST', body: JSON.stringify(b) });
    const mapUp = (page, ms) => page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Juniper Ridge'
      && window.corduroyMap?.querySourceFeatures('runs').length > 0, null, { timeout: ms, polling: 250 }).then(() => true, () => false);
    await session('phone', PHONE, '/', async (page, shot, ctx) => {
      await page.waitForFunction(() => window.corduroyStore?.state.savedPackages.size > 0, null, { timeout: 40_000, polling: 500 });
      try {
        await control({ navigate_status: 502 });
        await page.reload({ waitUntil: 'load' }).catch(() => {});
        ok(await mapUp(page, 15_000), 'a 502 on page load shows the saved map, not the error');
        await control({ navigate_status: 0, slow_ms: 12_000 });
        const t0 = Date.now();
        await page.reload({ waitUntil: 'load' }).catch(() => {});
        const up = await mapUp(page, 9_000);
        ok(up, `with every request hanging, the saved copy shows within seconds (${Math.round((Date.now() - t0) / 1000)} s)`);
        await control({ slow_ms: 0 });
        await ctx.setOffline(true);
        await page.goto(BASE + '/api/trips/x/days/2026-01-01/media.zip').catch(() => {});
        const html = await page.content().catch(() => '');
        ok(!html.includes('id="map"'), 'with no signal a Save link to a file does not get the map page');
      } finally {
        await ctx.setOffline(false);
        await control({ navigate_status: 0, slow_ms: 0 });
      }
    });
  }

  if (want('offline')) {
    // Review fix 2: after one visit the map is saved, quietly, and a reload with no signal works.
    await session('phone', PHONE, '/', async (page, shot, ctx) => {
      const saved = await page.waitForFunction(() => window.corduroyStore?.state.savedPackages.size > 0, null, { timeout: 40_000, polling: 500 }).then(() => true, () => false);
      ok(saved && await page.locator('.toast:has-text("Map saved")').count() === 0, 'the map is saved after the first visit, without a toast');
      await ctx.setOffline(true);
      await page.reload({ waitUntil: 'load' }).catch(() => {});
      const ready = await page.waitForFunction(() => {
        const m = window.corduroyMap;
        return document.querySelector('.topbar-title')?.textContent === 'Juniper Ridge' && !document.querySelector('.notice')
          && m?.querySourceFeatures('runs').length > 0 && m?.querySourceFeatures('tracks').length > 0;
      }, null, { timeout: 20_000, polling: 500 }).then(() => true, () => false);
      ok(ready, 'with no signal the reloaded map has the trip, runs and today\'s tracks');
      // A watcher opens chat from a message over the map (or Say something when signed in).
      await page.evaluate(() => window.corduroyStore.update({ panel: 'chat' }));
      const msgs = await page.waitForSelector('.chat-float.open .cmsg', { timeout: 5000 }).then(() => true, () => false);
      ok(msgs, 'with no signal chat shows the last messages');
      await page.keyboard.press('Escape');
      ok(await page.locator('.no-signal', { hasText: 'No signal' }).count() === 1, 'one line says No signal');
      await shot('offline', 500);
      await ctx.setOffline(false);
    });
  }

  if (want('live')) {
    // Token handover, top-up and reconnect, as in phase 1.
    await session('phone', PHONE, '/?x=1#token=dev-token&keep=1', async (page, shot) => {
      ok(!(await page.evaluate(() => location.hash.includes('token'))), 'token removed from the address bar');
      ok(await page.evaluate(() => location.hash === '#keep=1'), 'other fragment parts kept');
      ok((await page.evaluate(() => localStorage.getItem('corduroy.token'))) === 'dev-token', 'token stored');
      const topUp = await page.waitForRequest((r) => /\/days\/\d{4}-\d{2}-\d{2}\?since=/.test(r.url()), { timeout: 15_000 }).catch(() => null);
      ok(!!topUp, 'day topped up after day_updated');
      stopMock();
      await page.waitForSelector('.topbar-warn', { timeout: 60_000 });
      await shot('reconnecting', 300);
      await startMock('full');
      await page.waitForSelector('.live-word', { timeout: 45_000 }).then(() => ok(true, 'back to Live after the server returns'), () => ok(false, 'back to Live after the server returns'));
    });
  }

  if (want('you')) {
    // You: picture, name, color, who sees your photos, the group code, Garmin days.
    const fitFile = (body) => ({ name: 'ride.fit', mimeType: 'application/octet-stream', buffer: Buffer.concat([Buffer.from([14, 16, 0, 0, 0, 0, 0, 0]), Buffer.from('.FIT'), Buffer.from(body)]) });
    const meNow = (page) => page.evaluate(async () => (await (await fetch('/api/me', { headers: { Authorization: 'Bearer ' + localStorage.getItem('corduroy.token') } })).json()).rider);
    await session('phone', PHONE, '/#token=dev-token', async (page, shot) => {
      await page.waitForSelector('button.en-me', { timeout: 10_000 });
      await page.locator('button.en-me').click();
      await page.locator('.en-overlay[aria-label="Your day"]').waitFor();
      await shot('you', 500);
      // What used to be You is Settings now, behind the gear (2026-12-07).
      await page.locator('.yb-gear').click();
      const you = page.locator('.en-overlay[aria-label="Settings"]');
      await you.waitFor();
      await shot('settings', 500);
      ok(await you.locator('.en-row', { hasText: 'Group code: POWDER' }).count() === 1, "You shows the group's real code with Copy");
      ok(await you.locator('.en-chip-btn', { hasText: 'Stop' }).count() === 0, 'in a browser there is no Stop button');

      // Picture: shows at once, then saved on the server.
      const png = await page.screenshot({ clip: { x: 40, y: 300, width: 240, height: 240 } });
      await you.locator('input[type=file][accept="image/*"]').setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: png });
      const shownAtOnce = await page.waitForFunction(() => document.querySelector('button.en-me img')?.getAttribute('src')?.startsWith('blob:'), null, { timeout: 5000 }).then(() => true, () => false);
      ok(shownAtOnce, 'a new picture shows at once');
      let saved = false;
      for (let i = 0; i < 20 && !saved; i++) { saved = !!(await meNow(page)).avatar_url; if (!saved) await page.waitForTimeout(500); }
      ok(saved, 'the picture is saved for everyone');
      await shot('you-picture', 300);

      // Name: taken, then changed.
      await you.locator('.en-you-name').click();
      const nameInput = you.locator('.en-name-edit input');
      await nameInput.fill('Theo');
      await you.locator('.en-name-edit button').click();
      ok(await you.locator('.en-error:has-text("already has that name")').waitFor({ timeout: 5000 }).then(() => true, () => false), 'a taken name says so in plain words');
      await nameInput.fill('Maya R');
      await you.locator('.en-name-edit button').click();
      await page.waitForFunction(() => document.querySelector('.en-you-name b')?.textContent === 'Maya R', null, { timeout: 5000 }).catch(() => {});
      ok((await meNow(page)).name === 'Maya R', 'a new name is saved');

      // Color: taken ones greyed out; a free one works.
      ok(await you.locator('.en-swatch.taken').count() >= 4, "other riders' colors are greyed out");
      const free = you.locator('.en-swatch:not(.taken):not(.on)').first();
      const freeColor = (await free.getAttribute('style')).match(/#[0-9a-f]{6}/i)[0];
      await free.click();
      await page.waitForFunction((c) => !!document.querySelector(`.en-swatch.on[style*="${c}"]`), freeColor, { timeout: 5000 }).catch(() => {});
      ok((await meNow(page)).color === freeColor, 'a free color can be picked');

      // Who sees my photos (the one switch in a browser).
      const before = (await meNow(page)).media_public;
      await you.locator('.en-switch').click();
      await page.waitForTimeout(600);
      ok((await meNow(page)).media_public === !before, '"Show your photos and videos to people who are just watching" saves');
      await you.locator('.en-switch').click();
      await page.waitForTimeout(600);

      // Garmin days: added, already added, nothing at a mountain, not a watch file.
      await you.locator('.en-row', { hasText: 'Add a day from your Garmin watch' }).click();
      const g = page.locator('.en-sheet[aria-label="Add a Garmin watch day"]');
      await g.waitFor();
      const dayReload = page.waitForRequest((r) => /\/days\/\d{4}-\d{2}-\d{2}$/.test(new URL(r.url()).pathname) && !r.url().includes('since='), { timeout: 10_000 }).then(() => true, () => false);
      const fitInput = g.locator('input[type=file]');
      await fitInput.setInputFiles(fitFile('a day of riding'));
      ok(await g.locator('.en-row:has-text("16 runs")').waitFor({ timeout: 8000 }).then(() => true, () => false), 'a watch file: the day it went to, with its runs and vertical');
      ok(await dayReload, 'the day reloads after a watch file is added');
      await shot('garmin', 300);
      ok((await g.textContent()).includes("your phone's own numbers stay"), 'the Garmin screen says the phone numbers stay');
      await g.locator('button.en-row', { hasText: '16 runs' }).first().click();
      const cmp = page.locator('.en-overlay[aria-label="Phone vs watch"]');
      ok(await cmp.locator('.en-vs').waitFor({ timeout: 8000 }).then(() => true, () => false), 'an added day opens phone vs watch');
      await cmp.locator('.en-icon-btn[aria-label="Close"]').click();
      await g.waitFor();
      await fitInput.setInputFiles(fitFile('a day of riding'));
      ok(await g.locator('.en-row:has-text("Already added")').waitFor({ timeout: 8000 }).then(() => true, () => false), 'the same file again: "Already added"');
      await fitInput.setInputFiles(fitFile('NORESORT'));
      ok(await g.locator('.en-row:has-text("Nothing in it was at a mountain")').waitFor({ timeout: 8000 }).then(() => true, () => false), 'a file from elsewhere says so');
      await fitInput.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello there, not a watch file') });
      ok(await g.locator(".en-row:has-text(\"isn't a watch file\")").waitFor({ timeout: 8000 }).then(() => true, () => false), 'a different file: says it is not a watch file');
      await g.locator('.en-icon-btn[aria-label="Close"]').click();

      // Back in You: remove the picture, and put name and color back for the other checks.
      await you.waitFor();
      await you.locator('.en-you-pic').click();
      await you.locator('.en-inline-actions button', { hasText: 'Remove picture' }).click();
      await page.waitForFunction(() => !document.querySelector('button.en-me img'), null, { timeout: 5000 }).catch(() => {});
      ok(!(await meNow(page)).avatar_url, 'the picture can be removed');
      await page.evaluate(async () => {
        await fetch('/api/me', { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('corduroy.token') }, body: JSON.stringify({ name: 'Maya', color: '#e5484d' }) });
      });

      // Your own chip in the rider list opens You too.
      await you.locator('.en-back').click();
      await page.locator('.en-overlay[aria-label="Your day"] .en-back').click();
      await page.waitForTimeout(800);
      await page.locator('.chip', { hasText: /You|Maya/ }).first().click();
      ok(await page.locator('.card.sheet').waitFor({ timeout: 5000 }).then(() => true, () => false), 'your own chip in the rider list opens your day, like anyone\'s');
    });
    await session('desktop', DESKTOP, '/#token=dev-token', async (page, shot) => {
      await page.waitForSelector('button.en-me', { timeout: 10_000 });
      await page.locator('button.en-me').click();
      await page.waitForSelector('.en-overlay[aria-label="Your day"]');
      await shot('you', 500);
    });
  }

  if (want('entry')) {
    // The entry screens at phone size: /join as a page, watching, sharing, the day.
    await session('phone', PHONE, '/join', async (page, shot) => {
      ok(await page.locator('.en-code').count() === 1 && await page.locator('#map canvas').count() === 0, '/join is the join screen on its own, without the map');
      await shot('join-page', 500);
    }, { map: false });
    await session('phone', PHONE, '/', async (page, shot) => {
      await shot('watch', 300);
      await page.locator('button[aria-label="More"]').click();
      await shot('watch-menu', 300);
      await page.locator('.en-menu-item', { hasText: 'Share the map' }).click();
      const inv = page.locator('.en-sheet[aria-label="Share the map"]');
      await inv.waitFor();
      ok(await inv.locator('.en-qr path').count() === 1 && (await inv.locator('.en-link-box span').textContent()).startsWith('localhost'), 'the watch link shows as text and a QR code');
      ok(!(await inv.textContent()).includes('group code'), 'watchers are not shown the group code line');
      await shot('invite-watcher', 300);
    });
    await session('phone', PHONE, '/#token=dev-token', async (page, shot) => {
      await page.waitForSelector('button.en-me', { timeout: 10_000 });
      await page.locator('button.en-me').click();
      await page.locator('.en-overlay[aria-label="Your day"] .en-pill-btn', { hasText: 'Share' }).click();
      const inv = page.locator('.en-sheet[aria-label="Share the map"]');
      await inv.waitFor();
      ok((await inv.textContent()).includes('POWDER'), "a rider's share sheet names the group code");
      await shot('invite', 300);
      await inv.locator('.en-icon-btn').click();
      await page.keyboard.press('Escape');
      await page.locator('.topbar-text').click();
      await page.waitForSelector('.en-popover .en-trip');
      await shot('day-picker', 300);
      // A rider's own day opens their day page: the day's numbers, bookmarks and runs.
      await page.locator('.en-day-action', { hasText: 'Your day' }).click();
      const sum = page.locator('.en-overlay[aria-label="Your day"]');
      await sum.waitFor();
      ok(await sum.locator('.en-tile').count() >= 4, 'Your day opens your day page with the day\'s numbers');
      await shot('summary', 500);
      // Phone vs watch: a small table on Your day, then the runs and lifts side by side.
      const vs = sum.locator('.en-vs-card');
      ok(await vs.locator('tbody tr').count() === 5 && (await vs.textContent()).includes('Difference'), 'Your day compares the phone with the watch');
      await vs.locator('.en-day-action').click();
      const cmp = page.locator('.en-overlay[aria-label="Phone vs watch"]');
      await cmp.waitFor();
      ok(await cmp.locator('.en-vs-list li').count() >= 6, 'runs and lifts are listed side by side');
      ok(await cmp.locator('.en-vs-list li.one', { hasText: 'Only the watch found this' }).count() === 1
        && await cmp.locator('.en-vs-list li.one', { hasText: 'Only the phone found this' }).count() === 1, 'what only one side found is marked');
      await shot('compare', 400);
      await cmp.locator('.en-icon-btn[aria-label="Close"]').click();
      ok(await sum.waitFor({ timeout: 3000 }).then(() => true, () => false), 'closing goes back to your day');
    });
  }

  if (want('trips')) {
    // Trips build themselves (contract 0.5): the picker lists trips and their ride days.
    let tripCalls = 0;
    await session('phone', PHONE, '/', async (page, shot) => {
      const t0 = Date.now();
      while (tripCalls < 2 && Date.now() - t0 < 15_000) await page.waitForTimeout(250);
      const again = tripCalls >= 2;
      ok(again, `day_updated fetches the trip list again (${tripCalls} fetches)`);
      await page.waitForSelector('.topbar-text:not([disabled])', { timeout: 10_000 });
      await page.locator('.topbar-text').click();
      await page.waitForSelector('.en-popover .en-trip', { timeout: 5000 });
      const trips = await page.locator('.en-popover .en-trip:not(.en-mountains)').count();
      const juniper = await page.locator('.en-popover .en-trip', { hasText: 'Juniper Ridge' }).locator('.en-day').allTextContents();
      // An older trip folds to "2 days" until tapped.
      const folded = (await page.locator('.en-popover .en-trip:not(.en-mountains)', { hasText: 'Cedar Basin' }).locator('.en-day').allTextContents()).join();
      await page.locator('.en-popover .en-trip:not(.en-mountains)', { hasText: 'Cedar Basin' }).locator('.en-day').first().click();
      const cedar = await page.locator('.en-popover .en-trip:not(.en-mountains)', { hasText: 'Cedar Basin' }).locator('.en-day').count();
      ok(folded === '2 days', `an older trip folds to its number of days (${folded})`);
      ok(trips === 2 && juniper.some((t) => t.includes('Today')) && juniper.some((t) => t.includes('Yesterday')) && cedar === 2, `the picker lists both trips with their ride days (${trips} trips)`);
      await shot('trips', 400);
      await page.locator('.en-popover .en-trip:not(.en-mountains)', { hasText: 'Cedar Basin' }).locator('.en-day').first().click();
      const opened = await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Cedar Basin', null, { timeout: 15_000 }).then(() => true, () => false);
      ok(opened, 'picking a day of an older trip shows that trip');
      await page.waitForTimeout(1500);
      await shot('trip-past', 300);
      await page.locator('.live-btn').click();
      const back = await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Juniper Ridge' && !!document.querySelector('.live-word'), null, { timeout: 15_000 }).then(() => true, () => false);
      ok(back, 'LIVE goes back to the trip people are on today');
    }, { setup: (ctx) => ctx.on('request', (r) => { if (new URL(r.url()).pathname === '/api/trips') tripCalls++; }) });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await page.waitForSelector('.topbar-text:not([disabled])', { timeout: 10_000 });
      await page.locator('.topbar-text').click();
      await shot('trips', 400);
    });

    // No trips yet: a calm word, the other mountains in the picker, save one for no signal.
    stopMock();
    await startMock('full', { MOCK_TRIPS: 'none' });
    await session('phone', PHONE, '/', async (page, shot, ctx) => {
      const empty = await page.waitForSelector('.empty-text', { timeout: 15_000 }).then(() => true, () => false);
      ok(empty && (await page.locator('.empty-text').textContent()).includes('When someone starts skiing'), 'with no trips: "Nobody has been out yet. When someone starts skiing..."');
      await page.locator('.topbar-text').click();
      await page.locator('.en-mountains .en-day').nth(2).waitFor({ timeout: 5000 }).catch(() => {});
      ok(await page.locator('.en-mountains .en-day').count() === 3, 'several mountains: the picker under the name lists them');
      await page.locator('.en-mountains .en-day', { hasText: 'Silver Fork' }).click();
      const shown = await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Silver Fork'
        && window.corduroyMap?.querySourceFeatures('boundary').length > 0, null, { timeout: 15_000 }).then(() => true, () => false);
      ok(shown, 'picking a resort shows its map');
      await shot('empty', 600);
      await page.locator('.save-offline').click();
      const saved = await page.waitForSelector('.save-offline.done', { timeout: 40_000 }).then(() => true, () => false);
      ok(saved, '"Save map for offline" keeps the resort');
      await shot('empty-saved', 300);
      await ctx.setOffline(true);
      await page.reload({ waitUntil: 'load' }).catch(() => {});
      const offline = await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Silver Fork'
        && !!document.querySelector('.empty-text') && window.corduroyMap?.querySourceFeatures('boundary').length > 0, null, { timeout: 20_000 }).then(() => true, () => false);
      ok(offline, 'with no signal the saved resort still shows');
      await ctx.setOffline(false);
    });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await page.waitForSelector('.empty-text', { timeout: 15_000 });
      await page.waitForTimeout(1200);
      await shot('empty', 300);
    }, { map: false });
    stopMock();
    await startMock('full', { MOCK_TRIPS: 'none', MOCK_RESORTS: '1' });
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.waitForSelector('.empty-text', { timeout: 15_000 });
      const one = await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Juniper Ridge'
        && window.corduroyMap?.querySourceFeatures('runs').length > 0, null, { timeout: 15_000 }).then(() => true, () => false);
      ok(one && await page.locator('.topbar-text').isDisabled(), 'one mountain: its map, no picker');
      await shot('empty-one', 600);
    }, { map: false });
    stopMock();
    await startMock('full');
  }

  if (want('look')) {
    // With trips around: look at another resort's map, then back to the trip.
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.waitForSelector('.topbar-text:not([disabled])', { timeout: 10_000 });
      await page.locator('.topbar-text').click();
      await page.waitForSelector('.en-popover .en-mountains .en-day', { timeout: 8000 });
      await shot('look-picker', 300);
      await page.locator('.en-popover .en-mountains .en-day', { hasText: 'Silver Fork' }).click();
      const switched = await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Silver Fork'
        && !window.corduroyStore.state.trip
        && window.corduroyMap?.querySourceFeatures('boundary').length > 0
        && window.corduroyMap?.querySourceFeatures('runs').length === 0
        && !document.querySelector('.rdot'), null, { timeout: 15_000 }).then(() => true, () => false);
      ok(switched, 'with trips present, picking a resort shows its map ("Looking around")');
      ok(await page.waitForSelector('.empty .save-offline', { timeout: 10_000 }).then(() => true, () => false), 'the resort can be saved for no signal from there');
      await shot('look', 600);
      await page.locator('.empty .btn', { hasText: 'Go live' }).click();
      const back = await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Juniper Ridge' && !!document.querySelector('.live-word')
        && window.corduroyMap?.querySourceFeatures('runs').length > 0, null, { timeout: 15_000 }).then(() => true, () => false);
      ok(back, 'Go live returns to the trip people are on');
    });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await page.waitForSelector('.topbar-text:not([disabled])', { timeout: 10_000 });
      await page.locator('.topbar-text').click();
      await page.waitForSelector('.en-popover .en-mountains .en-day', { timeout: 8000 });
      await page.locator('.en-popover .en-mountains .en-day', { hasText: 'Cedar Basin' }).click();
      await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Cedar Basin', null, { timeout: 15_000 });
      await shot('look', 1200);
    });
  }

  if (want('organizer')) {
    // Group settings for organizers; leaving; the welcome link; mobile data.
    const call = (method, path, token, body) => fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const joinAs = async (name, color, code = 'POWDER') => (await (await call('POST', '/api/join', null, { code, platform: 'web', device_id: crypto.randomUUID(), name, color })).json());
    await joinAs('Sam', '#12a594');
    await session('phone', PHONE, '/#token=dev-token', async (page, shot) => {
      await page.waitForSelector('button.en-me', { timeout: 10_000 });
      await page.locator('button.en-me').click();
      await page.locator('.yb-gear').click();
      await page.locator('.en-overlay .en-row', { hasText: "4 phones aren't ready to record" }).waitFor({ timeout: 8000 }).catch(() => {});
      ok(await page.locator('.en-overlay .en-row', { hasText: "4 phones aren't ready to record" }).count() === 1, 'Settings says how many phones need a look');
      await page.locator('.en-overlay .en-row', { hasText: 'Group settings' }).click();
      const gs = page.locator('.en-overlay[aria-label="Group settings"]');
      await gs.waitFor();
      await shot('group', 500);
      const field = (label) => gs.locator('.en-field', { hasText: label });
      ok(await field('Group code').locator('input').inputValue() === 'POWDER', 'the group code shows in its field');

      await field('Group name').locator('input').fill('Powder Crew');
      await field('Group name').locator('.en-chip-btn').click();
      await page.waitForTimeout(600);
      ok((await (await call('GET', '/api/group')).json()).name === 'Powder Crew', 'an organizer renames the group');

      await field('Group code').locator('input').fill('fresh1');
      await field('Group code').locator('.en-chip-btn').click();
      await page.waitForTimeout(600);
      ok((await call('GET', '/api/group/riders?code=FRESH1')).status === 200 && (await call('GET', '/api/me', 'dev-token')).status === 200,
        'a new code works, and phones that already joined keep working');

      const row = (name) => gs.locator('.gs-list li', { hasText: name });
      ok(await row('Theo').locator('.gs-phone', { hasText: "Won't start unless they open Hesh" }).count() === 1, "a phone that can't start by itself says so on its rider");
      ok(await row('Jun').locator('.gs-phone', { hasText: 'Hesh stopped working' }).count() === 1, 'an iPhone whose install ran out says so');
      ok(await row('Ava').locator('.gs-phone', { hasText: 'Nothing from their phone since' }).count() === 1, 'a quiet phone says since when');
      ok(await row('Maya').locator('.gs-phone').count() === 0, 'a phone that is ready says nothing');
      ok(await gs.locator('.gs-actions').count() === 0, "a rider's actions stay hidden until their row is tapped");
      await row('Theo').locator('.en-row').click();
      await shot('group-rider', 300);
      await row('Theo').locator('.en-chip-btn', { hasText: 'Make organizer' }).click();
      await page.waitForFunction(() => [...document.querySelectorAll('.gs-list li')].some((li) => li.textContent.includes('Theo') && li.textContent.includes('Organizer')), null, { timeout: 5000 }).catch(() => {});
      ok((await (await call('GET', '/api/group')).json()).riders.find((r) => r.name === 'Theo').organizer, 'make another rider an organizer');
      await row('Maya').locator('.en-row').click();
      ok(await row('Maya').locator('.en-chip-btn', { hasText: 'Step down as organizer' }).count() === 1, 'your own row offers "Step down as organizer" once there is another organizer');

      await row('Sam').locator('.en-row').click();
      await row('Sam').locator('.en-chip-btn', { hasText: 'Remove from the group' }).click();
      const q = await page.locator('.en-confirm h2').textContent();
      ok(q === 'Remove Sam and everything they recorded?', 'removing a rider asks first, in plain words');
      await shot('group-remove', 300);
      await page.locator('.en-big.danger', { hasText: 'Remove' }).click();
      await page.locator('.en-confirm').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
      ok(!(await (await call('GET', '/api/group')).json()).riders.some((r) => r.name === 'Sam'), 'the rider is removed');

      const trip = field('Trips').locator('li', { hasText: 'Cedar Basin' });
      await trip.locator('.en-row').click();
      await trip.locator('.en-chip-btn', { hasText: 'Remove this trip' }).click();
      ok((await page.locator('.en-confirm h2').textContent()).startsWith('Remove the Cedar Basin trip'), 'removing a trip asks first');
      await page.locator('.en-big.danger', { hasText: 'Remove' }).click();
      await page.locator('.en-confirm').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
      ok(!(await (await call('GET', '/api/trips')).json()).trips.some((t) => t.resort.name === 'Cedar Basin'), 'the trip is removed');

      const fork = field('Mountains').locator('li', { hasText: 'Silver Fork' });
      await fork.locator('.en-chip-btn').click();
      await page.waitForTimeout(600);
      const publicList = (await (await call('GET', '/api/resorts')).json()).resorts.map((r) => r.name);
      ok(!publicList.includes('Silver Fork') && (await fork.textContent()).includes('Hidden'), 'a hidden mountain is left out for people who are not organizers');
      await shot('group-hidden', 300);
    });

    // Not an organizer: no group settings. Leaving the group.
    const ben = await joinAs('Ben', '#d6409f', 'FRESH1');
    await session('phone', PHONE, '/#token=' + ben.token, async (page, shot) => {
      await page.waitForSelector('button.en-me', { timeout: 10_000 });
      await page.locator('button.en-me').click();
      await page.locator('.yb-gear').click();
      await page.waitForSelector('.en-overlay[aria-label="Settings"]');
      ok(await page.locator('.en-overlay .en-row', { hasText: 'Group settings' }).count() === 0, 'riders who are not organizers see no group settings');
      await page.locator('.en-row', { hasText: 'Leave the group' }).click();
      await shot('leave', 300);
      await page.locator('.en-big.danger', { hasText: 'Leave the group' }).click();
      const left = await page.waitForSelector('button[aria-label="More"]', { timeout: 8000 }).then(() => true, () => false);
      ok(left && !(await page.evaluate(() => localStorage.getItem('corduroy.token'))), 'leaving the group: this device is back to watching');
    });

    // The welcome page from Join in the watcher's menu.
    await session('phone', PHONE, '/', async (page) => {
      await page.locator('button[aria-label="More"]').click();
      await page.locator('.en-menu-item', { hasText: 'Join' }).click();
      ok((await page.locator('.en-join-other a', { hasText: 'Get the app' }).getAttribute('href')) === '/welcome', 'joining links to the app page');
    });

    // Mobile data: offer the map instead of saving it on its own.
    await session('phone', PHONE, '/', async (page, shot) => {
      const offer = await page.waitForSelector('.save-pill', { timeout: 15_000 }).then(() => true, () => false);
      await page.waitForTimeout(4000);
      const saved = await page.evaluate(async () => (await caches.keys()).some((k) => k.startsWith('corduroy-pkg-')));
      ok(offer && !saved, 'on mobile data the map is offered, not saved on its own');
      await shot('cell-offer', 300);
      await page.locator('.save-pill').click();
      const done = await page.waitForFunction(async () => !document.querySelector('.save-pill') && (await caches.keys()).some((k) => k.startsWith('corduroy-pkg-')), null, { timeout: 40_000, polling: 500 }).then(() => true, () => false);
      ok(done, 'tapping it saves the map');
    }, { setup: (ctx) => ctx.addInitScript(() => Object.defineProperty(navigator, 'connection', { value: { type: 'cellular', addEventListener() {} }, configurable: true })) });

    stopMock();
    await startMock('full');
  }

  if (want('3d')) {
    stopMock();
    await startMock('3d');
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.waitForFunction(() => window.corduroyMap.getPitch() > 40 && !window.corduroyMap.isMoving(), null, { polling: 250, timeout: 75_000 });
      await shot('3d', 2500);
    });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await page.waitForFunction(() => window.corduroyMap.getPitch() > 40 && !window.corduroyMap.isMoving(), null, { polling: 250, timeout: 75_000 });
      await shot('3d', 2500);
      await tapChip(page, 'Theo');
      await shot('3d-rider', 3000);
    });
  }

  if (want('trees')) {
    // Woods from the package's optional trees file, in the Snow look only (contract 0.7.1).
    const order = (page) => page.evaluate(() => {
      const ids = window.corduroyMap.getStyle().layers.map((l) => l.id);
      return { trees: ids.indexOf('trees'), hillshade: ids.indexOf('hillshade'), contours: ids.indexOf('contours'), runs: ids.indexOf('runs'), vis: window.corduroyMap.getLayer('trees') ? window.corduroyMap.getLayoutProperty('trees', 'visibility') : null };
    });
    stopMock();
    await startMock('3d');
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.waitForFunction(() => window.corduroyMap.getLayer('trees') && window.corduroyMap.getSource('trees'), null, { timeout: 30_000 });
      await page.locator('.ctl[title="Map"]').click();
      await page.locator('.look-snow').click();
      await page.waitForTimeout(400);
      let o = await order(page);
      ok(o.vis === 'visible' && o.hillshade < o.trees && o.trees < o.contours && o.contours < o.runs, `Snow: woods drawn above the shading, under contours and runs (${JSON.stringify(o)})`);
      await page.locator('.look-sat').click();
      await page.waitForTimeout(400);
      o = await order(page);
      ok(o.vis === 'none', 'Satellite: no woods drawn over the photos');
      await page.locator('.look-snow').click();
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => window.corduroyStore?.state.savedPackages.size > 0, null, { timeout: 60_000, polling: 500 }).catch(() => {});
      const cached = await page.evaluate(async () => {
        for (const k of await caches.keys()) if (k.startsWith('corduroy-pkg-')) {
          const reqs = await (await caches.open(k)).keys();
          if (reqs.some((r) => r.url.includes('/trees.geojson'))) return true;
        }
        return false;
      });
      ok(cached, 'Save map for no signal keeps the woods too');
    });
    stopMock();
    await startMock('full');
    // A resort with no trees file: no woods, no request for one.
    await session('phone', PHONE, '/', async (page) => {
      const misses = [];
      page.on('response', (r) => { if (r.status() === 404 && /trees/.test(r.url())) misses.push(r.url()); });
      await page.waitForSelector('.topbar-text:not([disabled])', { timeout: 15_000 });
      await page.locator('.topbar-text').click();
      await page.locator('.en-popover .en-mountains .en-day', { hasText: 'Cedar Basin' }).click();
      await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Cedar Basin' && !window.corduroyMap.getSource('trees'), null, { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(1500);
      const none = await page.evaluate(() => !window.corduroyMap.getSource('trees') && !window.corduroyMap.getLayer('trees'));
      ok(none && misses.length === 0, `no trees file: no woods and no requests for one (${misses.length})`);
    });
  }

  if (want('status')) {
    // Run and lift status shared from the resort's page (contract 0.7).
    stopMock();
    await startMock('full');
    // Read what the map was handed (querySourceFeatures can come back empty while a tile reloads).
    const feat = (page, src, name) => page.evaluate(([src, name]) => {
      const f = window.corduroyMap.getSource(src).serialize().data?.features?.find((x) => x.properties.name === name);
      return f ? f.properties : null;
    }, [src, name]);
    // Frame the marked runs and lifts: closed, groomed and on hold.
    const frameMarks = (page) => page.evaluate(() => {
        const m = window.corduroyMap;
        const names = ['Whiskey Jack', 'Long Shot', 'Little Bear', 'Lodgepole'];
        // Tracks hidden for this one picture so the runs underneath show.
        for (const id of ['tracks', 'tracks-casing', 'tracks-edge', 'tracks-edge-casing', 'tracks-future', 'tracks-tail', 'tracks-tail-casing']) if (m.getLayer(id)) m.setLayoutProperty(id, 'visibility', 'none');
        document.querySelectorAll('.maplibregl-marker').forEach((el) => { el.style.visibility = 'hidden'; });
        const pts = [...m.getSource('runs').serialize().data.features, ...m.getSource('lifts').serialize().data.features]
          .filter((f) => names.includes(f.properties.name))
          .flatMap((f) => (f.geometry.type === 'LineString' ? f.geometry.coordinates : f.geometry.coordinates.flat()));
        const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
        m.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: { top: 230, bottom: 300, left: 20, right: 100 }, duration: 0 });
      });
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.waitForFunction(() => !!window.corduroyStore.state.resortStatus, null, { timeout: 15_000 }).catch(() => {});
      await page.locator('.ctl[title="Map"]').click();
      const row = await page.locator('.map-menu .menu-open').textContent().catch(() => '');
      ok(/\d+ of \d+ runs open/.test(row ?? ''), 'the map menu says how many runs are open');
      await page.locator('.scrim.clear').click({ position: { x: 8, y: 300 } });
      // The chip can show before the map has drawn; wait for the marks.
      await page.waitForFunction(() => window.corduroyMap.getSource('runs').serialize().data?.features?.some((f) => f.properties.closed === true), null, { timeout: 30_000 }).catch(() => {});
      const wj = await feat(page, 'runs', 'Whiskey Jack');
      const kestrel = await feat(page, 'runs', 'Kestrel');
      const gondola = await feat(page, 'lifts', 'Ridge Gondola');
      const bear = await feat(page, 'lifts', 'Little Bear');
      ok(wj?.closed === true && kestrel?.groomed === true && gondola?.lstatus === 'hold' && bear?.lstatus === 'closed', 'closed runs and lifts, groomed runs and a lift on hold are marked on the map');
      await frameMarks(page);
      await shot('status-map', 2500);
      await page.locator('.ctl[title="Map"]').click();
      await page.locator('.map-menu .menu-open').click();
      await page.waitForSelector('.runs-lifts');
      const liftsText = await page.locator('.runs-lifts').textContent();
      await page.locator('.runs-lifts [role="tab"]', { hasText: 'Runs' }).click();
      const text = liftsText + await page.locator('.runs-lifts').textContent();
      ok(text.includes('Summit Platter') && text.includes('Hidden Chute') && text.includes('Front Side') && text.includes('East Ridge') && text.includes('Groomed'),
        'the list shows lifts and runs by area, groomed ones, and names not on the map');
      await shot('status-list', 400);
      // Sort choices, kept per tab on this device.
      const firstRun = () => page.locator('.runs-lifts .status-list li b').first().textContent();
      const sortBy = (label) => page.locator('.runs-lifts .sort-row button', { hasText: label }).click();
      await sortBy('Hardest');
      const hardest = await firstRun();
      await sortBy('A to Z');
      const az = await firstRun();
      await sortBy('Easiest');
      const easiest = await firstRun();
      ok(hardest === 'Hidden Chute' && az === 'Bunny Hop' && easiest === 'Elk Traverse' && await page.locator('.runs-lifts .field .label').count() === 0,
        `runs sort hardest, A to Z and easiest first, without area headings (${hardest}, ${az}, ${easiest})`);
      await shot('status-list-sorted', 300);
      await page.locator('.runs-lifts [role="tab"]', { hasText: 'Lifts' }).click();
      const liftOrder = await page.locator('.runs-lifts .status-list li b').allTextContents();
      ok(liftOrder.join('|') === 'Juniper Express|Ridge Gondola #7|Summit Platter|Little Bear', `lifts open first, then on hold, opening later, closed (${liftOrder.join(', ')})`);
      await page.locator('.runs-lifts .dialog-head .icon-btn').click();
      await page.locator('.map-menu .menu-open').click().catch(async () => { await page.locator('.ctl[title="Map"]').click(); await page.locator('.map-menu .menu-open').click(); });
      await page.locator('.runs-lifts [role="tab"]', { hasText: 'Runs' }).click();
      ok(await page.locator('.runs-lifts .sort-row button.on').textContent() === 'Easiest', 'the sort choice is remembered');
      await sortBy('By area');
      // Search: any words of the name or area, in any order, ignoring case and punctuation.
      const names = () => page.locator('.runs-lifts .status-list li b').allTextContents();
      const find = page.locator('.runs-lifts .list-search input');
      await find.fill('KES');
      const kes = await names();
      await find.fill('catwalk east');
      const cat = await names();
      await shot('status-list-search', 300);
      await find.fill('zzz');
      const none = await page.locator('.runs-lifts .list-none').textContent();
      await page.locator('.runs-lifts .list-search-clear').click();
      const all = await names();
      await page.locator('.runs-lifts [role="tab"]', { hasText: 'Lifts' }).click();
      await find.fill('gondola 7');
      const gon = await names();
      ok(kes.join() === 'Kestrel - Upper' && cat.join() === 'Lower Catwalk' && none === 'No runs match "zzz".' && all.length === 11 && gon.join() === 'Ridge Gondola #7',
        `search finds runs and lifts by name or area, says when nothing matches, and clears (${kes} / ${cat} / ${none} / ${all.length} / ${gon})`);
      await page.locator('.runs-lifts .dialog-head .icon-btn').click();
      await page.locator('.map-menu .menu-open').click().catch(async () => { await page.locator('.ctl[title="Map"]').click(); await page.locator('.map-menu .menu-open').click(); });
      ok(await find.inputValue() === '', 'closing the list clears the search');
      await page.locator('.runs-lifts [role="tab"]', { hasText: 'Runs' }).click();
      await page.locator('.runs-lifts .dialog-head .icon-btn').click();
      // Someone shares a newer status: the map and chip follow.
      const stUrl = BASE + '/api/resorts/6f1c1b1e-1a2b-4c3d-8e9f-0000000000a1/status';
      const prev = await (await fetch(stUrl)).json();
      const strip = ({ osm_ids, ...x }) => x;
      await fetch(stUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer dev-token' },
        body: JSON.stringify({
          source_time: Date.now(), lifts: prev.lifts.map(strip),
          runs: prev.runs.map((r) => strip(r.name === 'Whiskey Jack' ? { ...r, open: true, groomed: true } : r)),
        }),
      });
      const updated = await page.waitForFunction(() => {
        const f = window.corduroyMap.getSource('runs').serialize().data?.features?.find((x) => x.properties.name === 'Whiskey Jack');
        return f && f.properties.closed === false;
      }, null, { timeout: 15_000 }).then(() => true, () => false);
      ok(updated, 'a newly shared status updates the map on its own');
    });
    // "Runs and lifts": the Android app's bridge when it is there, else a new tab.
    // (Inside the app with no token, Join covers the map, so this one has a token.)
    await session('phone', PHONE, '/#token=dev-token', async (page) => {
      await page.waitForTimeout(1500);
      await page.locator('.ctl[title="Map"]').click();
      await page.locator('.map-menu .menu-open').click();
      await page.locator('.runs-lifts .btn', { hasText: "Open the resort's page" }).click();
      ok(await page.evaluate(() => window.__opened) === '6f1c1b1e-1a2b-4c3d-8e9f-0000000000a1', 'in the Android app, "Runs and lifts" asks the app to open the page');
    }, { setup: (ctx) => ctx.addInitScript(() => { window.CorduroyApp = { openStatus: (id) => { window.__opened = id; } }; }) });
    await session('desktop', DESKTOP, '/', async (page, shot, ctx) => {
      await page.waitForTimeout(1500);
      await page.locator('.ctl[title="Map"]').click();
      const popup = ctx.waitForEvent('page', { timeout: 8000 }).catch(() => null);
      await page.locator('.map-menu .menu-open').click();
      await page.locator('.runs-lifts .btn', { hasText: "Open the resort's page" }).click();
      const p = await popup;
      ok(!!p && p.url().includes('/dev/status-page'), 'elsewhere, "Runs and lifts" opens the resort page in a new tab');
      await p?.close();
      // A resort with no status page: no button, no chip.
      await page.locator('.runs-lifts .dialog-head .icon-btn').click();
      await page.locator('.topbar-text').click();
      await page.locator('.en-popover .en-mountains .en-day', { hasText: 'Cedar Basin' }).click();
      await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Cedar Basin', null, { timeout: 15_000 });
      await page.waitForTimeout(1200);
      await page.locator('.ctl[title="Map"]').click();
      ok(await page.locator('.map-menu .menu-open').count() === 0, 'no status page: no runs and lifts row');
      await page.locator('.scrim.clear').click({ position: { x: 8, y: 300 } });
      await page.locator('.empty .btn', { hasText: 'Go live' }).click();
      await page.waitForFunction(() => !!window.corduroyStore.state.resortStatus, null, { timeout: 15_000 });
      await page.locator('.ctl[title="Map"]').click();
      await page.locator('.map-menu .menu-open').click();
      await page.waitForSelector('.runs-lifts');
      await shot('status-list', 500);
    });
    // The same marks on the satellite look (the made-up area with photos).
    stopMock();
    await startMock('3d');
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.waitForFunction(() => !!window.corduroyStore.state.resortStatus, null, { timeout: 30_000 });
      await page.locator('.ctl[title="Map"]').click();
      // The menu also has Hide closed runs; this is the 3D one.
      const sw = page.locator('.map-menu .menu-switch', { hasText: '3D terrain' }).locator('input[role="switch"]');
      if (await sw.count() && await sw.isChecked()) await sw.click();
      await page.locator('.look-sat').click();
      await page.locator('.scrim.clear').click({ position: { x: 8, y: 300 } });
      await page.waitForFunction(() => window.corduroyMap.getPitch() < 1 && !window.corduroyMap.isMoving(), null, { polling: 250, timeout: 60_000 });
      await frameMarks(page);
      await shot('status-map-satellite', 4000);
    });
    stopMock();
    await startMock('full');
  }

  if (want('snow')) {
    // Snow or Satellite, 3D on or off, remembered; Snow works with no signal.
    stopMock();
    await startMock('3d');
    const mapState = (page) => page.evaluate(() => {
      const m = window.corduroyMap;
      return { imagery: m.getLayoutProperty('imagery', 'visibility'), contours: m.querySourceFeatures('contours', { sourceLayer: 'contours' }).length, pitch: m.getPitch(), terrain: !!m.getTerrain() };
    });
    await session('phone', PHONE, '/', async (page, shot, ctx) => {
      await page.waitForFunction(() => window.corduroyMap.getPitch() > 40 && !window.corduroyMap.isMoving(), null, { polling: 250, timeout: 75_000 }).catch(() => {});
      await page.locator('.ctl[title="Map"]').click();
      await shot('map-menu', 400);
      await page.locator('.look-snow').click();
      await page.waitForFunction(() => window.corduroyMap.querySourceFeatures('contours', { sourceLayer: 'contours' }).length > 0, null, { timeout: 30_000, polling: 500 }).catch(() => {});
      let st = await mapState(page);
      ok(st.imagery === 'none' && st.contours > 0, `Snow: no imagery, contour lines from the terrain (${st.contours})`);
      await page.keyboard.press('Escape');
      await shot('snow-3d', 2500);
      await page.locator('.ctl[title="Map"]').click();
      await page.locator('.map-menu .toggle', { hasText: '3D terrain' }).click();
      await page.waitForFunction(() => window.corduroyMap.getPitch() < 1 && !window.corduroyMap.getTerrain(), null, { timeout: 10_000 }).catch(() => {});
      st = await mapState(page);
      ok(st.pitch < 1 && !st.terrain, '3D off: a flat map');
      await page.keyboard.press('Escape');
      await shot('snow-2d', 2000);
      await page.locator('.ctl[title="Map"]').click();
      await page.locator('.look-sat').click();
      await page.waitForTimeout(500);
      st = await mapState(page);
      ok(st.imagery === 'visible', 'Satellite: the photos are back');
      await page.locator('.look-snow').click();
      await page.keyboard.press('Escape');
      // Remembered on this device, and Snow keeps working with no signal.
      await page.waitForFunction(() => window.corduroyStore?.state.savedPackages.size > 0, null, { timeout: 60_000, polling: 500 }).catch(() => {});
      await ctx.setOffline(true);
      await page.reload({ waitUntil: 'load' }).catch(() => {});
      const back = await page.waitForFunction(() => {
        const m = window.corduroyMap;
        return m && m.getLayer('imagery') && m.getLayoutProperty('imagery', 'visibility') === 'none' && !m.getTerrain()
          && m.querySourceFeatures('contours', { sourceLayer: 'contours' }).length > 0;
      }, null, { timeout: 45_000, polling: 500 }).then(() => true, () => false);
      ok(back, 'Snow and 3D off are remembered, and contours draw with no signal from the saved terrain');
      await ctx.setOffline(false);
    });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await page.waitForFunction(() => window.corduroyMap.getPitch() > 40 && !window.corduroyMap.isMoving(), null, { polling: 250, timeout: 75_000 }).catch(() => {});
      await page.locator('.ctl[title="Map"]').click();
      await page.locator('.look-snow').click();
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => window.corduroyMap.querySourceFeatures('contours', { sourceLayer: 'contours' }).length > 0, null, { timeout: 30_000, polling: 500 }).catch(() => {});
      await shot('snow-3d', 2500);
    });
    // A test area with no photos opens in Snow.
    stopMock();
    await startMock('full');
    await session('phone', PHONE, '/', async (page) => {
      await page.locator('.ctl[title="Map"]').click();
      await page.waitForSelector('.look-snow.on', { timeout: 10_000 }).catch(() => {});
      ok(await page.locator('.look-sat[disabled]').count() === 1 && await page.locator('.look-snow.on').count() === 1, 'no photos in the package: Snow, Satellite unavailable');
    });
  }

  if (want('boundary')) {
    stopMock();
    await startMock('boundary-only');
    await session('phone', PHONE, '/', async (page, shot) => { await shot('boundary-only'); });
  }
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  await cleanup();
}
