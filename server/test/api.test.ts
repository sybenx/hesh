import { randomBytes, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PALETTE } from '../src/store.js';
import { addDays } from '../src/time.js';
import { BOUNDARY, CODE, IN, OUT, join, ndjson, rode, setup, track, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup({ codeAttempts: 3 }); });
afterEach(async () => { await t.close(); });

const red = DEFAULT_PALETTE[0], green = DEFAULT_PALETTE[1], yellow = DEFAULT_PALETTE[2];

function batch(auth: object, body: Buffer, id = randomUUID(), headers: Record<string, string> = { 'content-encoding': 'gzip' }) {
  return t.app.inject({
    method: 'POST', url: '/api/points/batch', payload: body,
    headers: { ...auth, 'content-type': 'application/x-ndjson', 'x-batch-id': id, ...headers },
  });
}

describe('health and errors', () => {
  it('reports the contract version', async () => {
    const res = await t.app.inject('/api/health');
    expect(res.statusCode).toBe(200);
    // Also catches a forgotten `npm run gen` after a contract change.
    const { readFileSync } = await import('node:fs');
    const contract = /^\s+version:\s*(\S+)/m.exec(readFileSync(new URL('../../schema/openapi.yaml', import.meta.url), 'utf8'))![1];
    expect(res.json()).toEqual({ ok: true, version: contract });
  });
  it('answers unknown API paths with the error shape', async () => {
    const res = await t.app.inject('/api/nope');
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('not_found');
  });
  it('serves a placeholder page with SPA fallback when no web build is present', async () => {
    const res = await t.app.inject('/trips/abc');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
  });
  it('answers a script from an older build with a fresh reload, never the page', async () => {
    const js = await t.app.inject('/assets/ScanSignIn-OLDHASH.js');
    expect(js.statusCode).toBe(200);
    expect(js.headers['content-type']).toContain('javascript');
    expect(js.body).toContain('location.reload()');
    const css = await t.app.inject('/assets/index-OLDHASH.css');
    expect(css.statusCode).toBe(404);
  });
});

