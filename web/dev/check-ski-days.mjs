// Ski days on a phone-size screen, against a real Hesh server with made-up
// people (dev/ski-days-stage.mjs), from setting one to your own drive.
//   (server) npm run build; (web) npm run build; PACKAGES=<dir> node dev/check-ski-days.mjs
//   node dev/check-ski-days.mjs hand   drive it by hand over http (see below)
import { chromium } from 'playwright';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8790);
const OUT = process.env.OUT ?? join(here, '..', 'docs', 'screenshots');
mkdirSync(OUT, { recursive: true });
const stage = fork(join(here, 'ski-days-stage.mjs'), { env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
let browser;
const stop = async (code = process.exitCode ?? 0) => { await browser?.close().catch(() => {}); stage.kill('SIGTERM'); process.exit(code); };
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => void stop(143));
stage.on('exit', (c) => { if (c) void stop(1); });
await new Promise((r) => stage.stdout.on('data', (d) => String(d).includes('stage ready') && r()));
const scene = async (n) => { const r = await fetch(`http://127.0.0.1:${PORT + 1}/scene/${n}`, { method: 'POST' }); if (!r.ok) throw new Error(await r.text()); return (await r.json()).people; };
const ok = (c, what) => { console.log(`${c ? 'PASS' : 'FAIL'} ${what}`); if (!c) process.exitCode = 1; };
browser = await chromium.launch({ headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist'] });
const open = async (token) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, timezoneId: 'America/Denver', serviceWorkers: 'block' });
  const page = await ctx.newPage();
  page.on('console', (m) => ['error', 'warning'].includes(m.type()) && console.log(`  [${m.type()}] ${m.text().slice(0, 200)}`));
  page.on('requestfailed', (r) => console.log(`  [failed] ${r.url().slice(0, 120)}`));
  page.on('pageerror', (e) => ok(false, `page error: ${e}`));
  await page.goto(`http://localhost:${PORT}/${token ? `#token=${token}` : ''}`);
  return page;
};
const settled = (p) => p.waitForFunction(() => document.querySelectorAll('.mountains-list button').length > 1 && document.querySelector('.strip .chip'), null, { timeout: 60_000 }).then(() => p.waitForTimeout(2500));

if (process.argv[2] === 'hand') {
  // One phone, driven over http: /go/<scene>?as=Ann, /tap?x&y, /drag?x1&y1&x2&y2, /back, /wait?ms, /look.
  // Answers with when the screen first answered, when it stopped changing, and a small picture of each change.
  let page, n = 0;
  const watch = async (act) => {
    const t0 = Date.now(), frames = [];
    const snap = async () => { const b = await page.screenshot({ type: 'jpeg', quality: 60, scale: 'css' }); return [createHash('md5').update(b).digest('hex'), b]; };
    let [last] = await snap();
    const from = Date.now();
    await act();
    let changed = null, still = 0;
    while (Date.now() - from < 6000 && still < 6) {
      const [h, b] = await snap();
      if (h !== last) { last = h; still = 0; changed ??= Date.now() - from; const f = `f${String(++n).padStart(3, '0')}.jpg`; writeFileSync(join(OUT, f), b); frames.push({ at_ms: Date.now() - from, file: f }); } else still++;
      await page.waitForTimeout(90);
    }
    if (!frames.length) { const [, b] = await snap(); const f = `f${String(++n).padStart(3, '0')}.jpg`; writeFileSync(join(OUT, f), b); frames.push({ at_ms: Date.now() - from, file: f, unchanged: true }); }
    return { answered_ms: changed, took_ms: Date.now() - t0, frames: frames.length > 6 ? [...frames.slice(0, 3), ...frames.slice(-3)] : frames };
  };
  createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x'), q = Object.fromEntries([...u.searchParams].map(([k, v]) => [k, Number.isNaN(Number(v)) ? v : Number(v)]));
    const [, c, a] = u.pathname.split('/');
    let out;
    try {
      if (c === 'go') { const people = await scene(a); await page?.context().close(); page = await open(people[q.as ?? 'Ann'].token); await (a === 'evening' ? page.waitForTimeout(5000) : settled(page)); out = await watch(async () => {}); }
      else if (c === 'scene') { await scene(a); out = {}; }
      else if (c === 'tap') out = await watch(() => page.touchscreen.tap(q.x, q.y));
      else if (c === 'drag') out = await watch(async () => {
        const cdp = await page.context().newCDPSession(page);
        const at = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
        await at('touchStart', q.x1, q.y1);
        for (let i = 1; i <= 12; i++) { await at('touchMove', q.x1 + ((q.x2 - q.x1) * i) / 12, q.y1 + ((q.y2 - q.y1) * i) / 12); await page.waitForTimeout(16); }
        await at('touchEnd'); await cdp.detach();
      });
      else if (c === 'back') out = await watch(() => page.evaluate(() => window.Corduroy.back()));
      else if (c === 'wait') out = await watch(() => page.waitForTimeout(Math.min(q.ms ?? 1000, 8000)));
      else if (c === 'look') out = await watch(async () => {});
      else if (c === 'quit') { res.end('bye'); return void stop(0); }
      res.end(JSON.stringify(out) + '\n');
    } catch (e) { res.statusCode = 500; res.end(String(e) + '\n'); }
  }).listen(PORT + 2, '127.0.0.1', () => console.log('hand ready'));
  setTimeout(() => void stop(0), Number(process.env.FOR_MS ?? 45 * 60_000));
} else {
  try {
    const people = await scene('nobody');
    const p = await open(people.Ann.token), shot = (n, pg = p) => pg.screenshot({ path: join(OUT, `ski-day-${n}.png`) });
    const ben = await open(people.Ben.token);
    await Promise.all([settled(p), settled(ben)]);
    const text = (s, pg = p) => pg.locator(s).first().innerText();
    const btn = (n, pg = p) => pg.getByRole('button', { name: n, exact: true });
    await shot('1-open');
    ok(await btn('Set a ski day').isVisible(), 'the button is on the mountains map');
    ok(await p.locator('.strip').isVisible(), 'the rider strip is still there');
    await btn('Set a ski day').tap();
    ok(await btn('Save').isDisabled(), 'nothing picked: Save waits');
    await p.locator('.skd-resorts button', { hasText: 'Park City' }).tap();
    await btn('Month after').tap();
    await p.locator('.skd-grid button').nth(5).tap();
    await p.locator('.skd-grid button').nth(6).tap();
    ok(await btn('Save').isDisabled(), 'nobody picked: Save waits');
    await p.locator('.skd-who button', { hasText: 'Kimb' }).tap();
    await p.locator('.skd-who button', { hasText: 'Theo' }).tap();
    await p.locator('.skd-who button', { hasText: 'Ben' }).tap();
    await p.waitForTimeout(700);
    const page1 = await text('.skd-page');
    ok(/Kimb's drive won't show yet\. On their phone, open Hesh, go to Settings/.test(page1), 'a phone that is not ready says what to do');
    ok(/Theo's drive won't show/.test(page1) && !/Ben's drive/.test(page1), 'no app says so; a ready phone says nothing');
    ok(await p.locator('.skd-warn').last().evaluate((e) => { const r = e.getBoundingClientRect(); return r.bottom < innerHeight && r.top > 0; }), 'both warnings are in sight');
    await shot('2-pick');
    await scene('offline'); await btn('Save').tap(); await p.waitForTimeout(800);
    ok(/Not saved\. Check your connection and try again\./.test(await text('.skd-foot')), 'not saved says so, and keeps what was picked');
    await shot('2-failed');
    await scene('online'); await btn('Save').tap(); await p.waitForSelector('.skd-card');
    await p.waitForTimeout(600); await shot('3-set');
    const card = await text('.skd-card');
    ok(/^Park City · \w+ \d+ to \d+$/.test(card), `the card says where and when (${card})`);
    await ben.waitForSelector('.skd-card', { timeout: 5000 });
    ok(await text('.skd-card', ben) === card, 'everyone else sees it by itself');
    await ben.locator('.skd-card').tap(); await ben.waitForTimeout(500);
    ok(await ben.locator('.skd-who .on').count() === 3 && await ben.locator('.skd-grid .on').count() === 2, 'anyone can change it, as it was set');
    await shot('4-change', ben);
    await btn('Remove ski day', ben).tap(); await ben.waitForTimeout(400); await shot('4-remove', ben);
    await btn('Keep', ben).tap(); await btn('Remove ski day', ben).tap(); await btn('Remove', ben).tap();
    await p.waitForFunction(() => !document.querySelector('.skd-card'), null, { timeout: 5000 });
    ok(true, 'removed for everyone');
    await btn('Set a ski day').tap(); await p.waitForTimeout(300);
    ok(await p.evaluate(() => window.Corduroy.back()) && (await p.waitForTimeout(300), true) && await p.locator('.skd-page').count() === 0, "the phone's Back button closes the page");
    await p.context().close(); await ben.context().close();

    await scene('morning');
    const m = await open(people.Ann.token); await settled(m);
    const strip = await text('.strip', m);
    console.log(strip.replace(/\n/g, ' | ')); await shot('5-morning', m);
    await m.locator('.chip', { hasText: 'Ben' }).tap(); await m.waitForTimeout(600); await shot('5-ben', m);
    ok(/On the way to Park City/.test(await m.locator('.card.sheet').innerText()) && await m.locator('.card.sheet .btn', { hasText: 'Message' }).count() === 1, 'tapping someone on the way opens their card');
    await m.locator('.card.sheet [aria-label="Close"]').tap(); await m.waitForTimeout(400);
    ok(/^\S*\s*Ben\s+On the way to Park City · about \d+ min/.test(strip), 'the morning: how long until they are there');
    ok(/Kimb\s+Phone needs setting up/.test(strip), 'a phone that will not show says so');
    ok(/Ann\s+Going/.test(strip) && !/(Theo|Duncan|Aunty May)\s+Going/.test(strip), 'who is going shows without opening anything');
    ok(!/(mi|min|In \w+)[^|]*$/.test(strip.split(/Aunty May/)[1] ?? '') && !/Duncan\s+(In|Off|\d|On)/.test(strip), 'nobody else shows where they are');
    ok(await btn('Set a ski day', m).count() === 1 && /Park City · Today/.test(await text('.skd-card', m)), 'on the day the card says Today');
    await m.evaluate(() => [...document.querySelectorAll('.mountains-list button')].find((b) => b.textContent === 'Park City').click()); await m.waitForTimeout(5000); await shot('5-mountain', m);
    ok(/On the way to Park City · about/.test(await text('.strip', m)), 'the people are there on the mountain\'s own map too');
    const watcher = await open(null); await watcher.waitForTimeout(5000);
    ok(!/On the way|ski day/i.test(await text('body', watcher)), 'someone with only the link sees none of it');
    await watcher.context().close(); await m.context().close();

    await scene('evening');
    const e = await open(people.Ann.token); await e.waitForSelector('.strip .chip'); await e.waitForTimeout(5000);
    const s2 = await text('.strip', e); console.log(s2.replace(/\n/g, ' | ')); await shot('6-evening', e);
    ok(!/Not out yet/.test(s2), 'nobody who was not going reads as late');
    ok((s2.match(/Heading back · about \d+ min/g) ?? []).length === 2 && /Back for the day/.test(s2), 'the evening: heading back, then back for the day');
    await e.locator('.topbar button').last().tap(); await e.waitForTimeout(1500); await shot('7-day', e);
    await btn('See your drive', e).tap(); await e.waitForTimeout(3500); await shot('7-drive', e);
    ok(/Left 7:3\d AM · Back 5:2\d PM/.test(await text('.skd-head', e)), `your own drive (${await text('.skd-head', e)})`);
    ok(await e.locator('.skd-dot.stop').count() === 2, 'with its stops');
    await e.locator('.skd-dot.stop').first().tap(); await e.waitForTimeout(400); await shot('7-stop', e);
    await e.locator('.skd-dot.stop').last().tap(); await e.waitForTimeout(300);
    const tips = await e.evaluate(() => [...document.querySelectorAll('.skd-dot.open span')].map((x) => x.getBoundingClientRect()).map((r) => [r.left, r.right]));
    ok(tips.length === 1 && tips[0][0] >= 0 && tips[0][1] <= 390, 'the other stop opens with one tap, whole on the screen');
    ok(await e.evaluate(() => window.Corduroy.back()) && (await e.waitForTimeout(500), true) && await btn('See your drive', e).isVisible(), 'back to your day');
  } catch (err) {
    ok(false, String(err?.stack ?? err));
    for (const [i, c] of browser.contexts().entries()) for (const pg of c.pages()) { await pg.screenshot({ path: join(OUT, `ski-day-failed-${i}.png`) }).catch(() => {}); console.log((await pg.locator('body').innerText().catch(() => '')).slice(0, 400).replace(/\n/g, ' ')); }
  }
  await stop();
}
