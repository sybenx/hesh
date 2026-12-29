import { AroundPlaces } from './around.js';
import { Spots } from './spots.js';
import { SkiDays } from './skidays.js';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import compress from '@fastify/compress';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { deviceToken, loadSecret, tokenFromHeader, tokenHash } from './auth.js';
import { randomUUID } from 'node:crypto';
import type { Config } from './config.js';
import { API_VERSION, errorDetails, validator, type ErrorCode, type LivePing, type NoteIn, type PhoneHealth, type RiderLevel, type SkiDay, type Spot } from './contract.js';
import { buildDay, riderDays, todaysLastSeen } from './day.js';
import { openDb, Seq, type DB } from './db.js';
import { Hub, type Client } from './hub.js';
import { Ingest, SRC } from './ingest.js';
import { packageDir, resortFeatures, resortPackage } from './packages.js';
import { StatusStore } from './status.js';
import { Processor } from './processor.js';
import { Moments } from './moments.js';
import { Store, type Auth, type GroupRow, type TripRow } from './store.js';
import { ApiError } from './errors.js';
import { androidRelease } from './android-release.js';
import { isDate } from './time.js';
import { MediaService } from './media.js';
import { Messages } from './messages.js';
import { defaultTransport, findServiceAccount, loadVapid, Push, type Transport } from './push.js';
import { registerMediaChatRoutes } from './routes-media-chat.js';
import { registerTripRoutes } from './routes-trips.js';
import { isOrganizer, registerOrganizerRoutes } from './routes-organizer.js';
import { registerSkiAreaRoutes } from './routes-ski-areas.js';
import { SkiAreaIndex } from './skiareas.js';
import { MapBuilds } from './mapbuilds.js';
import { Filing } from './filing.js';
import { LiveMatcher } from './live.js';
import { Links } from './link.js';
import { MotionFiles } from './motion.js';
import { WreckScanner } from './wrecks.js';
import { Notes } from './notes.js';

export interface Ctx {
  cfg: Config;
  db: DB;
  store: Store;
  seq: Seq;
  hub: Hub;
  processor: Processor;
  ingest: Ingest;
  /** The group's named places (0.9.25). */
  spots: Spots;
  skiDays: SkiDays;
  secret: Buffer;
  media: MediaService;
  /** Raw motion files (0.9.16). */
  motion: MotionFiles;
  /** Reads finished motion files for wrecks (0.9.23). */
  wrecks: WreckScanner;
  messages: Messages;
  /** "Did something new" (0.9.20). */
  notes: Notes;
  filing: Filing;
  /** Run and lift status shared by riders, matched to each resort's map. */
  statuses: StatusStore;
  /** Set in buildApp once the push transport is ready. */
  push: Push;
  /** Set in buildApp (0.9.0). */
  skiAreas?: SkiAreaIndex;
  mapBuilds?: MapBuilds;
}

/** The link code from the path, checked like the contract's LinkCode. */
function linkCode(params: unknown): string {
  const code = (params as { code?: string }).code ?? '';
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(code)) throw new ApiError(404, 'not_found', 'This code has run out. Show a new one.');
  return code;
}

/** What only a phone's tracker calls: reaching one of these says the tracker is alive (0.9.29), opening the map does not. */
const TRACKER_PATHS = new Set(['/api/live', '/api/events', '/api/points/batch', '/api/tracker/config', '/api/device/health', '/api/device/log', '/api/motion']);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Largest gzipped batch body. A 3600-point batch is about 300 KB. */
const BATCH_BODY_LIMIT = 4 * 1024 * 1024;
/** Largest batch once unzipped. */
const BATCH_TEXT_LIMIT = 16 * 1024 * 1024;
/** Largest OwnTracks body (one location is a few hundred bytes). */
const OWNTRACKS_BODY_LIMIT = 1024 * 1024;

export { ApiError };

function send(reply: FastifyReply, e: ApiError): FastifyReply {
  if (e.headers) for (const [k, v] of Object.entries(e.headers)) reply.header(k, v);
  const body: { error: ErrorCode; message: string; details?: Record<string, string> } = { error: e.code, message: e.message };
  if (e.details) body.details = e.details;
  return reply.code(e.status).send(body);
}

