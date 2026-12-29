import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PALETTE } from '../src/store.js';
import { IN, NEAR, OUT, TOWN, join, setup, skied, type T } from './helpers.js';

let t: T;
let base: string;
beforeEach(async () => {
  t = await setup({ keepaliveMs: 150, processDebounceMs: 50, processMaxWaitMs: 200 });
  await t.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(t.app.server.address() as { port: number }).port}`;
});
afterEach(async () => { await t.close(); });

/** SSE frames' data, read until [until] matches or time runs out. */
async function frames(headers: Record<string, string>, until: (d: any[]) => boolean, act?: () => Promise<void>, ms = 3000): Promise<any[]> {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/stream`, { headers, signal: ctrl.signal });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const out: any[] = [];
  let buf = '';
  let acted = false;
  const deadline = Date.now() + ms;
  try {
    while (Date.now() < deadline) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise<{ value: undefined; done: true }>((r) => setTimeout(() => r({ value: undefined, done: true }), deadline - Date.now())),
      ]);
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const f = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const line = f.split('\n').find((l) => l.startsWith('data: '));
        if (line) out.push(JSON.parse(line.slice(6)));
      }
      if (!acted && out.length && act) { acted = true; await act(); }
      if (until(out)) break;
    }
  } finally { ctrl.abort(); }
  return out;
}

const live = (auth: Record<string, string>, payload: object) => t.app.inject({ method: 'POST', url: '/api/live', headers: auth, payload });

describe('away (0.9.4)', () => {
  it('shows where a rider is after leaving only to the group, and stores no point', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await live(a.auth, { t: Date.now() - 5000, batt: 80, state: 'riding', resort_id: t.resort.id, fix: { t: Date.now() - 5000, lat: IN.lat, lon: IN.lon } });
    const away = { t: Date.now() - 100, lat: NEAR.lat, lon: NEAR.lon, acc: 300 };
    const ping = () => live(a.auth, { t: Date.now(), batt: 79, state: 'stopped', reason: 'boundary', away });

    // A member's stream gets `away`, in the ping and in a fresh snapshot.
    const mine = await frames(a.auth, (d) => d.some((x) => x.type === 'ping'), async () => { expect((await ping()).statusCode).toBe(204); });
    expect(mine.find((x) => x.type === 'ping').ping.away).toMatchObject({ lat: NEAR.lat, lon: NEAR.lon });
    const snap = (await frames(a.auth, (d) => d.length > 0))[0];
    expect(snap.last_seen[0].away).toMatchObject({ lat: NEAR.lat });

    // A watcher with no token never does.
    const theirs = await frames({}, (d) => d.some((x) => x.type === 'ping'), async () => { await ping(); });
    expect(theirs[0].last_seen[0].away).toBeUndefined();
    expect(theirs.find((x) => x.type === 'ping').ping.away).toBeUndefined();
    expect(theirs.find((x) => x.type === 'ping').ping.state).toBe('stopped');

    // Never a track point.
    const n = t.ctx.db.prepare('SELECT COUNT(*) AS n FROM points WHERE lat = ?').get(NEAR.lat) as { n: number };
    expect(n.n).toBe(0);
  });

  it('keeps the dot through waiting checks and drops it on the last away ping or riding again', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    skied(t, a.rider.id);
    const away = { t: Date.now() - 100, lat: NEAR.lat, lon: NEAR.lon };
    await live(a.auth, { t: Date.now(), batt: 79, state: 'waiting', away });
    const snapAway = async () => (await frames(a.auth, (d) => d.length > 0))[0].last_seen[0]?.away;
    expect(await snapAway()).toBeDefined();
    await live(a.auth, { t: Date.now(), batt: 79, state: 'waiting' });
    expect(await snapAway()).toBeDefined();
    await live(a.auth, { t: Date.now(), batt: 79, state: 'stopped', reason: 'boundary' });
    expect(await snapAway()).toBeUndefined();
    // Around town (0.9.24): taken after any stop, a rider's own Stop too.
    await live(a.auth, { t: Date.now(), batt: 79, state: 'stopped', reason: 'user', away });
    expect(await snapAway()).toBeDefined();
    // Never alongside riding.
    await live(a.auth, { t: Date.now(), batt: 79, state: 'riding', resort_id: t.resort.id, fix: { t: Date.now(), lat: IN.lat, lon: IN.lon }, away });
    expect(await snapAway()).toBeUndefined();
  });

  it('keeps an old away position, with the time it was taken (0.9.25)', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    skied(t, a.rider.id);
    const at = Date.now();
    await live(a.auth, { t: at, batt: 79, state: 'waiting', away: { t: at, lat: NEAR.lat, lon: NEAR.lon } });
    t.ctx.db.prepare('UPDATE last_seen SET away_at = ?').run(at - 31 * 60_000);
    expect((await frames(a.auth, (d) => d.length > 0))[0].last_seen[0].away).toMatchObject({ t: at, lat: NEAR.lat });
  });

  it('the day says where a rider is off the slopes too, to the group only (0.9.25)', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const rode = Date.now() - 60_000;
    await live(a.auth, { t: rode, batt: 80, state: 'riding', resort_id: t.resort.id, fix: { t: rode, lat: IN.lat, lon: IN.lon } });
    await live(a.auth, { t: Date.now(), batt: 79, state: 'stopped', reason: 'boundary', away: { t: Date.now() - 100, lat: NEAR.lat, lon: NEAR.lon } });
    const day = async (headers: Record<string, string>) =>
      (await t.app.inject({ url: `/api/trips/${t.trip.id}/days/${t.today}`, headers })).json().last_seen[0];
    expect((await day(a.auth)).away).toMatchObject({ lat: NEAR.lat });
    const watcher = await day({});
    expect(watcher.away).toBeUndefined();
    expect(watcher.fix.t).toBe(rode);
  });
});

