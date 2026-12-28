// Contract 0.8.4: phone vs watch. A rider-day with both phone and Garmin
// fixes keeps each source's own segments and stats beside the merged day.
import { randomUUID } from 'node:crypto';
import { Encoder, Profile } from '@garmin/fitsdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeRider } from '../src/admin.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { IN, join, ndjson, setup, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

const semi = (deg: number) => Math.round((deg * 2 ** 31) / 180);
const t0 = Math.floor((Date.now() - 900_000) / 1000) * 1000;
const N = 240;

/** Turns, so a stretch on its own reads as a run: dead straight at one speed is a lift. */
const turn = (i: number) => 0.0002 * Math.sin(i / 4);

/** Phone fixes: a steady run down, one per second. */
function phoneFixes(turns = false) {
  const out = [];
  for (let i = 0; i < N; i++) out.push({ t: t0 + i * 1000, lat: IN.lat + i * 0.00006, lon: IN.lon + i * 0.00002 + (turns ? turn(i) : 0), alt: 3000 - i * 1.5, spd: 9, acc: 5 });
  return out;
}

/** The watch over the same stretch, reading a little steeper and faster. */
function watchFile(from = 0, turns = false): Buffer {
  const enc = new Encoder();
  enc.onMesg(Profile.MesgNum.FILE_ID, { manufacturer: 'garmin', product: 0, timeCreated: new Date(t0), type: 'activity' });
  for (let i = from; i < N; i++) {
    enc.onMesg(Profile.MesgNum.RECORD, { timestamp: new Date(t0 + i * 1000), positionLat: semi(IN.lat + i * 0.00006), positionLong: semi(IN.lon + i * 0.00002 + (turns ? turn(i) : 0)), enhancedAltitude: 3000 - i * 2, enhancedSpeed: 11 });
  }
  return Buffer.from(enc.close());
}

const sendPhone = (auth: object, turns = false) => t.app.inject({
  method: 'POST', url: '/api/points/batch', payload: ndjson(phoneFixes(turns)),
  headers: { ...auth, 'content-type': 'application/x-ndjson', 'x-batch-id': randomUUID(), 'content-encoding': 'gzip' },
});
const sendWatch = (auth: object, from = 0, turns = false) => t.app.inject({
  method: 'POST', url: '/api/import/fit', payload: watchFile(from, turns), headers: { ...auth, 'content-type': 'application/vnd.ant.fit' },
});
// Phone vs watch goes to its own rider only (0.9.10): read as Ann.
let as: object = {};
const readDay = async (q = '') => (await t.app.inject({ url: `/api/trips/${t.trip.id}/days/${t.today}${q}`, headers: as })).json();
const key = (riderId: string) => ({ tripId: t.trip.id, day: t.today, riderId, groupId: t.group.id });
const without = <O extends { rider_id: string }>(o: O) => { const { rider_id: _, ...rest } = o; return rest; };

describe('phone vs watch', () => {
  it('keeps each source on its own when a day has both, and the merged day stays the default', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    as = a.auth;
    expect((await sendPhone(a.auth)).json().accepted).toBe(N);
    t.ctx.processor.runNow(key(a.rider.id));
    const phoneOnly = await readDay();
    // One source only: nothing to compare.
    expect(phoneOnly.compare).toEqual([]);

    // A second rider with the same watch file alone, as the watch-only reference.
    const b = await join(t, 'Bea', DEFAULT_PALETTE[1]);
    expect((await sendWatch(b.auth)).statusCode).toBe(200);
    expect((await sendWatch(a.auth)).statusCode).toBe(200); // processed before the answer

    const day = await readDay();
    expect(day.compare).toHaveLength(1);
    const c = day.compare[0];
    expect(c.rider_id).toBe(a.rider.id);
    const phoneRef = phoneOnly.stats.find((s: { rider_id: string }) => s.rider_id === a.rider.id);
    const watchRef = day.stats.find((s: { rider_id: string }) => s.rider_id === b.rider.id);
    expect(c.phone.stats).toEqual(phoneRef);
    expect(c.phone.segments).toEqual(phoneOnly.segments.filter((s: { rider_id: string }) => s.rider_id === a.rider.id));
    expect(without(c.watch.stats)).toEqual(without(watchRef));
    expect(c.watch.stats.rider_id).toBe(a.rider.id);
    expect(c.watch.segments.map(without)).toEqual(day.segments.filter((s: { rider_id: string }) => s.rider_id === b.rider.id).map(without));
    expect(c.watch.segments.every((s: { rider_id: string }) => s.rider_id === a.rider.id)).toBe(true);
    // The two really differ here, and the merged day is still what `stats` shows.
    expect(c.phone.segments.length).toBeGreaterThan(0);
    expect(c.phone.segments).not.toEqual(c.watch.segments);
    const merged = day.stats.find((s: { rider_id: string }) => s.rider_id === a.rider.id);
    expect(merged).toBeDefined();
    expect(day.segments.some((s: { rider_id: string }) => s.rider_id === a.rider.id)).toBe(true);

    // Reprocessing and re-importing keep both.
    t.ctx.processor.runNow(key(a.rider.id));
    expect((await sendWatch(a.auth)).json().duplicate).toBe(true);
    expect((await sendPhone(a.auth)).json().accepted).toBe(0);
    t.ctx.processor.runNow(key(a.rider.id));
    const again = await readDay();
    expect(again.compare).toEqual(day.compare);
    expect(again.stats).toEqual(day.stats);
  });

  it("answers an import with the watch's own numbers, and leaves the day's totals merged", async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    as = a.auth;
    await sendPhone(a.auth, true);
    // The watch started a quarter of the way down; the phone had the top alone.
    const first = (await sendWatch(a.auth, N / 4, true)).json();
    const day = await readDay();
    const watch = day.compare[0].watch.stats;
    const total = day.stats.find((s: { rider_id: string }) => s.rider_id === a.rider.id);
    expect(watch.vertical_m).toBeGreaterThan(0);
    expect(total.vertical_m).toBeGreaterThan(watch.vertical_m + 20);
    const own = [{ trip_id: t.trip.id, date: t.today, run_count: watch.run_count, vertical_m: watch.vertical_m }];
    expect(first.days).toEqual(own);
    // The same file again says the same.
    const again = (await sendWatch(a.auth, N / 4, true)).json();
    expect(again.duplicate).toBe(true);
    expect(again.days).toEqual(own);
  });

  it('follows `stats` on top-ups, and goes with the rider', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    as = a.auth;
    await sendPhone(a.auth);
    await sendWatch(a.auth);
    const full = await readDay();
    expect(full.compare).toHaveLength(1);
    // Nothing new since the cursor: no stats, no compare.
    const quiet = await readDay(`?since=${full.cursor}`);
    expect(quiet.stats).toEqual([]);
    expect(quiet.compare).toEqual([]);
    // Processing again counts as new for this rider: both come back in full.
    t.ctx.processor.runNow(key(a.rider.id));
    const top = await readDay(`?since=${full.cursor}`);
    expect(top.stats.map((s: { rider_id: string }) => s.rider_id)).toEqual([a.rider.id]);
    expect(top.compare).toEqual(full.compare);

    removeRider(t.ctx.db, t.cfg.dataDir, a.rider.id);
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM source_days').get()).toEqual({ n: 0 });
  });
});
