// Contract 0.9.9: comparing is asked once per rider. The day's side by side
// list (`ranking`) holds only riders who said yes, most drop first.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PALETTE } from '../src/store.js';
import { IN, join, ndjson, setup, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

const t0 = Math.floor((Date.now() - 900_000) / 1000) * 1000;

/** Four minutes of fixes, for a day to exist. */
function run() {
  const out = [];
  for (let i = 0; i < 240; i++) out.push({ t: t0 + i * 1000, lat: IN.lat + i * 0.00006, lon: IN.lon + i * 0.00002, alt: 3000 - i * 1.5, spd: 9, acc: 5 });
  return out;
}

const send = (auth: object) => t.app.inject({
  method: 'POST', url: '/api/points/batch', payload: ndjson(run()),
  headers: { ...auth, 'content-type': 'application/x-ndjson', 'x-batch-id': randomUUID(), 'content-encoding': 'gzip' },
});
const readDay = async (q = '') => (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}${q}`)).json();
const answer = (auth: object, compare: boolean) => t.app.inject({ method: 'PATCH', url: '/api/me', payload: { compare }, headers: auth });

describe('comparing, asked once', () => {
  it('ranks only riders who said yes, and keeps everyone else out', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bea', DEFAULT_PALETTE[1]);
    const c = await join(t, 'Cal', DEFAULT_PALETTE[2]);
    for (const [r, drop] of [[a, 300], [b, 400], [c, 500]] as const) {
      expect((await send(r.auth)).json().accepted).toBe(240);
      t.ctx.processor.runNow({ tripId: t.trip.id, day: t.today, riderId: r.rider.id, groupId: t.group.id });
      // The made-up line reads as one ride; give each rider a run of their own drop.
      t.ctx.db.prepare('UPDATE day_stats SET run_count = 1, vertical_m = ? WHERE rider_id = ?').run(drop, r.rider.id);
    }

    // Nobody asked yet: nobody side by side, and everyone's own numbers still there.
    let day = await readDay();
    expect(day.riders.map((r: { compare: unknown }) => r.compare)).toEqual([null, null, null]);
    expect(day.ranking).toEqual([]);
    expect(day.stats).toHaveLength(3);

    expect((await answer(a.auth, true)).json().compare).toBe(true);
    expect((await answer(b.auth, true)).json().compare).toBe(true);
    expect((await answer(c.auth, false)).json().compare).toBe(false);
    day = await readDay();
    // Bea dropped more than Ann; Cal dropped the most but said no.
    expect(day.ranking).toEqual([b.rider.id, a.rider.id]);
    expect(day.stats).toHaveLength(3);

    // The whole list on a top-up and with one rider asked for.
    expect((await readDay(`?since=${day.cursor}`)).ranking).toEqual([b.rider.id, a.rider.id]);
    expect((await readDay(`?rider=${a.rider.id}`)).ranking).toEqual([b.rider.id, a.rider.id]);

    // Changing the answer later in settings.
    await answer(b.auth, false);
    await answer(c.auth, true);
    expect((await readDay()).ranking).toEqual([c.rider.id, a.rider.id]);
    const me = (await t.app.inject({ url: '/api/me', headers: b.auth })).json();
    expect(me.rider.compare).toBe(false);
  });

  it('refuses an answer that is not yes or no', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    expect((await t.app.inject({ method: 'PATCH', url: '/api/me', payload: { compare: 'maybe' }, headers: a.auth })).statusCode).toBe(422);
  });
});
