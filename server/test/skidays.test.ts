import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PALETTE } from '../src/store.js';
import { addDays, localDate, zonedTime } from '../src/time.js';
import { IN, join, NEAR, setup, type T, TZ } from './helpers.js';

let t: T;
let morning: number;
let day: string;
beforeEach(async () => {
  // 7 AM in Denver, so "today" and the 4 AM day agree whatever time it really is.
  day = localDate(Date.now(), TZ);
  morning = zonedTime(day, TZ, 7);
  vi.useFakeTimers({ toFake: ['Date'], now: morning });
  t = await setup();
});
afterEach(async () => { await t.close(); vi.useRealTimers(); });

type J = Awaited<ReturnType<typeof join>>;
/** About 60 km south of the mountain, and points on the way (1 km is 0.009 degrees). */
const HOME = { lat: 44.4, lon: -30.0 };
const km = (n: number) => ({ lat: HOME.lat + n * 0.009, lon: HOME.lon });
const at = (min: number) => { vi.setSystemTime(morning + min * 60_000); return Date.now(); };
const live = (a: J, payload: object) => t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload });
const pos = async (a: J, min: number, p: { lat: number; lon: number }, more: object = {}) => {
  const now = at(min);
  expect((await live(a, { t: now, batt: 70, state: 'stopped', reason: 'boundary', away: { t: now, ...p, acc: 30, ...more } })).statusCode).toBe(204);
};
const ride = async (a: J, min: number) => {
  const now = at(min);
  await live(a, { t: now, batt: 70, state: 'riding', resort_id: t.resort.id, fix: { t: now, ...IN, spd: 8, acc: 8 } });
};
const seen = async (who: J | null, rider: J) => {
  const headers = who ? who.auth : {};
  const d = (await t.app.inject({ url: `/api/trips/${t.trip.id}/days/${day}`, headers })).json();
  return d.last_seen.find((x: { rider_id: string }) => x.rider_id === rider.rider.id);
};
const set = (a: J, riders: J[], over: object = {}) => t.app.inject({
  method: 'POST', url: '/api/ski-days', headers: a.auth,
  payload: { id: randomUUID(), resort_id: t.resort.id, dates: [day], rider_ids: riders.map((r) => r.rider.id), ...over },
});
const drive = async (a: J, d = day) => (await t.app.inject({ url: `/api/me/drives/${d}`, headers: a.auth })).json().drive;
const zone = async (a: J) => (await t.app.inject({ url: '/api/tracker/config', headers: a.auth })).json().tunables.away_near_zone_km;
const WHERE = ['away', 'place', 'spot', 'heading', 'back_at', 'here_since'];
const nowhere = (ls: Record<string, unknown>) => WHERE.every((k) => ls?.[k] === undefined);
const two = async () => [await join(t, 'Ann', DEFAULT_PALETTE[0]), await join(t, 'Aunty', DEFAULT_PALETTE[1])] as const;

