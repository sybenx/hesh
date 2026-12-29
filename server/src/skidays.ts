// Ski days (contract 0.9.32): one person sets a mountain, the days and who is
// going. On those days the group sees roughly how far each of them is, from
// when they leave where they started the day until they are back there; each
// has their own whole drive to look back on. Any other day, or anyone else:
// nothing about where they are, unless they skied that day.
import type { AroundPlaces } from './around.js';
import type { Drive, Heading, LastSeen, Point, SkiDay } from './contract.js';
import type { DB } from './db.js';
import { ApiError } from './errors.js';
import type { Filing } from './filing.js';
import { haversine } from './geo.js';
import type { Hub } from './hub.js';
import type { Store } from './store.js';
import { addDays, isDate, localDate } from './time.js';

const HOUR_MS = 3600_000;
/** A day runs from 4 AM to 4 AM: a late drive home belongs to the day before. */
const DAY_START_MS = 4 * HOUR_MS;
const MAX_SKI_DAYS = 100;
/** Farther than this (m) from where they started the day: they have left. */
const LEFT_M = 700;
/** This close (m) again: they are back. */
const BACK_M = 300;
/** The first position of the day at this speed (m/s) is on the road, not where they started. */
const DRIVING_MPS = 6;
/** Phones that send only distances: this much (m) closer to the mountain is having left. */
const LEFT_BY_DISTANCE_M = 1500;
/** The speed behind "about 40 min" is averaged over this long... */
const WINDOW_MS = 30 * 60_000;
/** ...and slower than this (m/s) is a stop: no time is given. */
const STEADY_MPS = 2;
/** Nothing heard for this long: no word on how far they are. */
const QUIET_MS = 45 * 60_000;
/** A rough position counts as this much (m) nearer at most. */
const MAX_SLACK_M = 500;
/** This much (m) farther from where the day started than the mountain is: going somewhere else. */
const ELSEWHERE_M = 20_000;
/** Staying within this (m) for this long is a stop on your own drive. */
const STOP_M = 150;
const STOP_MS = 5 * 60_000;

/** Meters left to where they are heading, when. */
interface Report { t: number; m: number }

interface DriveRow {
  rider_id: string;
  day: string;
  resort_id: string;
  home_lat: number | null;
  home_lon: number | null;
  /** The first distance to the mountain of the day, for phones that send only distances. */
  start_m: number | null;
  left_at: number | null;
  reached_at: number | null;
  /** Last heard on the mountain. */
  on_at: number | null;
  back_at: number | null;
  /** Report[] JSON on the current way (up, or back). */
  reports: string;
}

/** What the group may see of where a rider is off the mountain. */
export interface OffMountain {
  /** Going today, or skied today. */
  shown: boolean;
  /** Going today: worked out from their drive, instead of the phone's own reports. */
  drive?: Pick<LastSeen, 'heading' | 'back_at'>;
}

export const HIDDEN: OffMountain = { shown: false };

export class SkiDays {
  private cache = new Map<string, SkiDay[]>();
  /** Called after a change, so the group sees or stops seeing people right away. */
  onChange: (groupId: string) => void = () => {};

  constructor(
    private db: DB,
    private store: Store,
    private hub: Hub,
    private filing: Filing,
    private around: Pick<AroundPlaces, 'to'>,
  ) {}

  private all(groupId: string): SkiDay[] {
    let l = this.cache.get(groupId);
    if (!l) {
      l = (this.db.prepare('SELECT id, resort_id, dates, rider_ids FROM ski_days WHERE group_id = ? ORDER BY created_at, id').all(groupId) as Array<{ id: string; resort_id: string; dates: string; rider_ids: string }>)
        .map((r) => ({ id: r.id, resort_id: r.resort_id, dates: JSON.parse(r.dates) as string[], rider_ids: JSON.parse(r.rider_ids) as string[] }))
        .sort((a, b) => (a.dates[0] < b.dates[0] ? -1 : a.dates[0] > b.dates[0] ? 1 : 0));
      this.cache.set(groupId, l);
    }
    return l;
  }

