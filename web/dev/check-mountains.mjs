// The all-mountains map, tried like a person would on a phone, against a real
// server's mountains (read only: anything but GET is refused).
//   npm run build && HESH=http://xumbrel:7490 node dev/check-mountains.mjs
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const HESH = process.env.HESH ?? 'http://xumbrel:7490';
const OUT = process.env.OUT ?? join(root, 'docs', 'screenshots');
mkdirSync(OUT, { recursive: true });
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pbf': 'application/x-protobuf', '.png': 'image/png' };
/** Who is skiing: null nobody, else the name of the mountain. */
let skiing = null;
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' });
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  if (path.startsWith('/api/') || path.startsWith('/packages/') || path.startsWith('/avatars/')) {
    if (req.method !== 'GET') { res.writeHead(403); return res.end(); }
    if (path === '/api/stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); 
      const get = async (p) => (await fetch(HESH + p)).json();
      const [g, { trips }] = await Promise.all([get('/api/group'), get('/api/trips')]);
      const now = Date.now(), trip = trips.find((t) => t.resort.name === skiing);
      const ben = g.riders.find((r) => r.name === 'Ben') ?? g.riders[0];
      const last_seen = trip ? [{ rider_id: ben.id, t: now, state: 'riding', stale: false, batt: 80, speed_mps: 6, fix: { t: now, lat: 39.62, lon: -106.37, acc: 5, spd: 6 } }] : [];
      if (trip) { trip.status = 'current'; trip.end_date = today; trip.days.push(today); }
      return res.write(`event: snapshot\ndata: ${JSON.stringify({ type: 'snapshot', server_time: now, riders: g.riders, last_seen, ...(trip ? { trip } : {}) })}\n\n`);
    }
    try {
      const r = await fetch(HESH + req.url, { headers: req.headers.range ? { range: req.headers.range } : {} });
      let body = Buffer.from(await r.arrayBuffer());
      if (path === '/api/trips') {
        const j = JSON.parse(body);
        for (const t of j.trips) {
          t.status = skiing === t.resort.name ? 'current' : 'past';
          t.days = t.days.filter((d) => d !== today);
          if (skiing === t.resort.name) { t.days.push(today); t.end_date = today; }
        }
        body = Buffer.from(JSON.stringify(j));
      }
      const h = { 'content-type': r.headers.get('content-type') ?? 'application/octet-stream' };
      for (const k of ['content-range', 'accept-ranges', 'etag']) if (r.headers.get(k)) h[k] = r.headers.get(k);
      res.writeHead(r.status, h); res.end(body);
    } catch { res.writeHead(502); res.end(); }
    return;
  }
  let f = join(root, 'dist', normalize(decodeURIComponent(path)));
  if (path === '/' || !existsSync(f)) f = join(root, 'dist', 'index.html');
  res.writeHead(200, { 'content-type': TYPES[extname(f)] ?? 'application/octet-stream' }); res.end(readFileSync(f));
});
await new Promise((r) => server.listen(Number(process.env.PORT ?? 0), r));
const BASE = `http://localhost:${server.address().port}/`;
const ok = (c, what) => { console.log(`${c ? 'PASS' : 'FAIL'} ${what}`); if (!c) process.exitCode = 1; };
let browser;
const stop = async () => { await browser?.close().catch(() => {}); server.closeAllConnections(); server.close(); };
process.on('SIGTERM', () => stop().then(() => process.exit(143)));
process.on('SIGINT', () => stop().then(() => process.exit(130)));
try {
  browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const open = async (o = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, timezoneId: 'America/Denver', serviceWorkers: 'block', ...o });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => ok(false, `page error: ${e}`));
    await page.goto(BASE);
    return { ctx, page, shot: (n) => page.screenshot({ path: join(OUT, `mountains-${n}.png`) }) };
  };
  const title = (p) => p.locator('.topbar-title').textContent();
  const on = (p) => p.evaluate(() => { const c = document.querySelector('canvas.mountains'); return !!c && !c.hidden; });
  /** Where a mountain's name is: found by asking the page's own projection is overkill, so tap the canvas around it. */
  const ready = (p) => p.waitForFunction(() => document.querySelectorAll('.mountains-list button').length > 1, null, { timeout: 40_000 }).then(() => p.waitForTimeout(3500));

  const part = process.argv[2];
  // One hidden phone screen, driven a line at a time on stdin, to try by hand:
  // tap x y | drag x1 y1 x2 y2 | zoom x y in|out | back | wait ms | shot name
  if (part === 'hand') {
    const { page, shot } = await open();
    const { createInterface } = await import('node:readline');
    const quit = setTimeout(() => stop().then(() => process.exit(0)), Number(process.env.FOR_MS ?? 1_200_000));
    console.log('ready');
    for await (const line of createInterface({ input: process.stdin })) {
      const [c, ...a] = line.trim().split(/\s+/), n = a.map(Number);
      try {
        if (c === 'tap') await page.touchscreen.tap(n[0], n[1]);
        else if (c === 'drag') { await page.mouse.move(n[0], n[1]); await page.mouse.down(); await page.mouse.move(n[2], n[3], { steps: 12 }); await page.mouse.up(); }
        else if (c === 'zoom') { await page.mouse.move(n[0], n[1]); for (let i = 0; i < 5; i++) { await page.mouse.wheel(0, a[2] === 'in' ? -100 : 100); await page.waitForTimeout(60); } }
        else if (c === 'back') console.log('back', await page.evaluate(() => window.Corduroy.back()));
        else if (c === 'wait') await page.waitForTimeout(Math.min(n[0], 10_000));
        else if (c === 'shot') await shot(a[0]);
        else if (c === 'quit') break;
        console.log('done', line);
      } catch (e) { console.log('error', String(e).split('\n')[0]); }
    }
    clearTimeout(quit);
    await stop();
    process.exit(0);
  }
  // Nobody skiing.
  if (!part || part === 'open') {
  const { ctx, page, shot } = await open();
  await ready(page);
  ok(await on(page) && await title(page) === 'Mountains', 'nobody skiing: opens on all the mountains');
  ok(!(await page.locator('.live-btn, .rdot, .tl').count()), 'no old dot, no Back to live, no timeline');
  ok(await page.locator('.strip .chip').count() > 1, 'everyone is along the bottom');
  ok(!/mph|Stopped|Didn/.test(await page.locator('.bottom').textContent()), 'no old speeds or Stopped');
  await shot('big');
  await page.locator('.controls .ctl').first().tap();
  await page.waitForTimeout(400);
  await shot('menu');
  await page.locator('.map-menu input').evaluate((e) => e.click());
  await page.waitForTimeout(500);
  await page.locator('.scrim').tap({ position: { x: 20, y: 500 } });
  await page.waitForTimeout(600);
  await shot('real');
  await page.reload(); await ready(page);
  ok(await page.evaluate(() => window.corduroyStore.state.bigMountains) === false, 'the size picked is kept');
  await page.locator('.controls .ctl').first().tap();
  await page.locator('.map-menu input').evaluate((e) => e.click());
  await page.locator('.scrim').tap({ position: { x: 20, y: 500 } });
  await page.waitForTimeout(600);

  // Tap Park City where it is drawn: scan for a spot that opens it.
  const box = await page.evaluate(() => { const c = document.querySelector('canvas.mountains'); return { w: c.clientWidth, h: c.clientHeight }; });
  const spot = process.env.TAP ? process.env.TAP.split(',').map(Number) : [box.w * 0.24, box.h * 0.5];
  await page.touchscreen.tap(...spot);
  await page.waitForTimeout(700); await shot('flying');
  await page.waitForFunction(() => document.querySelector('canvas.mountains').hidden, null, { timeout: 20_000 }).catch(() => {});
  ok(await title(page) === 'Park City' && !(await on(page)), `tapping Park City opens its map (${await title(page)})`);
  await page.waitForTimeout(4500); await shot('parkcity');
  const fit = await page.evaluate(() => { const t = document.querySelector('.topbar-title'); return [t.scrollWidth, t.clientWidth, t.clientHeight]; });
  ok(fit[0] <= fit[1] && fit[2] < 30, `the name and its arrow fit on one line (${fit})`);
  const cam = () => page.evaluate(() => { const m = window.corduroyMap; return { z: m.getZoom(), b: m.getBearing(), p: m.getPitch(), c: m.getCenter() }; });
  /** A slow machine is still turning into 3D after a few seconds: wait until the view has held still. */
  const still = async () => { let was = '', held = 0; for (let i = 0; i < 40 && held < 4; i++) { const c = await cam(), now = JSON.stringify(c); held = now === was && c.p > 1 ? held + 1 : 0; was = now; await page.waitForTimeout(500); } return cam(); };
  const landed = await still();
  await page.locator('.controls .ctl').first().tap(); await page.waitForTimeout(300);
  await page.locator('.whole').tap(); await page.waitForTimeout(1500);
  const whole = await still();
  ok(Math.abs(landed.z - whole.z) < 0.1 && Math.abs(landed.p - whole.p) < 2 && Math.abs(landed.c.lng - whole.c.lng) < 0.01, `lands on the whole mountain, as usual (zoom ${landed.z.toFixed(2)} / ${whole.z.toFixed(2)}, tilt ${landed.p.toFixed(1)} / ${whole.p.toFixed(1)}, ${((landed.c.lng - whole.c.lng) * 1000).toFixed(1)} thousandths of a degree apart)`);
  await page.locator('.topbar-out').tap();
  await page.waitForTimeout(500); await shot('out');
  await page.waitForTimeout(1600);
  ok(await on(page) && await title(page) === 'Mountains', 'the arrow goes back out');
  await page.locator('.mountains-list button', { hasText: 'Vail' }).evaluate((e) => e.click());
  await page.waitForFunction(() => document.querySelector('canvas.mountains').hidden, null, { timeout: 20_000 }).catch(() => {});
  await page.waitForTimeout(4500);
  ok(await title(page) === 'Vail', 'then into Vail'); await shot('vail');
  ok(await page.evaluate(() => window.Corduroy.back()) && (await page.waitForTimeout(1800), await on(page)), "the phone's Back goes out to the mountains");
  ok(await page.evaluate(() => window.Corduroy.back()) === false, 'and Back again leaves Hesh');
  // Back into the same one, at once.
  await page.locator('.mountains-list button', { hasText: 'Vail' }).evaluate((e) => e.click());
  const t0 = Date.now();
  await page.waitForFunction(() => document.querySelector('canvas.mountains').hidden, null, { timeout: 20_000 }).catch(() => {});
  ok(!(await on(page)) && await title(page) === 'Vail', `the same mountain again opens (${Date.now() - t0} ms)`);
  // An old day.
  await page.locator('.topbar-text').tap();
  await page.locator('.en-trip:not(.en-mountains) .en-day').first().tap();
  await page.waitForTimeout(500);
  if (await page.locator('.en-popover').count()) await page.locator('.en-trip:not(.en-mountains) [role=option]').first().tap();
  await page.waitForTimeout(4000);
  ok(await page.locator('.tl').count() === 1 && await page.locator('.live-btn').count() === 0, 'an old day opens from the name, with no Back to live'); await shot('oldday');
  await ctx.close();
  }
  for (const half of ['fingers', 'quick']) if (!part || part === half) {
    const { ctx, page, shot } = await open();
    await ready(page);
    const drag = async (x1, y1, x2, y2) => { await page.mouse.move(x1, y1); await page.mouse.down(); await page.mouse.move(x2, y2, { steps: 8 }); await page.mouse.up(); };
    const pinch = async (x, y, d) => { await page.mouse.move(x, y); for (let i = 0; i < 5; i++) { await page.mouse.wheel(0, d); await page.waitForTimeout(40); } };
    const same = () => page.screenshot({ clip: { x: 0, y: 70, width: 340, height: 760 } });
    await page.waitForTimeout(1500);
    const first = await same();
    // Waits (a slow machine draws slowly) for the screen to be back as it began.
    const asFirst = async (name) => {
      for (let i = 0; i < 16; i++) { if (Buffer.compare(first, await same()) === 0) return true; await page.waitForTimeout(400); }
      const { writeFileSync } = await import('node:fs');
      writeFileSync(`${OUT}/diff-${name}-a.png`, first); writeFileSync(`${OUT}/diff-${name}-b.png`, await same());
      return false;
    };
    if (half === 'fingers') {
    for (let i = 0; i < 6; i++) await drag(200, 700, 200, 150);
    for (let i = 0; i < 6; i++) await drag(350, 400, 30, 400);
    await shot('far');
    await page.locator('.topbar-text').tap(); await page.locator('.en-mountains .en-day', { hasText: 'Vail' }).tap();
    await page.waitForFunction(() => document.querySelector('canvas.mountains').hidden, null, { timeout: 20_000 }).catch(() => {});
    await page.waitForTimeout(1500);
    let n = 0;
    const z0 = await page.evaluate(() => { const m = window.corduroyMap; window.zOut = 0; window.sizes = new Set(); const c = document.querySelector('canvas.mountains').getContext('2d'), draw = c.setTransform.bind(c); c.setTransform = (...a) => { window.sizes.add(a[0]); draw(...a); }; m.on('zoomend', () => { window.zOut ||= window.corduroyStore.state.mountains ? m.getZoom() : 0; }); return m.getZoom(); });
    for (; n < 12 && !(await on(page)); n++) {
      // The scroll ends once the mountains are out: going on after that is zooming out there.
      await page.mouse.move(200, 450);
      for (let i = 0; i < 5 && !(await on(page)); i++) { await page.mouse.wheel(0, 100); await page.waitForTimeout(40); }
      await page.waitForTimeout(400);
    }
    const far = z0 - await page.evaluate(() => window.zOut);
    ok(await on(page) && far <= 2.2, `Vail zoomed out by hand reaches all the mountains (${far.toFixed(2)} halvings, ${n} scrolls)`);
    await page.waitForTimeout(2200);
    await page.waitForTimeout(1500);
    const steps = await page.evaluate(() => window.sizes.size);
    ok(steps >= 8, `it flies out rather than jumping (${steps} sizes drawn)`);
    ok(await asFirst('out'), 'the first screen comes back exactly as it was'); await shot('again');
    for (n = 0; n < 14 && await on(page); n++) { await pinch(328, 540, -100); if (n === 3) await shot('pinching'); await page.waitForTimeout(500); }
    await page.waitForTimeout(1500);
    ok(await title(page) === 'Vail' && !(await on(page)), `zooming in on Vail by hand opens it (${n} pinches)`);
    } else {
    await page.touchscreen.tap(328, 540);
    await page.waitForFunction(() => document.querySelector('canvas.mountains').hidden, null, { timeout: 20_000 }).catch(() => {});
    // Quick: out, then the other one while it is still flying.
    await page.locator('.topbar-out').tap(); await page.waitForTimeout(350);
    await page.touchscreen.tap(84, 480);
    await page.waitForFunction(() => document.querySelector('canvas.mountains').hidden, null, { timeout: 20_000 }).catch(() => {});
    ok(await title(page) === 'Park City', `out and straight into the other one (${await title(page)})`);
    await page.locator('.topbar-out').tap(); await page.waitForTimeout(500);
    await page.touchscreen.tap(200, 750); await page.waitForTimeout(3000);
    ok(await asFirst('tap'), 'a tap on nothing lets it finish flying out'); await shot('settled');
    }
    await ctx.close();
  }

  // Zoom in by hand till the mountain takes over; and a computer screen.
  if (!part || part === 'live') {
    const { ctx, page, shot } = await open({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 });
    await ready(page); await shot('desktop');
    await page.mouse.move(600, 400); await page.mouse.wheel(0, 120); await page.waitForTimeout(500);
    ok(await on(page), 'a small zoom stays on the mountains');
    const at = await page.evaluate(() => { const c = document.querySelector('canvas.mountains'); return [c.clientWidth, c.clientHeight]; });
    for (let i = 0; i < 24 && await on(page); i++) { await page.mouse.move(at[0] * 0.4 , at[1] * 0.5); await page.mouse.wheel(0, -200); await page.waitForTimeout(60); }
    await page.waitForTimeout(300); await shot('desktop-in');
    await ctx.close();
  }
  // Someone skiing at Vail: straight there, live.
  skiing = 'Vail';
  if (!part || part === 'live') {
    const { ctx, page, shot } = await open();
    await page.waitForTimeout(6000);
    ok(!(await on(page)) && await title(page) === 'Vail' && await page.locator('.live-word').count() === 1, 'someone skiing: opens on them, live'); await shot('live');
    await page.locator('.topbar-out').tap(); await page.waitForTimeout(6000);
    ok(await on(page), 'the mountains stay open when gone to by hand'); await shot('live-out');
    await ctx.close();
  }
  // However a mountain is opened, it lands the same way.
  if (!part || part === 'land') {
    skiing = null;
    const { ctx, page, shot } = await open();
    await ready(page);
    const cam = () => page.evaluate(() => { const m = window.corduroyMap, c = m.getCenter(); return [m.getZoom(), c.lng * 60, c.lat * 80, m.getBearing() / 20, m.getPitch() / 20]; });
    const land = async () => {
      await page.waitForFunction(() => document.querySelector('canvas.mountains').hidden, null, { timeout: 20_000 }).catch(() => {});
      let was = await cam(), still = 0;
      for (let i = 0; i < 60 && still < 5; i++) { await page.waitForTimeout(400); const now = await cam(); still = (await page.evaluate(() => window.corduroyMap.areTilesLoaded() && !window.corduroyMap.isMoving() && !!window.corduroyMap.getTerrain())) && now.every((v, k) => Math.abs(v - was[k]) < 0.01) ? still + 1 : 0; was = now; }
      console.log('landed', was.map((v) => v.toFixed(2)).join(' '), still >= 5 ? '' : 'NEVER SETTLED');
      return was;
    };
    const out = async () => { await page.locator('.topbar-out').tap(); await page.waitForTimeout(2500); };
    const lands = [];
    await page.touchscreen.tap(328, 540); lands.push(await land()); await shot('land-big');
    await page.locator('.topbar-out').tap(); await page.waitForTimeout(2500);
    await page.evaluate(() => window.corduroyStore.update({ bigMountains: false })); await page.waitForTimeout(500);
    await page.touchscreen.tap(352, 505); lands.push(await land()); await shot('land-real');
    await out();
    await page.evaluate(() => window.corduroyStore.update({ bigMountains: true })); await page.waitForTimeout(500);
    await page.touchscreen.tap(84, 480); await page.waitForTimeout(400); await page.locator('.topbar-out').tap(); await page.waitForTimeout(400); await page.touchscreen.tap(328, 540);
    lands.push(await land()); await shot('land-quick');
    const off = lands.map((l) => Math.max(...l.map((v, k) => Math.abs(v - lands[0][k]))));
    ok(await title(page) === 'Vail' && off.every((d) => d < 0.15), `Vail lands the same each time (${off.map((d) => d.toFixed(2))})`);
    await out();
    await page.mouse.move(200, 300); for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, -100); await page.waitForTimeout(40); }
    ok(await page.evaluate(() => window.Corduroy.back()) === true && await on(page), "the phone's Back undoes zooming on the first screen");
    await page.waitForTimeout(2500);
    ok(await page.evaluate(() => window.Corduroy.back()) === false, 'and then leaves Hesh');
    await ctx.close();
  }
  // Your own dot, as the Android app hands it over: late, somewhere new after coming back, unknown, or an older app.
  if (!part || part === 'dot') {
    skiing = null;
    const { ctx, page, shot } = await open();
    await page.addInitScript(() => {
      window.place = { lat: 38.57, lon: -109.55 }; window.asked = 0;
      window.CorduroyApp = { askPlace: () => { window.asked++; const wait = window.asked === 1 ? 500 : 900; setTimeout(() => window.Corduroy.onPlace(window.place ? JSON.stringify(window.place) : ''), wait); } };
      const f = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function (t, x, y, ...r) { if (t === 'You') window.youAt = [x, y, performance.now()]; if (t === 'Park City' || t === 'Vail') (window.names ??= {})[t] = [x, y, performance.now()]; return f.call(this, t, x, y, ...r); };
    });
    await page.goto(BASE); await ready(page); await page.addStyleTag({ content: '#ui{visibility:hidden}' }); await shot('you'); // no sign-in here, so its screen would cover the picture
    // Known before the mountains have loaded, your place alone must not take over the view.
    // Names from the same drawing as the latest dot: whatever is on screen now.
    const names = await page.evaluate(() => Object.fromEntries(Object.entries(window.names ?? {}).filter(([, v]) => window.youAt && Math.abs(v[2] - window.youAt[2]) < 40)));
    const inView = (p) => !!p && p[0] > 0 && p[0] < 412 && p[1] > 64 && p[1] < 830;
    ok(inView(names['Park City']) && inView(names.Vail), 'both mountains are on screen with you');
    const seen = () => page.evaluate(() => window.youAt && performance.now() - window.youAt[2] < 1500 ? window.youAt.slice(0, 2) : null);
    const back = () => page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await back(); await page.waitForTimeout(1900); const one = await seen();
    ok(!!one && one[0] > 0 && one[0] < 412 && one[1] > 64 && one[1] < 830, `your dot is on screen (${one})`);
    await page.evaluate(() => { window.place = { lat: 40.76, lon: -111.89 }; }); await back(); await page.waitForTimeout(1900); const two = await seen();
    ok(!!two && Math.hypot(two[0] - one[0], two[1] - one[1]) > 20, `back in Hesh somewhere else: the dot moved (${two})`);
    await page.evaluate(() => { window.place = { lat: 40.65, lon: -111.51 }; }); await back(); await page.waitForTimeout(1900); const at = await seen(); await shot('you-parkcity');
    ok(!!at && at[0] > 115 && at[0] < 155 && at[1] > 440 && at[1] < 500, `at Park City: the dot is on the big Park City (${at})`);
    await page.evaluate(() => { window.place = null; }); await back(); await page.waitForTimeout(2600);
    ok(!(await seen()), 'no place known: no dot');
    await page.addInitScript(() => { window.CorduroyApp = {}; }); await page.goto(BASE); await ready(page);
    ok(await on(page) && !(await page.evaluate(() => window.youAt)), 'an older app: the big map as before, no dot');
    await ctx.close();
  }
  // Someone starts while the mountains are open.
  skiing = null;
  if (!part || part === 'live' || part === 'later') {
    const { ctx, page } = await open();
    await ready(page);
    skiing = 'Vail';
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); const n = Date.now; Date.now = () => n() + 2 * 3600_000; Object.defineProperty(document, 'hidden', { value: false, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
    const t0 = Date.now();
    await page.waitForFunction(() => document.querySelector('canvas.mountains').hidden, null, { timeout: 20_000 }).catch(() => {});
    ok(await title(page) === 'Vail' && !(await on(page)), `back in Hesh hours later with someone skiing: on them (${Date.now() - t0} ms)`);
    await ctx.close();
  }
} catch (e) { ok(false, String(e)); } finally { await stop(); }
