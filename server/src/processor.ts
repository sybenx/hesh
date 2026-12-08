// Runs track processing for a rider's day a while after its last write, then
// stores segments, stats and how far they reach.
import type { DB, Seq } from './db.js';
import type { Hub } from './hub.js';
import type { Moments } from './moments.js';
import { resortFeatures } from './packages.js';
import { namedRunsOf, sameNames, shareRunNames, type GroupFix, type RiderRuns } from './processing/group.js';
import { PROCESSING_VERSION, processRiderDay, type ProcEvent, type ProcOptions, type ProcPoint, type ProcSegment, type ProcStats, type Src } from './processing/index.js';
import { P } from './processing/params.js';
import type { Store } from './store.js';
import type { GeoJsonPolygon } from './contract.js';
import { inside } from './geo.js';

const SRC_NAMES: Src[] = ['phone', 'garmin', 'owntracks'];

export interface DayKey { tripId: string; day: string; riderId: string; groupId: string }

interface Pending { key: DayKey; timer: NodeJS.Timeout; first: number }

interface PointRow { src: number; t: number; lat: number; lon: number; alt: number | null; p: number | null; spd: number | null; acc: number | null; alt_best: number | null; merged: number }

export class Processor {
  private pending = new Map<string, Pending>();
  private closed = false;
  /** Finds the day's moments after each rider-day is processed (contract 0.9.8). */
  moments: Moments | null = null;
  /** Called after a rider's day is processed and stored. */
  onProcessed: ((key: DayKey) => void) | null = null;

  constructor(
    private db: DB,
    private store: Store,
    private seq: Seq,
    private hub: Hub,
    private packagesDir: string,
    private debounceMs: number,
    private maxWaitMs: number,
    private log: { error: (o: object, msg: string) => void; info?: (o: object, msg: string) => void },
  ) {}

  schedule(key: DayKey): void {
    if (this.closed) return;
    const id = `${key.riderId}|${key.tripId}|${key.day}`;
    const now = Date.now();
    const prev = this.pending.get(id);
    const first = prev?.first ?? now;
    if (prev) clearTimeout(prev.timer);
    const wait = Math.max(0, Math.min(this.debounceMs, first + this.maxWaitMs - now));
    const timer = setTimeout(() => {
      this.pending.delete(id);
      this.run(key);
    }, wait);
    timer.unref();
    this.pending.set(id, { key, timer, first });
  }

  /**
   * Queues every rider-day with points newer than its last processing, and
   * every day processed by an older version of track processing
   * (PROCESSING_VERSION), so a change to it reaches days already stored.
   */
  catchUp(): number {
    const rows = this.db.prepare(
      `SELECT p.rider_id AS riderId, p.trip_id AS tripId, p.day AS day, r.group_id AS groupId
       FROM (SELECT rider_id, trip_id, day, MAX(seq) AS s FROM points WHERE trip_id != '' GROUP BY rider_id, trip_id, day) p
       JOIN riders r ON r.id = p.rider_id
       LEFT JOIN day_stats d ON d.rider_id = p.rider_id AND d.trip_id = p.trip_id AND d.day = p.day
       WHERE d.processed_seq IS NULL OR d.processed_seq < p.s OR d.proc_version < ?`,
    ).all(PROCESSING_VERSION) as DayKey[];
    for (const k of rows) this.schedule(k);
    return rows.length;
  }

