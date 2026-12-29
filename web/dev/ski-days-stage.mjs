// A real Hesh server with made-up people, for trying ski days
// (dev/check-ski-days.mjs starts it). Its clock can be set, so a morning's
// drive can be tried at any hour. Everything it stores is thrown away.
//   PACKAGES=<dir with vail and park-city> PORT=8790 node dev/ski-days-stage.mjs
// POST /scene/<name>: nobody | morning | evening | offline | online
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const realNow = Date.now.bind(Date);
let shift = 0;
Date.now = () => realNow() + shift;
const { buildApp } = await import(join(root, 'server/dist/app.js'));
const { loadConfig } = await import(join(root, 'server/dist/config.js'));
const { importPackage } = await import(join(root, 'server/dist/packages.js'));
const { addDays, zonedTime, localDate } = await import(join(root, 'server/dist/time.js'));

const TZ = 'America/Denver', MIN = 60_000;
const PACKAGES = process.env.PACKAGES ?? join(homedir(), 'corduroy-data', 'packages');
const PORT = Number(process.env.PORT ?? 8790);
const dataDir = mkdtempSync(join(tmpdir(), 'hesh-stage-'));
const { app, ctx } = await buildApp(loadConfig({ dataDir, webDir: join(root, 'web/dist'), logLevel: 'silent', processDebounceMs: 300, processMaxWaitMs: 1000 }));
await app.listen({ port: PORT, host: '127.0.0.1' });
const group = ctx.store.createGroup('The family', 'POWDER');
const pc = importPackage(ctx.store, ctx.cfg?.packagesDir ?? join(dataDir, 'packages'), join(PACKAGES, 'park-city'), {});
const vail = importPackage(ctx.store, ctx.cfg?.packagesDir ?? join(dataDir, 'packages'), join(PACKAGES, 'vail'), {});

const people = {};
for (const [name, color, platform, problems] of [['Ann', '#e6194b', 'android', []], ['Ben', '#4363d8', 'android', []], ['Kimb', '#911eb4', 'android', ['only_while_open']],
  ['Nessa', '#f58231', 'ios', []], ['Duncan', '#3cb44b', 'android', []], ['Theo', '#469990', 'web', null], ['Aunty May', '#9a6324', 'android', []]]) {
  const r = (await app.inject({ method: 'POST', url: '/api/join', payload: { code: 'POWDER', platform, device_id: randomUUID(), name, color } })).json();
  people[name] = { id: r.rider.id, token: r.token, h: { authorization: `Bearer ${r.token}` }, problems };
}
const healthy = async () => {
  for (const p of Object.values(people)) {
    if (!p.problems) continue;
    await app.inject({ url: '/api/tracker/config', headers: p.h });
    await app.inject({ method: 'PUT', url: '/api/device/health', headers: p.h, payload: { t: Date.now(), app_version: '0.6.3', problems: p.problems } });
  }
};

