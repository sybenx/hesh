import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pjoin } from 'node:path';
import { gzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp, type Ctx } from '../src/app.js';
import type { Note, Transport } from '../src/push.js';
import { loadConfig, type Config } from '../src/config.js';
import { createResort } from '../src/packages.js';
import { addDays, localDate } from '../src/time.js';
import type { GroupRow, ResortRow, TripRow } from '../src/store.js';

export const TZ = 'America/Denver';
export const CODE = 'Powder Day';
export const BOUNDARY = JSON.parse(readFileSync(pjoin(import.meta.dirname, '..', 'examples', 'test-boundary.geojson'), 'utf8'));
/** Inside the example boundary. */
export const IN = { lat: 45.0, lon: -30.0 };
/** Far outside it. */
export const OUT = { lat: 45.5, lon: -30.5 };
/** About 0.9 km past the boundary plus buffer: around town, a dot (0.9.24). */
export const NEAR = { lat: 45.03, lon: -30.0 };
/** About 5.3 km past it: around town, a place, no dot (0.9.24). */
export const TOWN = { lat: 45.07, lon: -30.0 };

export interface T {
  app: FastifyInstance;
  ctx: Ctx;
  cfg: Config;
  group: GroupRow;
  resort: ResortRow;
  trip: TripRow;
  today: string;
  /** Pushes the server sent, through a recording transport. */
  pushes: Array<{ kind: 'webpush' | 'fcm'; to: string; note: Note }>;
  close: () => Promise<void>;
}

export async function setup(over: Partial<Config> = {}): Promise<T> {
  const dataDir = mkdtempSync(pjoin(tmpdir(), 'corduroy-test-'));
  const cfg = loadConfig({
    dataDir,
    webDir: pjoin(dataDir, 'no-web'),
    logLevel: 'silent',
    processDebounceMs: 60_000,
    processMaxWaitMs: 60_000,
    staleCheckMs: 60_000,
    keepaliveMs: 60_000,
    minFreeBytes: 0,
    ...over,
  });
  const pushes: T['pushes'] = [];
  const transport: Transport = {
    webpush: async (sub, note) => { pushes.push({ kind: 'webpush', to: sub.endpoint, note }); },
    fcm: async (token, note) => { pushes.push({ kind: 'fcm', to: token, note }); },
  };
  const { app, ctx } = await buildApp(cfg, { pushTransport: transport });
  await app.ready();
  const group = ctx.store.createGroup('Test family', CODE);
  const resort = createResort(ctx.store, cfg.packagesDir, { name: 'Example Peak', timezone: TZ, liftsClose: '16:00', bufferM: 200 }, BOUNDARY);
  const today = localDate(Date.now(), TZ);
  // A trip in progress: it spans yesterday to tomorrow and someone rode today.
  const trip = ctx.store.createTrip(group.id, resort.id, addDays(today, -1), addDays(today, 1));
  ctx.filing.addDay(trip.id, today);
  return {
    app, ctx, cfg, group, resort, trip, today, pushes,
    close: async () => {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** Someone who skied today: the group may see where they go after (0.9.32). */
export function skied(t: T, riderId: string, at = Date.now()): void {
  t.ctx.db.prepare(
    'INSERT INTO points (rider_id, src, t, trip_id, day, lat, lon, spd, seq) VALUES (?, 0, ?, ?, ?, ?, ?, 5, 1)',
  ).run(riderId, at - 3 * 3600_000, t.trip.id, t.today, IN.lat, IN.lon);
}

export async function join(t: T, name: string, color: string, deviceId = randomUUID()) {
  const res = await t.app.inject({ method: 'POST', url: '/api/join', payload: { code: CODE, platform: 'android', device_id: deviceId, name, color } });
  if (res.statusCode !== 200) throw new Error(`join failed ${res.statusCode} ${res.body}`);
  const body = res.json() as { token: string; rider: { id: string; name: string; color: string }; device_id: string };
  return { ...body, auth: { authorization: `Bearer ${body.token}` } };
}

/** The rider rode at the test resort at `at`: a state event with the session resort. */
export async function rode(t: T, r: { auth: Record<string, string> }, at = Date.now() - 1000): Promise<void> {
  const res = await t.app.inject({ method: 'POST', url: '/api/events', headers: r.auth, payload: { events: [{ id: randomUUID(), t: at, type: 'state', state: 'riding', resort_id: t.resort.id }] } });
  if (res.json().accepted !== 1) throw new Error(`rode failed ${res.body}`);
}

export function ndjson(points: object[]): Buffer {
  return gzipSync(points.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join('\n') + '\n');
}

/** A short line of fixes inside the boundary, one per second ending a minute ago. */
export function track(n: number, end = Date.now() - 60_000, src = IN): Array<{ t: number; lat: number; lon: number; alt: number; spd: number; acc: number }> {
  const out = [];
  const t0 = Math.floor((end - n * 1000) / 1000) * 1000;
  for (let i = 0; i < n; i++) out.push({ t: t0 + i * 1000, lat: src.lat + i * 0.00005, lon: src.lon + i * 0.00003, alt: 3000 - i, spd: 8, acc: 5 });
  return out;
}