describe('scan to sign in (0.9.4)', () => {
  it('signs a browser in as the rider whose phone approved it, once', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const start = await t.app.inject({ method: 'POST', url: '/api/link' });
    expect(start.statusCode).toBe(200);
    const { code, secret, expires_at } = start.json();
    expect(expires_at).toBeGreaterThan(Date.now());
    const check = (s = secret) => t.app.inject({ method: 'POST', url: `/api/link/${code}/check`, payload: { secret: s } });

    expect((await check()).json()).toEqual({ state: 'waiting' });
    // The code alone (seen on screen) never collects the token.
    expect((await check('nope')).statusCode).toBe(404);
    // Approving needs a group member.
    expect((await t.app.inject({ method: 'POST', url: `/api/link/${code}/approve` })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url: `/api/link/${code}/approve`, headers: a.auth })).statusCode).toBe(204);

    const done = (await check()).json();
    expect(done.state).toBe('done');
    expect(done.join.rider.id).toBe(a.rider.id);
    const me = await t.app.inject({ method: 'GET', url: '/api/me', headers: { authorization: `Bearer ${done.join.token}` } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ platform: 'web', rider: { id: a.rider.id } });
    // Used up.
    expect((await check()).statusCode).toBe(404);
  });

  it('refuses unknown codes', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    expect((await t.app.inject({ method: 'POST', url: '/api/link/AAAAAAAAAAAAAAAAAAAAAAAA/approve', headers: a.auth })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'POST', url: '/api/link/x/check', payload: { secret: 's' } })).statusCode).toBe(404);
  });
});

