import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PALETTE } from '../src/store.js';
import { spotAt } from '../src/spots.js';
import { IN, join, NEAR, setup, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

type H = Record<string, string>;
const live = (headers: H, payload: object) => t.app.inject({ method: 'POST', url: '/api/live', headers, payload });
const put = (headers: H, payload: object) => t.app.inject({ method: 'POST', url: '/api/spots', headers, payload });
const seen = async (headers: H) => (await t.app.inject({ url: `/api/trips/${t.trip.id}/days/${t.today}`, headers })).json().last_seen[0];
const condo = (id = randomUUID()) => ({ id, name: ' Condo ', lat: NEAR.lat, lon: NEAR.lon });

describe('named places (0.9.25)', () => {
  it('anyone in the group adds, changes and removes one; nobody else sees them', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Ben', DEFAULT_PALETTE[1]);
    const c = condo();
    expect((await put(a.auth, c)).json()).toEqual({ ...c, name: 'Condo' });
    expect((await put(b.auth, { ...c, name: 'Our condo' })).statusCode).toBe(200);
    expect((await t.app.inject({ url: '/api/spots', headers: a.auth })).json().spots).toEqual([{ ...c, name: 'Our condo' }]);
    expect((await t.app.inject({ url: '/api/spots' })).statusCode).toBe(401);
    expect((await put({}, condo())).statusCode).toBe(401);
    expect((await put(a.auth, { ...condo(), name: '  ' })).statusCode).toBe(422);
    const del = () => t.app.inject({ method: 'DELETE', url: `/api/spots/${c.id}`, headers: b.auth });
    expect((await del()).statusCode).toBe(204);
    expect((await del()).statusCode).toBe(404);
  });

  it('says who is at one, and since when, to the group only', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await put(a.auth, condo());
    const t0 = Date.now() - 20 * 60_000;
    const at = (dt: number, lat = NEAR.lat) => live(a.auth, { t: t0 + dt, batt: 70, state: 'stopped', reason: 'boundary', away: { t: t0 + dt, lat, lon: NEAR.lon, acc: 20 } });
    await at(0);
    expect((await seen(a.auth)).spot).toMatchObject({ name: 'Condo' });
    expect((await seen(a.auth)).here_since).toBeUndefined();
    await at(10 * 60_000, NEAR.lat + 0.0002);
    expect(await seen(a.auth)).toMatchObject({ spot: { name: 'Condo' }, here_since: t0 });
    const watcher = await seen({});
    expect(watcher.spot).toBeUndefined();
    expect(watcher.here_since).toBeUndefined();
    // Out walking: each step is short, but they are not staying put.
    for (let i = 1; i <= 4; i++) await at((10 + i) * 60_000, NEAR.lat + i * 0.0008);
    expect((await seen(a.auth)).here_since).toBeUndefined();
  });

  it('on the mountain: standing at the clubhouse, not skiing past it', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await put(a.auth, { id: randomUUID(), name: 'Clubhouse', lat: IN.lat, lon: IN.lon });
    const fix = (spd: number) => ({ t: Date.now(), lat: IN.lat, lon: IN.lon, spd, acc: 8 });
    await live(a.auth, { t: Date.now(), batt: 70, state: 'riding', resort_id: t.resort.id, fix: fix(9) });
    expect((await seen(a.auth)).spot).toBeUndefined();
    await live(a.auth, { t: Date.now(), batt: 70, state: 'paused', resort_id: t.resort.id, fix: fix(0) });
    expect((await seen(a.auth)).spot).toMatchObject({ name: 'Clubhouse' });
  });

  it('is only "near" when the phone cannot tell', () => {
    const list = [{ id: 'c', name: 'Condo', lat: 45, lon: -30 }, { id: 'h', name: 'Hotel', lat: 45.0012, lon: -30 }];
    expect(spotAt(list, { lat: 45, lon: -30, acc: 15 })).toEqual({ id: 'c', name: 'Condo' });
    expect(spotAt(list, { lat: 45.0005, lon: -30, acc: 100 })).toMatchObject({ name: 'Condo', near: true });
    expect(spotAt(list.slice(0, 1), { lat: 45.0005, lon: -30, acc: 100 })).toEqual({ id: 'c', name: 'Condo' });
    expect(spotAt(list, { lat: 45.02, lon: -30, acc: 15 })).toBeNull();
    expect(spotAt(list, { lat: 45, lon: -30, acc: 900 })).toBeNull();
  });
});

describe('the drive home (0.9.25)', () => {
  const zone = async (h: H) => (await t.app.inject({ url: '/api/tracker/config', headers: h })).json().tunables.away_near_zone_km;

  it('phones keep sending the town until two days after the trip', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    expect(await zone(a.auth)).toBe(5000);
    // The test mountain is out in the Atlantic.
    t.ctx.db.prepare('UPDATE groups SET tunables = ?').run(JSON.stringify({ travel_zone_km: 9000 }));
    const frisco = { t: Date.now(), lat: 39.574, lon: -106.097, acc: 40 };
    const ping = () => live(a.auth, { t: Date.now(), batt: 70, state: 'stopped', reason: 'boundary', away: frisco });
    await ping();
    const ls = await seen(a.auth);
    expect(ls.place).toMatchObject({ name: 'Frisco', inside: true, t: frisco.t });
    // Where on the road too (0.9.26), but as a place, not a dot off the slopes.
    expect(ls.place).toMatchObject({ lat: frisco.lat, lon: frisco.lon });
    expect(ls.away).toBeUndefined();
    expect((await seen({})).place).toBeUndefined();

    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    t.ctx.db.prepare('UPDATE trips SET start_date = ?, end_date = ?').run(day(9), day(4));
    expect(await zone(a.auth)).toBe(12);
    await ping();
    expect(t.ctx.ingest.getLastSeen(a.rider.id)).toMatchObject({ away: null, place: null });
  });

  it('leaving the condo for home is not heading back', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const now = Date.now();
    const far = (at: number, resort_m: number, lodging_m: number) => live(a.auth, { t: at, batt: 70, state: 'stopped', reason: 'boundary', far: { t: at, resort_id: t.resort.id, resort_m, lodging_m } });
    await far(now - 600_000, 14_000, 15_000);
    await far(now - 1000, 40_000, 41_000);
    const ls = await seen(a.auth);
    expect(ls.heading).toBeUndefined();
    expect(ls.place).toEqual({ t: now - 1000, resort_id: t.resort.id, resort_m: 40_000 });
    expect((await seen({})).place).toBeUndefined();
  });

  it("a waiting phone's check does not take the position away", async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const now = Date.now();
    const resortM = t.ctx.ingest['around']!.where(NEAR.lon, NEAR.lat, 1000)!.resortM;
    const far = (at: number, m: number) => live(a.auth, { t: at, batt: 70, state: 'waiting', far: { t: at, resort_id: t.resort.id, resort_m: m } });
    await live(a.auth, { t: now - 14 * 60_000, batt: 70, state: 'waiting', away: { t: now - 14 * 60_000, lat: NEAR.lat, lon: NEAR.lon, acc: 20 } });
    await far(now - 60_000, resortM + 20);
    expect(await seen(a.auth)).toMatchObject({ away: { lat: NEAR.lat } });
    expect((await seen(a.auth)).heading).toBeUndefined();
    // Somewhere else by now: the old position goes.
    await far(now, resortM + 9000);
    expect((await seen(a.auth)).away).toBeUndefined();
    expect((await seen(a.auth)).heading).toBeDefined();
  });
});
