// Trips build themselves (contract 0.5): every point is filed under the
// resort whose boundary plus buffer contains it, on that resort's local
// date, and each ride day joins the group's nearby trip at that resort or
// starts a new one. Nobody enters dates.
import { randomUUID } from 'node:crypto';
import type { DB } from './db.js';
import type { GeoJsonPolygon } from './contract.js';
import { TUNABLE_DEFAULTS } from './contract.js';
import { bbox, distanceToEdge, inside } from './geo.js';
import type { ResortRow, Store, TripRow } from './store.js';
import { addDays, dayRange, localDate } from './time.js';

/** Times before this are a broken clock, not a ride. */
export const EARLIEST_T = Date.UTC(2020, 0, 1);

/** A time worth filing: after 2020 and no more than a day ahead of the server. */
export function validTime(t: number, now = Date.now()): boolean {
  return Number.isFinite(t) && t >= EARLIEST_T && t <= now + 86_400_000;
}

export interface ResortGeo {
  row: ResortRow;
  boundary: GeoJsonPolygon;
  /** Bounding box grown by the buffer, for a cheap first test. */
  box: [number, number, number, number];
}

function daysApart(a: string, b: string): number {
  return Math.abs(Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000));
}

/** Local date of UTC times in one timezone, remembering the last day's range. */
export class DayCache {
  private ranges = new Map<string, [number, number, string]>();
  date(t: number, tz: string): string {
    const r = this.ranges.get(tz);
    if (r && t >= r[0] && t < r[1]) return r[2];
    const d = localDate(t, tz);
    const [s, e] = dayRange(d, tz);
    this.ranges.set(tz, [s, e, d]);
    return d;
  }
}

/** A trip gained ride days (`merged`: it absorbed another trip and its data). */
export type DaysListener = (groupId: string, tripId: string, days: Array<{ day: string; riderId: string | null }>, merged: boolean) => void;

export class Filing {
  private cache: { sig: string; list: ResortGeo[] } | null = null;
  private sigStmt;
  /** Counts merges, so callers can drop trip ids they cached. */
  merges = 0;
  onDays: DaysListener | null = null;

  constructor(private db: DB, private store: Store) {
    this.sigStmt = db.prepare('SELECT COUNT(*) AS n, MAX(updated_at) AS u FROM resorts');
  }

  /** Every resort, with geometry ready for point tests. Reloads when resorts change (the CLI runs in another process). */
  resorts(): ResortGeo[] {
    const sigRow = this.sigStmt.get() as { n: number; u: number | null };
    const sig = `${sigRow.n}|${sigRow.u}`;
    if (this.cache?.sig === sig) return this.cache.list;
    const list = this.store.listResorts().map((row) => {
      const boundary = JSON.parse(row.boundary) as GeoJsonPolygon;
      const [w, s, e, n] = bbox(boundary);
      const padLat = row.buffer_m / 111_320;
      const padLon = padLat / Math.max(0.01, Math.cos((((s + n) / 2) * Math.PI) / 180));
      return { row, boundary, box: [w - padLon, s - padLat, e + padLon, n + padLat] as [number, number, number, number] };
    });
    this.cache = { sig, list };
    return list;
  }

  resortById(id: string | undefined | null): ResortGeo | null {
    if (!id) return null;
    return this.resorts().find((r) => r.row.id === id.toLowerCase()) ?? null;
  }

