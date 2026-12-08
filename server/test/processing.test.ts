import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcPoint } from '../src/processing/index.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { join, ndjson, setup, track, type T } from './helpers.js';

// Stand-in for the real module: hides every second phone fix, corrects
// altitude, returns one run and stats (named "Chair 15" when the fixes are
// poor, as a wandering phone would). Also throws on request.
const calls: Array<{ points: number; events: number; hasFeatures: boolean }> = [];
let fail = false;
/** 'idle': the stand-in calls the whole day standing around and keeps every fix. */
let kind: 'run' | 'idle' = 'run';
vi.mock('../src/processing/index.js', () => ({
  PROCESSING_VERSION: 1,
  processRiderDay: (points: ProcPoint[], events: unknown[], features: unknown) => {
    calls.push({ points: points.length, events: events.length, hasFeatures: !!features });
    if (fail) throw new Error('boom');
    const sorted = [...points].sort((a, b) => a.t - b.t);
    const merged = sorted.filter((_, i) => kind === 'idle' || i % 2 === 0).map((p) => ({ ...p, alt: (p.alt ?? 0) + 10 }));
    const poor = sorted.every((p) => (p.acc ?? 0) > 20);
    const name = poor ? 'Chair 15' : 'Easy Street';
    return {
      merged,
      segments: [{ type: kind, start: sorted[0].t, end: sorted[sorted.length - 1].t, osm_id: poor ? 'w2' : 'w1', name, difficulty: 'easy', vertical_m: 40, distance_m: 300, top_speed_mps: 12 }],
      stats: { vertical_m: 40, distance_m: 300, top_speed_mps: 12, run_count: 1, named_runs: [name], biggest_air_ms: 700 },
    };
  },
}));

let t: T;
beforeEach(async () => { t = await setup(); calls.length = 0; fail = false; kind = 'run'; });
afterEach(async () => { await t.close(); });

describe('processing results', () => {
  it('leaves time off the ski area out of the track unless it is on a run or lift (0.9.3)', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    // In the buffer, about 100 m south of the boundary: the village.
    const village = track(3, Date.now() - 120_000, { lat: 44.9891, lon: -30.0 });
    const snow = track(3);
    const pts = [...village, ...snow];
    await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(pts), headers: { ...a.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
    const url = `/api/trips/${t.trip.id}/days/${t.today}`;
    kind = 'idle';
    t.ctx.processor.flush();
    expect((await t.app.inject(url)).json().tracks[0].t).toEqual(snow.map((p) => p.t));
    // The same fixes inside a run stay: a lift base or run end just past the boundary.
    kind = 'run';
    await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(track(1, Date.now() - 1000)), headers: { ...a.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
    t.ctx.processor.flush();
    expect((await t.app.inject(url)).json().tracks[0].t.slice(0, 2)).toEqual([village[0].t, village[2].t]);
  });

  it('stores segments and stats, serves the merged track, and survives a failing module', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const pts = track(6);
    await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(pts), headers: { ...a.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
    await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [{ id: randomUUID(), t: pts[2].t, type: 'jump', airtime_ms: 700 }] } });
    const url = `/api/trips/${t.trip.id}/days/${t.today}`;
    const before = (await t.app.inject(url)).json();
    t.ctx.processor.flush();
    expect(calls).toEqual([{ points: 6, events: 1, hasFeatures: true }]);

    const day = (await t.app.inject(url)).json();
    expect(day.tracks[0].t).toEqual([pts[0].t, pts[2].t, pts[4].t]);
    expect(day.tracks[0].alt).toEqual([pts[0].alt + 10, pts[2].alt + 10, pts[4].alt + 10]);
    expect(day.segments).toEqual([{ rider_id: a.rider.id, type: 'run', start: pts[0].t, end: pts[5].t, osm_id: 'w1', name: 'Easy Street', difficulty: 'easy', vertical_m: 40, distance_m: 300, top_speed_mps: 12 }]);
    expect(day.stats).toEqual([{ rider_id: a.rider.id, vertical_m: 40, distance_m: 300, top_speed_mps: 12, run_count: 1, named_runs: ['Easy Street'], biggest_air_ms: 700, on_snow_ms: pts[5].t - pts[0].t }]);
    expect(day.processed_until).toBe(pts[5].t);

    // A top-up from before processing carries the re-valued fixes, segments and stats.
    const top = (await t.app.inject(`${url}?since=${before.cursor}`)).json();
    expect(top.tracks[0].t).toEqual([pts[0].t, pts[2].t, pts[4].t]);
    expect(top.segments).toHaveLength(1);
    expect(top.stats).toHaveLength(1);

    // A module fault leaves ingest and the last results in place.
    fail = true;
    const res = await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(track(2, Date.now() - 1000)), headers: { ...a.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
    expect(res.json().accepted).toBe(2);
    t.ctx.processor.flush();
    const after = (await t.app.inject(url)).json();
    expect(after.segments).toHaveLength(1);
    expect(after.tracks[0].t).toHaveLength(5);
  });

  it('names a run skied together as the rider with the better fixes named it (processing 5)', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
    const pts = track(40);
    // Bob first, with a phone wandering 40 m: his own name for the run is "Chair 15".
    await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(pts.map((p) => ({ ...p, acc: 40 }))), headers: { ...b.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
    t.ctx.processor.flush();
    const url = `/api/trips/${t.trip.id}/days/${t.today}`;
    const nameOf = (day: { segments: Array<{ rider_id: string; name: string }> }, id: string) => day.segments.find((s) => s.rider_id === id)?.name;
    expect(nameOf((await t.app.inject(url)).json(), b.rider.id)).toBe('Chair 15');
    // Ann skied it with him with good fixes: both runs now carry her name.
    await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(pts), headers: { ...a.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
    t.ctx.processor.flush();
    const day = (await t.app.inject(url)).json();
    expect(nameOf(day, a.rider.id)).toBe('Easy Street');
    expect(nameOf(day, b.rider.id)).toBe('Easy Street');
    expect(day.stats.find((s: { rider_id: string }) => s.rider_id === b.rider.id).named_runs).toEqual(['Easy Street']);
  });
});