describe('zones (0.9.4)', () => {
  const snap = async (auth: Record<string, string>) => (await frames(auth, (d) => d.length > 0))[0].last_seen[0];

  it('far away: no position, only which way and roughly how long, to the group only', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    skied(t, a.rider.id);
    const t0 = Date.now() - 20 * 60_000;
    // Driving to the mountain while waiting: 120 km out, then 100 km out ten minutes later (33 m/s).
    await live(a.auth, { t: t0, batt: 80, state: 'waiting', far: { t: t0, resort_id: t.resort.id, resort_m: 120_000 } });
    await live(a.auth, { t: t0 + 600_000, batt: 79, state: 'waiting', far: { t: t0 + 600_000, resort_id: t.resort.id, resort_m: 100_000 } });
    const ls = await snap(a.auth);
    expect(ls.away).toBeUndefined();
    expect(ls.fix).toBeUndefined();
    expect(ls.heading).toMatchObject({ direction: 'toward', resort_id: t.resort.id });
    expect(ls.heading.eta_s).toBeGreaterThan(2900);
    expect(ls.heading.eta_s).toBeLessThan(3100);
    expect((await snap({})).heading).toBeUndefined();
    // Riding: the heading goes.
    await live(a.auth, { t: Date.now(), batt: 78, state: 'riding', resort_id: t.resort.id, fix: { t: Date.now(), lat: IN.lat, lon: IN.lon } });
    expect((await snap(a.auth)).heading).toBeUndefined();
  });

  it('heading back gives the time to the lodging, then back home ends it', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    skied(t, a.rider.id);
    const t0 = Date.now() - 10 * 60_000;
    const far = (dt: number, resort_m: number, lodging_m: number) => live(a.auth, { t: t0 + dt, batt: 70, state: 'stopped', reason: 'boundary', far: { t: t0 + dt, resort_id: t.resort.id, resort_m, lodging_m } });
    await far(0, 13_000, 9_000);
    await far(420_000, 17_000, 4_800);
    const h = (await snap(a.auth)).heading;
    expect(h.direction).toBe('back');
    expect(h.eta_s).toBeGreaterThan(400);
    expect(h.eta_s).toBeLessThan(560);
    await live(a.auth, { t: Date.now(), batt: 70, state: 'stopped', reason: 'boundary', back_home: true });
    const ls = await snap(a.auth);
    expect(ls.heading).toBeUndefined();
    expect(ls.back_at).toBeGreaterThan(t0);
    expect((await snap({})).back_at).toBeUndefined();
  });
});

describe('around town (0.9.24)', () => {
  const snap = async (auth: Record<string, string>) => (await frames(auth, (d) => d.length > 0))[0].last_seen[0];

  it('close to the mountain a dot, farther out only how far, to the group only', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    skied(t, a.rider.id);
    await live(a.auth, { t: Date.now(), batt: 80, state: 'stopped', reason: 'boundary', away: { t: Date.now(), lat: NEAR.lat, lon: NEAR.lon, acc: 40 } });
    let ls = await snap(a.auth);
    expect(ls.away).toMatchObject({ lat: NEAR.lat });
    expect(ls.place).toBeUndefined();
    await live(a.auth, { t: Date.now(), batt: 80, state: 'stopped', reason: 'boundary', away: { t: Date.now(), lat: TOWN.lat, lon: TOWN.lon, acc: 300 } });
    ls = await snap(a.auth);
    expect(ls.away).toBeUndefined();
    // No town map in the test package: no name, only how far.
    expect(ls.place).toMatchObject({ resort_id: t.resort.id });
    expect(ls.place.name).toBeUndefined();
    expect(ls.place.resort_m).toBeGreaterThan(5000);
    expect(ls.place.resort_m).toBeLessThan(5600);
    const theirs = await snap({});
    expect(theirs.place).toBeUndefined();
    expect(theirs.away).toBeUndefined();
    // Back close: the dot again.
    await live(a.auth, { t: Date.now(), batt: 80, state: 'waiting', away: { t: Date.now(), lat: NEAR.lat, lon: NEAR.lon } });
    ls = await snap(a.auth);
    expect(ls.place).toBeUndefined();
    expect(ls.away).toBeDefined();
  });

  it('far away says how far, to the lodging when heading back', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    skied(t, a.rider.id);
    const t0 = Date.now() - 10 * 60_000;
    await live(a.auth, { t: t0, batt: 70, state: 'stopped', reason: 'boundary', far: { t: t0, resort_id: t.resort.id, resort_m: 30_000 } });
    expect((await snap(a.auth)).heading.distance_m).toBe(30_000);
    await live(a.auth, { t: t0 + 1000, batt: 70, state: 'stopped', reason: 'boundary', far: { t: t0 + 1000, resort_id: t.resort.id, resort_m: 31_000, lodging_m: 25_000 } });
    expect((await snap(a.auth)).heading.distance_m).toBe(25_000);
  });
});