  /**
   * The resort whose boundary plus buffer contains this position. Inside one
   * boundary beats being in another's buffer; among buffers, the nearest edge.
   */
  resortAt(lon: number, lat: number): ResortGeo | null {
    const insideOf: ResortGeo[] = [];
    const near: ResortGeo[] = [];
    for (const r of this.resorts()) {
      const [w, s, e, n] = r.box;
      if (lon < w || lon > e || lat < s || lat > n) continue;
      if (inside(lon, lat, r.boundary)) insideOf.push(r); else near.push(r);
    }
    // The common case, inside exactly one resort, needs no distances at all.
    if (insideOf.length === 1) return insideOf[0];
    if (insideOf.length > 1) {
      let best = insideOf[0], depth = -1;
      for (const r of insideOf) {
        const d = distanceToEdge(lon, lat, r.boundary);
        if (d > depth) { depth = d; best = r; }
      }
      return best;
    }
    let best: ResortGeo | null = null, bestD = Infinity;
    for (const r of near) {
      const d = distanceToEdge(lon, lat, r.boundary);
      if (d <= r.row.buffer_m && d < bestD) { bestD = d; best = r; }
    }
    return best;
  }

  gapDays(groupId: string): number {
    const g = this.store.getGroup(groupId);
    return (g ? this.store.tunables(g).trip_gap_days : undefined) ?? (TUNABLE_DEFAULTS.trip_gap_days as number);
  }

  /**
   * Files a ride day: the group's trip at this resort whose dates, widened by
   * trip_gap_days, cover the day (the nearer one if two do), stretched to
   * include it; otherwise a new trip. Records the day on the trip.
   */
  rideDay(groupId: string, resortId: string, day: string, riderId: string | null = null): TripRow {
    const gap = this.gapDays(groupId);
    const trips = this.db.prepare('SELECT * FROM trips WHERE group_id = ? AND resort_id = ?').all(groupId, resortId) as TripRow[];
    let best: TripRow | null = null;
    let bestDist = Infinity;
    for (const t of trips) {
      if (day < addDays(t.start_date, -gap) || day > addDays(t.end_date, gap)) continue;
      const dist = day >= t.start_date && day <= t.end_date ? 0 : day < t.start_date ? daysApart(day, t.start_date) : daysApart(day, t.end_date);
      if (dist < bestDist || (dist === bestDist && best && t.end_date > best.end_date)) { bestDist = dist; best = t; }
    }
    if (!best) {
      best = { id: randomUUID(), group_id: groupId, resort_id: resortId, start_date: day, end_date: day, created_at: Date.now() };
      this.db.prepare('INSERT INTO trips (id, group_id, resort_id, start_date, end_date, created_at) VALUES (@id, @group_id, @resort_id, @start_date, @end_date, @created_at)').run(best);
    } else if (day < best.start_date || day > best.end_date) {
      const start = day < best.start_date ? day : best.start_date;
      const end = day > best.end_date ? day : best.end_date;
      this.db.prepare('UPDATE trips SET start_date = ?, end_date = ? WHERE id = ?').run(start, end, best.id);
      best = { ...best, start_date: start, end_date: end };
    }
    if (this.addDay(best.id, day)) this.onDays?.(groupId, best.id, [{ day, riderId }], false);
    // A day that bridges two trips joins them into one.
    for (;;) {
      const keep: TripRow = best;
      const other = trips.find((t) => t.id !== keep.id && this.store.getTrip(t.id) &&
        t.start_date <= addDays(keep.end_date, gap) && t.end_date >= addDays(keep.start_date, -gap));
      if (!other) break;
      best = this.merge(keep, this.store.getTrip(other.id)!, riderId);
    }
    return best;
  }