describe('join', () => {
  it('checks the code and lists the palette', async () => {
    const bad = await t.app.inject('/api/group/riders?code=nope');
    expect(bad.statusCode).toBe(403);
    expect(bad.json().error).toBe('bad_code');
    const a = await join(t, 'Ann', red);
    const ok = await t.app.inject(`/api/group/riders?code=${encodeURIComponent('  powder DAY ')}`);
    expect(ok.statusCode).toBe(200);
    const body = ok.json();
    expect(body.group.id).toBe(t.group.id);
    expect(body.group.riders.map((r: { name: string }) => r.name)).toEqual(['Ann']);
    expect(body.palette[0]).toEqual({ color: red, taken_by: a.rider.id });
    expect(body.palette[1]).toEqual({ color: green, taken_by: null });
  });

  it('rate-limits wrong codes per address', async () => {
    for (let i = 0; i < 3; i++) expect((await t.app.inject('/api/group/riders?code=x')).statusCode).toBe(403);
    const res = await t.app.inject('/api/group/riders?code=x');
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toBe('rate_limited');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    // Even the right code waits now.
    expect((await t.app.inject(`/api/group/riders?code=${encodeURIComponent(CODE)}`)).statusCode).toBe(429);
  });

  it('buckets IPv6 by /64 and caps wrong codes across all addresses', async () => {
    const { ipBucket } = await import('../src/app.js');
    expect(ipBucket('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(ipBucket('2001:db8:1:2:bbbb:cccc:dddd:eeee')).toBe('2001:db8:1:2::/64');
    expect(ipBucket('2001:db8::5')).toBe('2001:db8:0:0::/64');
    expect(ipBucket('::ffff:10.1.2.3')).toBe('10.1.2.3');
    expect(ipBucket('192.168.1.9')).toBe('192.168.1.9');

    // Same /64, different addresses: one bucket (limit 3 here).
    const v6 = (n: number) => t.app.inject({ url: '/api/group/riders?code=x', remoteAddress: `2001:db8:1:2::${n}` });
    for (let i = 1; i <= 3; i++) expect((await v6(i)).statusCode).toBe(403);
    expect((await v6(99)).statusCode).toBe(429);

    const g = await setup({ codeAttempts: 100, codeGlobalAttempts: 4 });
    try {
      for (let i = 1; i <= 4; i++) {
        expect((await g.app.inject({ url: '/api/group/riders?code=x', remoteAddress: `10.0.0.${i}` })).statusCode).toBe(403);
      }
      const res = await g.app.inject({ url: '/api/group/riders?code=x', remoteAddress: '10.0.0.50' });
      expect(res.statusCode).toBe(429);
    } finally {
      await g.close();
    }
  });

  it('is retry-safe on device_id', async () => {
    const device = randomUUID();
    const a = await join(t, 'Ann', red, device);
    const again = await join(t, 'Ann', red, device);
    expect(again.token).toBe(a.token);
    expect(again.rider.id).toBe(a.rider.id);
    // Even a retry with different fields returns the original.
    const res = await t.app.inject({ method: 'POST', url: '/api/join', payload: { code: CODE, platform: 'android', device_id: device, name: 'Other', color: green } });
    expect(res.json().rider.id).toBe(a.rider.id);
    expect(t.ctx.store.ridersOf(t.group.id)).toHaveLength(1);
  });

  it('refuses taken names and colors, bad colors and mixed requests', async () => {
    const a = await join(t, 'Ann', red);
    const post = (payload: object) => t.app.inject({ method: 'POST', url: '/api/join', payload: { code: CODE, platform: 'ios', device_id: randomUUID(), ...payload } });
    let res = await post({ name: 'ann', color: green });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('name_taken');
    res = await post({ name: 'Bob', color: red });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('color_taken');
    res = await post({ name: 'Bob', color: '#123456' });
    expect(res.statusCode).toBe(422);
    expect(res.json().details.color).toBeDefined();
    res = await post({ name: 'Bob', color: 'red' });
    expect(res.statusCode).toBe(422);
    res = await post({ name: 'Bob', color: green, rider_id: a.rider.id });
    expect(res.statusCode).toBe(422);
    res = await post({ name: 'Bob' });
    expect(res.statusCode).toBe(422);
    res = await post({ rider_id: randomUUID() });
    expect(res.statusCode).toBe(422);
    res = await t.app.inject({ method: 'POST', url: '/api/join', payload: { code: 'wrong', platform: 'ios', device_id: randomUUID(), name: 'Bob', color: green } });
    expect(res.statusCode).toBe(403);
    res = await t.app.inject({ method: 'POST', url: '/api/join', payload: '{not json', headers: { 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('invalid');
  });

  it('repairs a stored token on rejoin', async () => {
    const device = randomUUID();
    const a = await join(t, 'Ann', red, device);
    t.ctx.db.prepare('UPDATE devices SET token_hash = ? WHERE id = ?').run('0'.repeat(64), device);
    expect((await t.app.inject({ url: '/api/me', headers: a.auth })).statusCode).toBe(401);
    const again = await join(t, 'Ann', red, device);
    expect(again.token).toBe(a.token);
    expect((await t.app.inject({ url: '/api/me', headers: a.auth })).statusCode).toBe(200);
  });

  it('keeps a device in its group until a move to another group is valid', async () => {
    const other = t.ctx.store.createGroup('Other family', 'other code');
    const device = randomUUID();
    const a = await join(t, 'Ann', red, device);
    const post = (payload: object) => t.app.inject({ method: 'POST', url: '/api/join', payload: { code: 'other code', platform: 'android', device_id: device, ...payload } });
    // Invalid move (no color): nothing changes.
    expect((await post({ name: 'Ann' })).statusCode).toBe(422);
    let me = (await t.app.inject({ url: '/api/me', headers: a.auth })).json();
    expect(me.group.id).toBe(t.group.id);
    // Valid move: the same device now belongs to the other group.
    const res = await post({ name: 'Ann', color: green });
    expect(res.statusCode).toBe(200);
    me = (await t.app.inject({ url: '/api/me', headers: { authorization: `Bearer ${res.json().token}` } })).json();
    expect(me.group.id).toBe(other.id);
  });

  it('adds a second device to an existing rider', async () => {
    const a = await join(t, 'Ann', red);
    const res = await t.app.inject({ method: 'POST', url: '/api/join', payload: { code: CODE, platform: 'web', device_id: randomUUID(), rider_id: a.rider.id } });
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect(b.rider.id).toBe(a.rider.id);
    expect(b.token).not.toBe(a.token);
    const me = await t.app.inject({ url: '/api/me', headers: { authorization: `Bearer ${b.token}` } });
    expect(me.json().platform).toBe('web');
  });
});

describe('me and group', () => {
  it('needs a token', async () => {
    const res = await t.app.inject('/api/me');
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('unauthorized');
    expect((await t.app.inject({ url: '/api/me', headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
  });

  it('gets and patches me', async () => {
    const a = await join(t, 'Ann', red);
    await join(t, 'Bob', green);
    const me = await t.app.inject({ url: '/api/me', headers: a.auth });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ rider: { id: a.rider.id, name: 'Ann', color: red, media_public: true, avatar_url: null }, device_id: a.device_id, platform: 'android', group: { id: t.group.id } });
    let res = await t.app.inject({ method: 'PATCH', url: '/api/me', headers: a.auth, payload: { name: 'Annie', color: yellow, media_public: false } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: 'Annie', color: yellow, media_public: false });
    res = await t.app.inject({ method: 'PATCH', url: '/api/me', headers: a.auth, payload: { name: 'BOB' } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('name_taken');
    res = await t.app.inject({ method: 'PATCH', url: '/api/me', headers: a.auth, payload: { color: green } });
    expect(res.json().error).toBe('color_taken');
    res = await t.app.inject({ method: 'PATCH', url: '/api/me', headers: a.auth, payload: {} });
    expect(res.statusCode).toBe(422);
    // Keeping your own name is not a conflict.
    res = await t.app.inject({ method: 'PATCH', url: '/api/me', headers: a.auth, payload: { name: 'Annie' } });
    expect(res.statusCode).toBe(200);
  });

  it('serves the default group and a group by id', async () => {
    await join(t, 'Ann', red);
    const def = await t.app.inject('/api/group');
    expect(def.json()).toMatchObject({ id: t.group.id, name: 'Test family', riders: [{ name: 'Ann' }] });
    expect((await t.app.inject(`/api/group?group=${t.group.id}`)).statusCode).toBe(200);
    expect((await t.app.inject(`/api/group?group=${randomUUID()}`)).statusCode).toBe(404);
  });
});

describe('tracker config', () => {
  it('lists every mapped resort with its boundary, and the default tunables', async () => {
    const a = await join(t, 'Ann', red);
    const res = await t.app.inject({ url: '/api/tracker/config', headers: a.auth });
    expect(res.statusCode).toBe(200);
    const c = res.json();
    expect(c.rider_id).toBe(a.rider.id);
    expect(Math.abs(c.server_time - Date.now())).toBeLessThan(5000);
    expect(c.resorts).toHaveLength(1);
    expect(c.resorts[0].resort).toMatchObject({ id: t.resort.id, name: 'Example Peak', timezone: 'America/Denver', lifts_close: '16:00', buffer_m: 200 });
    expect(c.resorts[0].boundary.type).toBe('Polygon');
    expect(c.boundary).toBeUndefined();
    // Ann has not ridden today: no trip yet.
    expect(c.trip).toBeUndefined();
    expect(c.tunables).toEqual({
      fix_interval_ms: 1000, pause_after_still_s: 120, outside_stop_s: 300, outside_min_accuracy_m: 50,
      day_over_after_min: 90, live_interval_s: 45, stale_after_s: 180, battery_low_pct: 20,
      battery_low_fix_interval_ms: 30000, off_area_fix_interval_ms: 30000, away_ping_interval_ms: 10000, away_max_accuracy_m: 2000, away_still_m: 400, away_still_min: 15, away_end_after_close_min: 60, away_road_interval_ms: 60000, away_road_speed_mps: 20, away_near_km: 3, away_near_zone_km: 5000, away_far_check_s: 420, lodging_radius_m: 250, heading_window_min: 30, away_hide_after_s: 1800, around_interval_s: 45, around_still_m: 100, around_settle_min: 5, around_heartbeat_s: 900, around_dot_m: 3000, around_place_m: 12000, travel_zone_km: 5000, travel_days: 2, battery_stop_pct: 10, jump_min_airtime_ms: 250, jump_min_speed_mps: 0.5, hop_min_airtime_ms: 150, jump_freefall_g: 0.35, jump_contact_g: 0.6, jump_max_airtime_ms: 4000,
      moment_gap_s: 120, moment_live_s: 600, moment_air_min_ms: 1000, moment_after_runs: 2, moment_speed_gain_mps: 1, moment_made_it_down_m: 300,
      moment_made_it_down_max_mps: 8, moment_together_m: 75, moment_together_lag_s: 60, moment_wait_min_s: 60, moment_meet_m: 75, moment_apart_m: 500,
      moment_apart_min: 20, moment_vertical_step_m: 1524, moment_runs_step: 10, moment_days_step: 10,
      moment_wreck_hit_mps2: 49, moment_wreck_from_mps: 3, moment_wreck_stop_mps: 1.5,
      batch_max_points: 3600, max_chunk_bytes: 8388608, trip_gap_days: 3, status_fresh_s: 5400,
      paused_stale_after_s: 900, move_radius_m: 30, move_speed_mps: 1.5, good_fix_accuracy_m: 20,
      record_max_accuracy_m: 100, paused_check_min_s: 30, paused_check_max_s: 300, gps_window_s: 30,
      start_fix_timeout_s: 20, watchdog_s: 600, waiting_check_s: 300, drive_by_climb_m: 100, drive_by_dwell_s: 900, auto_start_margin_m: 3000,
      auto_start_from_min: 420, auto_start_move_m: 150, height_recent_s: 420,
      auto_start_from_min: 420, auto_start_move_m: 150,
      motion_accel_hz: 50, motion_gyro_hz: 50, motion_baro_hz: 10, motion_chunk_s: 300, motion_upload: 1, motion_phone_max_mb: 300,
      move_drift_window_s: 60, move_drift_sigmas: 2, pressure_move_hpa: 0.4, quick_resume_s: 600, quick_resume_motion_n: 3,
      quick_resume_motion_s: 120, wait_after_close_min: 0,
    });
  });

  it('gives the trip the rider is on today, and per-group tunables', async () => {
    const a = await join(t, 'Ann', red);
    t.ctx.store.setTunables(t.group.id, { live_interval_s: 30 });
    await rode(t, a);
    const c = (await t.app.inject({ url: '/api/tracker/config', headers: a.auth })).json();
    expect(c.tunables.live_interval_s).toBe(30);
    expect(c.trip).toMatchObject({ id: t.trip.id, status: 'current', days: [t.today] });
  });
});

describe('live pings', () => {
  it('stores the fix as a phone point and updates last seen', async () => {
    const a = await join(t, 'Ann', red);
    const fix = { t: Date.now() - 1000, lat: IN.lat, lon: IN.lon, alt: 3100, spd: 5, acc: 4 };
    const res = await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 80, state: 'riding', fix } });
    expect(res.statusCode).toBe(204);
    // Retried ping: the point is stored once.
    await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 79, state: 'riding', fix } });
    const n = t.ctx.db.prepare('SELECT COUNT(*) AS n FROM points WHERE rider_id = ? AND src = 0').get(a.rider.id) as { n: number };
    expect(n.n).toBe(1);
    // Both pings are logged as they arrived, with the battery.
    const log = t.ctx.db.prepare('SELECT fix_t, state, batt FROM live_log WHERE rider_id = ? ORDER BY received_at').all(a.rider.id);
    expect(log.map((r) => (r as { batt: number }).batt).sort()).toEqual([79, 80]);
    expect(log[0]).toMatchObject({ fix_t: fix.t, state: 'riding' });
    const day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    expect(day.last_seen).toHaveLength(1);
    expect(day.last_seen[0]).toMatchObject({ rider_id: a.rider.id, state: 'riding', batt: 79, stale: false, fix: { lat: IN.lat, lon: IN.lon } });
  });

  it('keeps the latest barometer reading, from the ping or its fix, only while it is recent (0.9.15)', async () => {
    const a = await join(t, 'Ann', red);
    const now = Date.now();
    const lastSeen = async () => (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json().last_seen[0];
    const live = (payload: object) => t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { batt: 80, ...payload } });
    // A fix's own reading counts, with the fix's time.
    expect((await live({ t: now - 60_000, state: 'riding', fix: { t: now - 61_000, lat: IN.lat, lon: IN.lon, p: 712.4 } })).statusCode).toBe(204);
    expect((await lastSeen()).pressure).toEqual({ t: now - 61_000, p: 712.4 });
    // Indoors: a paused ping with no fix but a newer reading of its own.
    await live({ t: now - 20_000, state: 'paused', pressure: { t: now - 25_000, p: 711.6 } });
    expect((await lastSeen()).pressure).toEqual({ t: now - 25_000, p: 711.6 });
    // A ping with an older reading (an old fix sent again) does not move it back.
    await live({ t: now - 10_000, state: 'paused', fix: { t: now - 61_000, lat: IN.lat, lon: IN.lon, p: 712.4 } });
    expect((await lastSeen()).pressure).toEqual({ t: now - 25_000, p: 711.6 });
    // Nonsense readings are ignored; the kept one stays across pings without one.
    await live({ t: now - 5_000, state: 'paused', pressure: { t: now - 6_000, p: 5000 } });
    expect((await lastSeen()).pressure).toEqual({ t: now - 25_000, p: 711.6 });
    expect((await live({ t: now, state: 'paused', pressure: { t: now, p: -1 } })).statusCode).toBe(422);
    // Older than height_recent_s: left out.
    t.ctx.db.prepare('UPDATE groups SET tunables = ? WHERE id = ?').run(JSON.stringify({ height_recent_s: 20 }), t.group.id);
    expect((await lastSeen()).pressure).toBeUndefined();
    t.ctx.db.prepare("UPDATE groups SET tunables = '{}' WHERE id = ?").run(t.group.id);
    expect((await lastSeen()).pressure).toEqual({ t: now - 25_000, p: 711.6 });
    // Stopped: gone, and a new recording does not bring the old one back.
    await live({ t: now, state: 'stopped', reason: 'user' });
    expect((await lastSeen()).pressure).toBeUndefined();
    await live({ t: now, state: 'paused' });
    expect((await lastSeen()).pressure).toBeUndefined();
  });

  it('rejects a riding ping without a fix and keeps stop reasons', async () => {
    const a = await join(t, 'Ann', red);
    let res = await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 80, state: 'riding' } });
    expect(res.statusCode).toBe(422);
    expect(res.json().details.fix).toBeDefined();
    res = await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 9, state: 'stopped', reason: 'low_battery', low_power: true } });
    expect(res.statusCode).toBe(204);
    const day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    expect(day.last_seen[0]).toMatchObject({ state: 'stopped', reason: 'low_battery', low_power: true, batt: 9 });
    expect(day.last_seen[0].fix).toBeUndefined();
    expect((await t.app.inject({ method: 'POST', url: '/api/live', payload: { t: 1, batt: 1, state: 'paused' } })).statusCode).toBe(401);
  });

  it('drops a fix outside every resort but still updates last seen', async () => {
    const a = await join(t, 'Ann', red);
    await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 50, state: 'riding', fix: { t: Date.now() - 1000, ...OUT } } });
    expect((t.ctx.db.prepare('SELECT COUNT(*) AS n FROM points').get() as { n: number }).n).toBe(0);
    expect(t.ctx.ingest.getLastSeen(a.rider.id)).toMatchObject({ batt: 50, fix: null });
  });

  it('files the ride day from a riding ping with the session resort, before any point', async () => {
    const a = await join(t, 'Ann', red);
    t.ctx.db.prepare('DELETE FROM trip_days').run();
    t.ctx.db.prepare('DELETE FROM trips').run();
    await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 50, state: 'paused', resort_id: t.resort.id } });
    expect((await t.app.inject('/api/trips')).json().trips).toEqual([]);
    await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 50, state: 'riding', resort_id: t.resort.id, fix: { t: Date.now() - 500, ...OUT } } });
    const trips = (await t.app.inject('/api/trips')).json().trips;
    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({ resort: { id: t.resort.id }, start_date: t.today, end_date: t.today, days: [t.today], status: 'current' });
  });

  it('says since when a rider is in their state, across restarts', async () => {
    const a = await join(t, 'Ann', red);
    const live = (state: string, at: number) => t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: at, batt: 80, state, ...(state === 'riding' ? { fix: { t: at - 100, lat: IN.lat, lon: IN.lon } } : {}) } });
    const lastSeen = async () => (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json().last_seen[0];
    const t1 = Date.now() - 50_000;
    await live('riding', t1);
    await live('riding', t1 + 20_000);
    expect((await lastSeen()).state_since).toBe(t1);
    await live('paused', t1 + 30_000);
    expect((await lastSeen()).state_since).toBe(t1 + 30_000);
    // A phone clock ahead of the server never puts it in the future.
    await live('stopped', Date.now() + 3_600_000);
    const s = (await lastSeen()).state_since;
    expect(s).toBeLessThanOrEqual(Date.now());

    const { buildApp } = await import('../src/app.js');
    await t.app.close();
    const again = await buildApp(t.cfg);
    t.app = again.app;
    t.ctx = again.ctx;
    await t.app.ready();
    expect((await lastSeen()).state_since).toBe(s);
  });

  it('marks riders stale after stale_after_s', async () => {
    const a = await join(t, 'Ann', red);
    await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 50, state: 'riding', fix: { t: Date.now() - 100, lat: IN.lat, lon: IN.lon } } });
    t.ctx.ingest.checkStale(Date.now() + 170_000);
    expect(t.ctx.ingest.getLastSeen(a.rider.id)?.stale).toBe(0);
    t.ctx.ingest.checkStale(Date.now() + 181_000);
    expect(t.ctx.ingest.getLastSeen(a.rider.id)?.stale).toBe(1);
    await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 50, state: 'stopped', reason: 'user' } });
    expect(t.ctx.ingest.getLastSeen(a.rider.id)?.stale).toBe(0);
    t.ctx.ingest.checkStale(Date.now() + 181_000);
    expect(t.ctx.ingest.getLastSeen(a.rider.id)?.stale).toBe(1);
  });

  it('gives paused riders paused_stale_after_s before they go stale', async () => {
    const a = await join(t, 'Ann', red);
    const paused = () => t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 50, state: 'paused' } });
    await paused();
    t.ctx.ingest.checkStale(Date.now() + 181_000);
    expect(t.ctx.ingest.getLastSeen(a.rider.id)?.stale).toBe(0);
    let day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    expect(day.last_seen[0].stale).toBe(false);
    t.ctx.ingest.checkStale(Date.now() + 901_000);
    expect(t.ctx.ingest.getLastSeen(a.rider.id)?.stale).toBe(1);
    // Overridable per group.
    t.ctx.store.setTunables(t.group.id, { paused_stale_after_s: 60 });
    await paused();
    t.ctx.ingest.checkStale(Date.now() + 61_000);
    expect(t.ctx.ingest.getLastSeen(a.rider.id)?.stale).toBe(1);
    const cfg = (await t.app.inject({ url: '/api/tracker/config', headers: a.auth })).json();
    expect(cfg.tunables.paused_stale_after_s).toBe(60);
  });

  it('carries a tracker fault on last seen until a ping without one', async () => {
    const a = await join(t, 'Ann', red);
    const frames: Array<{ type: string; ping?: { fault?: string } }> = [];
    const res0 = { writableEnded: false, write: (s: string) => { const d = s.split('\n').find((l) => l.startsWith('data: ')); if (d) frames.push(JSON.parse(d.slice(6))); return true; }, end: () => {} };
    t.ctx.hub.add({ res: res0 as never, groupId: t.group.id, riderId: null });
    const send = (extra: object) => t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 50, state: 'paused', ...extra } });
    expect((await send({ fault: 'location_off' })).statusCode).toBe(204);
    let ls = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json().last_seen[0];
    expect(ls.fault).toBe('location_off');
    expect(frames.at(-1)?.ping?.fault).toBe('location_off');
    expect((await send({ fault: 'gps_sad' })).statusCode).toBe(422);
    await send({});
    ls = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json().last_seen[0];
    expect(ls.fault).toBeUndefined();
    expect(frames.at(-1)?.ping?.fault).toBeUndefined();

    // State events carry it too.
    const id = randomUUID();
    const r = await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [
      { id, t: Date.now() - 1000, type: 'state', state: 'paused', fault: 'background_restricted', resort_id: t.resort.id },
      { id: randomUUID(), t: Date.now() - 1000, type: 'state', state: 'paused', fault: 'nope' },
    ] } });
    expect(r.json()).toEqual({ accepted: 1, duplicates: 0, dropped: 0, rejected: 1 });
    expect(frames.find((f) => f.type === 'event')).toMatchObject({ event: { id, fault: 'background_restricted' } });
    const ev = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json().events[0];
    expect(ev).toMatchObject({ id, state: 'paused', fault: 'background_restricted' });
  });
});

