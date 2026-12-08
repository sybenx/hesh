import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROCESSING_VERSION } from '../src/processing/index.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { IN, join, ndjson, setup, track, type T } from './helpers.js';

let t: T;
let base: string;
beforeEach(async () => {
  t = await setup({ keepaliveMs: 150, processDebounceMs: 50, processMaxWaitMs: 200 });
  await t.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = t.app.server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});
afterEach(async () => { await t.close(); });

/** Reads SSE frames until `until` matches or the time runs out. */
async function readStream(url: string, until: (frames: string[]) => boolean, act?: () => Promise<void>, ms = 3000): Promise<string[]> {
  const ctrl = new AbortController();
  const res = await fetch(url, { signal: ctrl.signal });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const frames: string[] = [];
  let buf = '';
  const deadline = Date.now() + ms;
  let acted = false;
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
        frames.push(buf.slice(0, i));
        buf = buf.slice(i + 2);
      }
      if (!acted && frames.length && act) { acted = true; await act(); }
      if (until(frames)) break;
    }
  } finally {
    ctrl.abort();
  }
  return frames;
}

const data = (frame: string) => JSON.parse(frame.split('\n').find((l) => l.startsWith('data: '))!.slice(6));
const eventName = (frame: string) => frame.split('\n').find((l) => l.startsWith('event: '))?.slice(7);

describe('stream', () => {
  it('sends a rider\'s barometer reading with their ping (0.9.15)', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const now = Date.now();
    const frames = await readStream(`${base}/api/stream`, (f) => f.some((x) => eventName(x) === 'ping'), async () => {
      await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: now, batt: 76, state: 'paused', pressure: { t: now - 2000, p: 701.5 } } });
    });
    const ping = data(frames.find((x) => eventName(x) === 'ping')!).ping;
    expect(ping).toMatchObject({ rider_id: a.rider.id, state: 'paused', pressure: { t: now - 2000, p: 701.5 } });
  });

  it('logs each map that watched: when, how long, and how many pings it got', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await readStream(`${base}/api/stream`, (f) => f.some((x) => eventName(x) === 'ping'), async () => {
      await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 76, state: 'riding', fix: { t: Date.now() - 500, lat: IN.lat, lon: IN.lon } } });
    });
    const deadline = Date.now() + 2000;
    let rows: Array<{ pings: number; rider_id: string | null; closed_at: number; opened_at: number }> = [];
    while (!rows.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
      rows = t.ctx.db.prepare('SELECT pings, rider_id, opened_at, closed_at FROM stream_log').all() as typeof rows;
    }
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ pings: 1, rider_id: null });
    expect(rows[0].closed_at).toBeGreaterThanOrEqual(rows[0].opened_at);
  });

  it('sends a snapshot, keepalives, pings, events, riders and day updates', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 77, state: 'paused' } });
    const frames = await readStream(`${base}/api/stream`, (f) => f.some((x) => eventName(x) === 'day_updated') && f.some((x) => x === ': keepalive') && f.some((x) => eventName(x) === 'rider'), async () => {
      await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 76, state: 'riding', fix: { t: Date.now() - 500, lat: IN.lat, lon: IN.lon } } });
      await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [{ id: randomUUID(), t: Date.now() - 100, type: 'jump', airtime_ms: 700 }] } });
      await join(t, 'Bob', DEFAULT_PALETTE[1]);
      await t.app.inject({
        method: 'POST', url: '/api/points/batch', payload: ndjson(track(5)),
        headers: { ...a.auth, 'content-encoding': 'gzip', 'content-type': 'application/x-ndjson', 'x-batch-id': randomUUID() },
      });
    });
    expect(eventName(frames[0])).toBe('snapshot');
    const snap = data(frames[0]);
    expect(snap.type).toBe('snapshot');
    expect(snap.trip.id).toBe(t.trip.id);
    expect(snap.riders.map((r: { name: string }) => r.name)).toEqual(['Ann']);
    expect(snap.last_seen).toEqual([expect.objectContaining({ rider_id: a.rider.id, state: 'paused', batt: 77, stale: false })]);
    const ping = frames.find((f) => eventName(f) === 'ping');
    expect(data(ping!).ping).toMatchObject({ rider_id: a.rider.id, state: 'riding', batt: 76, fix: { lat: IN.lat } });
    const ev = frames.find((f) => eventName(f) === 'event');
    expect(data(ev!).event).toMatchObject({ type: 'jump', airtime_ms: 700, rider_id: a.rider.id });
    expect(data(frames.find((f) => eventName(f) === 'rider')!).rider.name).toBe('Bob');
    expect(data(frames.find((f) => eventName(f) === 'day_updated')!)).toMatchObject({ type: 'day_updated', trip_id: t.trip.id, date: t.today, rider_id: a.rider.id });
    expect(frames).toContain(': keepalive');
  });

  it('runs track processing after the debounce and says so', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 70, state: 'riding', fix: { t: Date.now() - 500, lat: IN.lat, lon: IN.lon } } });
    const frames = await readStream(`${base}/api/stream`, (f) => f.some((x) => eventName(x) === 'day_updated'));
    expect(frames.some((x) => eventName(x) === 'day_updated')).toBe(true);
    const stats = t.ctx.db.prepare('SELECT processed_until FROM day_stats WHERE rider_id = ?').get(a.rider.id) as { processed_until: number };
    expect(stats.processed_until).toBeGreaterThan(0);
  });

  it('404s for an unknown group and sends an empty snapshot without a current trip', async () => {
    expect((await fetch(`${base}/api/stream?group=${randomUUID()}`)).status).toBe(404);
    t.ctx.db.prepare('DELETE FROM trips').run();
    const frames = await readStream(`${base}/api/stream`, (f) => f.length > 0);
    const snap = data(frames[0]);
    expect(snap.trip).toBeUndefined();
    expect(snap.last_seen).toEqual([]);
  });
});

