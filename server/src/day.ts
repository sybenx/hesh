// GET /api/trips/{id}/days/{date}: everything the timeline needs for one day.
import type { DB } from './db.js';
import type { Day, DayCompare, DayStats, Event, LastSeen, Segment, Spot, Track } from './contract.js';
import { HIDDEN, type OffMountain } from './skidays.js';
import { eventView, lastSeenView, type EventRow, type Ingest, type LastSeenRow } from './ingest.js';
import type { Filing } from './filing.js';
import type { RiderRow, Store, TripRow } from './store.js';
import { dayMoments } from './moments.js';
import { dayNotes } from './notes.js';
import { localDate } from './time.js';

interface PtRow { rider_id: string; src: number; t: number; lat: number; lon: number; alt: number | null; spd: number | null }

export interface DayMedia { media: Day['media']; removed: string[]; zipUrl: string | null }

/** Who is reading (0.9.10): a rider of this group, or nobody (a link watcher, another group). */
export interface Reader { riderId: string | null; groupId: string | null }
const NOBODY: Reader = { riderId: null, groupId: null };

/** A rider-day's watch numbers, summed over every imported file (0.9.10). */
interface WatchRow { trip_id: string; day: string; rider_id: string; s: number; n: number; hr_max: number | null; hr_max_t: number | null; cal: number | null; effort: number | null }
const WATCH_COLS = 'trip_id, day, rider_id, SUM(hr_sum) AS s, SUM(hr_n) AS n, MAX(hr_max) AS hr_max, hr_max_t, SUM(calories) AS cal, MAX(effort) AS effort';

/**
 * Heart rate, calories and effort onto a day's totals: only for readers of
 * the rider's group, and only to the rider themself when they turned
 * sharing off.
 */
function withWatch(st: DayStats, w: WatchRow | undefined, rider: RiderRow | undefined, reader: Reader): DayStats {
  if (!w || !rider || reader.groupId !== rider.group_id) return st;
  if (rider.share_hr === 0 && reader.riderId !== rider.id) return st;
  if (w.n > 0) {
    st.heart_rate_avg_bpm = Math.round(w.s / w.n);
    if (w.hr_max != null) st.heart_rate_max_bpm = w.hr_max;
    if (w.hr_max_t != null) st.heart_rate_max_t = w.hr_max_t;
  }
  if (w.cal != null) st.calories_kcal = w.cal;
  if (w.effort != null) st.effort = Math.round(w.effort * 10) / 10;
  return st;
}