describe('ski days (0.9.32)', () => {
  it('one person sets, changes and removes one for anyone; only the group has them', async () => {
    const [a, b] = await two();
    const id = randomUUID();
    const later = addDays(day, 3);
    expect((await set(a, [a, b], { id, dates: [later, day, day] })).json()).toEqual({ id, resort_id: t.resort.id, dates: [day, later], rider_ids: [a.rider.id, b.rider.id] });
    expect((await set(b, [b], { id })).statusCode).toBe(200);
    const list = () => t.app.inject({ url: '/api/ski-days', headers: a.auth });
    expect((await list()).json().ski_days).toEqual([{ id, resort_id: t.resort.id, dates: [day], rider_ids: [b.rider.id] }]);
    expect((await t.app.inject({ url: '/api/ski-days' })).statusCode).toBe(401);
    expect((await set(a, [a], { resort_id: randomUUID() })).statusCode).toBe(422);
    expect((await set(a, [a], { rider_ids: [randomUUID()] })).statusCode).toBe(422);
    expect((await set(a, [a], { dates: ['2027-02-31'] })).statusCode).toBe(422);
    expect((await set(a, [])).statusCode).toBe(422);
    const del = () => t.app.inject({ method: 'DELETE', url: `/api/ski-days/${id}`, headers: b.auth });
    expect((await del()).statusCode).toBe(204);
    expect((await del()).statusCode).toBe(404);
    expect((await list()).json().ski_days).toEqual([]);
  });

  it('phones send positions all the way from the day before, only for people going', async () => {
    const [a, b] = await two();
    expect(await zone(a)).toBe(12);
    await set(a, [a], { dates: [addDays(day, 1)] });
    expect(await zone(a)).toBe(5000);
    expect(await zone(b)).toBe(12);
  });

  it("Aunty's drive to the store shows nowhere, near the mountain or far, and is not kept", async () => {
    const [a, b] = await two();
    await set(a, [a]);
    for (const p of [HOME, km(20), NEAR]) {
      await pos(b, 5, p);
      expect(nowhere(await seen(a, b))).toBe(true);
      expect(t.ctx.ingest.getLastSeen(b.rider.id)).toMatchObject({ away: null, far: null, place: null, here: null });
    }
    const now = at(20);
    await live(b, { t: now, batt: 70, state: 'waiting', far: { t: now, resort_id: t.resort.id, resort_m: 30_000 } });
    expect(nowhere(await seen(a, b))).toBe(true);
    expect((t.ctx.db.prepare('SELECT COUNT(*) AS n FROM drive_points').get() as { n: number }).n).toBe(0);
    expect(await drive(b)).toBeUndefined();
  });

  it('there and back: how far, never where; then the whole drive for them only', async () => {
    const [a, b] = await two();
    await set(b, [a]);
    await pos(a, 0, HOME);
    expect(nowhere(await seen(b, a))).toBe(true); // hasn't left
    await pos(a, 15, HOME);
    for (let i = 1; i <= 20; i++) await pos(a, 15 + i, km(i), { spd: 17 });
    const up = await seen(b, a);
    expect(up.heading).toMatchObject({ direction: 'toward', resort_id: t.resort.id });
    // About 40 km left at 60 km/h.
    expect(up.heading.eta_s / 60).toBeGreaterThan(30);
    expect(up.heading.eta_s / 60).toBeLessThan(50);
    expect(WHERE.filter((k) => up[k] !== undefined)).toEqual(['heading']);
    expect(JSON.stringify(up)).not.toContain('"lat"');
    expect(nowhere(await seen(null, a))).toBe(true); // a watcher with the link
    expect(await drive(a)).toBeUndefined(); // not there yet
    // Coffee for ten minutes, then on.
    await pos(a, 40, km(25)); await pos(a, 50, km(25));
    for (let i = 26; i <= 55; i++) await pos(a, 25 + i, km(i), { spd: 17 });
    // Within reach of the mountain, and past its towns: still how long, never which town.
    const near = await seen(b, a);
    expect(WHERE.filter((k) => near[k] !== undefined)).toEqual(['heading']);
    await ride(a, 90);
    expect((await seen(b, a)).heading).toBeUndefined();
    await ride(a, 300);
    for (let i = 55; i >= 1; i--) await pos(a, 310 + (55 - i), km(i), { spd: 17 });
    const back = await seen(b, a);
    expect(back.heading).toMatchObject({ direction: 'back' });
    expect(back.heading.distance_m).toBeLessThan(1500);
    await pos(a, 370, HOME);
    expect(await seen(b, a)).toMatchObject({ back_at: morning + 370 * 60_000 });
    expect((await seen(b, a)).heading).toBeUndefined();
    // The store that evening: still just back for the day.
    await pos(a, 420, km(5));
    expect((await seen(b, a)).heading).toBeUndefined();
    expect((await seen(b, a)).back_at).toBe(morning + 370 * 60_000);

    const d = await drive(a);
    expect(d).toMatchObject({ date: day, resort_id: t.resort.id, back_at: morning + 370 * 60_000 });
    expect(d.left_at).toBe(morning + 16 * 60_000);
    expect(d.legs).toHaveLength(2);
    expect(d.legs[0][0]).toMatchObject(HOME);
    expect(d.legs[1].at(-1)).toMatchObject(HOME);
    expect(d.stops).toHaveLength(1);
    expect(d.stops[0].end - d.stops[0].start).toBe(10 * 60_000);
    expect(await drive(b)).toBeUndefined();
    expect((await t.app.inject({ url: `/api/me/drives/${day}` })).statusCode).toBe(401);
  });

  it('home again without getting there: shows as not left, and is thrown away', async () => {
    const [a, b] = await two();
    await set(b, [a]);
    await pos(a, 0, HOME); await pos(a, 5, km(3)); 
    expect((await seen(b, a)).heading).toBeDefined();
    await pos(a, 15, HOME);
    expect(nowhere(await seen(b, a))).toBe(true);
    await pos(a, 30, km(10));
    t.ctx.skiDays.sweepAll(morning + 3 * 86_400_000);
    expect((t.ctx.db.prepare('SELECT COUNT(*) AS n FROM drive_points').get() as { n: number }).n).toBe(0);
    expect((t.ctx.db.prepare('SELECT COUNT(*) AS n FROM drives').get() as { n: number }).n).toBe(0);
  });

  it('a phone with old settings sends only distances: how far still shows', async () => {
    const [a, b] = await two();
    await set(b, [a]);
    const far = async (min: number, m: number) => { const now = at(min); await live(a, { t: now, batt: 70, state: 'stopped', reason: 'boundary', far: { t: now, resort_id: t.resort.id, resort_m: m } }); };
    await far(0, 60_000); await far(7, 60_010);
    expect(nowhere(await seen(b, a))).toBe(true);
    await far(14, 52_000); await far(21, 42_000);
    expect((await seen(b, a)).heading).toMatchObject({ direction: 'toward', distance_m: 42_000 });
  });

  it('removing the day, or the day ending, hides them right away', async () => {
    const [a, b] = await two();
    const id = randomUUID();
    await set(b, [a], { id });
    await pos(a, 0, HOME); await pos(a, 5, km(8));
    expect((await seen(b, a)).heading).toBeDefined();
    await t.app.inject({ method: 'DELETE', url: `/api/ski-days/${id}`, headers: b.auth });
    expect(nowhere(await seen(b, a))).toBe(true);
    // Still up at 1 AM is the same day; 5 AM is not.
    await set(b, [a], { id });
    const nextDay = zonedTime(addDays(day, 1), TZ, 1);
    expect(t.ctx.skiDays.on(a.rider.id, t.group.id, nextDay)?.day).toBe(day);
    expect(t.ctx.skiDays.on(a.rider.id, t.group.id, nextDay + 4 * 3600_000)).toBeNull();
  });

  it('no day set: someone who skied today still shows on the way home', async () => {
    const [a, b] = await two();
    await ride(a, 60);
    await pos(a, 300, NEAR);
    expect((await seen(b, a)).away).toMatchObject({ lat: NEAR.lat });
    await pos(a, 330, km(30));
    const ls = await seen(b, a);
    expect(ls.away).toBeUndefined();
    expect(ls.heading ?? ls.place).toBeDefined();
    expect(JSON.stringify(ls.heading ?? ls.place)).not.toContain('"lat"');
  });

  it('checked out and driving home from the mountain: heading back, with no made-up distance', async () => {
    const [a, b] = await two();
    await set(b, [a]);
    await pos(a, 0, NEAR); // the condo
    await ride(a, 60); await ride(a, 300);
    for (let i = 0; i <= 45; i += 3) await pos(a, 310 + i, km(55 - i), { spd: 17 });
    const h = (await seen(b, a)).heading;
    expect(h).toMatchObject({ direction: 'back' });
    expect(h.distance_m).toBeUndefined();
    expect(h.eta_s).toBeUndefined();
  });

  it('slept in town: the dot and the place still show for people going', async () => {
    const [a, b] = await two();
    await set(b, [a]);
    await pos(a, 0, NEAR);
    expect((await seen(b, a)).away).toMatchObject({ lat: NEAR.lat });
  });
});
