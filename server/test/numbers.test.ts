// Contract 0.9.10: All the numbers. Heart rate, calories and effort from a
// watch file, the share switch, phone vs watch for its own rider only, and a
// rider's days for other days and personal bests.
import { randomUUID } from 'node:crypto';
import { Encoder, Profile } from '@garmin/fitsdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PALETTE } from '../src/store.js';
import { IN, join, ndjson, setup, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

const semi = (deg: number) => Math.round((deg * 2 ** 31) / 180);
const t0 = Math.floor((Date.now() - 900_000) / 1000) * 1000;
const N = 240;

/** A watch file over four minutes; heart rate climbs to `top` at second 200. */
function watchFile(opts: { hr?: boolean; top?: number; calories?: number; effort?: number } = {}): Buffer {
  const { hr = true, top = 171, calories = 1090, effort = 3.8 } = opts;
  const enc = new Encoder();
  enc.onMesg(Profile.MesgNum.FILE_ID, { manufacturer: 'garmin', product: 0, timeCreated: new Date(t0), type: 'activity' });
  for (let i = 0; i < N; i++) {
    const rec: Record<string, unknown> = { timestamp: new Date(t0 + i * 1000), positionLat: semi(IN.lat + i * 0.00006), positionLong: semi(IN.lon + i * 0.00002), enhancedAltitude: 3000 - i * 2, enhancedSpeed: 11 };
    if (hr) rec.heartRate = i === 200 ? top : 120;
    enc.onMesg(Profile.MesgNum.RECORD, rec);
  }
  enc.onMesg(Profile.MesgNum.SESSION, { timestamp: new Date(t0 + N * 1000), startTime: new Date(t0), totalElapsedTime: N, totalTimerTime: N, sport: 'alpineSkiing', totalCalories: calories, totalTrainingEffect: effort });
  return Buffer.from(enc.close());
}

function phoneFixes() {
  const out = [];
  for (let i = 0; i < N; i++) out.push({ t: t0 + i * 1000, lat: IN.lat + i * 0.00006, lon: IN.lon + i * 0.00002, alt: 3000 - i * 1.5, spd: 9, acc: 5 });
  return out;
}

const sendWatch = (auth: object, file = watchFile()) => t.app.inject({ method: 'POST', url: '/api/import/fit', payload: file, headers: { ...auth, 'content-type': 'application/vnd.ant.fit' } });
const sendPhone = (auth: object) => t.app.inject({
  method: 'POST', url: '/api/points/batch', payload: ndjson(phoneFixes()),
  headers: { ...auth, 'content-type': 'application/x-ndjson', 'x-batch-id': randomUUID(), 'content-encoding': 'gzip' },
});
const readDay = async (auth: object = {}) => (await t.app.inject({ url: `/api/trips/${t.trip.id}/days/${t.today}`, headers: auth })).json();
type St = { rider_id: string; heart_rate_avg_bpm?: number; heart_rate_max_bpm?: number; heart_rate_max_t?: number; calories_kcal?: number; effort?: number };
const statOf = (day: { stats: St[] }, id: string) => day.stats.find((s) => s.rider_id === id)!;

describe('all the numbers', () => {
  it('keeps heart rate, calories and effort from a watch file, for the group only', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bea', DEFAULT_PALETTE[1]);
    expect((await sendWatch(a.auth)).statusCode).toBe(200);

    const seen = statOf(await readDay(b.auth), a.rider.id);
    expect(seen.heart_rate_max_bpm).toBe(171);
    expect(seen.heart_rate_max_t).toBe(t0 + 200_000);
    expect(seen.heart_rate_avg_bpm).toBe(Math.round((120 * (N - 1) + 171) / N));
    expect(seen.calories_kcal).toBe(1090);
    expect(seen.effort).toBe(3.8);

    // Someone watching through a shared link: none of it.
    const watcher = statOf(await readDay(), a.rider.id);
    expect(watcher.heart_rate_avg_bpm).toBeUndefined();
    expect(watcher.calories_kcal).toBeUndefined();
    expect(watcher.effort).toBeUndefined();

    // Sharing off: Bea no longer sees it, Ann still does.
    const off = await t.app.inject({ method: 'PATCH', url: '/api/me', payload: { share_heart_rate: false }, headers: a.auth });
    expect(off.json().share_heart_rate).toBe(false);
    expect(statOf(await readDay(b.auth), a.rider.id).heart_rate_avg_bpm).toBeUndefined();
    expect(statOf(await readDay(b.auth), a.rider.id).calories_kcal).toBeUndefined();
    expect(statOf(await readDay(a.auth), a.rider.id).heart_rate_max_bpm).toBe(171);

    // Sending the same file again counts nothing twice.
    expect((await sendWatch(a.auth)).json().duplicate).toBe(true);
    expect(statOf(await readDay(a.auth), a.rider.id).calories_kcal).toBe(1090);
  });

  it('picks up heart rate from a file sent before it was kept', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    expect((await sendWatch(a.auth)).statusCode).toBe(200);
    // As if imported by an older server: nothing kept.
    t.ctx.db.prepare('DELETE FROM watch_days').run();
    expect(statOf(await readDay(a.auth), a.rider.id).heart_rate_avg_bpm).toBeUndefined();
    const again = await sendWatch(a.auth);
    expect(again.json().duplicate).toBe(true);
    expect(statOf(await readDay(a.auth), a.rider.id).heart_rate_max_bpm).toBe(171);
  });

  it('leaves the tiles out when the watch had no heart rate', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await sendWatch(a.auth, watchFile({ hr: false }));
    const st = statOf(await readDay(a.auth), a.rider.id);
    expect(st.heart_rate_avg_bpm).toBeUndefined();
    expect(st.heart_rate_max_bpm).toBeUndefined();
    expect(st.calories_kcal).toBe(1090);
  });

  it('gives phone vs watch to its own rider only', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bea', DEFAULT_PALETTE[1]);
    for (const r of [a, b]) { await sendPhone(r.auth); await sendWatch(r.auth); }
    const mine = await readDay(a.auth);
    expect(mine.compare.map((c: { rider_id: string }) => c.rider_id)).toEqual([a.rider.id]);
    expect((await readDay(b.auth)).compare.map((c: { rider_id: string }) => c.rider_id)).toEqual([b.rider.id]);
    expect(await readDay().then((d) => d.compare)).toEqual([]);
  });

  it("lists a rider's days with their totals, for their group only", async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bea', DEFAULT_PALETTE[1]);
    await sendWatch(a.auth);
    // Give the made-up line a run.
    t.ctx.db.prepare('UPDATE day_stats SET run_count = 3, vertical_m = 900, top_speed_mps = 15 WHERE rider_id = ?').run(a.rider.id);

    expect((await t.app.inject(`/api/riders/${a.rider.id}/days`)).statusCode).toBe(401);
    const res = await t.app.inject({ url: `/api/riders/${a.rider.id}/days`, headers: b.auth });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.rider_id).toBe(a.rider.id);
    expect(body.days).toHaveLength(1);
    expect(body.days[0]).toMatchObject({ trip_id: t.trip.id, date: t.today, resort_name: 'Example Peak' });
    expect(body.days[0].stats).toMatchObject({ run_count: 3, vertical_m: 900, top_speed_mps: 15, heart_rate_max_bpm: 171 });
    // Bea has no runs: no days.
    expect((await t.app.inject({ url: `/api/riders/${b.rider.id}/days`, headers: a.auth })).json().days).toEqual([]);

    // Another group's rider, or nobody: not found.
    const other = t.ctx.store.createGroup('Other family', 'other code');
    const o = await t.app.inject({ method: 'POST', url: '/api/join', payload: { code: 'other code', platform: 'android', device_id: randomUUID(), name: 'Oz', color: DEFAULT_PALETTE[0] } });
    expect(o.statusCode).toBe(200);
    expect((await t.app.inject({ url: `/api/riders/${a.rider.id}/days`, headers: { authorization: `Bearer ${o.json().token}` } })).statusCode).toBe(404);
    expect((await t.app.inject({ url: `/api/riders/${randomUUID()}/days`, headers: a.auth })).statusCode).toBe(404);
    expect(other.id).toBeTruthy();
  });
});