describe('points batch', () => {
  it('stores good lines, counts bad ones, and is idempotent on the batch id', async () => {
    const a = await join(t, 'Ann', red);
    const pts = track(10);
    const lines: Array<object | string> = [...pts, 'not json', { t: 5, lat: 99, lon: 0 }, { lat: 1, lon: 2 }, { t: pts[0].t + 500, lat: IN.lat, lon: IN.lon, spd: -1 }];
    const id = randomUUID();
    let res = await batch(a.auth, ndjson(lines), id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ accepted: 10, duplicates: 0, dropped: 0, rejected: 4 });
    expect(t.ctx.db.prepare('SELECT first_t, last_t FROM batches WHERE id = ?').get(id)).toEqual({ first_t: pts[0].t, last_t: pts[9].t });
    res = await batch(a.auth, ndjson(lines), id);
    expect(res.json()).toEqual({ accepted: 0, duplicates: 14, dropped: 0, rejected: 0 });
    // A new batch overlapping the first stores only the new fixes.
    const more = [...pts.slice(5), ...track(3, pts[9].t + 4000)];
    res = await batch(a.auth, ndjson(more));
    expect(res.json()).toEqual({ accepted: 3, duplicates: 5, dropped: 0, rejected: 0 });
  });

  it('drops points outside every resort and keeps a live fix and batch point as one', async () => {
    const a = await join(t, 'Ann', red);
    const fix = { t: Date.now() - 5000, lat: IN.lat, lon: IN.lon };
    await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 70, state: 'riding', fix } });
    // An old day at the resort files a trip of its own; a fix outside every resort is dropped.
    const res = await batch(a.auth, ndjson([fix, { t: Date.now() - 20 * 86_400_000, lat: IN.lat, lon: IN.lon }, { t: Date.now() - 4000, ...OUT }]));
    expect(res.json()).toEqual({ accepted: 1, duplicates: 1, dropped: 1, rejected: 0 });
    expect((await t.app.inject('/api/trips')).json().trips).toHaveLength(2);
  });

  it('drops phone fixes outside boundary plus buffer, in batches and live pings', async () => {
    const a = await join(t, 'Ann', red);
    const outside = { t: Date.now() - 4000, ...OUT };
    // Just past the edge but inside the 200 m buffer: kept.
    const nearEdge = { t: Date.now() - 3000, lat: 45.0, lon: -29.98 + 0.001 };
    const res = await batch(a.auth, ndjson([outside, nearEdge]));
    expect(res.json()).toEqual({ accepted: 1, duplicates: 0, dropped: 1, rejected: 0 });
    const inside = { t: Date.now() - 2000, lat: IN.lat, lon: IN.lon };
    await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 70, state: 'riding', fix: inside } });
    await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 70, state: 'riding', fix: { t: Date.now() - 1000, ...OUT } } });
    const day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    expect(day.tracks[0].t).toEqual([nearEdge.t, inside.t]);
    expect(day.tracks[0].lat).not.toContain(OUT.lat);
    expect(day.last_seen[0].fix).toMatchObject({ t: inside.t, lat: IN.lat });
  });

  it('refuses unreadable bodies and missing ids', async () => {
    const a = await join(t, 'Ann', red);
    let res = await batch(a.auth, Buffer.from('{"t":1}\n'));
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('invalid');
    res = await batch(a.auth, Buffer.from([0x1f, 0x8b, 0, 1, 2, 3]));
    expect(res.statusCode).toBe(422);
    res = await batch(a.auth, ndjson(track(2)), 'not-a-uuid');
    expect(res.statusCode).toBe(422);
    res = await batch({}, ndjson(track(2)));
    expect(res.statusCode).toBe(401);
    // Plain NDJSON without Content-Encoding is accepted.
    res = await batch(a.auth, Buffer.from(track(2).map((p) => JSON.stringify(p)).join('\n')), randomUUID(), {});
    expect(res.json()).toEqual({ accepted: 2, duplicates: 0, dropped: 0, rejected: 0 });
  });

  it('refuses a batch that unzips past the limit', async () => {
    const a = await join(t, 'Ann', red);
    const huge = gzipSync(Buffer.alloc(17 * 1024 * 1024, 0x20));
    const res = await batch(a.auth, huge);
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toBe('too_large');
  });

  it('refuses big bodies, and checks the token before reading any body', async () => {
    const a = await join(t, 'Ann', red);
    const big = randomBytes(5 * 1024 * 1024);
    let res = await batch(a.auth, big);
    expect(res.statusCode).toBe(413);
    res = await batch({}, big);
    expect(res.statusCode).toBe(401);
    res = await t.app.inject({ method: 'POST', url: '/api/owntracks', headers: { ...a.auth, 'content-type': 'application/json' }, payload: Buffer.alloc(2 * 1024 * 1024, 0x20) });
    expect(res.statusCode).toBe(413);
    res = await t.app.inject({ method: 'POST', url: '/api/owntracks', headers: { 'content-type': 'application/json' }, payload: Buffer.alloc(2 * 1024 * 1024, 0x20) });
    expect(res.statusCode).toBe(401);
  });
});