export function buildDay(db: DB, store: Store, trip: TripRow, date: string, cursor: number, since: number | null, riderFilter: string | null, now = Date.now(), media: DayMedia = { media: [], removed: [], zipUrl: null }, reader: Reader = NOBODY, spots: Spot[] = [], off: (riderId: string) => OffMountain = () => HIDDEN): Day {
  const resort = store.getResort(trip.resort_id)!;
  const group = store.getGroup(trip.group_id)!;
  const riders = store.ridersOf(group.id);
  const rf = riderFilter ? ' AND rider_id = @rider' : '';
  const sf = since !== null ? ' AND seq > @since' : '';
  const params = { trip: trip.id, day: date, rider: riderFilter, since };

  // Tracks, columnar per rider. On a top-up, a rider whose track lost fixes
  // since the cursor (processing replaced them) gets the whole day, `full`.
  const fullRiders = new Set<string>(since === null ? [] : (db.prepare(
    `SELECT rider_id FROM day_stats WHERE trip_id = @trip AND day = @day${rf} AND reset_seq > @since`,
  ).all(params) as Array<{ rider_id: string }>).map((r) => r.rider_id));
  const cols = 'rider_id, src, t, lat, lon, COALESCE(alt_best, alt) AS alt, spd';
  let pts = (db.prepare(
    `SELECT ${cols} FROM points WHERE trip_id = @trip AND day = @day AND merged = 1${rf}${sf} ORDER BY rider_id, t, src`,
  ).all(params) as PtRow[]).filter((p) => !fullRiders.has(p.rider_id));
  if (fullRiders.size) {
    const whole = db.prepare(`SELECT ${cols} FROM points WHERE trip_id = @trip AND day = @day AND merged = 1 AND rider_id = @r ORDER BY t, src`);
    for (const r of fullRiders) pts = pts.concat(whole.all({ ...params, r }) as PtRow[]);
    pts.sort((a, b) => (a.rider_id < b.rider_id ? -1 : a.rider_id > b.rider_id ? 1 : a.t - b.t || a.src - b.src));
  }
  const tracks: Track[] = [];
  let cur: Track | null = null;
  for (const p of pts) {
    if (!cur || cur.rider_id !== p.rider_id) {
      cur = { rider_id: p.rider_id, t: [], lat: [], lon: [], alt: [], spd: [], src: [] };
      if (fullRiders.has(p.rider_id)) cur.full = true;
      tracks.push(cur);
    }
    cur.t.push(p.t); cur.lat.push(p.lat); cur.lon.push(p.lon); cur.alt.push(p.alt); cur.spd.push(p.spd); cur.src.push(p.src);
  }
  // A replaced track with nothing left still has to reach the map as empty.
  for (const r of fullRiders) {
    if (!tracks.some((x) => x.rider_id === r)) tracks.push({ rider_id: r, full: true, t: [], lat: [], lon: [], alt: [], spd: [], src: [] });
  }

  const events: Event[] = (db.prepare(
    `SELECT id, rider_id, t, type, airtime_ms, state, reason, low_power, fault FROM events
     WHERE trip_id = @trip AND day = @day${rf}${sf} ORDER BY t`,
  ).all(params) as EventRow[]).map(eventView);

  // Segments and stats in full for every rider with anything new.
  let statRiders: Set<string> | null = null;
  if (since !== null) {
    statRiders = new Set<string>();
    for (const t of tracks) statRiders.add(t.rider_id);
    for (const e of events) statRiders.add(e.rider_id);
    for (const r of db.prepare(`SELECT rider_id FROM day_stats WHERE trip_id = @trip AND day = @day${rf} AND seq > @since`).all(params) as Array<{ rider_id: string }>) statRiders.add(r.rider_id);
  }
  const keep = (id: string) => !statRiders || statRiders.has(id);

  const allSegments = (db.prepare(
    `SELECT rider_id, type, start, "end", osm_id, name, difficulty, vertical_m, distance_m, top_speed_mps, trails, stops FROM segments
     WHERE trip_id = @trip AND day = @day${rf} ORDER BY rider_id, idx`,
  ).all(params) as Array<Omit<Segment, 'trails' | 'stops'> & { trails: string | null; stops: string | null }>).map(segmentOf);
  const segments = allSegments.filter((s) => keep(s.rider_id));
  const segsOf = new Map<string, Segment[]>();
  for (const s of allSegments) {
    const list = segsOf.get(s.rider_id) ?? [];
    list.push(s);
    segsOf.set(s.rider_id, list);
  }

  const statRows = db.prepare(`SELECT * FROM day_stats WHERE trip_id = @trip AND day = @day${rf}`).all(params) as Array<{
    rider_id: string; vertical_m: number; distance_m: number; top_speed_mps: number; run_count: number; named_runs: string; biggest_air_ms: number | null; processed_until: number;
  }>;
  const watch = new Map((db.prepare(`SELECT ${WATCH_COLS} FROM watch_days WHERE trip_id = @trip AND day = @day${rf} GROUP BY rider_id`).all(params) as WatchRow[]).map((w) => [w.rider_id, w]));
  const riderById = new Map(riders.map((r) => [r.id, r]));
  const stats: DayStats[] = statRows.filter((s) => keep(s.rider_id)).map((s) => withWatch({
    rider_id: s.rider_id,
    vertical_m: s.vertical_m,
    distance_m: s.distance_m,
    top_speed_mps: s.top_speed_mps,
    run_count: s.run_count,
    named_runs: JSON.parse(s.named_runs) as string[],
    biggest_air_ms: s.biggest_air_ms,
    on_snow_ms: onSnowMs(segsOf.get(s.rider_id) ?? []),
  }, watch.get(s.rider_id), riderById.get(s.rider_id), reader));

  // The group side by side (0.9.9): only riders who said yes to comparing,
  // most drop first. Always whole, also on a top-up.
  const yes = new Set(riders.filter((r) => r.compare === 1).map((r) => r.id));
  const ranking = (riderFilter ? db.prepare('SELECT rider_id, vertical_m, run_count FROM day_stats WHERE trip_id = @trip AND day = @day').all(params) as typeof statRows : statRows)
    .filter((s) => yes.has(s.rider_id) && s.run_count > 0)
    .sort((a, b) => b.vertical_m - a.vertical_m || a.rider_id.localeCompare(b.rider_id))
    .map((s) => s.rider_id);

  // Phone vs watch, for riders with both sources (0.8.4); same riders as
  // `stats`. Only the reader's own (0.9.10).
  const srcRows = db.prepare(`SELECT rider_id, src, stats, segments FROM source_days WHERE trip_id = @trip AND day = @day${rf}`).all(params) as Array<{
    rider_id: string; src: number; stats: string; segments: string;
  }>;
  const sourceDay = (riderId: string, row: { stats: string; segments: string }) => {
    const segs: Segment[] = (JSON.parse(row.segments) as Array<Omit<Segment, 'rider_id'>>).map((s) => ({ rider_id: riderId, ...s }));
    const st = JSON.parse(row.stats) as Omit<DayStats, 'rider_id' | 'on_snow_ms'>;
    return { stats: { rider_id: riderId, ...st, on_snow_ms: onSnowMs(segs) }, segments: segs };
  };
  const compare: DayCompare[] = [];
  for (const s of stats) {
    if (s.rider_id !== reader.riderId) continue;
    const phone = srcRows.find((r) => r.rider_id === s.rider_id && r.src === 0);
    const watch = srcRows.find((r) => r.rider_id === s.rider_id && r.src === 1);
    if (phone && watch) compare.push({ rider_id: s.rider_id, phone: sourceDay(s.rider_id, phone), watch: sourceDay(s.rider_id, watch) });
  }

  // Segments and stats cover data up to the least-processed rider of the day.
  const withPoints = db.prepare(`SELECT DISTINCT rider_id FROM points WHERE trip_id = @trip AND day = @day${rf}`).all(params) as Array<{ rider_id: string }>;
  const until = new Map(statRows.map((s) => [s.rider_id, s.processed_until]));
  let processedUntil = withPoints.length ? Infinity : 0;
  for (const r of withPoints) processedUntil = Math.min(processedUntil, until.get(r.rider_id) ?? 0);

  const messages = (db.prepare(
    `SELECT id, rider_id, t, text, trip_id FROM messages WHERE trip_id = @trip AND day = @day${rf}${sf} ORDER BY t`,
  ).all(params) as Day['messages']);

  const day: Day = {
    trip: store.tripView(trip, now),
    date,
    cursor: String(cursor),
    riders: riders.map((r) => store.riderView(r)),
    tracks,
    segments,
    events,
    media: media.media,
    messages,
    stats,
    ranking,
    compare,
    processed_until: processedUntil === Infinity ? 0 : processedUntil,
    media_zip_url: media.zipUrl,
    // Always the whole list (0.9.8); only riders still in the group.
    moments: dayMoments(db, trip.id, date)
      .filter((m) => m.rider_ids.every((id) => riders.some((r) => r.id === id)))
      .filter((m) => !riderFilter || m.rider_ids.includes(riderFilter)),
    // "Did something new" (0.9.20): always the whole list, like moments.
    notes: dayNotes(db, trip.id, date, riderFilter),
  };
  if (since !== null) day.removed_media = media.removed;

  if (date === localDate(now, resort.timezone)) {
    const tun = store.tunables(group);
    const isToday = (t: number) => localDate(t, resort.timezone) === date;
    const rows = db.prepare(
      `SELECT l.* FROM last_seen l JOIN riders r ON r.id = l.rider_id WHERE r.group_id = ?`,
    ).all(group.id) as LastSeenRow[];
    const ls: LastSeen[] = [];
    for (const row of rows) {
      if (riderFilter && row.rider_id !== riderFilter) continue;
      if (!isToday(row.t)) continue;
      // The group's own get `away` and the rest, as on the stream: this goes over what the stream sent.
      ls.push(lastSeenView(row, tun, now, isToday, reader.groupId === group.id, spots, off(row.rider_id)));
    }
    day.last_seen = ls;
  }
  return day;
}