  /** Processes now. Exposed for tests and the CLI. */
  run(key: DayKey): boolean {
    try {
      const trip = this.store.getTrip(key.tripId);
      const resort = trip ? this.store.getResort(trip.resort_id) : undefined;
      if (!trip || !resort) return false;
      const rows = this.db.prepare(
        'SELECT src, t, lat, lon, alt, p, spd, acc, alt_best, merged FROM points WHERE trip_id = ? AND day = ? AND rider_id = ?',
      ).all(key.tripId, key.day, key.riderId) as PointRow[];
      // Nothing left (the rider or trip was removed, or points moved): no stats either.
      if (!rows.length) {
        this.db.prepare('DELETE FROM segments WHERE rider_id = ? AND trip_id = ? AND day = ?').run(key.riderId, key.tripId, key.day);
        this.db.prepare('DELETE FROM day_stats WHERE rider_id = ? AND trip_id = ? AND day = ?').run(key.riderId, key.tripId, key.day);
        this.db.prepare('DELETE FROM source_days WHERE rider_id = ? AND trip_id = ? AND day = ?').run(key.riderId, key.tripId, key.day);
        this.moments?.refresh(key.tripId, key.day);
        return false;
      }
      const points: ProcPoint[] = rows.map((r) => {
        const p: ProcPoint = { t: r.t, lat: r.lat, lon: r.lon, src: SRC_NAMES[r.src] };
        if (r.alt !== null) p.alt = r.alt;
        if (r.p !== null) p.p = r.p;
        if (r.spd !== null) p.spd = r.spd;
        if (r.acc !== null) p.acc = r.acc;
        return p;
      });
      const events = (this.db.prepare(
        // Bookmarks (0.9.13) mark a moment; they don't change the runs.
        "SELECT t, type, airtime_ms, state FROM events WHERE trip_id = ? AND day = ? AND rider_id = ? AND type != 'bookmark' ORDER BY t",
      ).all(key.tripId, key.day, key.riderId) as Array<{ t: number; type: 'jump' | 'state'; airtime_ms: number | null; state: ProcEvent['state'] | null }>).map((e) => {
        const ev: ProcEvent = { t: e.t, type: e.type };
        if (e.airtime_ms !== null) ev.airtime_ms = e.airtime_ms;
        if (e.state !== null) ev.state = e.state;
        return ev;
      });
      const started = Date.now();
      const features = resortFeatures(this.packagesDir, resort);
      const boundary = parseBoundary(resort.boundary);
      // Walks and hops happen on the ski area itself, not in the village (0.9.4).
      const opts: ProcOptions = boundary ? { onArea: (lat, lon) => inside(lon, lat, boundary) } : {};
      const result = processRiderDay(points, events, features, opts);
      // Phone and watch on their own too, when the day has both (0.8.4).
      const bySource: Array<{ src: number; segments: ProcSegment[]; stats: ProcStats }> = [];
      if (rows.some((r) => r.src === 0) && rows.some((r) => r.src === 1)) {
        for (const src of [0, 1]) {
          const own = processRiderDay(points.filter((pt) => pt.src === SRC_NAMES[src]), events, features, opts);
          bySource.push({ src, segments: own.segments, stats: own.stats });
        }
      }
      const took = Date.now() - started;
      // Runs skied with the rest of the group take the name from whoever's
      // phone saw them best.
      const fixesOf = (rs: Array<{ src: number; t: number; lat: number; lon: number; acc: number | null }>): GroupFix[] =>
        rs.map((r) => ({ t: r.t, lat: r.lat, lon: r.lon, acc: r.acc ?? (r.src === 1 ? P.ACC_UNKNOWN_GARMIN : P.ACC_UNKNOWN) })).sort((a, b) => a.t - b.t);
      const ownFixes = fixesOf(rows);
      const others = this.groupRuns(key);
      const before = this.storedSegments(key.tripId, key.day, key.riderId);
      result.segments = shareRunNames({ segments: result.segments, fixes: ownFixes }, others.map((o) => o.runs));
      result.stats.named_runs = namedRunsOf(result.segments);

      // Which stored fixes the merged track uses, and any better altitude.
      const mergedBy = new Map<string, ProcPoint>();
      for (const m of result.merged) mergedBy.set(`${SRC_NAMES.indexOf(m.src)}|${m.t}`, m);
      const onSnow = offAreaFilter(boundary, result.segments);
      const seq = this.seq.next();
      const update = this.db.prepare('UPDATE points SET merged = ?, alt_best = ?, seq = ? WHERE rider_id = ? AND src = ? AND t = ?');
      let processedUntil = 0;
      let removed = false;
      this.db.transaction(() => {
        for (const r of rows) {
          if (r.t > processedUntil) processedUntil = r.t;
          const m = mergedBy.get(`${r.src}|${r.t}`);
          const merged = m && onSnow(r.t, r.lat, r.lon) ? 1 : 0;
          if (r.merged === 1 && merged === 0) removed = true;
          const altBest = m && m.alt !== undefined && m.alt !== r.alt ? m.alt : null;
          if (merged !== r.merged || altBest !== r.alt_best) update.run(merged, altBest, seq, key.riderId, r.src, r.t);
        }
        this.db.prepare('DELETE FROM segments WHERE rider_id = ? AND trip_id = ? AND day = ?').run(key.riderId, key.tripId, key.day);
        const ins = this.db.prepare(
          `INSERT INTO segments (rider_id, trip_id, day, idx, type, start, "end", osm_id, name, difficulty, vertical_m, distance_m, top_speed_mps, trails, stops)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));
        result.segments.forEach((s, i) => ins.run(key.riderId, key.tripId, key.day, i, s.type, s.start, s.end, s.osm_id, s.name, s.difficulty, s.vertical_m, s.distance_m, s.top_speed_mps, json(s.trails), json(s.stops)));
        const st = result.stats;
        this.db.prepare(
          `INSERT INTO day_stats (rider_id, trip_id, day, vertical_m, distance_m, top_speed_mps, run_count, named_runs, biggest_air_ms, processed_until, processed_seq, seq, reset_seq, proc_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(rider_id, trip_id, day) DO UPDATE SET vertical_m = excluded.vertical_m, distance_m = excluded.distance_m,
             top_speed_mps = excluded.top_speed_mps, run_count = excluded.run_count, named_runs = excluded.named_runs,
             biggest_air_ms = excluded.biggest_air_ms, processed_until = excluded.processed_until,
             processed_seq = excluded.processed_seq, seq = excluded.seq,
             reset_seq = CASE WHEN excluded.reset_seq > 0 THEN excluded.reset_seq ELSE day_stats.reset_seq END,
             proc_version = excluded.proc_version`,
        ).run(key.riderId, key.tripId, key.day, st.vertical_m, st.distance_m, st.top_speed_mps, st.run_count, JSON.stringify(st.named_runs), st.biggest_air_ms, processedUntil, seq, seq, removed ? seq : 0, PROCESSING_VERSION);
        this.db.prepare('DELETE FROM source_days WHERE rider_id = ? AND trip_id = ? AND day = ?').run(key.riderId, key.tripId, key.day);
        const insSrc = this.db.prepare('INSERT INTO source_days (rider_id, trip_id, day, src, stats, segments) VALUES (?, ?, ?, ?, ?, ?)');
        for (const s of bySource) insSrc.run(key.riderId, key.tripId, key.day, s.src, JSON.stringify(s.stats), JSON.stringify(s.segments));
      })();
      this.log.info?.({ rider: key.riderId, day: key.day, points: rows.length, segments: result.segments.length, ms: took }, 'processed day');
      // New names here may change what the others skied with this rider are called.
      if (!sameNames(before, result.segments)) {
        for (const o of others) {
          const overlaps = o.runs.segments.some((s) => s.type === 'run' && result.segments.some((r) => r.type === 'run' && r.start < s.end && s.start < r.end));
          if (overlaps) this.schedule({ tripId: key.tripId, day: key.day, riderId: o.riderId, groupId: key.groupId });
        }
      }
      // Before day_updated, so a map fetching the day gets the new moments with it.
      this.moments?.refresh(key.tripId, key.day);
      this.hub.broadcast(key.groupId, { type: 'day_updated', trip_id: key.tripId, date: key.day, rider_id: key.riderId });
      this.onProcessed?.(key);
      return true;
    } catch (err) {
      // A processing fault must never block ingest: the raw track still serves.
      this.log.error({ err, key }, 'track processing failed');
      return false;
    }
  }

  /** The day's other riders on this trip, as stored: their runs and fixes. */
  private groupRuns(key: DayKey): Array<{ riderId: string; runs: RiderRuns }> {
    const ids = this.db.prepare('SELECT DISTINCT rider_id AS id FROM segments WHERE trip_id = ? AND day = ? AND rider_id != ?').all(key.tripId, key.day, key.riderId) as Array<{ id: string }>;
    return ids.map(({ id }) => {
      const fixes = (this.db.prepare('SELECT src, t, lat, lon, acc FROM points WHERE trip_id = ? AND day = ? AND rider_id = ? ORDER BY t').all(key.tripId, key.day, id) as Array<{ src: number; t: number; lat: number; lon: number; acc: number | null }>)
        .map((r) => ({ t: r.t, lat: r.lat, lon: r.lon, acc: r.acc ?? (r.src === 1 ? P.ACC_UNKNOWN_GARMIN : P.ACC_UNKNOWN) }));
      return { riderId: id, runs: { segments: this.storedSegments(key.tripId, key.day, id), fixes } };
    });
  }

  private storedSegments(tripId: string, day: string, riderId: string): ProcSegment[] {
    const rows = this.db.prepare('SELECT type, start, "end", osm_id, name, difficulty, vertical_m, distance_m, top_speed_mps, trails FROM segments WHERE trip_id = ? AND day = ? AND rider_id = ? ORDER BY idx').all(tripId, day, riderId) as Array<Omit<ProcSegment, 'trails'> & { trails: string | null }>;
    return rows.map((r) => {
      const s: ProcSegment = { type: r.type, start: r.start, end: r.end, osm_id: r.osm_id, name: r.name, difficulty: r.difficulty, vertical_m: r.vertical_m, distance_m: r.distance_m, top_speed_mps: r.top_speed_mps };
      if (r.trails) s.trails = JSON.parse(r.trails);
      return s;
    });
  }

  /** Processes one rider-day now, dropping its pending run. */
  runNow(key: DayKey): boolean {
    const id = `${key.riderId}|${key.tripId}|${key.day}`;
    const prev = this.pending.get(id);
    if (prev) {
      clearTimeout(prev.timer);
      this.pending.delete(id);
    }
    return this.run(key);
  }

  /** Runs everything pending now (tests, shutdown). */
  flush(): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      this.run(p.key);
    }
  }

  close(): void {
    this.closed = true;
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
  }
}

function parseBoundary(json: string): GeoJsonPolygon | null {
  try { return JSON.parse(json) as GeoJsonPolygon; } catch { return null; }
}

/**
 * Contract 0.9.3: time off the ski area is not part of the merged track. A
 * fix outside the boundary itself (in the buffer: the village, the road in)
 * stays out unless it falls inside a run or lift (walks and hops are mostly
 * on the ski area by definition; their few fixes off it stay out too).
 * Answers are cached on a ~10 m grid, as fixes off the ski area mostly sit
 * in one place.
 */
function offAreaFilter(boundary: GeoJsonPolygon | null, segments: ProcSegment[]): (t: number, lat: number, lon: number) => boolean {
  if (!boundary) return () => true;
  const rides = segments.filter((g) => g.type === 'run' || g.type === 'lift');
  const cache = new Map<string, boolean>();
  return (t, lat, lon) => {
    for (const g of rides) if (t >= g.start && t <= g.end) return true;
    const key = `${Math.round(lat * 10_000)}|${Math.round(lon * 10_000)}`;
    let ok = cache.get(key);
    if (ok === undefined) { ok = inside(lon, lat, boundary!); cache.set(key, ok); }
    return ok;
  };
}