describe('record quality gate', () => {
  it('rejects fixes rougher than record_max_accuracy_m from every source', async () => {
    const a = await join(t, 'Ann', red);
    const now = Date.now();
    const ok = { t: now - 5000, lat: IN.lat, lon: IN.lon, acc: 100 };
    const rough = { t: now - 4000, lat: IN.lat, lon: IN.lon, acc: 150 };
    let res = await batch(a.auth, ndjson([ok, rough]));
    expect(res.json()).toEqual({ accepted: 1, duplicates: 0, dropped: 0, rejected: 1 });
    // A rough live fix is neither stored nor shown.
    await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: now, batt: 50, state: 'riding', fix: { t: now - 3000, lat: IN.lat, lon: IN.lon, acc: 500 } } });
    expect(t.ctx.ingest.getLastSeen(a.rider.id)?.fix ?? null).toBeNull();
    // OwnTracks too.
    await t.app.inject({ method: 'POST', url: '/api/owntracks', headers: { ...a.auth, 'content-type': 'application/json' }, payload: { _type: 'location', lat: IN.lat, lon: IN.lon, tst: Math.floor((now - 2000) / 1000), acc: 300 } });
    expect((t.ctx.db.prepare('SELECT COUNT(*) AS n FROM points').get() as { n: number }).n).toBe(1);
    // Overridable per group.
    t.ctx.store.setTunables(t.group.id, { record_max_accuracy_m: 200 });
    res = await batch(a.auth, ndjson([rough]));
    expect(res.json()).toEqual({ accepted: 1, duplicates: 0, dropped: 0, rejected: 0 });
  });
});

