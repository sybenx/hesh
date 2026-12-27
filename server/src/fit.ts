// Garmin FIT import: the watch's track goes in as source `garmin`, and
// processing prefers it where it overlaps the phone.
import { createHash, randomUUID } from 'node:crypto';
import { Decoder, Stream } from '@garmin/fitsdk';
import type { DB } from './db.js';
import type { Point } from './contract.js';
import type { Hub } from './hub.js';
import { SRC, type Ingest } from './ingest.js';
import type { RiderRow } from './store.js';
import type { Processor } from './processor.js';

export interface FitDay { trip_id: string; date: string; run_count: number; vertical_m: number }
export type FitImportResult = { import_id: string; points: number; dropped: number; start: number; end: number; duplicate: boolean; days: FitDay[] };
type StoredResult = Omit<FitImportResult, 'days'>;

const SEMI = 180 / 2 ** 31;

export class FitError extends Error {}

/** What a watch file says beyond the track (0.9.10): heart rate readings, calories, effort. */
export interface FitBody { hr: Array<[t: number, bpm: number]>; calories: number | null; effort: number | null }

/** Track points from FIT bytes. Throws FitError when the file cannot be read. */
export function readFit(bytes: Buffer): Point[] {
  return readFitAll(bytes).points;
}

/** Track points, heart rate, calories and effort from FIT bytes. */
export function readFitAll(bytes: Buffer): { points: Point[] } & FitBody {
  const decoder = new Decoder(Stream.fromBuffer(bytes));
  if (!decoder.isFIT()) throw new FitError('Not a FIT file.');
  const { messages, errors } = decoder.read({ applyScaleAndOffset: true, expandComponents: true, convertDateTimesToDates: true, mergeHeartRates: false });
  const records = (messages as { recordMesgs?: Array<Record<string, unknown>> }).recordMesgs ?? [];
  if (!records.length && errors.length) throw new FitError(`FIT file could not be read: ${String(errors[0])}`);
  const out: Point[] = [];
  const hr: Array<[number, number]> = [];
  for (const r of records) {
    const ts = r.timestamp instanceof Date ? r.timestamp.getTime() : NaN;
    // Heart rate comes with or without a position.
    if (Number.isFinite(ts) && typeof r.heartRate === 'number' && r.heartRate > 20 && r.heartRate < 250) hr.push([ts, Math.round(r.heartRate)]);
    const la = r.positionLat, lo = r.positionLong;
    if (!Number.isFinite(ts) || typeof la !== 'number' || typeof lo !== 'number') continue;
    const p: Point = { t: ts, lat: la * SEMI, lon: lo * SEMI };
    if (Math.abs(p.lat) > 90 || Math.abs(p.lon) > 180 || ts < 0) continue;
    const alt = typeof r.enhancedAltitude === 'number' ? r.enhancedAltitude : r.altitude;
    if (typeof alt === 'number' && Number.isFinite(alt)) p.alt = alt;
    const spd = typeof r.enhancedSpeed === 'number' ? r.enhancedSpeed : r.speed;
    if (typeof spd === 'number' && Number.isFinite(spd) && spd >= 0) p.spd = spd;
    out.push(p);
  }
  // The activity's own totals; several activities in one file add up.
  const sessions = (messages as { sessionMesgs?: Array<Record<string, unknown>> }).sessionMesgs ?? [];
  let calories: number | null = null, effort: number | null = null;
  for (const s of sessions) {
    if (typeof s.totalCalories === 'number' && s.totalCalories > 0) calories = (calories ?? 0) + Math.round(s.totalCalories);
    if (typeof s.totalTrainingEffect === 'number' && s.totalTrainingEffect >= 0 && s.totalTrainingEffect <= 5) effort = Math.max(effort ?? 0, s.totalTrainingEffect);
  }
  return { points: out, hr, calories, effort };
}

/**
 * Keeps a file's heart rate, calories and effort for each ride day its
 * points went to (0.9.10). A reading belongs to the day of the track point
 * nearest in time (within a minute); calories and effort go to the day with
 * the most of the file's points. Returns the days that changed.
 */
function keepWatchBody(db: DB, rider: RiderRow, sha: string, body: FitBody, start: number, end: number): Array<{ trip_id: string; day: string }> {
  if (!body.hr.length && body.calories == null && body.effort == null) return [];
  const pts = db.prepare(
    "SELECT t, trip_id, day FROM points WHERE rider_id = ? AND src = ? AND t >= ? AND t <= ? AND trip_id != '' ORDER BY t",
  ).all(rider.id, SRC.garmin, start - 60_000, end + 60_000) as Array<{ t: number; trip_id: string; day: string }>;
  if (!pts.length) return [];
  type Acc = { trip_id: string; day: string; points: number; sum: number; n: number; max: number | null; maxT: number | null };
  const acc = new Map<string, Acc>();
  const at = (p: { trip_id: string; day: string }) => {
    const k = `${p.trip_id}/${p.day}`;
    return acc.get(k) ?? acc.set(k, { trip_id: p.trip_id, day: p.day, points: 0, sum: 0, n: 0, max: null, maxT: null }).get(k)!;
  };
  for (const p of pts) at(p).points++;
  let j = 0;
  for (const [t, bpm] of [...body.hr].sort((a, b) => a[0] - b[0])) {
    while (j + 1 < pts.length && Math.abs(pts[j + 1].t - t) <= Math.abs(pts[j].t - t)) j++;
    if (Math.abs(pts[j].t - t) > 60_000) continue;
    const a = at(pts[j]);
    a.sum += bpm; a.n++;
    if (a.max === null || bpm > a.max) { a.max = bpm; a.maxT = t; }
  }
  const main = [...acc.values()].sort((a, b) => b.points - a.points)[0];
  const ins = db.prepare(
    `INSERT INTO watch_days (rider_id, sha256, trip_id, day, hr_sum, hr_n, hr_max, hr_max_t, calories, effort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(rider_id, sha256, trip_id, day) DO NOTHING`,
  );
  const changed: Array<{ trip_id: string; day: string }> = [];
  db.transaction(() => {
    for (const a of acc.values()) {
      const isMain = a === main;
      if (!a.n && !(isMain && (body.calories != null || body.effort != null))) continue;
      const r = ins.run(rider.id, sha, a.trip_id, a.day, a.sum, a.n, a.max, a.maxT, isMain ? body.calories : null, isMain ? body.effort : null);
      if (r.changes) changed.push({ trip_id: a.trip_id, day: a.day });
    }
  })();
  return changed;
}

