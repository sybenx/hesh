import { randomUUID } from 'node:crypto';
import { Encoder, Profile } from '@garmin/fitsdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcPoint } from '../src/processing/index.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { IN, join, ndjson, setup, track, type T } from './helpers.js';

// Stand-in for the real module's merge rule: Garmin wins where it overlaps the phone.
vi.mock('../src/processing/index.js', () => ({
  PROCESSING_VERSION: 1,
  processRiderDay: (points: ProcPoint[]) => {
    const g = points.filter((p) => p.src === 'garmin').map((p) => p.t);
    const lo = Math.min(...g), hi = Math.max(...g);
    const merged = points.filter((p) => p.src === 'garmin' || !g.length || p.t < lo || p.t > hi).sort((a, b) => a.t - b.t);
    return { merged, segments: [], stats: { vertical_m: 0, distance_m: 0, top_speed_mps: 0, run_count: 0, named_runs: [], biggest_air_ms: null } };
  },
}));

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

const semi = (deg: number) => Math.round((deg * 2 ** 31) / 180);

function fitFile(start: number, n: number): Buffer {
  const enc = new Encoder();
  enc.onMesg(Profile.MesgNum.FILE_ID, { manufacturer: 'garmin', product: 0, timeCreated: new Date(start), type: 'activity' });
  for (let i = 0; i < n; i++) {
    enc.onMesg(Profile.MesgNum.RECORD, { timestamp: new Date(start + i * 1000), positionLat: semi(IN.lat + i * 0.0001), positionLong: semi(IN.lon), enhancedAltitude: 3000 - i });
  }
  return Buffer.from(enc.close());
}

describe('top-up after a Garmin import', () => {
  it('sends the whole Garmin-preferred track with full: true, once', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
    const url = `/api/trips/${t.trip.id}/days/${t.today}`;
    const phone = track(20, Date.now() - 120_000);
    await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(phone), headers: { ...a.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
    t.ctx.processor.flush();
    const before = (await t.app.inject(url)).json();
    expect(before.tracks[0].src).toEqual(phone.map(() => 0));

    // The watch covers the middle of the phone track (fixes 5 to 14).
    const gStart = phone[5].t; // FIT times are whole seconds
    const res = await t.app.inject({ method: 'POST', url: '/api/import/fit', headers: { ...a.auth, 'content-type': 'application/vnd.ant.fit' }, payload: fitFile(gStart, 10) });
    expect(res.json().points).toBe(10);
    // Bob only adds points: his top-up stays a plain merge.
    await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(track(3)), headers: { ...b.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
    t.ctx.processor.flush();

    const top = (await t.app.inject(`${url}?since=${before.cursor}`)).json();
    const ann = top.tracks.find((x: { rider_id: string }) => x.rider_id === a.rider.id);
    const bob = top.tracks.find((x: { rider_id: string }) => x.rider_id === b.rider.id);
    expect(ann.full).toBe(true);
    const want = [...phone.filter((p) => p.t < gStart), ...Array.from({ length: 10 }, (_, i) => ({ t: gStart + i * 1000 })), ...phone.filter((p) => p.t > gStart + 9000)];
    expect(ann.t).toEqual(want.map((p) => p.t));
    expect(ann.src).toEqual(want.map((p) => ('lat' in p ? 0 : 1)));
    expect(bob.full).toBeUndefined();
    expect(bob.t).toHaveLength(3);

    // The full response matches, and a top-up after the change is a plain merge again.
    const now = (await t.app.inject(url)).json();
    expect(now.tracks.find((x: { rider_id: string }) => x.rider_id === a.rider.id).t).toEqual(ann.t);
    expect(now.tracks.every((x: { full?: boolean }) => x.full === undefined)).toBe(true);
    const later = (await t.app.inject(`${url}?since=${top.cursor}`)).json();
    expect(later.tracks).toEqual([]);
  });
});