describe('events', () => {
  it('counts accepted, duplicates, dropped and rejected', async () => {
    const a = await join(t, 'Ann', red);
    const now = Date.now() - 1000;
    const jump = { id: randomUUID(), t: now, type: 'jump', airtime_ms: 600, resort_id: t.resort.id };
    const stop = { id: randomUUID(), t: now + 1, type: 'state', state: 'stopped', reason: 'user', resort_id: t.resort.id };
    const events = [jump, stop, { id: randomUUID(), t: now, type: 'jump' }, { id: randomUUID(), t: now, type: 'state' }, { id: 'x', t: now, type: 'jump', airtime_ms: 1 },
      { id: randomUUID(), t: now - 30 * 86_400_000, type: 'jump', airtime_ms: 300 }];
    let res = await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events } });
    expect(res.statusCode).toBe(200);
    // The month-old jump has no resort and no ride day: it waits (accepted) and is never filed.
    expect(res.json()).toEqual({ accepted: 3, duplicates: 0, dropped: 0, rejected: 3 });
    res = await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [jump, stop] } });
    expect(res.json()).toEqual({ accepted: 0, duplicates: 2, dropped: 0, rejected: 0 });
    res = await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [] } });
    expect(res.statusCode).toBe(422);
    const day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    expect(day.events).toEqual([
      { id: jump.id, rider_id: a.rider.id, t: now, type: 'jump', airtime_ms: 600 },
      { id: stop.id, rider_id: a.rider.id, t: now + 1, type: 'state', state: 'stopped', reason: 'user' },
    ]);
  });
});

