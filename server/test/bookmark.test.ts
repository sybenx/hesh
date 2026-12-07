import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StreamEvent } from '../src/contract.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { IN, join, ndjson, setup, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

describe('bookmarks (0.9.13)', () => {
  it('stores a bookmark, serves it with the day, sends it live and leaves the runs alone', async () => {
    const sent: StreamEvent[] = [];
    t.ctx.hub.listen((_g, ev) => { if (ev.type === 'event') sent.push(ev); });
    const t0 = Math.floor((Date.now() - 600_000) / 1000) * 1000;
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    const pts = Array.from({ length: 240 }, (_, i) => ({ t: t0 + i * 1000, lat: IN.lat + i * 0.00006, lon: IN.lon + i * 0.00002, alt: 3000 - i * 1.5, spd: 9, acc: 5 }));
    await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(pts), headers: { ...a.auth, 'content-type': 'application/x-ndjson', 'x-batch-id': randomUUID(), 'content-encoding': 'gzip' } });
    t.ctx.processor.flush();
    const before = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();

    const id = randomUUID();
    const res = await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [{ id, t: t0 + 90_000, type: 'bookmark', resort_id: t.resort.id }] } });
    expect(res.json()).toMatchObject({ accepted: 1, rejected: 0 });
    // Sent again from the queue: counted as a repeat.
    const again = await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [{ id, t: t0 + 90_000, type: 'bookmark', resort_id: t.resort.id }] } });
    expect(again.json()).toMatchObject({ accepted: 0, duplicates: 1 });
    t.ctx.processor.flush();

    const day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    expect(day.events.filter((e: { type: string }) => e.type === 'bookmark')).toEqual([{ id, rider_id: a.rider.id, t: t0 + 90_000, type: 'bookmark' }]);
    expect(sent.map((e) => e.event)).toEqual([{ id, rider_id: a.rider.id, t: t0 + 90_000, type: 'bookmark' }]);
    expect(day.segments).toEqual(before.segments);
    expect(day.stats).toEqual(before.stats);
  });

  it('refuses a bookmark without a time', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]!);
    const res = await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [{ id: randomUUID(), type: 'bookmark' }] } });
    expect(res.statusCode === 422 || res.json().rejected === 1).toBe(true);
  });
});
