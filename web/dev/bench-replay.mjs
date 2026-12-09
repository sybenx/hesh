// How much main-thread work the replay costs, headless, against the mock.
//   npm run build && node dev/bench-replay.mjs
// Plays the day for a few seconds at phone size, three times, and prints the
// page's script, layout and style time per second of playing, and the long
// tasks. Starts the mock (one at a time) and always shuts both down.
// In 3D: SCENARIO=3d TILT=55 GPU=1 (the mock's made-up mountain, tilted).
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = 8890 + Math.floor(Math.random() * 100);
const PLAY_MS = 6000;
let mock = null;
let browser = null;
async function cleanup() {
  try { await browser?.close(); } catch { /* gone */ }
  if (mock && mock.exitCode === null) mock.kill('SIGTERM');
}
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });
process.on('SIGTERM', async () => { await cleanup(); process.exit(143); });

try {
  mock = spawn(process.execPath, [join(here, 'mock-server.mjs')], {
    env: { ...process.env, PORT: String(PORT), MOCK_SCENARIO: process.env.SCENARIO ?? 'full', ...(process.env.PROXY ? { MOCK_PROXY: process.env.PROXY } : {}), MOCK_PING_MS: '1500', MOCK_LIVE_MEDIA_MS: '600000' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('mock did not start')), 30_000);
    mock.stdout.on('data', (d) => { if (String(d).includes('mock Corduroy')) { clearTimeout(t); resolve(); } });
    mock.on('exit', (c) => reject(new Error('mock exited ' + c)));
  });
  browser = await chromium.launch({ headless: true, args: process.env.GPU ? ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US', timezoneId: 'America/Denver' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('page error:', String(e)));
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'load' });
  await page.waitForSelector(process.env.PROXY ? '.bottom' : '.rdot', { timeout: 20_000 });
  await page.waitForTimeout(4000);
  if (process.env.TILT) { await page.evaluate((p) => window.corduroyMap.jumpTo({ pitch: Number(p) }), process.env.TILT); await page.waitForTimeout(3000); }
  console.log('3D ground:', await page.evaluate(() => !!window.corduroyMap.getTerrain()));
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Performance.enable');
  // About a phone's speed.
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: Number(process.env.SLOW ?? 4) });
  await cdp.send('Profiler.enable');
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  await page.evaluate(() => {
    window.__long = [];
    window.__frames = [];
    window.__renders = 0;
    window.corduroyMap.on('render', () => window.__renders++);
    let prev = 0;
    const f = (t) => { if (prev) window.__frames.push(t - prev); prev = t; requestAnimationFrame(f); };
    requestAnimationFrame(f);
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__long.push(e.duration); }).observe({ type: 'longtask' });
  });
  const rows = [];
  for (let run = 0; run < 3; run++) {
    if (process.env.PROFILE === 'press' && run === 0) await cdp.send('Profiler.start');
    await page.locator('[aria-label="Replay the day"]').first().click();
    if (process.env.PROFILE === 'press' && run === 0) {
      await page.waitForTimeout(1500);
      const { profile } = await cdp.send('Profiler.stop');
      const self = new Map(); const tot = new Map();
      const dt = profile.timeDeltas; const byId = new Map(profile.nodes.map((n) => [n.id, n]));
      const parent = new Map(); for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
      const key = (n) => `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').pop()}:${n.callFrame.lineNumber + 1}`;
      profile.samples.forEach((id, i) => { const ms = (dt[i] ?? 0) / 1000; const n = byId.get(id); self.set(key(n), (self.get(key(n)) ?? 0) + ms);
        const seen = new Set(); for (let x = id; x; x = parent.get(x)) { const k = key(byId.get(x)); if (!seen.has(k)) { seen.add(k); tot.set(k, (tot.get(k) ?? 0) + ms); } } });
      console.log('pressing play, self ms:'); for (const [k, v] of [...self].sort((x, y) => y[1] - x[1]).slice(0, 12)) console.log(`  ${Math.round(v)}  ${k}`);
      console.log('pressing play, total ms (app code):'); for (const [k, v] of [...tot].filter(([k]) => /mapApp|index-|Timeline|live-.*:(1[0-9]{0,3}|[2-9][0-9]{0,2}) /.test(k) && !/\(program|\(idle|\(root/.test(k)).sort((x, y) => y[1] - x[1]).slice(0, 25)) console.log(`  ${Math.round(v)}  ${k}`);
    }
    await page.waitForTimeout(300);
    await page.evaluate(() => { window.__long = []; window.__frames = []; window.__renders = 0; });
    if (run === Number(process.env.PROFILE ?? -1)) await cdp.send('Profiler.start');
    const a = await metrics();
    const t0 = Date.now();
    await page.waitForTimeout(PLAY_MS);
    const b = await metrics();
    const s = (Date.now() - t0) / 1000;
    const long = await page.evaluate(() => window.__long);
    const fr = await page.evaluate(() => window.__frames);
    const renders = await page.evaluate(() => window.__renders);
    if (run === Number(process.env.PROFILE ?? -1)) {
      const { profile } = await cdp.send('Profiler.stop');
      const self = new Map();
      const dt = profile.timeDeltas; const byId = new Map(profile.nodes.map((n) => [n.id, n]));
      profile.samples.forEach((id, i) => { const n = byId.get(id); const k = `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').pop()}:${n.callFrame.lineNumber + 1}`; self.set(k, (self.get(k) ?? 0) + (dt[i] ?? 0) / 1000); });
      console.log('top self time, first run (ms):');
      for (const [k, v] of [...self].sort((x, y) => y[1] - x[1]).slice(0, 25)) console.log(`  ${Math.round(v)}  ${k}`);
    }
    const per = (k) => Math.round(((b[k] - a[k]) * 1000) / s);
    rows.push({ script: per('ScriptDuration'), layout: per('LayoutDuration'), style: per('RecalcStyleDuration'), layouts: Math.round((b.LayoutCount - a.LayoutCount) / s), long: long.length, longMs: Math.round(long.reduce((x, y) => x + y, 0)), fps: Math.round(fr.length / s), renders: Math.round(renders / s), slow: Math.round((100 * fr.filter((d) => d > 50).length) / Math.max(1, fr.length)), perFrame: (((b.ScriptDuration - a.ScriptDuration) * 1000) / Math.max(1, fr.length)).toFixed(1) });
    const pause = page.locator('[aria-label="Pause the replay"]').first();
    if (await pause.count()) await pause.click();
    await page.locator('.live-btn').click().catch(() => {});
    await page.waitForTimeout(800);
  }
  console.log('per second of playing (ms of main thread), 3 runs:');
  for (const r of rows) console.log(`  ${r.fps} fps (map drew ${r.renders}), ${r.slow}% frames over 50 ms, ${r.perFrame} ms script a frame | script ${r.script}  layout ${r.layout} (${r.layouts} layouts)  style ${r.style}  long tasks ${r.long} (${r.longMs} ms)`);
} finally {
  await cleanup();
}