describe('trips and days', () => {
  it('lists trips newest first', async () => {
    const old = t.ctx.store.createTrip(t.group.id, t.resort.id, '2025-01-10', '2025-01-12');
    const res = (await t.app.inject('/api/trips')).json();
    expect(res.trips.map((x: { id: string }) => x.id)).toEqual([t.trip.id, old.id]);
    expect(res.trips[1].status).toBe('past');
    expect((await t.app.inject(`/api/trips?group=${randomUUID()}`)).json()).toEqual({ trips: [] });
  });

  it('serves a day with columnar tracks, stats after processing, and tops up by cursor', async () => {
    const a = await join(t, 'Ann', red);
    const b = await join(t, 'Bob', green);
    const pts = track(50);
    await batch(a.auth, ndjson(pts));
    await batch(b.auth, ndjson(track(3)));
    const url = `/api/trips/${t.trip.id}/days/${t.today}`;
    let res = await t.app.inject({ url, headers: { 'accept-encoding': 'gzip' } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    let day = (await t.app.inject(url)).json();
    expect(day.trip.id).toBe(t.trip.id);
    expect(day.date).toBe(t.today);
    expect(day.riders).toHaveLength(2);
    const ann = day.tracks.find((x: { rider_id: string }) => x.rider_id === a.rider.id);
    expect(ann.t).toEqual(pts.map((p) => p.t));
    expect(ann.lat).toEqual(pts.map((p) => p.lat));
    expect(ann.alt).toEqual(pts.map((p) => p.alt));
    expect(ann.src).toEqual(pts.map(() => 0));
    expect(day.processed_until).toBe(0);
    expect(day.stats).toEqual([]);
    expect(day.media).toEqual([]);
    expect(day.messages).toEqual([]);
    expect(day.media_zip_url).toBeNull();
    expect(day.removed_media).toBeUndefined();

    t.ctx.processor.flush();
    day = (await t.app.inject(url)).json();
    expect(day.stats).toHaveLength(2);
    // Real processing: shape only (its own suite checks the numbers).
    expect(day.stats[0]).toMatchObject({ named_runs: [], biggest_air_ms: null });
    expect(typeof day.stats[0].vertical_m).toBe('number');
    expect(typeof day.stats[0].run_count).toBe('number');
    expect(day.processed_until).toBe(Math.min(pts[49].t, track(3)[2].t));
    const cursor = day.cursor;

    // Nothing new: empty top-up.
    let top = (await t.app.inject(`${url}?since=${cursor}`)).json();
    expect(top.tracks).toEqual([]);
    expect(top.stats).toEqual([]);
    expect(top.removed_media).toEqual([]);

    // New points for Ann only.
    const late = track(2, pts[0].t - 10_000);
    await batch(a.auth, ndjson(late));
    top = (await t.app.inject(`${url}?since=${cursor}`)).json();
    expect(top.tracks).toHaveLength(1);
    expect(top.tracks[0].t).toEqual(late.map((p) => p.t));
    expect(top.stats.map((s: { rider_id: string }) => s.rider_id)).toEqual([a.rider.id]);

    const only = (await t.app.inject(`${url}?rider=${b.rider.id}`)).json();
    expect(only.tracks.map((x: { rider_id: string }) => x.rider_id)).toEqual([b.rider.id]);
  });

  it('404s for unknown trips and dates outside the trip', async () => {
    expect((await t.app.inject(`/api/trips/${randomUUID()}/days/${t.today}`)).statusCode).toBe(404);
    expect((await t.app.inject(`/api/trips/${t.trip.id}/days/${addDays(t.today, 5)}`)).statusCode).toBe(404);
    expect((await t.app.inject(`/api/trips/${t.trip.id}/days/2026-13-01`)).statusCode).toBe(404);
  });

  it('assigns points to the trip day in the resort timezone', async () => {
    const a = await join(t, 'Ann', red);
    const yesterday = addDays(t.today, -1);
    // 23:30 local yesterday.
    const { zonedTime } = await import('../src/time.js');
    const late = zonedTime(yesterday, 'America/Denver', 23, 30);
    await batch(a.auth, ndjson([{ t: late, lat: IN.lat, lon: IN.lon }]));
    const row = t.ctx.db.prepare('SELECT day, trip_id FROM points WHERE t = ?').get(late) as { day: string; trip_id: string };
    expect(row).toEqual({ day: yesterday, trip_id: t.trip.id });
  });
});

describe('resort package', () => {
  it('serves the manifest and the files it lists', async () => {
    const res = await t.app.inject(`/api/resorts/${t.resort.id}/package`);
    expect(res.statusCode).toBe(200);
    const pkg = res.json();
    expect(pkg.resort).toMatchObject({ id: t.resort.id, name: 'Example Peak' });
    expect(pkg.version).toBe(t.resort.package_version);
    expect(pkg.bbox).toEqual([-30.02, 44.99, -29.98, 45.02]);
    expect(pkg.center[0]).toBeCloseTo(-30.0);
    expect(Object.keys(pkg.files).sort()).toEqual(['access', 'boundary', 'lifts', 'runs']);
    // The server makes access.json itself; with no lifts on this map it lists no runs.
    const access = await t.app.inject(pkg.files.access.url);
    expect(access.json()).toEqual({ package_version: t.resort.package_version, runs: {} });
    expect(pkg.files.boundary.sha256).toMatch(/^[0-9a-f]{64}$/);
    const file = await t.app.inject(pkg.files.boundary.url);
    expect(file.statusCode).toBe(200);
    expect(Number(file.headers['content-length'] ?? file.rawPayload.length)).toBe(pkg.files.boundary.bytes);
    expect(JSON.parse(file.body).features[0].geometry.type).toBe('Polygon');
    const range = await t.app.inject({ url: pkg.files.runs.url, headers: { range: 'bytes=0-4' } });
    expect(range.statusCode).toBe(206);
    expect((await t.app.inject(`/api/resorts/${randomUUID()}/package`)).statusCode).toBe(404);
    expect((await t.app.inject(`/packages/${t.resort.id}/nope.pmtiles`)).statusCode).toBe(404);
  });

  it('imports a pipeline package and passes tile metadata through', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join: pjoin } = await import('node:path');
    const { importPackage } = await import('../src/packages.js');
    const dir = mkdtempSync(pjoin(tmpdir(), 'corduroy-pipe-'));
    try {
      const resortId = randomUUID();
      writeFileSync(pjoin(dir, 'boundary.geojson'), JSON.stringify(BOUNDARY));
      writeFileSync(pjoin(dir, 'runs.geojson'), JSON.stringify({ type: 'FeatureCollection', features: [] }));
      writeFileSync(pjoin(dir, 'lifts.geojson'), JSON.stringify({ type: 'FeatureCollection', features: [] }));
      writeFileSync(pjoin(dir, 'terrain.pmtiles'), 'terrain');
      writeFileSync(pjoin(dir, 'imagery.pmtiles'), 'imagery');
      writeFileSync(pjoin(dir, 'manifest.json'), JSON.stringify({
        resort: { id: resortId, name: 'Pipeline Peak', timezone: 'America/Denver', lifts_close: '16:00', buffer_m: 150, package_version: '20261202-abc' },
        version: '20261202-abc', built_at: 1796000000000, bbox: [-30.02, 44.99, -29.98, 45.02], center: [-30, 45.005],
        files: {
          boundary: { url: 'boundary.geojson', bytes: 1, sha256: '0'.repeat(64) },
          runs: { url: 'runs.geojson', bytes: 1, sha256: '0'.repeat(64) },
          lifts: { url: 'lifts.geojson', bytes: 1, sha256: '0'.repeat(64) },
          terrain: { url: 'terrain.pmtiles', bytes: 7, sha256: '0'.repeat(64), tile_size: 512, minzoom: 8, maxzoom: 14, encoding: 'mapbox' },
          imagery: { url: 'imagery.pmtiles', bytes: 7, sha256: '0'.repeat(64), tile_size: 512, minzoom: 10, maxzoom: 17 },
        },
        attribution: ['© OpenStreetMap contributors'],
      }));
      const r = importPackage(t.ctx.store, t.cfg.packagesDir, dir);
      expect(r.id).toBe(resortId);
      // A rebuild with the same manifest id updates the same resort.
      expect(importPackage(t.ctx.store, t.cfg.packagesDir, dir).id).toBe(resortId);
      const pkg = (await t.app.inject(`/api/resorts/${resortId}/package`)).json();
      expect(pkg.resort).toMatchObject({ id: resortId, name: 'Pipeline Peak', buffer_m: 150, package_version: '20261202-abc' });
      expect(pkg.built_at).toBe(1796000000000);
      expect(pkg.files.terrain).toMatchObject({ url: `/packages/${resortId}/terrain.pmtiles?v=20261202-abc`, bytes: 7, tile_size: 512, minzoom: 8, maxzoom: 14, encoding: 'mapbox' });
      expect(pkg.files.terrain.sha256).not.toBe('0'.repeat(64));
      expect(pkg.files.imagery).toMatchObject({ tile_size: 512, minzoom: 10, maxzoom: 17 });
      expect(pkg.files.imagery.encoding).toBeUndefined();
      expect(pkg.files.boundary.tile_size).toBeUndefined();
      expect(pkg.attribution).toEqual(['© OpenStreetMap contributors']);
      expect((await t.app.inject(pkg.files.terrain.url)).body).toBe('terrain');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('404s for the APK until one is placed', async () => {
    expect((await t.app.inject('/corduroy.apk')).statusCode).toBe(404);
  });
});

describe('owntracks', () => {
  const basic = (token: string) => ({ authorization: 'Basic ' + Buffer.from(`ann:${token}`).toString('base64') });
  const post = (headers: object, payload: unknown) => t.app.inject({
    method: 'POST', url: '/api/owntracks', headers: { 'content-type': 'application/json', ...headers },
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });

  it('needs auth and never errors otherwise', async () => {
    const a = await join(t, 'Ann', red);
    expect((await post({}, { _type: 'location' })).statusCode).toBe(401);
    for (const body of ['', '{broken', '[]', JSON.stringify({ _type: 'transition' }), JSON.stringify({ _type: 'encrypted', data: 'x' }), JSON.stringify({ _type: 'location', lat: 'x' })]) {
      const res = await post(basic(a.token), body);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([]);
    }
    expect((await post(a.auth, { _type: 'lwt' })).statusCode).toBe(200);
  });

  it('stores locations inside the boundary as owntracks points and derives state', async () => {
    const a = await join(t, 'Ann', red);
    const tst = Math.floor(Date.now() / 1000) - 600;
    await post(basic(a.token), { _type: 'location', lat: IN.lat, lon: IN.lon, tst, vel: 18, batt: 64, tid: 'an' });
    await post(basic(a.token), { _type: 'location', lat: IN.lat, lon: IN.lon, tst }); // repeat: stored once
    let ls = t.ctx.ingest.getLastSeen(a.rider.id)!;
    expect(ls).toMatchObject({ state: 'riding', batt: null, src: 2, state_since: tst * 1000 });
    // Still for longer than pause_after_still_s: paused.
    await post(basic(a.token), { _type: 'location', lat: IN.lat + 0.00001, lon: IN.lon, tst: tst + 200, batt: 60 });
    ls = t.ctx.ingest.getLastSeen(a.rider.id)!;
    expect(ls).toMatchObject({ state: 'paused', batt: 60, state_since: tst * 1000 + 120_000 });
    const rows = t.ctx.db.prepare('SELECT t, spd FROM points WHERE rider_id = ? AND src = 2 ORDER BY t').all(a.rider.id) as Array<{ t: number; spd: number }>;
    expect(rows).toEqual([{ t: tst * 1000, spd: 5 }, { t: (tst + 200) * 1000, spd: 0 }]);
    // Outside the boundary: no point, shown stopped at the last inside position.
    await post(basic(a.token), { _type: 'location', ...OUT, tst: tst + 300 });
    ls = t.ctx.ingest.getLastSeen(a.rider.id)!;
    expect(ls).toMatchObject({ state: 'stopped', reason: 'boundary' });
    expect(JSON.parse(ls.fix!).t).toBe((tst + 200) * 1000);
    expect((t.ctx.db.prepare('SELECT COUNT(*) AS n FROM points WHERE src = 2').get() as { n: number }).n).toBe(2);
    const day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    expect(day.tracks[0].src).toEqual([2, 2]);
  });
});