// A made-up address in the city, and the highway up.
const ROAD = [[-111.876, 40.741], [-111.852, 40.722], [-111.80, 40.712], [-111.755, 40.735], [-111.705, 40.752], [-111.65, 40.762], [-111.60, 40.745], [-111.545, 40.724], [-111.525, 40.695], [-111.508, 40.662], [-111.508, 40.651]];
/** f of the way along it, 0 to 1. */
function road(f) {
  const seg = ROAD.slice(1).map((b, i) => Math.hypot((b[0] - ROAD[i][0]) * 0.76, b[1] - ROAD[i][1]));
  let d = f * seg.reduce((a, b) => a + b, 0);
  for (let i = 0; i < seg.length; i++) {
    if (d <= seg[i] || i === seg.length - 1) { const k = Math.min(1, d / seg[i]); return { lon: ROAD[i][0] + (ROAD[i + 1][0] - ROAD[i][0]) * k, lat: ROAD[i][1] + (ROAD[i + 1][1] - ROAD[i][1]) * k }; }
    d -= seg[i];
  }
}
const clock = (h, m = 0) => { shift = 0; shift = zonedTime(localDate(realNow(), TZ), TZ, h, m) - realNow(); };
const live = (who, body) => app.inject({ method: 'POST', url: '/api/live', headers: people[who].h, payload: { t: Date.now(), batt: 80, ...body } });
/** Been skiing: phones say stopped on the way home, waiting on the way there. */
let home = false;
const away = (who, f) => live(who, { ...(home ? { state: 'stopped', reason: 'boundary' } : { state: 'waiting' }), away: { t: Date.now(), ...road(f), acc: 25 } });
async function drive(who, h, m, from, to, minutes, stopAt = null) {
  let at = h * 60 + m;
  for (let i = 0; i <= minutes; i++, at++) {
    clock(Math.floor(at / 60), at % 60);
    const f = from + (to - from) * (i / minutes);
    await away(who, f);
    if (stopAt !== null && i === stopAt) for (let k = 0; k < 3; k++) { at += 4; clock(Math.floor(at / 60), at % 60); await away(who, f); }
  }
}
async function ski(who, h) {
  // Down one of the resort's own lifts' lines, near enough.
  for (let i = 0; i < 40; i++) {
    clock(h, i);
    await live(who, { state: 'riding', resort_id: pc.id, fix: { t: Date.now(), lat: 40.645 + (i % 10) * 0.0012, lon: -111.515 - (i % 10) * 0.001, alt: 2200 + (i % 10) * 40, spd: 7, acc: 6 } });
  }
}
const today = () => localDate(Date.now(), TZ);
const going = (names) => ctx.skiDays.put(group.id, people.Ann.id, { id: randomUUID(), resort_id: pc.id, dates: [today()], rider_ids: names.map((n) => people[n].id) });
const wipe = () => { home = false; for (const t of ['ski_days', 'drives', 'drive_points', 'last_seen', 'points', 'trip_days', 'trips', 'segments', 'day_stats']) ctx.db.exec(`DELETE FROM ${t}`); ctx.skiDays['cache'].clear();
  // They have skied before, like the real family: Hesh opens on all the mountains.
  const t = ctx.store.createTrip(group.id, vail.id, addDays(localDate(realNow(), TZ), -20), addDays(localDate(realNow(), TZ), -19));
  for (const n of [20, 19]) ctx.filing.addDay(t.id, addDays(localDate(realNow(), TZ), -n));
};
let down = false;
app.server.prependListener('request', (req) => { if (down && req.method !== 'GET') req.socket.destroy(); });
const scenes = {
  async nobody() { wipe(); clock(19, 5); await healthy(); },
  async morning() {
    wipe(); clock(6); await healthy(); going(['Ann', 'Ben', 'Kimb', 'Nessa']);
    clock(6, 40); await away('Ben', 0); await away('Nessa', 0);
    // Not going, and driving about: nothing may show.
    await away('Aunty May', 0.1); await away('Duncan', 0.99);
    await drive('Ben', 7, 0, 0, 0.45, 18); await drive('Nessa', 7, 8, 0, 0.2, 10);
    await healthy(); await away('Aunty May', 0.3);
  },
  async evening() {
    wipe(); clock(6); await healthy(); going(['Ann', 'Ben', 'Nessa']);
    for (const w of ['Ann', 'Ben', 'Nessa']) { clock(6, 50); await away(w, 0); }
    await drive('Ann', 7, 31, 0, 1, 42, 20); await drive('Ben', 7, 40, 0, 1, 42); await drive('Nessa', 7, 45, 0, 1, 42);
    for (const w of ['Ann', 'Ben', 'Nessa']) { await ski(w, 9); await ski(w, 15); }
    home = true;
    await drive('Ann', 16, 30, 1, 0, 45, 30); await drive('Ben', 17, 10, 1, 0.35, 28); await drive('Nessa', 17, 12, 1, 0.45, 26);
    await healthy();
  },
  offline() { down = true; }, online() { down = false; },
};
await scenes.nobody();
const control = createServer(async (req, res) => {
  const s = scenes[req.url.split('/')[2]];
  try { await s?.(); res.writeHead(s ? 200 : 404); res.end(JSON.stringify({ people })); } catch (e) { res.writeHead(500); res.end(String(e?.stack ?? e)); }
}).listen(PORT + 1, '127.0.0.1', () => console.log('stage ready'));
const stop = async () => { control.close(); await app.close().catch(() => {}); rmSync(dataDir, { recursive: true, force: true }); process.exit(0); };
process.on('SIGTERM', stop); process.on('SIGINT', stop); process.on('disconnect', stop);
