// Contract 0.9.8: moments through the server, from points and jumps to the
// day and the live stream. Track processing is a stand-in here that calls
// each rider's whole day one run (the detector itself is in moments.test.ts).
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Moment, StreamEvent } from '../src/contract.js';
import type { ProcPoint } from '../src/processing/index.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { IN, join, ndjson, setup, type T } from './helpers.js';

vi.mock('../src/processing/index.js', () => ({
  PROCESSING_VERSION: 2,
  processRiderDay: (points: ProcPoint[]) => {
    const sorted = [...points].sort((a, b) => a.t - b.t);
    const start = sorted[0].t, end = sorted[sorted.length - 1].t;
    return {
      merged: sorted,
      segments: [{ type: 'run', start, end, osm_id: 'w1', name: 'Christmas', difficulty: 'easy', vertical_m: 360, distance_m: 2200, top_speed_mps: 9 }],
      stats: { vertical_m: 360, distance_m: 2200, top_speed_mps: 9, run_count: 1, named_runs: ['Christmas'], biggest_air_ms: null },
    };
  },
}));

describe('moments through the server', () => {
  let t: T;
  beforeEach(async () => { t = await setup(); });
  afterEach(async () => { await t.close(); });

  it('finds moments when a day is processed, serves them with the day and sends new ones live', async () => {
    // Moments up to an hour old go out live in this test.
    t.ctx.db.prepare('UPDATE groups SET tunables = ? WHERE id = ?').run(JSON.stringify({ moment_live_s: 3600 }), t.group.id);
    const sent: StreamEvent[] = [];
    t.ctx.hub.listen((_g, ev) => { if (ev.type === 'moment') sent.push(ev); });

    const t0 = Math.floor((Date.now() - 900_000) / 1000) * 1000;
    // Two riders down the same line together, four minutes, one fix a second.
    const fixes = (dlat: number) => Array.from({ length: 240 }, (_, i) => ({ t: t0 + i * 1000, lat: IN.lat + i * 0.00006 + dlat, lon: IN.lon + i * 0.00002, alt: 3000 - i * 1.5, spd: 9, acc: 5 }));
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bea', DEFAULT_PALETTE[1]);
    for (const [r, dlat] of [[a, 0], [b, 0.0001]] as const) {
      const res = await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(fixes(dlat)), headers: { ...r.auth, 'content-type': 'application/x-ndjson', 'x-batch-id': randomUUID(), 'content-encoding': 'gzip' } });
      expect(res.json().accepted).toBe(240);
    }
    // Ann's big air halfway down.
    await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [{ id: randomUUID(), t: t0 + 120_000, type: 'jump', airtime_ms: 1300, resort_id: t.resort.id }] } });
    t.ctx.processor.flush();

    const day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    const air = day.moments.find((m: Moment) => m.kind === 'air');
    expect(air).toMatchObject({ rider_ids: [a.rider.id], value: 1300, feed: true });
    const tog = day.moments.find((m: Moment) => m.kind === 'together');
    expect([...tog.rider_ids].sort()).toEqual([a.rider.id, b.rider.id].sort());
    expect(tog.feed).toBe(false);
    // Each new moment went out once.
    expect(sent.map((e) => e.moment!.id).sort()).toEqual(day.moments.map((m: Moment) => m.id).sort());
    expect(sent.every((e) => e.trip_id === t.trip.id && e.date === t.today)).toBe(true);

    // Processing again finds the same moments and sends nothing new.
    t.ctx.processor.runNow({ tripId: t.trip.id, day: t.today, riderId: a.rider.id, groupId: t.group.id });
    const again = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}?since=${day.cursor}`)).json();
    expect(again.moments.map((m: Moment) => m.id)).toEqual(day.moments.map((m: Moment) => m.id));
    expect(sent).toHaveLength(day.moments.length);
    // One rider only: their moments.
    const one = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}?rider=${b.rider.id}`)).json();
    expect(one.moments.map((m: Moment) => m.kind)).not.toContain('air');
  });

  it('old moments found by processing a day again stay off the live stream', async () => {
    const sent: StreamEvent[] = [];
    t.ctx.hub.listen((_g, ev) => { if (ev.type === 'moment') sent.push(ev); });
    const t0 = Math.floor((Date.now() - 1800_000) / 1000) * 1000;
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const pts = Array.from({ length: 240 }, (_, i) => ({ t: t0 + i * 1000, lat: IN.lat + i * 0.00006, lon: IN.lon + i * 0.00002, alt: 3000 - i * 1.5, spd: 9, acc: 5 }));
    await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(pts), headers: { ...a.auth, 'content-type': 'application/x-ndjson', 'x-batch-id': randomUUID(), 'content-encoding': 'gzip' } });
    await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [{ id: randomUUID(), t: t0 + 60_000, type: 'jump', airtime_ms: 1100, resort_id: t.resort.id }] } });
    t.ctx.processor.flush();
    const day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    expect(day.moments.map((m: Moment) => m.kind)).toContain('air');
    expect(sent).toEqual([]);
  });
});