/** A stop between rides this long or longer (lunch) is not "on snow"; shorter ones (lift lines) are. */
export const ON_SNOW_BREAK_MS = 15 * 60_000;

/**
 * "On snow" time from one rider's segments, in order: runs and lifts, plus
 * idle stretches between two of them shorter than ON_SNOW_BREAK_MS, plus
 * walks and hops between two of them however long (0.9.4). Walking from or
 * to the car, before the first ride or after the last, does not count.
 */
export function onSnowMs(segs: Array<Pick<Segment, 'type' | 'start' | 'end'>>): number {
  const ride = (x: Pick<Segment, 'type'>) => x.type === 'run' || x.type === 'lift';
  const first = segs.findIndex(ride);
  let last = -1;
  for (let i = segs.length - 1; i >= 0; i--) if (ride(segs[i])) { last = i; break; }
  let total = 0;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const len = Math.max(0, s.end - s.start);
    if (ride(s)) { total += len; continue; }
    if (i < first || i > last) continue;
    if (s.type === 'walk' || s.type === 'hop' || len < ON_SNOW_BREAK_MS) total += len;
  }
  return total;
}

/**
 * Today's last pings for the stream snapshot: every rider of the group who
 * pinged today, at any resort or waiting for one. "Today" is in the timezone
 * of the rider's session resort, else of the resort their dot is in, else
 * `fallbackTz` (the group's current or latest trip).
 */