  /**
   * Joins two trips of a group at one resort: everything filed under the
   * newer one moves to the older one, in one transaction.
   */
  merge(a: TripRow, b: TripRow, riderId: string | null = null): TripRow {
    const [keep, drop] = a.created_at < b.created_at || (a.created_at === b.created_at && a.id < b.id) ? [a, b] : [b, a];
    const moved: Array<{ day: string; riderId: string | null }> = [];
    this.db.transaction(() => {
      const riderDays = this.db.prepare('SELECT DISTINCT day, rider_id FROM points WHERE trip_id = ?').all(drop.id) as Array<{ day: string; rider_id: string }>;
      for (const r of riderDays) moved.push({ day: r.day, riderId: r.rider_id });
      for (const d of this.db.prepare('SELECT day FROM trip_days WHERE trip_id = ?').all(drop.id) as Array<{ day: string }>) {
        if (!moved.some((m) => m.day === d.day)) moved.push({ day: d.day, riderId });
      }
      for (const table of ['points', 'events', 'media', 'messages', 'notes']) {
        this.db.prepare(`UPDATE ${table} SET trip_id = ? WHERE trip_id = ?`).run(keep.id, drop.id);
      }
      for (const table of ['segments', 'day_stats', 'source_days', 'trip_days']) {
        this.db.prepare(`UPDATE OR IGNORE ${table} SET trip_id = ? WHERE trip_id = ?`).run(keep.id, drop.id);
        this.db.prepare(`DELETE FROM ${table} WHERE trip_id = ?`).run(drop.id);
      }
      // The moved days are processed again, which finds their moments again.
      this.db.prepare('DELETE FROM moments WHERE trip_id = ?').run(drop.id);
      const start = keep.start_date < drop.start_date ? keep.start_date : drop.start_date;
      const end = keep.end_date > drop.end_date ? keep.end_date : drop.end_date;
      this.db.prepare('UPDATE trips SET start_date = ?, end_date = ? WHERE id = ?').run(start, end, keep.id);
      this.db.prepare('DELETE FROM trips WHERE id = ?').run(drop.id);
    })();
    this.merges++;
    this.onDays?.(keep.group_id, keep.id, moved, true);
    return this.store.getTrip(keep.id)!;
  }

  /** Records a ride day; true when it is new. */
  addDay(tripId: string, day: string): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO trip_days (trip_id, day) VALUES (?, ?)').run(tripId, day).changes > 0;
  }

  hasDay(tripId: string, day: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM trip_days WHERE trip_id = ? AND day = ?').get(tripId, day);
  }

  /** The group's trips that have the local date of `t` as a ride day, with that date. */
  tripsOn(groupId: string, t: number, resortId?: string): Array<{ trip: TripRow; day: string }> {
    const out: Array<{ trip: TripRow; day: string }> = [];
    for (const trip of this.store.tripsOf(groupId)) {
      if (resortId && trip.resort_id !== resortId) continue;
      const r = this.store.getResort(trip.resort_id);
      if (!r) continue;
      const day = localDate(t, r.timezone);
      if (this.hasDay(trip.id, day)) out.push({ trip, day });
    }
    return out;
  }

  riderActive(riderId: string, tripId: string, day: string): boolean {
    return !!this.db.prepare(
      'SELECT 1 FROM points WHERE trip_id = ? AND day = ? AND rider_id = ? UNION ALL SELECT 1 FROM events WHERE trip_id = ? AND day = ? AND rider_id = ? LIMIT 1',
    ).get(tripId, day, riderId, tripId, day, riderId);
  }

  /** The trip the rider is on at `t`: a ride day where they have points or events. */
  riderTripOn(riderId: string, groupId: string, t: number, resortId?: string): { trip: TripRow; day: string } | null {
    return this.tripsOn(groupId, t, resortId).find((x) => this.riderActive(riderId, x.trip.id, x.day)) ?? null;
  }

  /** The group's current trip with the latest data: someone rode there today. */
  currentTrip(groupId: string, now = Date.now()): TripRow | null {
    return this.currentTripOn(groupId, now)?.trip ?? null;
  }

  /** The group's trip with a ride day on the local date of `t` (latest data if several), with that date. */
  currentTripOn(groupId: string, t: number): { trip: TripRow; day: string } | null {
    let best: { trip: TripRow; day: string; last: number } | null = null;
    for (const { trip, day } of this.tripsOn(groupId, t)) {
      const last = (this.db.prepare('SELECT MAX(t) AS m FROM points WHERE trip_id = ? AND day = ?').get(trip.id, day) as { m: number | null }).m ?? 0;
      if (!best || last > best.last) best = { trip, day, last };
    }
    return best ? { trip: best.trip, day: best.day } : null;
  }
}