  /** From yesterday on, only people still in the group and mountains still here. */
  list(groupId: string, now = Date.now()): SkiDay[] {
    const riders = new Set(this.store.ridersOf(groupId).map((r) => r.id));
    return this.all(groupId)
      .filter((d) => {
        const r = this.store.getResort(d.resort_id);
        return !!r && d.dates[d.dates.length - 1] >= addDays(localDate(now, r.timezone), -1);
      })
      .map((d) => ({ ...d, rider_ids: d.rider_ids.filter((id) => riders.has(id)) }))
      .filter((d) => d.rider_ids.length > 0);
  }

  put(groupId: string, riderId: string, body: SkiDay): SkiDay {
    const id = body.id.toLowerCase();
    const resort = this.store.getResort(body.resort_id.toLowerCase());
    if (!resort) throw new ApiError(422, 'invalid', 'No such mountain.', { resort_id: 'unknown' });
    const dates = [...new Set(body.dates)].sort();
    if (!dates.every(isDate)) throw new ApiError(422, 'invalid', 'Those are not real dates.', { dates: 'must be real dates' });
    const inGroup = new Set(this.store.ridersOf(groupId).map((r) => r.id));
    const rider_ids = [...new Set(body.rider_ids.map((r) => r.toLowerCase()))];
    if (!rider_ids.every((r) => inGroup.has(r))) throw new ApiError(422, 'invalid', 'Someone picked is not in the group.', { rider_ids: 'must be in the group' });
    const had = this.db.prepare('SELECT group_id FROM ski_days WHERE id = ?').get(id) as { group_id: string } | undefined;
    if (had && had.group_id !== groupId) throw new ApiError(404, 'not_found', 'No such ski day.');
    if (!had && this.list(groupId).length >= MAX_SKI_DAYS) throw new ApiError(422, 'invalid', `A group can have ${MAX_SKI_DAYS} ski days. Remove one first.`);
    this.db.prepare(
      `INSERT INTO ski_days (id, group_id, resort_id, dates, rider_ids, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET resort_id = excluded.resort_id, dates = excluded.dates, rider_ids = excluded.rider_ids`,
    ).run(id, groupId, resort.id, JSON.stringify(dates), JSON.stringify(rider_ids), riderId, Date.now());
    this.changed(groupId);
    return { id, resort_id: resort.id, dates, rider_ids };
  }

  remove(groupId: string, rawId: string): void {
    const r = this.db.prepare('DELETE FROM ski_days WHERE id = ? AND group_id = ?').run(rawId.toLowerCase(), groupId);
    if (!r.changes) throw new ApiError(404, 'not_found', 'No such ski day.');
    this.changed(groupId);
  }

  private changed(groupId: string): void {
    this.cache.delete(groupId);
    const ski_days = this.list(groupId);
    // Never to a watcher without the group's token.
    this.hub.broadcastEach(groupId, (c) => (c.riderId ? { type: 'ski_days', ski_days } : null));
    this.onChange(groupId);
  }

  /** The ski day this rider is on at `t`, and which date it counts as. */
  on(riderId: string, groupId: string, t = Date.now()): { resortId: string; day: string } | null {
    for (const d of this.all(groupId)) {
      if (!d.rider_ids.includes(riderId)) continue;
      const r = this.store.getResort(d.resort_id);
      if (!r) continue;
      const day = localDate(t - DAY_START_MS, r.timezone);
      if (d.dates.includes(day)) return { resortId: r.id, day };
    }
    return null;
  }

  /** Whether this rider's phone should send positions all the way: from the day before, since phones ask only now and then. */
  far(riderId: string, groupId: string, now = Date.now()): boolean {
    return !!this.on(riderId, groupId, now) || !!this.on(riderId, groupId, now + 24 * HOUR_MS);
  }

  offMountain(riderId: string, groupId: string, now = Date.now()): OffMountain {
    const on = this.on(riderId, groupId, now);
    if (on) return { shown: true, drive: this.view(this.row(riderId, on.day), now) };
    const skied = this.filing.riderTripOn(riderId, groupId, now) ?? this.filing.riderTripOn(riderId, groupId, now - DAY_START_MS);
    return skied ? { shown: true } : HIDDEN;
  }

