// Adding a video by hand, end to end: the built map against the real server
// (a throwaway data folder), a fake rider's morning, and videos made here the
// way an Insta360 export looks. Needs ffmpeg, a resort package, and a browser
// that plays MP4 (Playwright's own Chromium can't): BROWSER=path, else Brave.
//   (cd ../server && npm run build) && npm run build && node dev/check-add-media.mjs [package dir] [out dir]
// HOLD=1 leaves the server up and prints a sign-in link, for trying it by hand.
import { chromium } from 'playwright';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const server = join(here, '..', '..', 'server');
const pkg = process.argv[2] ?? join(homedir(), 'corduroy-data/packages/vail');
const work = mkdtempSync(join(tmpdir(), 'hesh-add-'));
const OUT = process.argv[3] ?? join(work, 'shots');
mkdirSync(OUT, { recursive: true });
const PORT = 8890 + Math.floor(Math.random() * 100);
const BASE = `http://localhost:${PORT}`;
const BROWSER = process.env.BROWSER ?? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
const CODE = 'test-code-1';
const env = { ...process.env, DATA_DIR: join(work, 'data'), PORT: String(PORT), WEB_DIR: join(here, '..', 'dist') };
const cli = (...a) => execFileSync(process.execPath, [join(server, 'dist/cli.js'), ...a], { env, cwd: server, encoding: 'utf8' });
const ok = (c, what) => { console.log(`${c ? 'PASS' : 'FAIL'} ${what}`); if (!c) process.exitCode = 1; };

let srv = null, browser = null;
async function cleanup() {
  await browser?.close().catch(() => {});
  if (srv && srv.exitCode === null) srv.kill('SIGTERM');
  if (!process.env.KEEP) rmSync(work, { recursive: true, force: true });
}
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, async () => { await cleanup(); process.exit(1); });

function video(name, secs, created, size = '1280x720', extra = []) {
  const f = join(work, name);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=${size}:r=30:d=${secs}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', ...extra,
    ...(created ? ['-metadata', `creation_time=${created}`] : []), f]);
  return f;
}