describe('processing catch-up', () => {
  it('queues days whose points are newer than their processing', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await t.app.inject({
      method: 'POST', url: '/api/points/batch', payload: ndjson(track(5)),
      headers: { ...a.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() },
    });
    t.ctx.processor.flush();
    expect(t.ctx.processor.catchUp()).toBe(0);
    await t.app.inject({
      method: 'POST', url: '/api/points/batch', payload: ndjson(track(3, Date.now() - 1000)),
      headers: { ...a.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() },
    });
    expect(t.ctx.processor.catchUp()).toBe(1);
    t.ctx.processor.flush();
    expect(t.ctx.processor.catchUp()).toBe(0);
  });

  it('queues days processed by an older version of track processing (0.9.4)', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    await t.app.inject({
      method: 'POST', url: '/api/points/batch', payload: ndjson(track(5)),
      headers: { ...a.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() },
    });
    t.ctx.processor.flush();
    const version = () => (t.ctx.db.prepare('SELECT proc_version AS v FROM day_stats WHERE rider_id = ?').get(a.rider.id) as { v: number }).v;
    expect(version()).toBe(PROCESSING_VERSION);
    expect(t.ctx.processor.catchUp()).toBe(0);
    // As stored before this version: processed again on the next start.
    t.ctx.db.prepare('UPDATE day_stats SET proc_version = 0').run();
    expect(t.ctx.processor.catchUp()).toBe(1);
    t.ctx.processor.flush();
    expect(version()).toBe(PROCESSING_VERSION);
    expect(t.ctx.processor.catchUp()).toBe(0);
  });
});

describe('cursor across a restart', () => {
  it('never goes back, even after writes that stored nothing new', async () => {
    const { buildApp } = await import('../src/app.js');
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const fix = { t: Date.now() - 5000, lat: IN.lat, lon: IN.lon };
    for (let i = 0; i < 5; i++) {
      await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 60, state: 'paused', fix } });
    }
    const url = `/api/trips/${t.trip.id}/days/${t.today}`;
    const cursor = Number((await t.app.inject(url)).json().cursor);
    expect(cursor).toBeGreaterThanOrEqual(5);

    // Restart on the same data folder.
    await t.app.close();
    const again = await buildApp(t.cfg);
    t.app = again.app;
    t.ctx = again.ctx;
    await t.app.ready();
    expect(t.ctx.seq.current()).toBe(cursor);
    await t.app.inject({
      method: 'POST', url: '/api/points/batch', payload: ndjson(track(3, Date.now() - 1000)),
      headers: { ...a.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() },
    });
    const top = (await t.app.inject(`${url}?since=${cursor}`)).json();
    expect(top.tracks[0].t).toHaveLength(3);
    expect(Number(top.cursor)).toBeGreaterThan(cursor);
  });
});