/** Address bucket for limits: IPv4 as is, IPv6 by its /64. */
export function ipBucket(ip: string): string {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1];
  if (!ip.includes(':')) return ip;
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [];
  const tl = tail ? tail.split(':') : [];
  const full = ip.includes('::') ? [...h, ...Array(8 - h.length - tl.length).fill('0'), ...tl] : h;
  return full.slice(0, 4).map((x) => (x || '0').toLowerCase().replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

/** Limits wrong group codes per address (IPv6 per /64) and in total. */
export class CodeLimiter {
  private fails = new Map<string, number[]>();
  private all: number[] = [];
  private lastPrune = 0;
  constructor(private max: number, private windowMs: number, private globalMax: number) {}

  private prune(now: number): void {
    this.all = this.all.filter((t) => now - t < this.windowMs);
    if (now - this.lastPrune < 60_000 && this.fails.size < 10_000) return;
    this.lastPrune = now;
    for (const [k, list] of this.fails) {
      const kept = list.filter((t) => now - t < this.windowMs);
      if (kept.length) this.fails.set(k, kept); else this.fails.delete(k);
    }
  }

  check(ip: string): void {
    const now = Date.now();
    this.prune(now);
    const key = ipBucket(ip);
    const list = (this.fails.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.fails.set(key, list); else this.fails.delete(key);
    const blocked = list.length >= this.max ? list[0] : this.all.length >= this.globalMax ? this.all[0] : null;
    if (blocked !== null) {
      const retry = Math.max(1, Math.ceil((blocked + this.windowMs - now) / 1000));
      throw new ApiError(429, 'rate_limited', 'Too many wrong codes. Try again later.', undefined, { 'Retry-After': String(retry) });
    }
  }

  fail(ip: string): void {
    const now = Date.now();
    const key = ipBucket(ip);
    const list = this.fails.get(key) ?? [];
    list.push(now);
    this.fails.set(key, list);
    this.all.push(now);
  }

  size(): number {
    return this.fails.size;
  }
}

export function firstValues(str: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(str)) if (k !== '__proto__' && !(k in out)) out[k] = v;
  return out;
}

export function createContext(cfg: Config, log: { error: (o: object, m: string) => void; info?: (o: object, m: string) => void }): Ctx {
  const db = openDb(cfg.dbPath);
  const store = new Store(db);
  const seq = new Seq(db);
  const hub = new Hub(cfg.keepaliveMs);
  const processor = new Processor(db, store, seq, hub, cfg.packagesDir, cfg.processDebounceMs, cfg.processMaxWaitMs, log);
  processor.moments = new Moments(db, store, hub, log);
  const filing = new Filing(db, store);
  const spots = new Spots(db, hub);
  const around = new AroundPlaces(cfg.packagesDir, filing);
  const skiDays = new SkiDays(db, store, hub, filing, around);
  const ingest = new Ingest(db, store, seq, hub, processor, filing, new LiveMatcher(cfg.packagesDir), around, spots, skiDays);
  // Who is at a named place changes with it: today's riders again, to the group only.
  spots.onChange = skiDays.onChange = (g) => {
    const trip = store.tripsOf(g)[0];
    const tz = trip ? store.getResort(trip.resort_id)?.timezone ?? null : null;
    for (const ping of todaysLastSeen(db, store, ingest, filing, g, tz, Date.now(), true)) {
      hub.broadcastEach(g, (c) => (c.riderId ? { type: 'ping', ping } : null));
    }
  };
  const secret = loadSecret(join(cfg.dataDir, 'secret.key'));
  mkdirSync(cfg.packagesDir, { recursive: true });
  mkdirSync(cfg.apkDir, { recursive: true });
  // An open map hears about a new ride day or a merged trip right away.
  filing.onDays = (groupId, tripId, days, merged) => {
    for (const d of days) {
      if (merged && d.riderId) processor.schedule({ tripId, day: d.day, riderId: d.riderId, groupId });
      if (d.riderId) hub.broadcast(groupId, { type: 'day_updated', trip_id: tripId, date: d.day, rider_id: d.riderId });
    }
  };
  const media = new MediaService(db, store, seq, hub, secret, join(cfg.dataDir, 'media'), filing);
  media.minFreeBytes = cfg.minFreeBytes;
  const motion = new MotionFiles(cfg.dataDir, { dayMaxBytes: cfg.motionDayMaxBytes, maxBytes: cfg.motionMaxBytes, minFreeBytes: cfg.motionMinFreeBytes });
  // A finished motion file may hold a wreck: its days' moments are found again and open maps fetch them.
  const wrecks = new WreckScanner(db, motion.root, log);
  wrecks.onDays = (days) => {
    for (const d of days) {
      const trip = store.getTrip(d.tripId);
      if (!trip) continue;
      processor.moments?.refresh(d.tripId, d.day);
      hub.broadcast(trip.group_id, { type: 'day_updated', trip_id: d.tripId, date: d.day, rider_id: d.riderId });
    }
  };
  motion.onFiled = (d) => wrecks.scan(d);
  const messages = new Messages(db, store, seq, hub, filing);
  const notes = new Notes(db, store, hub, filing);
  const statuses = new StatusStore(db);
  // A rider's runs can join up open runs on the map (links, 0.9.21): open maps fetch the status again when they do.
  processor.onProcessed = (key) => {
    const trip = store.getTrip(key.tripId);
    const resort = trip ? store.getResort(trip.resort_id) : undefined;
    if (!resort) return;
    try {
      if (statuses.linksChanged(resort, resortFeatures(cfg.packagesDir, resort), key.day)) hub.broadcastAll({ type: 'resort_status', resort_id: resort.id });
    } catch (err) {
      log.error({ err, resort: resort.id }, 'status links failed');
    }
  };
  return { cfg, db, store, seq, hub, processor, ingest, spots, skiDays, secret, media, motion, wrecks, messages, notes, filing, statuses, push: undefined as unknown as Push };
}

export interface BuildOptions {
  /** Replaces web push and FCM sending (tests). */
  pushTransport?: Transport;
}

export async function buildApp(cfg: Config, opts: BuildOptions = {}): Promise<{ app: FastifyInstance; ctx: Ctx }> {
  const app = Fastify({
    logger: cfg.logLevel === 'silent' ? false : {
      level: cfg.logLevel,
      // Keep group codes out of the logs.
      serializers: {
        req: (req: { method: string; url: string; ip?: string }) => ({
          method: req.method,
          url: req.url.replace(/([?&]code=)[^&]*/i, '$1(hidden)'),
          ip: req.ip,
        }),
      },
    },
    trustProxy: cfg.trustProxy,
    bodyLimit: 1024 * 1024,
    // A repeated query key (?sig=a&sig=b) keeps its first value, so every
    // handler sees plain strings.
    routerOptions: { querystringParser: firstValues },
  });
  const ctx = createContext(cfg, app.log);
  const { store, ingest, spots, hub, db, seq } = ctx;
  /** Resorts with a map package on disk. */
  const mappedResorts = () => store.listResorts().filter((r) => existsSync(join(packageDir(cfg.packagesDir, r.id), 'boundary.geojson')));
  /** Trips at a hidden resort (a test area) show only to the group's organizers. */
  const tripVisible = (trip: TripRow, a: Auth | undefined) => !store.getResort(trip.resort_id)?.hidden || isOrganizer(a, trip.group_id);
  const links = new Links();
  const limiter = new CodeLimiter(cfg.codeAttempts, cfg.codeWindowMs, cfg.codeGlobalAttempts);
  const vapid = loadVapid(cfg.dataDir);
  const transport = opts.pushTransport ?? await defaultTransport(vapid, cfg.vapidSubject, findServiceAccount(cfg.dataDir, cfg.fcmServiceAccount ?? undefined), app.log);
  ctx.push = new Push(db, store, hub, transport, app.log);

  // Drives of people who never got to the mountain go, once their day is over.
  const sweep = () => { try { ctx.skiDays.sweepAll(); } catch (err) { app.log.error({ err }, 'drive sweep failed'); } };
  sweep();
  const sweepTimer = setInterval(sweep, 3600_000);
  sweepTimer.unref();
  const staleTimer = setInterval(() => {
    try { ingest.checkStale(); } catch (err) { app.log.error({ err }, 'stale check failed'); }
  }, cfg.staleCheckMs);
  staleTimer.unref();

  // End open streams first so closing never waits on them.
  app.addHook('preClose', async () => {
    hub.close();
  });
  app.addHook('onClose', async () => {
    clearInterval(staleTimer);
    ctx.processor.close();
    hub.close();
    db.close();
  });

  // Web map: static files with SPA fallback (any unknown GET outside /api).
  const webIndex = join(cfg.webDir, 'index.html');
  const hasWeb = existsSync(webIndex);
  app.setNotFoundHandler((req, reply) => {
    const url = req.url.split('?')[0];
    if (url.startsWith('/api/') || url.startsWith('/packages/') || req.method !== 'GET') {
      return send(reply, new ApiError(404, 'not_found', 'Not found.'));
    }
    reply.header('Cache-Control', 'no-cache');
    // A script the current build doesn't have: the page asking is an old
    // saved copy from before a deploy. Answering with the map's HTML left the
    // screen white; this clears the saved copy and reloads once instead.
    if (url.startsWith('/assets/')) {
      if (url.endsWith('.js')) return reply.type('text/javascript').send(STALE_PAGE_JS);
      return reply.code(404).type('text/plain').send('Not found.');
    }
    if (existsSync(webIndex)) return reply.type('text/html').send(createReadStream(webIndex));
    return reply.type('text/html').send(PLACEHOLDER);
  });

  await app.register(cors, { origin: true, exposedHeaders: ['Upload-Offset', 'Retry-After', 'Content-Range', 'Accept-Ranges'] });

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply) => {
    if (err instanceof ApiError) return send(reply, err);
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || err.statusCode === 413) return send(reply, new ApiError(413, 'too_large', 'Body is too large.'));
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      return send(reply, new ApiError(422, 'invalid', err.message || 'Body could not be read.'));
    }
    req.log.error({ err }, 'request failed');
    return send(reply, new ApiError(500, 'server_error', 'Something went wrong on the server.'));
  });

  // ---------------------------------------------------------------- helpers

  const auth = (req: FastifyRequest): Auth => {
    const token = tokenFromHeader(req.headers.authorization);
    const a = token ? store.authByTokenHash(tokenHash(token)) : undefined;
    if (!a) throw new ApiError(401, 'unauthorized', 'Missing or unknown token.');
    if (TRACKER_PATHS.has(req.url.split('?', 1)[0]!)) store.heardFrom(a.device);
    return a;
  };

  const optionalAuth = (req: FastifyRequest): Auth | undefined => {
    const token = tokenFromHeader(req.headers.authorization);
    return token ? store.authByTokenHash(tokenHash(token)) : undefined;
  };

  const groupParam = (q: unknown): GroupRow => {
    const id = (q as { group?: string }).group;
    const gid = id ?? store.defaultGroupId(cfg.defaultGroupId);
    const g = gid && UUID.test(gid) ? store.getGroup(gid.toLowerCase()) : undefined;
    if (!g) throw new ApiError(404, 'not_found', 'No such group.');
    return g;
  };

  const check = <T>(schema: string, body: unknown): T => {
    const v = validator(schema);
    if (!v(body)) throw new ApiError(422, 'invalid', `Body is not a valid ${schema}.`, errorDetails(v.errors));
    return body as T;
  };

  // ---------------------------------------------------------------- API

  await app.register(async (api) => {
    await api.register(compress, { threshold: 1024 });

    api.get('/api/health', async () => ({ ok: true, version: API_VERSION }));

    // ---------------------------------------------------------- join

    api.get('/api/group/riders', async (req) => {
      limiter.check(req.ip);
      const code = (req.query as { code?: string }).code ?? '';
      const g = code ? await store.groupByCode(code) : undefined;
      if (!g) {
        req.log.warn({ ip: req.ip, bucket: ipBucket(req.ip) }, 'wrong group code');
        limiter.fail(req.ip);
        throw new ApiError(403, 'bad_code', 'That code does not match a group.');
      }
      store.learnGroupCode(g, code);
      const riders = store.ridersOf(g.id);
      const byColor = new Map(riders.map((r) => [r.color, r.id]));
      return {
        group: store.groupView(g),
        palette: store.palette(g).map((color) => ({ color, taken_by: byColor.get(color) ?? null })),
      };
    });

    api.post('/api/join', async (req) => {
      const body = check<{
        code: string; platform: 'android' | 'ios' | 'web'; device_id: string; device_name?: string;
        name?: string; color?: string; rider_id?: string;
      }>('JoinRequest', req.body);
      limiter.check(req.ip);
      const g = await store.groupByCode(body.code);
      if (!g) {
        req.log.warn({ ip: req.ip, bucket: ipBucket(req.ip) }, 'wrong group code');
        limiter.fail(req.ip);
        throw new ApiError(403, 'bad_code', 'That code does not match a group.');
      }
      store.learnGroupCode(g, body.code);
      const deviceId = body.device_id.toLowerCase();
      const token = deviceToken(ctx.secret, deviceId);

      const existing = store.getDevice(deviceId);
      if (existing) {
        const r = store.getRider(existing.rider_id);
        if (r && r.group_id === g.id) {
          // Same device again: same rider, and the token it can use now.
          if (existing.token_hash !== tokenHash(token)) store.setDeviceTokenHash(deviceId, tokenHash(token));
          return { token, rider: store.riderView(r), device_id: deviceId, group: store.groupView(g), group_code: g.code ?? null };
        }
        // Moving to another group: the old link goes only once the new join is valid (below).
      }

      const isNew = body.rider_id === undefined;
      if (isNew ? body.name === undefined || body.color === undefined : body.name !== undefined || body.color !== undefined) {
        throw new ApiError(422, 'invalid', 'Send name and color for a new rider, or rider_id alone for a second device.', isNew ? { name: 'name and color are both required' } : { rider_id: 'send rider_id without name or color' });
      }
      let riderId: string;
      let created = false;
      if (!isNew) {
        const r = store.getRider(body.rider_id!.toLowerCase());
        if (!r || r.group_id !== g.id) throw new ApiError(422, 'invalid', 'No such rider in this group.', { rider_id: 'unknown rider' });
        riderId = r.id;
      } else {
        const name = body.name!.trim();
        if (!name) throw new ApiError(422, 'invalid', 'Name is empty.', { name: 'must not be blank' });
        if (!store.palette(g).includes(body.color!)) throw new ApiError(422, 'invalid', 'Pick one of the group colors.', { color: 'not in the group palette' });
        const c = store.conflict(g.id, name, body.color);
        if (c) throw new ApiError(409, c, c === 'name_taken' ? 'Someone already has that name.' : 'Someone already has that color.');
        riderId = '';
        created = true;
      }
      db.transaction(() => {
        if (existing) store.deleteDevice(deviceId);
        if (created) riderId = store.createRider(g.id, body.name!.trim(), body.color!).id;
        store.createDevice(deviceId, riderId, body.platform, body.device_name ?? null, tokenHash(token));
      })();
      const rider = store.riderView(store.getRider(riderId)!);
      if (created) hub.broadcast(g.id, { type: 'rider', rider });
      return { token, rider, device_id: deviceId, group: store.groupView(g), group_code: g.code ?? null };
    });

    // Scan to sign in (0.9.4): a browser shows a QR code, a signed-in phone approves it.
    api.post('/api/link', async (req) => links.start(ipBucket(req.ip)));

    api.post('/api/link/:code/approve', async (req, reply) => {
      const a = auth(req);
      links.approve(linkCode(req.params), a.rider.id);
      return reply.code(204).send();
    });

    api.post('/api/link/:code/check', async (req) => {
      const body = check<{ secret: string }>('LinkCheck', req.body);
      const r = links.check(linkCode(req.params), body.secret);
      if (r.state === 'waiting') return { state: 'waiting' };
      const rider = store.getRider(r.riderId);
      const g = rider ? store.getGroup(rider.group_id) : undefined;
      if (!rider || !g) throw new ApiError(404, 'not_found', 'This code has run out. Show a new one.');
      // A device of its own for the approving rider, as a second-device join would make.
      const deviceId = randomUUID();
      const token = deviceToken(ctx.secret, deviceId);
      store.createDevice(deviceId, rider.id, 'web', null, tokenHash(token));
      return { state: 'done', join: { token, rider: store.riderView(rider), device_id: deviceId, group: store.groupView(g), group_code: g.code ?? null } };
    });

    api.get('/api/me', async (req) => {
      const a = auth(req);
      return { rider: store.riderView(a.rider), device_id: a.device.id, platform: a.device.platform, group: store.groupView(a.group), group_code: a.group.code ?? null };
    });

    api.patch('/api/me', async (req) => {
      const a = auth(req);
      const body = check<{ name?: string; color?: string; media_public?: boolean; compare?: boolean; share_heart_rate?: boolean; moment_alerts?: boolean; level?: RiderLevel }>('RiderUpdate', req.body);
      const name = body.name?.trim();
      if (body.name !== undefined && !name) throw new ApiError(422, 'invalid', 'Name is empty.', { name: 'must not be blank' });
      if (body.color !== undefined && !store.palette(a.group).includes(body.color)) {
        throw new ApiError(422, 'invalid', 'Pick one of the group colors.', { color: 'not in the group palette' });
      }
      const c = store.conflict(a.group.id, name, body.color, a.rider.id);
      if (c) throw new ApiError(409, c, c === 'name_taken' ? 'Someone already has that name.' : 'Someone already has that color.');
      const r = store.updateRider(a.rider.id, { name, color: body.color, media_public: body.media_public, compare: body.compare, share_heart_rate: body.share_heart_rate, moment_alerts: body.moment_alerts, level: body.level });
      const view = store.riderView(r);
      hub.broadcast(a.group.id, { type: 'rider', rider: view });
      if (body.media_public !== undefined) ctx.media.riderVisibilityChanged(a.rider.id);
      return view;
    });

    api.get('/api/group', async (req) => store.groupView(groupParam(req.query)));
    api.get('/api/app/android', async () => androidRelease(cfg.apkDir));

    // ---------------------------------------------------------- tracking

    api.get('/api/tracker/config', async (req) => {
      const a = auth(req);
      const now = Date.now();
      const out: Record<string, unknown> = {
        rider_id: a.rider.id,
        server_time: now,
        // Every resort with a map: START works inside any of them.
        // Hidden resorts are test areas: no START there.
        resorts: mappedResorts().filter((r) => !r.hidden).map((r) => ({ resort: store.resortSummary(r), boundary: JSON.parse(r.boundary) })),
        // On a ski day and the day before it, positions all the way (0.9.32).
        tunables: { ...store.tunables(a.group), away_near_zone_km: ingest.nearZoneKm(a.group, a.rider.id, now) },
      };
      const today = ctx.filing.riderTripOn(a.rider.id, a.group.id, now);
      if (today && tripVisible(today.trip, a)) out.trip = store.tripView(today.trip, now);
      return out;
    });

    // Is this phone set up to record by itself (0.9.29)? Organizers see it.
    api.put('/api/device/health', async (req, reply) => {
      const a = auth(req);
      store.setPhoneHealth(a.device.id, check<PhoneHealth>('PhoneHealth', req.body));
      return reply.code(204).send();
    });

    api.post('/api/live', async (req, reply) => {
      const a = auth(req);
      const ping = check<LivePing>('LivePing', req.body);
      ingest.live(a.rider, a.group, { t: ping.t, batt: ping.batt, state: ping.state, reason: ping.reason, low_power: ping.low_power, fault: ping.fault, resort_id: ping.resort_id, fix: ping.fix, away: ping.away, far: ping.far, back_home: ping.back_home, pressure: ping.pressure }, SRC.phone);
      return reply.code(204).send();
    });

    api.post('/api/events', async (req) => {
      const a = auth(req);
      const body = req.body as { events?: unknown } | undefined;
      const events = body && typeof body === 'object' ? body.events : undefined;
      if (!Array.isArray(events) || events.length < 1 || events.length > 1000) {
        throw new ApiError(422, 'invalid', 'Send 1 to 1000 events.', { events: 'must be an array of 1 to 1000 events' });
      }
      return ingest.storeEvents(a.rider, events);
    });

    // "Did something new" (0.9.20): anyone in the group, about anyone in it.
    api.post('/api/notes', async (req) => {
      const a = auth(req);
      return ctx.notes.post(a, check<NoteIn>('NoteIn', req.body));
    });

    api.delete('/api/notes/:id', async (req, reply) => {
      const a = auth(req);
      const id = (req.params as { id: string }).id;
      if (!UUID.test(id)) throw new ApiError(404, 'not_found', 'No such note.');
      ctx.notes.remove(a, id);
      return reply.code(204).send();
    });

    // The group's named places (0.9.25): anyone in it, nobody else.
    // Who is going, where and when (0.9.32). Anyone in the group, for anyone in it.
    api.get('/api/ski-days', async (req) => ({ ski_days: ctx.skiDays.list(auth(req).group.id) }));
    api.post('/api/ski-days', async (req) => {
      const a = auth(req);
      return ctx.skiDays.put(a.group.id, a.rider.id, check<SkiDay>('SkiDay', req.body));
    });
    api.delete('/api/ski-days/:id', async (req, reply) => {
      const a = auth(req);
      ctx.skiDays.remove(a.group.id, (req.params as { id: string }).id);
      return reply.code(204).send();
    });
    // Your own drive, and only yours.
    api.get('/api/me/drives/:date', async (req) => {
      const drive = ctx.skiDays.drive(auth(req).rider.id, (req.params as { date: string }).date);
      return drive ? { drive } : {};
    });

    api.get('/api/spots', async (req) => ({ spots: spots.list(auth(req).group.id) }));
    api.post('/api/spots', async (req) => {
      const a = auth(req);
      return spots.put(a.group.id, a.rider.id, check<Spot>('Spot', req.body));
    });
    api.delete('/api/spots/:id', async (req, reply) => {
      const a = auth(req);
      spots.remove(a.group.id, (req.params as { id: string }).id);
      return reply.code(204).send();
    });

    // ---------------------------------------------------------- read

    api.get('/api/trips', async (req) => {
      let g: GroupRow;
      try { g = groupParam(req.query); } catch { return { trips: [] }; }
      const now = Date.now();
      const a = optionalAuth(req);
      const viewer = { groupId: a && a.group.id === g.id ? g.id : null };
      return {
        trips: store.tripsOf(g.id).filter((t) => tripVisible(t, a)).map((t) => {
          const view = store.tripView(t, now);
          // What each day holds, for the day picker ("Save today's 23 photos and videos").
          view.day_info = view.days.map((date) => {
            const m = ctx.media.forDay(t.id, date, viewer, null, null);
            return { date, media_count: m.media.length, media_zip_url: m.zipUrl };
          });
          return view;
        }),
      };
    });

    api.get('/api/trips/:id/days/:date', async (req) => {
      const { id, date } = req.params as { id: string; date: string };
      const q = req.query as { since?: string; rider?: string };
      const trip = UUID.test(id) ? store.getTrip(id.toLowerCase()) : undefined;
      // A day inside the trip's dates, or outside them with data filed there (dates changed later).
      if (!trip || !ctx.filing.hasDay(trip.id, date) || !tripVisible(trip, optionalAuth(req))) throw new ApiError(404, 'not_found', 'No such day.');
      const since = q.since !== undefined && /^\d+$/.test(q.since) ? Number(q.since) : null;
      const rider = q.rider && UUID.test(q.rider) ? q.rider.toLowerCase() : null;
      const a = optionalAuth(req);
      const viewer = { groupId: a && a.group.id === trip.group_id ? a.group.id : null };
      const cursor = seq.current();
      const reader = { riderId: a && a.group.id === trip.group_id ? a.rider.id : null, groupId: viewer.groupId };
      return buildDay(db, store, trip, date, cursor, since, rider, Date.now(), ctx.media.forDay(trip.id, date, viewer, since, rider), reader, reader.groupId ? spots.list(reader.groupId) : [], (id) => ctx.skiDays.offMountain(id, trip.group_id));
    });

    // What the TV leaves out of a trip's show (0.9.20): anyone in the group, the whole list at once.
    api.put('/api/trips/:id/tv-hidden', async (req) => {
      const a = auth(req);
      const id = (req.params as { id: string }).id;
      const trip = UUID.test(id) ? store.getTrip(id.toLowerCase()) : undefined;
      if (!trip || trip.group_id !== a.group.id || !tripVisible(trip, a)) throw new ApiError(404, 'not_found', 'No such trip.');
      const keys = (req.body as { keys?: unknown } | undefined)?.keys;
      if (!Array.isArray(keys) || keys.length > 1000 || !keys.every((k) => typeof k === 'string' && k.length >= 1 && k.length <= 200)) {
        throw new ApiError(422, 'invalid', 'Send { "keys": [...] } with up to 1000 keys of 1 to 200 characters.', { keys: 'must be up to 1000 strings of 1 to 200 characters' });
      }
      const before = store.tvHidden(trip);
      const updated = store.setTvHidden(trip.id, keys as string[]);
      if (JSON.stringify(before) !== JSON.stringify(keys)) {
        // No trip event on the stream: a day update makes open maps and the TV fetch the trip again.
        const days = store.tripDays(trip.id);
        hub.broadcast(a.group.id, { type: 'day_updated', trip_id: trip.id, date: days[days.length - 1] ?? trip.end_date, rider_id: a.rider.id });
      }
      return store.tripView(updated);
    });

    // A rider's days and totals, for All the numbers (0.9.10): their group only.
    api.get('/api/riders/:id/days', async (req) => {
      const a = auth(req);
      const id = (req.params as { id: string }).id;
      const r = UUID.test(id) ? store.getRider(id.toLowerCase()) : undefined;
      if (!r || r.group_id !== a.group.id) throw new ApiError(404, 'not_found', 'No such rider.');
      return riderDays(db, store, r, { riderId: a.rider.id, groupId: a.group.id }, (t) => tripVisible(t, a));
    });

    api.get('/api/resorts/:id/package', async (req) => {
      const { id } = req.params as { id: string };
      const r = UUID.test(id) ? store.getResort(id.toLowerCase()) : undefined;
      if (!r || (r.hidden && !isOrganizer(optionalAuth(req)))) throw new ApiError(404, 'not_found', 'No such resort.');
      return resortPackage(store, cfg.packagesDir, r);
    });

    api.get('/api/stream', async (req, reply) => {
      const g = groupParam(req.query);
      const a = optionalAuth(req);
      const now = Date.now();
      // The group's current trip with the latest data; none when nobody rode today.
      const found = ctx.filing.currentTrip(g.id, now);
      const current = found && tripVisible(found, a) ? found : null;
      const fallbackTz = (trip: TripRow | null) => (trip ? store.getResort(trip.resort_id)?.timezone ?? null : null);
      const res = reply.raw;
      reply.hijack();
      const origin = req.headers.origin;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
      });
      res.flushHeaders?.();
      // A token from this group adds private media and where riders are after leaving (0.9.4).
      const client: Client = { res, groupId: g.id, riderId: a && a.group.id === g.id ? a.rider.id : null };
      const snapshot: Record<string, unknown> = {
        type: 'snapshot',
        server_time: now,
        riders: store.ridersOf(g.id).map((r) => store.riderView(r)),
        last_seen: todaysLastSeen(db, store, ingest, ctx.filing, g.id, fallbackTz(current ?? store.tripsOf(g.id)[0] ?? null), now, client.riderId !== null),
      };
      if (current) snapshot.trip = store.tripView(current, now);
      if (client.riderId) { snapshot.spots = spots.list(g.id); snapshot.ski_days = ctx.skiDays.list(g.id, now); }
      hub.send(client, snapshot as never);
      const unhook = hub.add(client);
      let closed = false;
      const remove = () => {
        if (closed) return;
        closed = true;
        unhook();
        try {
          const agent = String(req.headers['user-agent'] ?? '').slice(0, 200) || null;
          db.prepare('INSERT INTO stream_log (group_id, rider_id, opened_at, closed_at, pings, agent) VALUES (?, ?, ?, ?, ?, ?)')
            .run(g.id, client.riderId, now, Date.now(), client.pings ?? 0, agent);
        } catch { /* the log never breaks the stream */ }
      };
      req.raw.on('close', remove);
      res.on('close', remove);
    });

    // Unknown API paths answer in the contract's error shape.
    api.all('/api/*', async () => {
      throw new ApiError(404, 'not_found', 'No such endpoint.');
    });
  });

  // Raw-body routes: points batch (gzip NDJSON) and OwnTracks (never errors).
  // Outside the compress context so request bodies arrive exactly as sent.
  await app.register(async (raw) => {
    raw.removeAllContentTypeParsers();
    raw.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    // Check the token before any body is read.
    raw.addHook('onRequest', async (req) => {
      auth(req);
    });

    raw.post('/api/points/batch', { bodyLimit: BATCH_BODY_LIMIT }, async (req) => {
      const a = auth(req);
      const batchId = String(req.headers['x-batch-id'] ?? '');
      if (!UUID.test(batchId)) throw new ApiError(422, 'invalid', 'X-Batch-Id must be a UUID.', { 'X-Batch-Id': 'must be a UUID' });
      const body = req.body as Buffer | undefined;
      if (!body || !body.length) throw new ApiError(422, 'invalid', 'Empty body.');
      const enc = String(req.headers['content-encoding'] ?? '').toLowerCase();
      let buf: Buffer;
      if (body[0] === 0x1f && body[1] === 0x8b) {
        try {
          buf = gunzipSync(body, { maxOutputLength: BATCH_TEXT_LIMIT });
        } catch (err) {
          if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw new ApiError(413, 'too_large', 'Batch is too large once unzipped.');
          throw new ApiError(422, 'invalid', 'Body is not valid gzip.');
        }
      } else if (enc === 'gzip') {
        throw new ApiError(422, 'invalid', 'Body is not gzip.');
      } else {
        buf = body; // plain NDJSON, accepted for convenience
      }
      return ingest.storeBatch(a.rider, batchId.toLowerCase(), buf.toString('utf8'));
    });

    raw.post('/api/owntracks', { bodyLimit: OWNTRACKS_BODY_LIMIT }, async (req, reply) => {
      const a = auth(req);
      const body = req.body as Buffer | undefined;
      try {
        if (body && body.length) {
          const msg = JSON.parse(body.toString('utf8')) as unknown;
          for (const m of Array.isArray(msg) ? msg : [msg]) ingest.owntracks(a.rider, a.group, m);
        }
      } catch (err) {
        if (!(err instanceof SyntaxError)) req.log.warn({ err }, 'owntracks message ignored');
      }
      return reply.code(200).send([]);
    });
  });

  // Media, avatars, chat, push targets, FIT import.
  await registerMediaChatRoutes(app, ctx, { auth, optionalAuth, groupParam, check });
  // Trips from the app, and the resorts to pick from.
  await registerTripRoutes(app, ctx, { auth, optionalAuth, groupParam, check });
  // Group settings for organizers.
  await registerOrganizerRoutes(app, ctx, { auth, optionalAuth, groupParam, check });
  // "At <ski area>?": resorts from the ski area index, full maps built on the host (0.9.0).
  const skiAreas = new SkiAreaIndex(cfg.dataDir, cfg.skiAreasUrl, app.log);
  const mapBuilds = new MapBuilds(cfg.dataDir, store, cfg.packagesDir, hub, app.log);
  ctx.skiAreas = skiAreas;
  ctx.mapBuilds = mapBuilds;
  await registerSkiAreaRoutes(app, ctx, { auth, optionalAuth, groupParam, check }, skiAreas, mapBuilds);
  skiAreas.start();
  mapBuilds.start();
  app.addHook('onClose', async () => { skiAreas.stop(); mapBuilds.stop(); });

  // ---------------------------------------------------------------- static

  // Resort packages: static, cacheable, Range for PMTiles.
  await app.register(async (s) => {
    await s.register(fastifyStatic, {
      root: cfg.packagesDir,
      prefix: '/packages/',
      decorateReply: false,
      cacheControl: true,
      maxAge: '1h',
      acceptRanges: true,
      allowedPath: (path) => !path.split('/').some((p) => p.startsWith('.')),
    });

    s.get('/corduroy.apk', async (_req, reply) => {
      const p = join(cfg.apkDir, 'corduroy.apk');
      if (!existsSync(p)) return reply.code(404).header('Cache-Control', 'no-store').type('text/plain').send('The Android app is not here yet.');
      const st = statSync(p);
      reply.header('Content-Type', 'application/vnd.android.package-archive');
      reply.header('Content-Length', String(st.size));
      reply.header('Content-Disposition', 'attachment; filename="corduroy.apk"');
      reply.header('Cache-Control', 'no-cache');
      return reply.send(createReadStream(p));
    });
  });

  // Web map files.
  await app.register(async (w) => {
    await w.register(compress, { threshold: 1024 });
    if (hasWeb) {
      await w.register(fastifyStatic, { root: cfg.webDir, prefix: '/', wildcard: true, index: ['index.html'] });
    } else {
      w.get('/', async (_req, reply) => reply.type('text/html').send(PLACEHOLDER));
    }
  });

  return { app, ctx };
}

/** Served for a missing /assets/*.js (see the not-found handler): drops the
 *  offline worker's saved page and reloads once per tab session. */
const STALE_PAGE_JS = `const k = 'corduroy.stale-reload';
let again = true;
try { again = !sessionStorage.getItem(k); sessionStorage.setItem(k, '1'); } catch {}
if (again) {
  try { for (const n of await caches.keys()) if (n.startsWith('corduroy-shell-')) await caches.delete(n); } catch {}
  location.reload();
}
export {};
`;

const PLACEHOLDER = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Hesh Ski Tracker</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5;color:#222;background:#fff}</style></head>
<body><h1>Hesh</h1><p>The server is running. The map will show up here once it is installed.</p>
<p><a href="/corduroy.apk">Get the Android app</a></p></body></html>`;