  // ---------------------------------------------------------------- the drive

  private row(riderId: string, day: string): DriveRow | undefined {
    return this.db.prepare('SELECT * FROM drives WHERE rider_id = ? AND day = ?').get(riderId, day) as DriveRow | undefined;
  }

  private view(d: DriveRow | undefined, now: number): Pick<LastSeen, 'heading' | 'back_at'> {
    if (!d) return {};
    if (d.back_at !== null) return { back_at: d.back_at };
    const reports = JSON.parse(d.reports) as Report[];
    const last = reports[reports.length - 1];
    if (d.left_at === null || !last || now - last.t > QUIET_MS) return {};
    const heading: Heading = { direction: d.reached_at === null ? 'toward' : 'back', resort_id: d.resort_id, t: last.t };
    // Phones that send only distances don't say how far home is.
    if (last.m >= 0) {
      heading.distance_m = Math.round(last.m);
      const first = reports[0];
      const dt = (last.t - first.t) / 1000;
      const v = dt > 0 ? (first.m - last.m) / dt : 0;
      if (v >= STEADY_MPS) heading.eta_s = Math.round(last.m / v);
    }
    return { heading };
  }

  /**
   * A position (or, from a phone with old settings, only a distance) of a
   * rider on a ski day. `onMountain`: they are riding there.
   */
  take(riderId: string, on: { resortId: string; day: string }, at: { t: number; p?: Point; m?: number; onMountain?: boolean }): void {
    this.sweep(riderId, on.day);
    const { t, p } = at;
    const m = p ? this.around.to(on.resortId, p.lon, p.lat) : at.m ?? null;
    let d = this.row(riderId, on.day);
    if (d && d.resort_id !== on.resortId) d = { ...d, resort_id: on.resortId, reports: '[]' };
    d ??= {
      rider_id: riderId, day: on.day, resort_id: on.resortId, home_lat: null, home_lon: null, start_m: null,
      left_at: null, reached_at: null, on_at: null, back_at: null, reports: '[]',
    };
    const first = d.home_lat === null && d.left_at === null && d.reached_at === null;
    if (first && p && !at.onMountain) {
      // Already on the road when first heard: where they started is not known.
      if ((p.spd ?? 0) >= DRIVING_MPS) d.left_at = t;
      else { d.home_lat = p.lat; d.home_lon = p.lon; }
    }
    if (m !== null) d.start_m ??= m;
    const homeM = p && d.home_lat !== null ? haversine(p.lat, p.lon, d.home_lat, d.home_lon!) : null;
    const slack = Math.min(p?.acc ?? 0, MAX_SLACK_M);
    // Checked out and driving on from the mountain: not on the way to where the day started.
    const elsewhere = homeM !== null && homeM > (d.start_m ?? 0) + ELSEWHERE_M;

    if (d.back_at === null) {
      if (at.onMountain || (m !== null && m <= 0)) {
        if (d.reached_at === null) d.reports = '[]';
        // Slept at the mountain: they never drove there.
        if (at.onMountain || d.left_at !== null || homeM === null || homeM > LEFT_M + slack) d.reached_at ??= t;
        if (d.reached_at !== null) { d.left_at ??= t; d.on_at = t; d.reports = '[]'; }
      } else if (d.left_at === null) {
        const gone = homeM !== null ? homeM > LEFT_M + slack : !p && m !== null && d.start_m! - m > LEFT_BY_DISTANCE_M;
        if (gone) { d.left_at = t; d.reports = '[]'; }
      } else if (homeM !== null && homeM <= BACK_M + slack) {
        if (d.reached_at !== null) d.back_at = t;
        // Out for milk and home again: they haven't left yet.
        else { d.left_at = null; d.reports = '[]'; }
      }
      if (d.left_at !== null && d.back_at === null && !at.onMountain) {
        // Up: how far the mountain is. Back: how far home is (-1 when that isn't known).
        const left = d.reached_at === null ? m : elsewhere ? -1 : homeM ?? -1;
        if (left !== null) {
          const list = (JSON.parse(d.reports) as Report[]).filter((r) => r.t < t && t - r.t <= WINDOW_MS && (r.m >= 0) === (left >= 0));
          d.reports = JSON.stringify([...list, { t, m: Math.round(left) }].slice(-60));
        }
      }
      if (p && !at.onMountain) {
        this.db.prepare('INSERT OR IGNORE INTO drive_points (rider_id, day, t, lat, lon, acc) VALUES (?, ?, ?, ?, ?, ?)').run(riderId, on.day, t, p.lat, p.lon, p.acc ?? null);
      }
    }
    this.db.prepare(
      `INSERT OR REPLACE INTO drives (rider_id, day, resort_id, home_lat, home_lon, start_m, left_at, reached_at, on_at, back_at, reports)
       VALUES (@rider_id, @day, @resort_id, @home_lat, @home_lon, @start_m, @left_at, @reached_at, @on_at, @back_at, @reports)`,
    ).run(d);
  }