try {
  cli('group', 'create', '--name', 'Family', '--code', CODE);
  cli('resort', 'import', '--dir', pkg);
  srv = spawn(process.execPath, [join(server, 'dist/server.js')], { env, cwd: server, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; ; i++) {
    if (await fetch(`${BASE}/api/resorts`).then((r) => r.ok, () => false)) break;
    if (i > 60) throw new Error('server did not start');
    await new Promise((r) => setTimeout(r, 500));
  }
  execFileSync('npx', ['tsx', 'scripts/simulate-rider.ts', '--server', BASE, '--code', CODE, '--name', 'Sam', '--backfill-min', '120', '--once'], { cwd: server, stdio: 'ignore' });
  const trips = (await (await fetch(`${BASE}/api/trips`)).json()).trips;
  const trip = trips.at(-1), tz = trip.resort.timezone, date = trip.days.at(-1);
  const day = async () => (await (await fetch(`${BASE}/api/trips/${trip.id}/days/${date}`)).json());
  // Wait for the day's runs: until they're worked out, Your day is short and grows later.
  for (let i = 0; i < 90 && !((await day()).stats[0]?.run_count > 0); i++) await new Promise((r) => setTimeout(r, 1000));
  const d0 = await day();
  const track = d0.tracks[0].t, sam = d0.tracks[0].rider_id;
  const joined = await (await fetch(`${BASE}/api/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: CODE, rider_id: sam, platform: 'web', device_id: '00000000-0000-4000-8000-000000000001', device_name: 'Test' }) })).json();
  const token = joined.token;
  if (!token) throw new Error('join failed ' + JSON.stringify(joined));
  const url = `${BASE}/#token=${token}`;

  // Mid-morning on the camera's clock, and a wrong "made" time in the file.
  const t = Math.floor(track[Math.floor(track.length / 2)] / 1000) * 1000;
  const wall = (ms) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz, dateStyle: 'short', timeStyle: 'medium' }).format(ms);
  const stamp = wall(t).replace(/[-:]/g, '').replace(' ', '_');
  const named = video(`VID_${stamp}_00_001.mp4`, 6, new Date(t + 9 * 3600_000).toISOString());
  const wallInFile = video('export.mp4', 4, wall(t + 300_000).replace(' ', 'T') + 'Z');
  const noTime = video('clip.mp4', 3, null);
  const big = video('big.mp4', 20, new Date(t - 600_000).toISOString(), '1920x1080', ['-b:v', '30M', '-minrate', '30M', '-bufsize', '30M', '-x264-params', 'nal-hrd=cbr']);

  if (process.env.HOLD) {
    console.log(JSON.stringify({ url, work, pid: process.pid, named, noTime, big }));
    await new Promise(() => {});
  }

  // A fresh browser that remembers what the last one did, like an app closed
  // and opened again. (Headless Brave also quits by itself after 30 seconds.)
  let ctx, page, kept;
  const errors = [];
  const open = async () => {
    if (ctx) { kept = await ctx.storageState(); await browser.close(); }
    browser = await chromium.launch({ executablePath: BROWSER, headless: true });
    ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US', timezoneId: 'America/New_York', storageState: kept });
    page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(url);
  };
  const shot = async (n) => { await page.waitForTimeout(500); await page.screenshot({ path: join(OUT, `${n}.png`) }); };
  const openDay = async () => {
    await page.locator('.en-me').click({ timeout: 20_000 });
    await page.locator('.am-block').scrollIntoViewIfNeeded({ timeout: 20_000 });
  };
  const pick = async (...f) => { await quiet(); await page.setInputFiles('.am-block input', f); await page.locator('.am-item').first().waitFor({ timeout: 40_000 }); };
  const shownTime = () => page.locator('.am-when input').first().inputValue();
  const quiet = () => page.locator('.toast').waitFor({ state: 'detached', timeout: 15_000 });
  const added = () => page.locator('.toast', { hasText: 'added' }).waitFor({ timeout: 90_000 });
  const mine = async () => (await day()).media;
  const hm = (ms) => wall(ms).slice(11, 16);

  await open();
  await openDay();
  await shot('1-your-day');

  await pick(named);
  ok(await shownTime() === hm(t), `time from the file's name, on the mountain's clock (${await shownTime()})`);
  ok(await page.locator('.am-still:not(.am-blank)').count() === 1, 'a still from the video shows');
  ok(await page.locator('.am-note').count() === 0, 'nothing to warn about');
  await shot('2-add');
  await page.locator('.am-foot button').click();
  await added();
  await shot('3-added');
  let m = (await mine())[0];
  ok(m?.taken_at === t && m.position_source === 'track' && m.lat != null, 'on the map where the rider was');
  ok(m?.duration_ms === 6000 && m.width === 1280, 'length and size kept');
  const back = Buffer.from(await (await fetch(BASE + m.original_url)).arrayBuffer());
  ok(createHash('sha256').update(back).digest('hex') === createHash('sha256').update(readFileSync(named)).digest('hex'), 'the whole video arrived intact');

  await pick(named);
  ok(/already added/.test(await page.locator('.am-note').innerText()) && await page.locator('.am-foot button').isDisabled(), 'picked twice: says so');
  await page.locator('.am-when input').fill(hm(t + 600_000));
  await shot('4-change-time');
  await page.locator('.am-foot button').click();
  await added();
  m = await mine();
  ok(m.length === 1 && hm(m[0].taken_at) === hm(t + 600_000), 'a new time moves it, no second copy');

  await open();
  await openDay();
  await pick(wallInFile, noTime);
  const times = await page.locator('.am-when input').evaluateAll((e) => e.map((x) => x.value));
  ok(times[0] === hm(t + 300_000), `the camera's own clock written as UTC is understood (${times[0]})`);
  ok(times[1] === '' && await page.locator('.am-foot button').isDisabled(), 'no time in the file: asks');
  await shot('5-two-no-time');
  await page.locator('.am-when input').nth(1).fill('03:00');
  ok(/doesn't know where you were/.test(await page.locator('.am-note').innerText()), 'a time off the track says it stays off the map');
  await shot('6-off-track');
  await page.locator('.am-foot button').click();
  await page.locator('.toast', { hasText: 'All 2 added' }).waitFor({ timeout: 60_000 });
  m = await mine();
  ok(m.length === 3 && m.filter((x) => x.lat == null).length === 1, 'both in the day, one without a place');

  // Cut off partway: lose the connection, then close the page, then pick it again.
  await open();
  await openDay();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  const net = (offline) => cdp.send('Network.emulateNetworkConditions', { offline, latency: 20, downloadThroughput: 5e6, uploadThroughput: 5e6 });
  await net(false);
  await pick(big);
  await page.locator('.am-foot button').click();
  await page.waitForFunction(() => parseInt(document.querySelector('.am-pct')?.textContent || '0') >= 10, null, { timeout: 60_000 });
  ok(await page.locator('.am-going').evaluate((e) => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }), 'the progress is in sight after Add');
  await shot('7-sending');
  await net(true);
  await page.locator('.am-line', { hasText: 'Waiting for a connection' }).waitFor({ timeout: 60_000 });
  await shot('8-no-connection');
  await net(false);
  const at = parseInt(await page.locator('.am-pct').innerText());
  await page.waitForFunction((x) => parseInt(document.querySelector('.am-pct')?.textContent || '0') > x, at, { timeout: 60_000 });
  ok(true, 'carries on by itself when the connection is back');
  await open();
  await openDay();
  ok(await page.locator('.am-cut').count() === 1, 'says it stopped partway');
  await shot('9-stopped-partway');
  const id = (await mine()).find((x) => !x.original_url).id;
  const head = await fetch(`${BASE}/api/media/${id}/original`, { method: 'HEAD', headers: { authorization: `Bearer ${token}` } });
  const had = Number(head.headers.get('upload-offset'));
  const offsets = [];
  page.on('request', (r) => { if (r.method() === 'PATCH' && r.url().includes('/original')) offsets.push(Number(r.headers()['upload-offset'])); });
  await pick(big);
  await page.locator('.am-foot button').click();
  await added();
  ok(had > 0 && offsets[0] === had, `picked again, it went on from where it stopped (${had})`);
  m = (await mine()).find((x) => x.id === id);
  const whole = createHash('sha256').update(Buffer.from(await (await fetch(BASE + m.original_url)).arrayBuffer())).digest('hex');
  ok(whole === createHash('sha256').update(readFileSync(big)).digest('hex'), 'and arrived intact');
  ok((await mine()).length === 4 && await page.locator('.am-cut').count() === 0, 'nothing left over');
  ok(!errors.length, `no page errors ${errors.join(' ')}`);
  console.log('shots in', OUT);
} catch (e) {
  console.error(e);
  process.exitCode = 1;
  await browser?.contexts()[0]?.pages().at(-1)?.screenshot({ path: join(OUT, 'failed.png') }).catch(() => {});
} finally {
  await cleanup();
}