/**
 * Imports a FIT file. Points are keyed by rider, source and time, so running
 * the same file again stores nothing twice; that is what makes it idempotent.
 * A file is remembered only once it stored something, so a file sent before
 * its trip existed can be sent again later.
 */
export function importFit(db: DB, ingest: Ingest, hub: Hub, rider: RiderRow, bytes: Buffer, processor?: Processor): FitImportResult {
  const sha = createHash('sha256').update(bytes).digest('hex');
  const { points, ...body } = readFitAll(bytes);
  if (!points.length) throw new FitError('The file has no positions.');
  let start = Infinity, end = -Infinity;
  for (const p of points) { if (p.t < start) start = p.t; if (p.t > end) end = p.t; }
  const r = ingest.storePoints(rider, SRC.garmin, points);
  const prior = db.prepare('SELECT result FROM fit_imports WHERE rider_id = ? AND sha256 = ?').get(rider.id, sha) as { result: string } | undefined;
  // Heart rate, calories and effort (0.9.10), also from a file sent before
  // they were kept: its days are read again so the numbers show.
  const watchDays = keepWatchBody(db, rider, sha, body, start, end);
  const known = new Set([...r.touched.values()].map((t) => `${t.tripId}/${t.day}`));
  for (const d of watchDays) {
    if (known.has(`${d.trip_id}/${d.day}`)) continue;
    processor?.runNow({ tripId: d.trip_id, day: d.day, riderId: rider.id, groupId: rider.group_id });
    hub.broadcast(rider.group_id, { type: 'day_updated', trip_id: d.trip_id, date: d.day, rider_id: rider.id });
  }
  if (r.accepted === 0 && r.duplicates > 0) {
    const base: StoredResult = prior
      ? { ...(JSON.parse(prior.result) as StoredResult), duplicate: true }
      : { import_id: randomUUID(), points: 0, dropped: r.dropped + r.rejected, start, end, duplicate: true };
    return { ...base, days: fitDays(db, rider, start, end, processor) };
  }
  // Fixes with a broken time or accuracy count as dropped here (FIT results have no `rejected`).
  const result: StoredResult = { import_id: randomUUID(), points: r.accepted, dropped: r.dropped + r.rejected, start, end, duplicate: false };
  if (r.accepted > 0) {
    db.prepare(
      `INSERT INTO fit_imports (id, rider_id, sha256, result, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(rider_id, sha256) DO UPDATE SET id = excluded.id, result = excluded.result, created_at = excluded.created_at`,
    ).run(result.import_id, rider.id, sha, JSON.stringify(result), Date.now());
  }
  for (const t of r.touched.values()) hub.broadcast(t.groupId, { type: 'day_updated', trip_id: t.tripId, date: t.day, rider_id: t.riderId });
  return { ...result, days: fitDays(db, rider, start, end, processor) };
}

/**
 * The ride days the file's points went to, each processed now (so the
 * answer carries runs and vertical). The numbers are the watch's own, the
 * same as phone vs watch shows; the day's totals also count the phone.
 */
function fitDays(db: DB, rider: RiderRow, start: number, end: number, processor?: Processor): FitDay[] {
  const days = db.prepare(
    "SELECT DISTINCT trip_id, day FROM points WHERE rider_id = ? AND src = ? AND t >= ? AND t <= ? AND trip_id != '' ORDER BY day, trip_id",
  ).all(rider.id, SRC.garmin, start, end) as Array<{ trip_id: string; day: string }>;
  const stats = db.prepare('SELECT run_count, vertical_m, processed_seq FROM day_stats WHERE rider_id = ? AND trip_id = ? AND day = ?');
  const newest = db.prepare('SELECT MAX(seq) AS s FROM points WHERE rider_id = ? AND trip_id = ? AND day = ?');
  // Kept only when the day has phone points too; otherwise the day is the watch's.
  const own = db.prepare('SELECT stats FROM source_days WHERE rider_id = ? AND trip_id = ? AND day = ? AND src = ?');
  return days.map((d) => {
    let st = stats.get(rider.id, d.trip_id, d.day) as { run_count: number; vertical_m: number; processed_seq: number } | undefined;
    const s = (newest.get(rider.id, d.trip_id, d.day) as { s: number | null }).s ?? 0;
    if (processor && (!st || st.processed_seq < s)) {
      processor.runNow({ tripId: d.trip_id, day: d.day, riderId: rider.id, groupId: rider.group_id });
      st = stats.get(rider.id, d.trip_id, d.day) as typeof st;
    }
    const w = own.get(rider.id, d.trip_id, d.day, SRC.garmin) as { stats: string } | undefined;
    const shown = w ? (JSON.parse(w.stats) as { run_count: number; vertical_m: number }) : st;
    return { trip_id: d.trip_id, date: d.day, run_count: shown?.run_count ?? 0, vertical_m: shown?.vertical_m ?? 0 };
  });
}
