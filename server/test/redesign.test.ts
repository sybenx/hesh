// Contract 0.8.0, what the redesigned screens read: group code, waiting,
// live speed and activity, recording start and end, on-snow time, day
// info on trips, lifts that lead to each run, lift opening times.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join as pjoin } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { computeAccess } from '../src/access.js';
import type { LastSeen, StreamEvent } from '../src/contract.js';
import { onSnowMs, todaysLastSeen } from '../src/day.js';
import { packageDir } from '../src/packages.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { localDate, zonedTime } from '../src/time.js';
import { CODE, IN, join, ndjson, rode, setup, TZ, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

type Rider = Awaited<ReturnType<typeof join>>;
const [red, blue, green] = DEFAULT_PALETTE;

const line = (osm_id: string, name: string | null, coords: number[][], extra: Record<string, string> = {}) => ({
  type: 'Feature', properties: { osm_id, ...(name ? { name } : {}), ...extra }, geometry: { type: 'LineString', coordinates: coords },
});
/** A lift drawn bottom to top, a run from near its top, and a run that follows on; one far run no lift reaches. */
const LIFTS = { type: 'FeatureCollection', features: [line('way/1', 'Chair 11', [[-30.0, 45.0], [-30.0, 45.01]], { aerialway: 'chair_lift' })] };
const RUNS = {
  type: 'FeatureCollection',
  features: [
    line('way/10', 'Riva Test', [[-29.9995, 45.0102], [-29.99, 45.0]], { 'piste:type': 'downhill', 'piste:difficulty': 'advanced' }),
    line('way/11', 'Lower Test', [[-29.99, 45.0], [-29.985, 44.995]], { 'piste:type': 'downhill', 'piste:difficulty': 'intermediate' }),
    line('way/12', 'Far Away', [[-29.983, 45.018], [-29.982, 45.015]], { 'piste:type': 'downhill' }),
  ],
};

/** Puts the runs and lifts above into the test resort's package, as a new build. */
function mapIt(): void {
  const dir = packageDir(t.cfg.packagesDir, t.resort.id);
  writeFileSync(pjoin(dir, 'runs.geojson'), JSON.stringify(RUNS));
  writeFileSync(pjoin(dir, 'lifts.geojson'), JSON.stringify(LIFTS));
  t.ctx.db.prepare('UPDATE resorts SET package_version = ?, updated_at = updated_at + 1 WHERE id = ?').run('v-mapped', t.resort.id);
  t.resort = t.ctx.store.getResort(t.resort.id)!;
}

function ping(r: Rider, body: Record<string, unknown>) {
  return t.app.inject({ method: 'POST', url: '/api/live', headers: r.auth, payload: body });
}

/** Records what a stream connection is sent. */
function listen(): StreamEvent[] {
  const frames: StreamEvent[] = [];
  const res = { writableEnded: false, write: (s: string) => { const d = s.split('\n').find((l) => l.startsWith('data: ')); if (d) frames.push(JSON.parse(d.slice(6))); return true; }, end: () => {} };
  t.ctx.hub.add({ res: res as never, groupId: t.group.id, riderId: null });
  return frames;
}
const lastPing = (frames: StreamEvent[]): LastSeen => frames.filter((f) => f.type === 'ping').at(-1)!.ping!;
const dayOver = (now = Date.now()) => zonedTime(localDate(now, TZ), TZ, 17, 30); // lifts close 16:00 + 90 min

describe('group code', () => {
  it('goes to riders of the group, never on the public group', async () => {
    const a = await join(t, 'Ann', red);
    const joined = await t.app.inject({ method: 'POST', url: '/api/join', payload: { code: CODE, platform: 'web', device_id: randomUUID(), name: 'Bo', color: blue } });
    expect(joined.json().group_code).toBe('Powder Day');
    expect((await t.app.inject({ url: '/api/me', headers: a.auth })).json().group_code).toBe('Powder Day');
    const pub = (await t.app.inject('/api/group')).json();
    expect(JSON.stringify(pub)).not.toContain('Powder Day');
    expect(JSON.stringify((await t.app.inject(`/api/group/riders?code=${encodeURIComponent(CODE)}`)).json())).not.toContain('group_code');

    // An organizer sets a new code: riders see the new one.
    expect((await t.app.inject({ method: 'PATCH', url: '/api/group', headers: a.auth, payload: { code: 'Fresh Tracks' } })).statusCode).toBe(200);
    expect((await t.app.inject({ url: '/api/me', headers: a.auth })).json().group_code).toBe('Fresh Tracks');
  });

  it('is learned from the next rider who types a code kept only as a hash', async () => {
    const a = await join(t, 'Ann', red);
    t.ctx.db.prepare('UPDATE groups SET code = NULL').run();
    expect((await t.app.inject({ url: '/api/me', headers: a.auth })).json().group_code).toBeNull();
    expect((await t.app.inject('/api/group/riders?code=%20powder%20day%20')).statusCode).toBe(200);
    expect((await t.app.inject({ url: '/api/me', headers: a.auth })).json().group_code).toBe('powder day');
  });
});

describe('waiting for a mountain', () => {
  it('shows the rider as waiting, with no dot, ending when every resort is done for the day', async () => {
    const a = await join(t, 'Ann', red);
    const frames = listen();
    const at = Date.now() - 5000;
    // A fix sent anyway while waiting is not recorded.
    expect((await ping(a, { t: at, batt: 80, state: 'waiting', fix: { t: at, lat: IN.lat, lon: IN.lon } })).statusCode).toBe(204);
    const p = lastPing(frames);
    expect(p).toMatchObject({ rider_id: a.rider.id, state: 'waiting', stale: false, recording_since: at, day_over_at: dayOver() });
    expect(p.fix).toBeUndefined();
    expect(p.resort_id).toBeUndefined();
    expect(p.speed_mps).toBeUndefined();
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM points').get()).toEqual({ n: 0 });

    // Waiting pings come after each check: stale only after paused_stale_after_s.
    t.ctx.db.prepare('UPDATE last_seen SET t = t - 600000').run();
    t.ctx.ingest.checkStale();
    expect(lastPing(frames).stale).toBe(false);

    // In the snapshot even when nobody rode today (no current trip).
    t.ctx.db.prepare('DELETE FROM trips').run();
    const snap = todaysLastSeen(t.ctx.db, t.ctx.store, t.ctx.ingest, t.ctx.filing, t.group.id, null);
    expect(snap).toMatchObject([{ rider_id: a.rider.id, state: 'waiting' }]);
  });

  it('keeps the recording start when the mountain is reached', async () => {
    const a = await join(t, 'Ann', red);
    const frames = listen();
    const at = Date.now() - 60_000;
    await ping(a, { t: at, batt: 80, state: 'waiting' });
    await ping(a, { t: at + 30_000, batt: 79, state: 'riding', resort_id: t.resort.id, fix: { t: at + 30_000, lat: IN.lat, lon: IN.lon, spd: 3 } });
    expect(lastPing(frames)).toMatchObject({ state: 'riding', recording_since: at, resort_id: t.resort.id, day_over_at: dayOver(), speed_mps: 3 });
  });
});

describe('live speed, activity and recording times', () => {
  it('works out the lift and the run from the live fixes', async () => {
    mapIt();
    const a = await join(t, 'Ann', red);
    const frames = listen();
    const t0 = Date.now() - 5 * 60_000;
    const fix = (dt: number, lat: number, lon: number, spd?: number) => ({ t: t0 + dt, lat, lon, acc: 5, ...(spd !== undefined ? { spd } : {}) });

    // Low on the lift line: one fix cannot tell a lift from walking.
    await ping(a, { t: t0, batt: 90, state: 'riding', resort_id: t.resort.id, fix: fix(0, 45.0009, -30.0, 4) });
    let p = lastPing(frames);
    expect(p).toMatchObject({ state: 'riding', speed_mps: 4, recording_since: t0, day_over_at: dayOver(), resort_id: t.resort.id });
    expect(p.activity).toBeUndefined();

    // A minute later, 230 m further up the same line: on the lift.
    await ping(a, { t: t0 + 60_000, batt: 90, state: 'riding', resort_id: t.resort.id, fix: fix(60_000, 45.003, -30.0, 3.9) });
    expect(lastPing(frames).activity).toEqual({ type: 'lift', osm_id: 'way/1', name: 'Chair 11' });

    // On the run, with no speed from the phone: worked out from the fix before.
    await ping(a, { t: t0 + 180_000, batt: 89, state: 'riding', resort_id: t.resort.id, fix: fix(180_000, 45.0051, -29.99475, 12) });
    p = lastPing(frames);
    expect(p.activity).toEqual({ type: 'run', osm_id: 'way/10', name: 'Riva Test', difficulty: 'advanced' });
    await ping(a, { t: t0 + 210_000, batt: 89, state: 'riding', resort_id: t.resort.id, fix: fix(210_000, 45.0041, -29.99375) });
    p = lastPing(frames);
    expect(p.speed_mps).toBeGreaterThan(3);
    expect(p.speed_mps).toBeLessThan(6);
    expect(p.recording_since).toBe(t0);

    // Paused: no speed or activity; the recording goes on.
    await ping(a, { t: t0 + 240_000, batt: 89, state: 'paused', resort_id: t.resort.id });
    p = lastPing(frames);
    expect(p.speed_mps).toBeUndefined();
    expect(p.activity).toBeUndefined();
    expect(p).toMatchObject({ recording_since: t0, day_over_at: dayOver() });

    // Stopped: no recording times. START again begins a new recording.
    await ping(a, { t: t0 + 250_000, batt: 89, state: 'stopped', reason: 'user' });
    p = lastPing(frames);
    expect(p.recording_since).toBeUndefined();
    expect(p.day_over_at).toBeUndefined();
    await ping(a, { t: t0 + 260_000, batt: 89, state: 'riding', resort_id: t.resort.id, fix: fix(260_000, 45.0041, -29.99375, 0) });
    expect(lastPing(frames).recording_since).toBe(t0 + 260_000);

    // The day read carries the same view.
    const day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    expect(day.last_seen[0]).toMatchObject({ rider_id: a.rider.id, recording_since: t0 + 260_000, resort_id: t.resort.id });
  });

  it('drops speed and activity once the rider is stale', async () => {
    mapIt();
    const a = await join(t, 'Ann', red);
    const frames = listen();
    const at = Date.now() - 1000;
    await ping(a, { t: at, batt: 90, state: 'riding', resort_id: t.resort.id, fix: { t: at, lat: 45.0051, lon: -29.99475, spd: 10 } });
    expect(lastPing(frames)).toMatchObject({ speed_mps: 10, activity: { type: 'run', name: 'Riva Test' } });
    t.ctx.db.prepare('UPDATE last_seen SET t = t - 600000').run();
    t.ctx.ingest.checkStale();
    const p = lastPing(frames);
    expect(p.stale).toBe(true);
    expect(p.speed_mps).toBeUndefined();
    expect(p.activity).toBeUndefined();
  });
});

describe('on snow', () => {
  const min = 60_000;
  it('counts runs, lifts and short waits between them, not long breaks', () => {
    expect(onSnowMs([
      { type: 'idle', start: 0, end: 30 * min }, // before the first lift
      { type: 'lift', start: 30 * min, end: 40 * min },
      { type: 'idle', start: 40 * min, end: 45 * min }, // regrouping at the top
      { type: 'run', start: 45 * min, end: 55 * min },
      { type: 'idle', start: 55 * min, end: 115 * min }, // lunch
      { type: 'run', start: 115 * min, end: 120 * min },
      { type: 'idle', start: 120 * min, end: 125 * min }, // after the last run
    ])).toBe(30 * min);
    expect(onSnowMs([])).toBe(0);
  });

  it('counts walks and hops between rides in full, not walks to and from the car (0.9.4)', () => {
    expect(onSnowMs([
      { type: 'walk', start: 0, end: 10 * min }, // from the car
      { type: 'lift', start: 10 * min, end: 20 * min },
      { type: 'run', start: 20 * min, end: 30 * min },
      { type: 'walk', start: 30 * min, end: 50 * min }, // across the mountain
      { type: 'idle', start: 50 * min, end: 55 * min },
      { type: 'hop', start: 55 * min, end: 60 * min },
      { type: 'run', start: 60 * min, end: 70 * min },
      { type: 'walk', start: 70 * min, end: 80 * min }, // back to the car
    ])).toBe(60 * min);
    expect(onSnowMs([{ type: 'walk', start: 0, end: 10 * min }])).toBe(0);
  });
});

describe('trips for the day picker', () => {
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  async function photo(r: Rider, pub: boolean, original: boolean) {
    const id = randomUUID();
    const preview = randomBytes(1000);
    const orig = randomBytes(3000);
    const body: Record<string, unknown> = { id, kind: 'photo', taken_at: Date.now() - 60_000, public: pub, preview: { bytes: preview.length, mime: 'image/jpeg', sha256: sha(preview) } };
    if (original) body.original = { bytes: orig.length, mime: 'image/jpeg', sha256: sha(orig) };
    expect((await t.app.inject({ method: 'POST', url: '/api/media', headers: r.auth, payload: body })).statusCode).toBe(200);
    const put = (v: string, data: Buffer) => t.app.inject({ method: 'PATCH', url: `/api/media/${id}/${v}`, headers: { ...r.auth, 'upload-offset': '0', 'content-type': 'application/octet-stream' }, payload: data });
    expect((await put('preview', preview)).statusCode).toBe(200);
    if (original) expect((await put('original', orig)).statusCode).toBe(200);
  }

  it('gives each day its photo count and zip for the caller', async () => {
    const a = await join(t, 'Ann', red);
    await rode(t, a);
    let trips = (await t.app.inject('/api/trips')).json().trips;
    expect(trips[0].day_info).toEqual([{ date: t.today, media_count: 0, media_zip_url: null }]);

    await photo(a, true, false);
    await photo(a, false, true);
    trips = (await t.app.inject('/api/trips')).json().trips;
    expect(trips[0].day_info).toEqual([{ date: t.today, media_count: 1, media_zip_url: null }]);
    trips = (await t.app.inject({ url: '/api/trips', headers: a.auth })).json().trips;
    expect(trips[0].day_info[0].media_count).toBe(2);
    expect(trips[0].day_info[0].media_zip_url).toMatch(new RegExp(`^/api/trips/${t.trip.id}/days/${t.today}/media\\.zip\\?sig=`));
  });
});

describe('lifts that lead to each run', () => {
  it('follows runs down from each lift top', () => {
    const a = computeAccess({ runs: RUNS as GeoJSON.FeatureCollection, lifts: LIFTS as GeoJSON.FeatureCollection }, 'v1');
    expect(a).toEqual({ package_version: 'v1', runs: { 'way/10': ['way/1'], 'way/11': ['way/1'] } });
    expect(computeAccess(null, 'v1')).toEqual({ package_version: 'v1', runs: {} });
  });

  it('is served with the package and remade for a new build', async () => {
    let pkg = (await t.app.inject(`/api/resorts/${t.resort.id}/package`)).json();
    expect((await t.app.inject(pkg.files.access.url)).json().runs).toEqual({});
    mapIt();
    pkg = (await t.app.inject(`/api/resorts/${t.resort.id}/package`)).json();
    expect(pkg.files.access.url).toContain('v=v-mapped');
    const access = (await t.app.inject(pkg.files.access.url)).json();
    expect(access).toEqual({ package_version: 'v-mapped', runs: { 'way/10': ['way/1'], 'way/11': ['way/1'] } });
  });
});

describe('lift opening times', () => {
  it('keeps opens and closes and takes extreme runs', async () => {
    mapIt();
    const a = await join(t, 'Ann', green);
    const res = await t.app.inject({
      method: 'POST', url: `/api/resorts/${t.resort.id}/status`, headers: a.auth,
      payload: { source_time: Date.now() - 1000, lifts: [{ name: 'Chair 11', status: 'scheduled', opens: '10:30', closes: '15:30' }], runs: [{ name: 'Riva Test', open: true, difficulty: 'extreme' }] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().lifts).toEqual([{ name: 'Chair 11', status: 'scheduled', opens: '10:30', closes: '15:30', osm_ids: ['way/1'] }]);
    expect(res.json().runs[0]).toMatchObject({ difficulty: 'extreme', osm_ids: ['way/10'] });
    const bad = await t.app.inject({
      method: 'POST', url: `/api/resorts/${t.resort.id}/status`, headers: a.auth,
      payload: { source_time: Date.now(), lifts: [{ name: 'Chair 11', status: 'open', opens: '10.30' }], runs: [] },
    });
    expect(bad.statusCode).toBe(422);
  });
});

describe('drive-bys', () => {
  const batch = (r: Rider, pts: object[]) => t.app.inject({
    method: 'POST', url: '/api/points/batch', payload: ndjson(pts), headers: { ...r.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() },
  });
  const pts = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ t: from + i * 1000, lat: IN.lat + i * 0.00001, lon: IN.lon, acc: 5, spd: 20 }));
  const count = (sql: string) => (t.ctx.db.prepare(sql).get() as { n: number }).n;

  /** Waiting, then riding into the resort, a message on the way, and its first batch. */
  async function driveThrough(a: Rider, t0: number) {
    await ping(a, { t: t0, batt: 80, state: 'waiting' });
    await ping(a, { t: t0 + 60_000, batt: 80, state: 'riding', resort_id: t.resort.id, fix: { t: t0 + 60_000, lat: IN.lat, lon: IN.lon, spd: 20 } });
    await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [{ id: randomUUID(), t: t0 + 59_000, type: 'state', state: 'riding', resort_id: t.resort.id }] } });
    await batch(a, pts(t0 + 61_000, 30));
    await t.app.inject({ method: 'POST', url: '/api/messages', headers: a.auth, payload: { id: randomUUID(), t: t0 + 100_000, text: 'Passing the mountain' } });
  }

  beforeEach(() => {
    // No trip yet: only what this test sends.
    t.ctx.db.prepare('DELETE FROM trip_days').run();
    t.ctx.db.prepare('DELETE FROM trips').run();
  });

  it('files nothing for a session that goes back to waiting before a lift ride', async () => {
    const a = await join(t, 'Ann', red);
    const t0 = Date.now() - 10 * 60_000;
    await driveThrough(a, t0);
    expect((await t.app.inject('/api/trips')).json().trips).toHaveLength(1); // shows while it lasts

    await ping(a, { t: t0 + 200_000, batt: 80, state: 'waiting' });
    expect((await t.app.inject('/api/trips')).json().trips).toEqual([]);
    expect(count("SELECT COUNT(*) AS n FROM points WHERE trip_id = ''")).toBe(31); // kept
    expect(count("SELECT COUNT(*) AS n FROM points WHERE trip_id != ''")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM events WHERE trip_id != ''")).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM messages WHERE trip_id IS NULL')).toBe(1);

    // The detailed batch for the same stretch, arriving late: kept, still no day.
    const late = (await batch(a, pts(t0 + 150_000, 20))).json();
    expect(late).toMatchObject({ accepted: 20, dropped: 0 });
    expect((await t.app.inject('/api/trips')).json().trips).toEqual([]);
    t.ctx.processor.flush();
    expect(count('SELECT COUNT(*) AS n FROM day_stats')).toBe(0);
    expect(t.ctx.processor.catchUp()).toBe(0);

    // Arriving for real later that day files the day as usual.
    await ping(a, { t: t0 + 300_000, batt: 80, state: 'riding', resort_id: t.resort.id, fix: { t: t0 + 300_000, lat: IN.lat, lon: IN.lon } });
    expect((await t.app.inject('/api/trips')).json().trips[0].days).toEqual([localDate(t0 + 300_000, TZ)]);
  });

  it('takes the drive-by state event with the left resort, before or after the ping', async () => {
    for (const eventFirst of [true, false]) {
      t.ctx.db.prepare('DELETE FROM trip_days').run();
      t.ctx.db.prepare('DELETE FROM trips').run();
      const a = await join(t, eventFirst ? 'Cy' : 'Di', eventFirst ? green : DEFAULT_PALETTE[3]);
      const t0 = Date.now() - 10 * 60_000;
      await driveThrough(a, t0);
      const event = () => t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [{ id: randomUUID(), t: t0 + 195_000, type: 'state', state: 'waiting', resort_id: t.resort.id }] } });
      const back = () => ping(a, { t: t0 + 200_000, batt: 80, state: 'waiting' });
      if (eventFirst) { await event(); await back(); } else { await back(); await event(); }
      expect((await t.app.inject('/api/trips')).json().trips).toEqual([]);
      expect(count(`SELECT COUNT(*) AS n FROM events WHERE rider_id = '${a.rider.id}' AND trip_id = ''`)).toBe(2);
      expect(count(`SELECT COUNT(*) AS n FROM drive_bys WHERE rider_id = '${a.rider.id}'`)).toBe(1);
    }
  });

  it('treats a rough-fix START (waiting ping, then riding at once) as arriving from waiting', async () => {
    const a = await join(t, 'Ann', red);
    const t0 = Date.now() - 10 * 60_000;
    // 0.8.5: the waiting ping first, then the riding event and ping in the same moment.
    await ping(a, { t: t0, batt: 80, state: 'waiting' });
    await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [{ id: randomUUID(), t: t0, type: 'state', state: 'riding', resort_id: t.resort.id }] } });
    await ping(a, { t: t0, batt: 80, state: 'riding', resort_id: t.resort.id, fix: { t: t0, lat: IN.lat, lon: IN.lon, acc: 80 } });
    await batch(a, pts(t0 + 1000, 30));
    expect((await t.app.inject('/api/trips')).json().trips).toHaveLength(1);
    await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [{ id: randomUUID(), t: t0 + 195_000, type: 'state', state: 'waiting', resort_id: t.resort.id }] } });
    await ping(a, { t: t0 + 200_000, batt: 80, state: 'waiting' });
    expect((await t.app.inject('/api/trips')).json().trips).toEqual([]);
    expect(count(`SELECT COUNT(*) AS n FROM points WHERE rider_id = '${a.rider.id}' AND trip_id != ''`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM events WHERE rider_id = '${a.rider.id}' AND trip_id != ''`)).toBe(0);
  });

  it('keeps a real day when the stopped ping is overtaken by the waiting ping after it (0.9.22)', async () => {
    const a = await join(t, 'Ann', red);
    const b = await join(t, 'Bo', blue);
    const t0 = Date.now() - 3 * 3600_000;
    const left = t0 + 2 * 3600_000;
    // Ann: auto start from waiting, two hours on the mountain (no climb in these points).
    await ping(a, { t: t0, batt: 80, state: 'waiting' });
    await ping(a, { t: t0 + 1000, batt: 80, state: 'riding', resort_id: t.resort.id, fix: { t: t0 + 1000, lat: IN.lat, lon: IN.lon } });
    await batch(a, [...pts(t0 + 2000, 10), ...pts(left - 20_000, 10)]);
    // Bo: a short session, but with a first lift ride in it.
    await ping(b, { t: t0, batt: 80, state: 'waiting' });
    await ping(b, { t: t0 + 1000, batt: 80, state: 'riding', resort_id: t.resort.id, fix: { t: t0 + 1000, lat: IN.lat, lon: IN.lon } });
    await batch(b, pts(t0 + 2000, 30).map((p, i) => ({ ...p, alt: 2500 + i * 5 })));
    // Each phone leaves: the outside rule stops a real session and auto start waits again,
    // both sent in the same moment, and the waiting ping reaches the server first.
    for (const [r, at] of [[a, left], [b, t0 + 600_000]] as const) {
      await ping(r, { t: at, batt: 80, state: 'waiting' });
      await ping(r, { t: at, batt: 80, state: 'stopped', reason: 'boundary' });
    }
    expect(count('SELECT COUNT(*) AS n FROM drive_bys')).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM points WHERE trip_id = ''")).toBe(0);
    expect((await t.app.inject('/api/trips')).json().trips).toHaveLength(1);
  });

  it('leaves a day someone else rode, and a session started on the mountain', async () => {
    const a = await join(t, 'Ann', red);
    const b = await join(t, 'Bo', blue);
    const t0 = Date.now() - 10 * 60_000;
    await batch(b, pts(t0, 10));
    await driveThrough(a, t0);
    await ping(a, { t: t0 + 200_000, batt: 80, state: 'waiting' });
    const trips = (await t.app.inject('/api/trips')).json().trips;
    expect(trips).toHaveLength(1);
    expect(count(`SELECT COUNT(*) AS n FROM points WHERE rider_id = '${a.rider.id}' AND trip_id != ''`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM points WHERE rider_id = '${b.rider.id}' AND trip_id = '${trips[0].id}'`)).toBe(10);

    // Bo started on the mountain: going to waiting (not what a phone does) unfiles nothing.
    await ping(b, { t: t0 + 20_000, batt: 80, state: 'riding', resort_id: t.resort.id, fix: { t: t0 + 20_000, lat: IN.lat, lon: IN.lon } });
    await ping(b, { t: t0 + 40_000, batt: 80, state: 'waiting' });
    expect(count(`SELECT COUNT(*) AS n FROM points WHERE rider_id = '${b.rider.id}' AND trip_id != ''`)).toBe(11);
  });
});