  /** Days before `day` on which they never reached a mountain: that drive is thrown away. */
  private sweep(riderId: string | null, day: string): void {
    const gone = this.db.prepare(
      `SELECT rider_id, day FROM drives WHERE day < ? AND reached_at IS NULL${riderId ? ' AND rider_id = ?' : ''}`,
    ).all(...(riderId ? [day, riderId] : [day])) as Array<{ rider_id: string; day: string }>;
    for (const g of gone) {
      this.db.prepare('DELETE FROM drive_points WHERE rider_id = ? AND day = ?').run(g.rider_id, g.day);
      this.db.prepare('DELETE FROM drives WHERE rider_id = ? AND day = ?').run(g.rider_id, g.day);
    }
  }

  /** The same for everyone, now and then: a phone may not be heard from again. */
  sweepAll(now = Date.now()): void {
    // A whole day behind, so it is over in every timezone.
    this.sweep(null, new Date(now - 36 * HOUR_MS).toISOString().slice(0, 10));
  }

  /** A rider's own drive, once they reached the mountain. */
  drive(riderId: string, day: string): Drive | null {
    const d = this.row(riderId, day);
    if (!d || d.reached_at === null) return null;
    const pts = (this.db.prepare('SELECT t, lat, lon, acc FROM drive_points WHERE rider_id = ? AND day = ? ORDER BY t').all(riderId, day) as Array<{ t: number; lat: number; lon: number; acc: number | null }>);
    // From just before leaving, so the line starts at the door.
    const before = pts.filter((p) => p.t < (d.left_at ?? 0)).pop();
    const up = pts.filter((p) => p.t >= (before?.t ?? d.left_at ?? 0) && p.t <= d.reached_at!);
    const back = pts.filter((p) => p.t >= (d.on_at ?? d.reached_at!) && p.t > d.reached_at!);
    const legs = [up, back].filter((l) => l.length > 1);
    if (!legs.length) return null;
    const out: Drive = {
      date: day, resort_id: d.resort_id,
      legs: legs.map((l) => l.map((p) => ({ t: p.t, lat: p.lat, lon: p.lon }))),
      stops: legs.flatMap((l) => stopsOf(l)).filter((s) => d.home_lat === null || haversine(s.lat, s.lon, d.home_lat, d.home_lon!) > LEFT_M),
    };
    if (d.left_at !== null && up.length > 1) out.left_at = d.left_at;
    if (d.back_at !== null) out.back_at = d.back_at;
    return out;
  }
}

/** Where they stayed put for a while, from the drive's positions in order. */
export function stopsOf(pts: Array<{ t: number; lat: number; lon: number }>): Drive['stops'] {
  const out: Drive['stops'] = [];
  for (let i = 0; i < pts.length;) {
    let j = i;
    while (j + 1 < pts.length && haversine(pts[i].lat, pts[i].lon, pts[j + 1].lat, pts[j + 1].lon) <= STOP_M) j++;
    if (pts[j].t - pts[i].t >= STOP_MS) out.push({ lat: pts[i].lat, lon: pts[i].lon, start: pts[i].t, end: pts[j].t });
    i = j + 1;
  }
  return out;
}