export function todaysLastSeen(db: DB, store: Store, ingest: Ingest, filing: Filing, groupId: string, fallbackTz: string | null, now = Date.now(), members = false): LastSeen[] {
  const group = store.getGroup(groupId)!;
  const tun = store.tunables(group);
  const rows = db.prepare(`SELECT l.* FROM last_seen l JOIN riders r ON r.id = l.rider_id WHERE r.group_id = ?`).all(groupId) as LastSeenRow[];
  const out: LastSeen[] = [];
  for (const row of rows) {
    let tz = filing.resortById(row.resort_id)?.row.timezone;
    if (!tz && row.fix) {
      const f = JSON.parse(row.fix) as { lat: number; lon: number };
      tz = filing.resortAt(f.lon, f.lat)?.row.timezone;
    }
    tz ??= fallbackTz ?? 'UTC';
    if (localDate(row.t, tz) !== localDate(now, tz)) continue;
    out.push(ingest.view(row, tun, now, members));
  }
  return out;
}

/**
 * GET /api/riders/{id}/days (0.9.10): every day this rider has runs on,
 * newest first, with their totals, for other days and personal bests.
 */
export function riderDays(db: DB, store: Store, rider: RiderRow, reader: Reader, visible: (t: TripRow) => boolean) {
  const rows = db.prepare('SELECT * FROM day_stats WHERE rider_id = ? AND run_count > 0').all(rider.id) as Array<{
    trip_id: string; day: string; vertical_m: number; distance_m: number; top_speed_mps: number; run_count: number; named_runs: string; biggest_air_ms: number | null;
  }>;
  const segs = new Map<string, Array<Pick<Segment, 'type' | 'start' | 'end'>>>();
  for (const s of db.prepare('SELECT trip_id, day, type, start, "end" FROM segments WHERE rider_id = ? ORDER BY trip_id, day, idx').all(rider.id) as Array<{ trip_id: string; day: string; type: Segment['type']; start: number; end: number }>) {
    const k = `${s.trip_id}/${s.day}`;
    (segs.get(k) ?? segs.set(k, []).get(k)!).push(s);
  }
  const watch = new Map((db.prepare(`SELECT ${WATCH_COLS} FROM watch_days WHERE rider_id = ? GROUP BY trip_id, day`).all(rider.id) as WatchRow[]).map((w) => [`${w.trip_id}/${w.day}`, w]));
  const days = [];
  for (const r of rows) {
    const trip = store.getTrip(r.trip_id);
    if (!trip || !visible(trip)) continue;
    const k = `${r.trip_id}/${r.day}`;
    const stats = withWatch({
      rider_id: rider.id, vertical_m: r.vertical_m, distance_m: r.distance_m, top_speed_mps: r.top_speed_mps, run_count: r.run_count,
      named_runs: JSON.parse(r.named_runs) as string[], biggest_air_ms: r.biggest_air_ms, on_snow_ms: onSnowMs(segs.get(k) ?? []),
    }, watch.get(k), rider, reader);
    days.push({ trip_id: r.trip_id, date: r.day, resort_name: store.getResort(trip.resort_id)?.name ?? '', stats });
  }
  days.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return { rider_id: rider.id, days };
}

/** A stored segment row as the contract has it: a run's trails and stops (0.9.17) only where stored. */
function segmentOf(r: Omit<Segment, 'trails' | 'stops'> & { trails: string | null; stops: string | null }): Segment {
  const { trails, stops, ...rest } = r;
  const s: Segment = rest;
  if (trails !== null) s.trails = JSON.parse(trails) as NonNullable<Segment['trails']>;
  if (stops !== null) s.stops = JSON.parse(stops) as NonNullable<Segment['stops']>;
  return s;
}
