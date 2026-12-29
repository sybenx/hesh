// Storing what trackers send: points, events and live pings. Points are
// filed under the resort that contains them, on its local date, which builds
// the group's trips (see filing.ts); points in no resort are dropped.
import type { DB, Seq } from './db.js';
import type { BatchResult, Event, EventIn, FarReport, Heading, LastSeen, LiveActivity, NearPlace, Point, PressureReading, Spot, StopReason, TrackerState, Tunables } from './contract.js';
import { TUNABLE_DEFAULTS } from './contract.js';
import { validator } from './contract.js';
import { haversine } from './geo.js';
import { DayCache, validTime, type Filing, type ResortGeo } from './filing.js';
import type { Hub } from './hub.js';
import type { Processor } from './processor.js';
import type { GroupRow, RiderRow, Store } from './store.js';
import { localDate } from './time.js';
import { P } from './processing/params.js';
import { recomputeTrip } from './admin.js';
import { AroundPlaces, nearPlace } from './around.js';
import { spotAt, type Spots } from './spots.js';
import { HIDDEN, type OffMountain, type SkiDays } from './skidays.js';
import { dayOverAt, LiveMatcher, PREV_MAX_MS, PREV_MIN_MS, speedOf, type PrevFix } from './live.js';

export const SRC = { phone: 0, garmin: 1, owntracks: 2 } as const;
export type SrcCode = 0 | 1 | 2;
export const SRC_NAME = ['phone', 'garmin', 'owntracks'] as const;

/** An event with no resort and no ride day yet waits this long for the rider's first point. */
const PENDING_EVENT_MS = 10 * 60_000;
/** Events newer than this go out on the stream one by one; older ones as a day update. */
const LIVE_EVENT_WINDOW_MS = 10 * 60_000;
/** OwnTracks counts as moving above this speed or this far from where it stopped. */
const OT_MOVING_MPS = 1.0;
const OT_MOVING_M = 30;
/** No ping for this long starts a new recording ("Recording since"), even without a stop. */
const SESSION_GAP_MS = 6 * 3600_000;
/** A drive-by also takes data from this long before the arrival ping (the phone arrived a little before sending it). */
const DRIVE_BY_LEAD_MS = 60_000;
/** Marks points and events kept but filed under no ride day (a drive-by, contract 0.8.2). */
export const NO_TRIP = '';

/** A distances-only report this soon after a position (0.9.25) takes nothing away from it... */
const FAR_AS_NEW_MS = 3 * 60_000;
/** ...nor does a later one about as far from the mountain (m): they are still there. */
const SAME_DISTANCE_M = 150;
/** A position this far (m) past the zone's edge still counts as in it: phones measure a little differently. */
const ZONE_SLACK_M = 1000;
/** Slower than this (m/s) is standing at a named place, not skiing past it. */
const STANDING_MPS = 1.5;

export interface LastSeenRow {
  rider_id: string;
  t: number;
  state: TrackerState;
  reason: StopReason | null;
  low_power: number | null;
  batt: number | null;
  fix: string | null;
  src: number;
  anchor_lat: number | null;
  anchor_lon: number | null;
  moved_at: number | null;
  stale: number;
  /** Contract 0.9.4: the latest `LivePing.away` (JSON) and when it arrived. */
  away?: string | null;
  away_at?: number | null;
  /** Contract 0.9.4: recent `far` reports (JSON array, newest last), and when back at the lodging. */
  far?: string | null;
  back_at?: number | null;
  /** Contract 0.9.24: LastSeen.place (JSON) while `away` is past around_dot_m. */
  place?: string | null;
  /** Contract 0.9.25: the spot an away rider has stayed at, and since when (JSON { lat, lon, t }). */
  here?: string | null;
  /** When the rider entered `state`; kept across pings in the same state. */
  state_since: number | null;
  /** Why the phone cannot record right now (TrackerFault); cleared by the next ping without one. */
  fault: string | null;
  /** Contract 0.8.0: session resort, speed and activity while riding, recording start and end. */
  resort_id?: string | null;
  speed_mps?: number | null;
  /** LiveActivity JSON. */
  activity?: string | null;
  recording_since?: number | null;
  day_over_at?: number | null;
  /** When a session that began waiting reached its resort (for drive-bys). */
  arrived_at?: number | null;
  /** Contract 0.9.15: the latest barometer reading (PressureReading JSON). */
  pressure?: string | null;
}

export interface Touched { tripId: string; day: string; riderId: string; groupId: string }

export class Ingest {
  /** Events waiting for the rider's first point of the day, by rider. */
  private pending = new Map<string, Array<{ e: EventIn; until: number }>>();
  private insertPoint;
  private insertEvent;
  private upsertLastSeen;
  private insertLiveLog;

  constructor(
    private db: DB,
    private store: Store,
    private seq: Seq,
    private hub: Hub,
    private processor: Processor,
    private filing: Filing,
    private matcher: LiveMatcher | null = null,
    private around: AroundPlaces | null = null,
    private spots: Spots | null = null,
    private skiDays: SkiDays | null = null,
  ) {
    this.insertPoint = db.prepare(
      `INSERT OR IGNORE INTO points (rider_id, src, t, trip_id, day, lat, lon, alt, p, spd, acc, seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.insertEvent = db.prepare(
      `INSERT OR IGNORE INTO events (id, rider_id, trip_id, day, t, type, airtime_ms, state, reason, low_power, seq, created_at, fault)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.insertLiveLog = db.prepare('INSERT OR IGNORE INTO live_log (rider_id, received_at, t, fix_t, state, batt) VALUES (?, ?, ?, ?, ?, ?)');
    this.upsertLastSeen = db.prepare(
      `INSERT INTO last_seen (rider_id, t, state, reason, low_power, batt, fix, src, anchor_lat, anchor_lon, moved_at, stale, state_since, fault,
         resort_id, speed_mps, activity, recording_since, day_over_at, arrived_at, away, away_at, far, back_at, pressure, place, here)
       VALUES (@rider_id, @t, @state, @reason, @low_power, @batt, @fix, @src, @anchor_lat, @anchor_lon, @moved_at, 0, @state_since, @fault,
         @resort_id, @speed_mps, @activity, @recording_since, @day_over_at, @arrived_at, @away, @away_at, @far, @back_at, @pressure, @place, @here)
       ON CONFLICT(rider_id) DO UPDATE SET t = excluded.t, state = excluded.state, reason = excluded.reason,
         low_power = excluded.low_power, batt = excluded.batt, fix = excluded.fix, src = excluded.src,
         anchor_lat = excluded.anchor_lat, anchor_lon = excluded.anchor_lon, moved_at = excluded.moved_at, stale = 0,
         state_since = excluded.state_since, fault = excluded.fault, resort_id = excluded.resort_id, speed_mps = excluded.speed_mps,
         activity = excluded.activity, recording_since = excluded.recording_since, day_over_at = excluded.day_over_at,
         arrived_at = excluded.arrived_at, away = excluded.away, away_at = excluded.away_at, far = excluded.far, back_at = excluded.back_at,
         pressure = excluded.pressure, place = excluded.place, here = excluded.here`,
    );
  }

  /**
   * Stores valid points. `points` must already be valid `Point`s. With
   * `boundaryCheck`, points outside the trip resort's boundary plus buffer are
   * dropped. Every source is checked, so lodging never reaches the map even
   * if a phone sends it.
   */
  storePoints(rider: RiderRow, src: SrcCode, points: Point[]): {
    accepted: number; duplicates: number; dropped: number; rejected: number; touched: Map<string, Touched>;
  } {
    let accepted = 0, duplicates = 0, dropped = 0, rejected = 0;
    const touched = new Map<string, Touched>();
    const maxAcc = this.recordMaxAccuracy(rider);
    const days = new DayCache();
    const trips = new Map<string, string>();
    const now = Date.now();
    const seq = this.seq.next();
    const driveBys = this.driveBys(rider.id);
    this.db.transaction(() => {
      for (const p of points) {
        // Defence in depth: trackers never send fixes this rough.
        if (p.acc !== undefined && p.acc > maxAcc) { rejected++; continue; }
        // A broken clock would start a trip in 1970 or 3270.
        if (!validTime(p.t, now)) { rejected++; continue; }
        const resort = this.filing.resortAt(p.lon, p.lat);
        if (!resort) { dropped++; continue; }
        const day = days.date(p.t, resort.row.timezone);
        if (inDriveBy(driveBys, p.t)) {
          // Kept, but no ride day: a drive-by makes or extends no trip.
          const r = this.insertPoint.run(rider.id, src, p.t, NO_TRIP, day, p.lat, p.lon, p.alt ?? null, p.p ?? null, p.spd ?? null, p.acc ?? null, seq);
          if (r.changes) accepted++; else duplicates++;
          continue;
        }
        const key = `${resort.row.id}|${day}`;
        let tripId = trips.get(key);
        if (!tripId) {
          const merges = this.filing.merges;
          tripId = this.filing.rideDay(rider.group_id, resort.row.id, day, rider.id).id;
          if (this.filing.merges !== merges) trips.clear(); // a cached trip may be gone
          trips.set(key, tripId);
        }
        const r = this.insertPoint.run(rider.id, src, p.t, tripId, day, p.lat, p.lon, p.alt ?? null, p.p ?? null, p.spd ?? null, p.acc ?? null, seq);
        if (r.changes) {
          accepted++;
          const tk = `${tripId}|${day}`;
          if (!touched.has(tk)) touched.set(tk, { tripId, day, riderId: rider.id, groupId: rider.group_id });
        } else duplicates++;
      }
    })();
    // A merge during this call may have moved some of these days to another trip.
    for (const [k, t] of touched) {
      if (!this.store.getTrip(t.tripId)) touched.delete(k);
      else this.processor.schedule(t);
    }
    if (accepted && this.pending.has(rider.id)) this.filePending(rider);
    return { accepted, duplicates, dropped, rejected, touched };
  }

  recordMaxAccuracy(rider: RiderRow): number {
    const g = this.store.getGroup(rider.group_id);
    return (g ? this.store.tunables(g).record_max_accuracy_m : undefined) ?? (TUNABLE_DEFAULTS.record_max_accuracy_m as number);
  }

  /** NDJSON lines of a points batch. Bad lines are counted, never fatal. */
  storeBatch(rider: RiderRow, batchId: string, text: string): BatchResult {
    const prior = this.db.prepare('SELECT lines FROM batches WHERE id = ?').get(batchId) as { lines: number } | undefined;
    if (prior) return { accepted: 0, duplicates: prior.lines, dropped: 0, rejected: 0 };
    const isPoint = validator('Point');
    const valid: Point[] = [];
    let rejected = 0, lines = 0;
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      lines++;
      let obj: unknown;
      try { obj = JSON.parse(line); } catch { rejected++; continue; }
      if (!isPoint(obj)) { rejected++; continue; }
      valid.push(obj as Point);
    }
    const r = this.storePoints(rider, SRC.phone, valid);
    const result: BatchResult = { accepted: r.accepted, duplicates: r.duplicates, dropped: r.dropped, rejected: rejected + r.rejected };
    // The batch's time span, for the log of how far behind the full track was.
    let firstT: number | null = null, lastT: number | null = null;
    const now = Date.now();
    for (const p of valid) {
      if (!validTime(p.t, now)) continue;
      if (firstT === null || p.t < firstT) firstT = p.t;
      if (lastT === null || p.t > lastT) lastT = p.t;
    }
    this.db.prepare('INSERT OR IGNORE INTO batches (id, rider_id, lines, result, created_at, first_t, last_t) VALUES (?, ?, ?, ?, ?, ?, ?)').run(batchId, rider.id, lines, JSON.stringify(result), Date.now(), firstT, lastT);
    for (const t of r.touched.values()) this.hub.broadcast(t.groupId, { type: 'day_updated', trip_id: t.tripId, date: t.day, rider_id: t.riderId });
    return result;
  }

  /** Files waiting events once the rider's points have made a ride day. */
  private filePending(rider: RiderRow): void {
    const now = Date.now();
    const list = (this.pending.get(rider.id) ?? []).filter((p) => p.until >= now);
    this.pending.delete(rider.id);
    if (list.length) this.storeEvents(rider, list.map((p) => p.e), new Map(list.map((p) => [p.e.id.toLowerCase(), p.until])));
  }

  /**
   * Stores events. One without a resort, sent before the rider's first point
   * of the day, waits up to PENDING_EVENT_MS for that point (counted as
   * accepted) instead of being dropped. `waiting` carries the deadlines of
   * events being filed again.
   */
  storeEvents(rider: RiderRow, events: unknown[], waiting?: Map<string, number>): BatchResult {
    const isEvent = validator('EventIn');
    let accepted = 0, duplicates = 0, dropped = 0, rejected = 0;
    const now = Date.now();
    const fresh: Event[] = [];
    const touched = new Map<string, Touched>();
    const seq = this.seq.next();
    // A drive-by's `state` event (to waiting) may come before its ping.
    for (const raw of events) {
      const e = raw as EventIn;
      if (isEvent(raw) && e.type === 'state' && e.state === 'waiting' && validTime(e.t, now)) this.driveByFromEvent(rider, e.t);
    }
    const driveBys = this.driveBys(rider.id);
    this.db.transaction(() => {
      for (const raw of events) {
        if (!isEvent(raw)) { rejected++; continue; }
        const e = raw as EventIn;
        if (e.type === 'jump' && e.airtime_ms === undefined) { rejected++; continue; }
        if (e.type === 'state' && e.state === undefined) { rejected++; continue; }
        if (!validTime(e.t, now)) { rejected++; continue; }
        const id = e.id.toLowerCase();
        const exists = this.db.prepare('SELECT 1 FROM events WHERE id = ?').get(id);
        const queued = !waiting && (this.pending.get(rider.id) ?? []).some((p) => p.e.id.toLowerCase() === id);
        if (exists || queued) { duplicates++; continue; }
        // With the session resort: that resort's ride day (made if needed).
        // Without: the trip the rider has points or events in that day.
        const resort = this.filing.resortById(e.resort_id);
        let at: { tripId: string; day: string } | null = null;
        if (inDriveBy(driveBys, e.t)) {
          // Kept, but no ride day (contract 0.8.2).
          const reason = e.type === 'state' && e.state === 'stopped' ? e.reason ?? null : null;
          const lowPower = e.type === 'state' && e.low_power !== undefined ? (e.low_power ? 1 : 0) : null;
          this.insertEvent.run(id, rider.id, NO_TRIP, localDate(e.t, resort?.row.timezone ?? 'UTC'), e.t, e.type, e.type === 'jump' ? e.airtime_ms : null, e.type === 'state' ? e.state : null, reason, lowPower, seq, now, e.type === 'state' ? e.fault ?? null : null);
          accepted++;
          continue;
        }
        if (resort) {
          const day = localDate(e.t, resort.row.timezone);
          at = { tripId: this.filing.rideDay(rider.group_id, resort.row.id, day, rider.id).id, day };
        } else {
          const on = this.filing.riderTripOn(rider.id, rider.group_id, e.t);
          if (on) at = { tripId: on.trip.id, day: on.day };
        }
        if (!at) {
          const until = waiting?.get(id) ?? now + PENDING_EVENT_MS;
          if (!resort && until > now) {
            const list = this.pending.get(rider.id) ?? [];
            list.push({ e, until });
            this.pending.set(rider.id, list);
            accepted++;
          } else dropped++;
          continue;
        }
        const reason = e.type === 'state' && e.state === 'stopped' ? e.reason ?? null : null;
        const lowPower = e.type === 'state' && e.low_power !== undefined ? (e.low_power ? 1 : 0) : null;
        const fault = e.type === 'state' ? e.fault ?? null : null;
        this.insertEvent.run(id, rider.id, at.tripId, at.day, e.t, e.type, e.type === 'jump' ? e.airtime_ms : null, e.type === 'state' ? e.state : null, reason, lowPower, seq, now, fault);
        accepted++;
        const ev = eventView({ id, rider_id: rider.id, t: e.t, type: e.type, airtime_ms: e.type === 'jump' ? e.airtime_ms! : null, state: e.type === 'state' ? e.state! : null, reason, low_power: lowPower, fault });
        const key = `${at.tripId}|${at.day}`;
        if (!touched.has(key)) touched.set(key, { tripId: at.tripId, day: at.day, riderId: rider.id, groupId: rider.group_id });
        if (now - e.t <= LIVE_EVENT_WINDOW_MS) fresh.push(ev);
      }
    })();
    for (const ev of fresh.sort((a, b) => a.t - b.t)) this.hub.broadcast(rider.group_id, { type: 'event', event: ev });
    for (const t of touched.values()) {
      this.processor.schedule(t);
      if (fresh.length < accepted) this.hub.broadcast(t.groupId, { type: 'day_updated', trip_id: t.tripId, date: t.day, rider_id: t.riderId });
    }
    // A day filed by these events may let waiting ones in.
    if (!waiting && touched.size && this.pending.has(rider.id)) this.filePending(rider);
    return { accepted, duplicates, dropped, rejected };
  }

  /** A live ping: store its fix as a phone point and update last seen. */
  live(rider: RiderRow, group: GroupRow, ping: { t?: number; batt: number | null; state: TrackerState; reason?: StopReason; low_power?: boolean; fault?: string; resort_id?: string; fix?: Point; away?: Point; far?: FarReport; back_home?: boolean; pressure?: PressureReading }, src: SrcCode): LastSeen {
    const now = Date.now();
    let prev = this.getLastSeen(rider.id);
    // Ski days (0.9.32): neither going nor skied today, so nothing about where they are is kept.
    const going = this.skiDays?.on(rider.id, group.id, now) ?? null;
    if (!going && !this.offMountain(rider.id, group.id, now).shown) {
      ping = { ...ping, away: undefined, far: undefined, back_home: undefined };
      if (prev) prev = { ...prev, away: null, away_at: null, far: null, back_at: null, place: null, here: null };
    } else if (going) {
      ping = this.onDrive(rider, group, going, ping, now);
      if (prev) prev = { ...prev, far: null, back_at: null };
    }
    let fixJson = prev?.fix ?? null;
    let newFix: Point | null = null;
    let before: PrevFix | null = null;
    let fixResort: ResortGeo | null = null;
    // Waiting: no fix belongs on the map (a phone should send none).
    if (ping.fix && ping.state !== 'waiting') {
      // The fix before this one, for speed and lift progress, read before this one is stored.
      const earlier = this.prevFix(rider.id, ping.fix.t);
      // Nothing from outside every resort is recorded, not even as the dot.
      this.storePoints(rider, src, [ping.fix]);
      const rough = ping.fix.acc !== undefined && ping.fix.acc > this.recordMaxAccuracy(rider);
      fixResort = !rough && validTime(ping.fix.t, now) ? this.filing.resortAt(ping.fix.lon, ping.fix.lat) : null;
      if (fixResort) {
        fixJson = JSON.stringify(ping.fix);
        newFix = ping.fix;
        before = earlier;
      }
    }
    if (ping.state === 'waiting') fixJson = null;
    // Away (0.9.4): where the phone is after leaving, shown live, never stored as a point.
    let away = prev?.away ?? null;
    let awayAt = prev?.away_at ?? null;
    let place = prev?.place ?? null;
    // Around town (0.9.24): any stop, not only leaving the ski area.
    const awayAllowed = !ping.fix && (ping.state === 'waiting' || ping.state === 'stopped');
    let here = prev?.here ?? null;
    let keepAway = false;
    const tunAway = this.store.tunables(group);
    const awayMaxAcc = tunAway.away_max_accuracy_m ?? (TUNABLE_DEFAULTS.away_max_accuracy_m as number);
    const whereOf = (p: Point) => this.around?.where(p.lon, p.lat, tunAway.around_place_m ?? (TUNABLE_DEFAULTS.around_place_m as number)) ?? null;
    // From beyond the zone in force (the trip is over, the phone's settings are old): distances only.
    if (ping.away) {
      const w = whereOf(ping.away);
      if (w && w.resortM > this.townZoneKm(tunAway) * 1000 + ZONE_SLACK_M && !(going && spotAt(this.spots?.list(group.id) ?? [], ping.away))) {
        ping = { ...ping, away: undefined, far: { t: ping.away.t, resort_id: w.resortId, resort_m: w.resortM } };
      }
    } // A waiting phone's check sends only distances, between its around-town positions (0.9.25):
    // they don't take away a position that is just as new, or that they agree with.
    else if (ping.far && awayAllowed && prev?.away && this.sameSpot(JSON.parse(prev.away) as Point, ping.far, whereOf)) {
      ping = { ...ping, far: undefined, away: undefined };
      keepAway = true;
    }
    if (ping.away && awayAllowed && validTime(ping.away.t, now) && !(ping.away.acc !== undefined && ping.away.acc > awayMaxAcc)) {
      away = JSON.stringify(ping.away);
      awayAt = now;
      // Past around_dot_m (0.9.24): the group sees the town's name, not the dot.
      const dotM = tunAway.around_dot_m ?? (TUNABLE_DEFAULTS.around_dot_m as number);
      const w = whereOf(ping.away);
      place = w && w.resortM > dotM ? JSON.stringify(nearPlace(w, ping.away.t)) : null;
      here = this.stayedAt(group.id, here, ping.away, tunAway);
    } else if (!keepAway && ((!ping.away && ping.state !== 'waiting') || ping.far || ping.back_home || ping.state === 'riding' || ping.state === 'paused')) {
      // Riding again, the phone's last away ping (stopped, no away), or far away now: the dot goes.
      away = null;
      awayAt = null;
      place = null;
      here = null;
    }
    // Far reports (0.9.4): distances only, kept for the heading.
    const windowMs = (tunAway.heading_window_min ?? (TUNABLE_DEFAULTS.heading_window_min as number)) * 60_000;
    let far: FarReport[] = prev?.far ? JSON.parse(prev.far) as FarReport[] : [];
    if (ping.far && awayAllowed && !ping.away && validTime(ping.far.t, now)) {
      // A new resort to measure to starts the list over.
      if (far.length && far[far.length - 1].resort_id !== ping.far.resort_id) far = [];
      far = far.filter((f) => f.t < ping.far!.t && ping.far!.t - f.t <= windowMs).concat([ping.far]).slice(-12);
    } else if (ping.away || ping.fix || ping.back_home || ping.state === 'riding' || ping.state === 'paused' || (ping.state === 'stopped' && !ping.far)) {
      far = [];
    }
    let backAt = prev?.back_at ?? null;
    if (ping.back_home && !ping.away && !ping.far) backAt = now;
    else if (ping.state === 'riding' || ping.state === 'paused' || ping.away || ping.far) backAt = null;
    // Riding at the session resort files the ride day even before a point lands.
    const resort = this.filing.resortById(ping.resort_id);
    if (ping.state === 'riding' && resort) {
      const at = ping.t !== undefined && validTime(ping.t, now) ? Math.min(ping.t, now) : now;
      this.filing.rideDay(rider.group_id, resort.row.id, localDate(at, resort.row.timezone), rider.id);
    }
    const row: LastSeenRow = {
      rider_id: rider.id,
      t: now,
      pressure: latestPressure(prev?.pressure ?? null, ping, now),
      state: ping.state,
      reason: ping.state === 'stopped' ? ping.reason ?? null : null,
      low_power: ping.low_power === undefined ? null : ping.low_power ? 1 : 0,
      batt: ping.batt,
      fix: fixJson,
      src,
      anchor_lat: prev?.anchor_lat ?? null,
      anchor_lon: prev?.anchor_lon ?? null,
      moved_at: prev?.moved_at ?? null,
      stale: 0,
      // Same state as before: keep when it began. A change: when the phone sent it.
      state_since: prev && prev.state === ping.state && prev.state_since !== null ? prev.state_since : Math.min(ping.t ?? now, now),
      fault: ping.fault ?? null,
      away,
      away_at: awayAt,
      far: far.length ? JSON.stringify(far) : null,
      back_at: backAt,
      place,
      here,
    };
    const tun = this.store.tunables(group);
    const at = Math.min(ping.t ?? now, now);
    const session = this.session(prev, ping.state, at, now);
    const sessionResort = ping.state === 'waiting' ? null
      : resort ?? fixResort ?? (session.continues ? this.filing.resortById(prev?.resort_id) : null);
    Object.assign(row, this.liveFields(ping.state, newFix, before, sessionResort, prev, session.since, tun, now));
    // A session that began waiting reaches its resort: remember when, in case it turns out a drive-by.
    const onSnow = ping.state === 'riding' || ping.state === 'paused';
    const wasOn = prev?.state === 'riding' || prev?.state === 'paused';
    row.arrived_at = onSnow && session.continues ? (prev?.state === 'waiting' ? at : prev?.arrived_at ?? null) : null;
    // Back to waiting before a lift ride: everything since arrival was a drive-by.
    if (ping.state === 'waiting' && session.continues && wasOn && prev?.arrived_at && !this.realSession(rider.id, prev.arrived_at, at, tun)) {
      this.driveBy(rider, prev.arrived_at - DRIVE_BY_LEAD_MS, at);
    }
    this.upsertLastSeen.run(row);
    this.insertLiveLog.run(rider.id, now, ping.t ?? null, ping.fix?.t ?? null, ping.state, ping.batt);
    this.broadcastPing(group.id, row, tun, now);
    return this.view(row, tun, now);
  }

  /**
   * A `waiting` state event at `t` ends a drive-by when the rider's last
   * ping still has them on the mountain after arriving from waiting. The
   * ping that follows then finds nothing left to do.
   */
  private driveByFromEvent(rider: RiderRow, t: number): void {
    const ls = this.getLastSeen(rider.id);
    if (!ls || (ls.state !== 'riding' && ls.state !== 'paused') || !ls.arrived_at || t < ls.arrived_at) return;
    const g = this.store.getGroup(rider.group_id);
    if (g && this.realSession(rider.id, ls.arrived_at, t, this.store.tunables(g))) return;
    this.driveBy(rider, ls.arrived_at - DRIVE_BY_LEAD_MS, t);
    this.db.prepare('UPDATE last_seen SET arrived_at = NULL WHERE rider_id = ?').run(rider.id);
  }

  /**
   * Whether the rider's stored points since arriving already make the session
   * real (contract 0.9.22): a first lift ride (a good fix `drive_by_climb_m`
   * above an earlier one) or a stretch longer than a drive-by can last. Points
   * are only ever positions inside the resort, so these count as on the
   * mountain. A phone whose `stopped` ping is overtaken by the `waiting` ping
   * after it would otherwise lose the whole day.
   */
  private realSession(riderId: string, from: number, to: number, tun: Tunables): boolean {
    const num = (k: keyof Tunables) => (tun[k] ?? TUNABLE_DEFAULTS[k]) as number;
    const rows = this.db.prepare(
      'SELECT t, COALESCE(alt_best, alt) AS alt, acc FROM points WHERE rider_id = ? AND src = ? AND t >= ? AND t <= ? ORDER BY t',
    ).all(riderId, SRC.phone, from - DRIVE_BY_LEAD_MS, to) as Array<{ t: number; alt: number | null; acc: number | null }>;
    if (!rows.length) return false;
    if (rows[rows.length - 1].t - rows[0].t > (num('drive_by_dwell_s') + num('outside_stop_s')) * 1000) return true;
    const good = num('outside_min_accuracy_m');
    let low = Infinity;
    for (const r of rows) {
      if (r.alt === null || (r.acc !== null && r.acc > good)) continue;
      if (r.alt - low >= num('drive_by_climb_m')) return true;
      low = Math.min(low, r.alt);
    }
    return false;
  }

  private driveBys(riderId: string): Array<[number, number]> {
    return (this.db.prepare('SELECT start, "end" AS e FROM drive_bys WHERE rider_id = ?').all(riderId) as Array<{ start: number; e: number }>).map((r) => [r.start, r.e]);
  }

  /**
   * Unfiles a drive-by (contract 0.8.2): the rider's points and events in
   * [start, end] stay stored under no ride day, and later ones for that
   * stretch go there too. A day left with no other points, events or media
   * goes away (its chat stays, under no trip), and the trip shrinks or goes.
   */
  driveBy(rider: RiderRow, start: number, end: number): void {
    const seq = this.seq.next();
    const touched: Array<{ trip_id: string; day: string }> = [];
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO drive_bys (rider_id, start, "end", created_at) VALUES (?, ?, ?, ?)').run(rider.id, start, end, Date.now());
      touched.push(...this.db.prepare(
        `SELECT trip_id, day FROM points WHERE rider_id = @r AND t >= @s AND t <= @e AND trip_id != '' GROUP BY trip_id, day
         UNION SELECT trip_id, day FROM events WHERE rider_id = @r AND t >= @s AND t <= @e AND trip_id != ''`,
      ).all({ r: rider.id, s: start, e: end }) as Array<{ trip_id: string; day: string }>);
      this.db.prepare(`UPDATE points SET trip_id = '', seq = ? WHERE rider_id = ? AND t >= ? AND t <= ?`).run(seq, rider.id, start, end);
      this.db.prepare(`UPDATE events SET trip_id = '', seq = ? WHERE rider_id = ? AND t >= ? AND t <= ?`).run(seq, rider.id, start, end);
      for (const d of touched) {
        const left = this.db.prepare(
          `SELECT 1 FROM points WHERE trip_id = @t AND day = @d UNION ALL SELECT 1 FROM events WHERE trip_id = @t AND day = @d
           UNION ALL SELECT 1 FROM media WHERE trip_id = @t AND day = @d AND deleted = 0 LIMIT 1`,
        ).get({ t: d.trip_id, d: d.day });
        if (left) continue;
        this.db.prepare('UPDATE messages SET trip_id = NULL, day = NULL WHERE trip_id = ? AND day = ?').run(d.trip_id, d.day);
        this.db.prepare('DELETE FROM segments WHERE trip_id = ? AND day = ?').run(d.trip_id, d.day);
        this.db.prepare('DELETE FROM day_stats WHERE trip_id = ? AND day = ?').run(d.trip_id, d.day);
        this.db.prepare('DELETE FROM source_days WHERE trip_id = ? AND day = ?').run(d.trip_id, d.day);
        this.db.prepare('DELETE FROM moments WHERE trip_id = ? AND day = ?').run(d.trip_id, d.day);
        recomputeTrip(this.db, d.trip_id, [d.day]);
      }
    })();
    for (const d of touched) {
      // The rider's stats there are redone without the drive-by (or dropped when nothing is left).
      if (this.store.getTrip(d.trip_id)) this.processor.schedule({ tripId: d.trip_id, day: d.day, riderId: rider.id, groupId: rider.group_id });
      this.hub.broadcast(rider.group_id, { type: 'day_updated', trip_id: d.trip_id, date: d.day, rider_id: rider.id });
    }
  }

  /** The rider's latest stored track fix (not Garmin) between PREV_MAX_MS and PREV_MIN_MS before `t`. */
  private prevFix(riderId: string, t: number): PrevFix | null {
    const row = this.db.prepare(
      'SELECT t, lat, lon FROM points WHERE rider_id = ? AND src != 1 AND t <= ? AND t >= ? ORDER BY t DESC LIMIT 1',
    ).get(riderId, t - PREV_MIN_MS, t - PREV_MAX_MS) as PrevFix | undefined;
    return row ?? null;
  }

  /** Whether this ping continues the rider's recording, and when that recording began. */
  private session(prev: LastSeenRow | undefined, state: TrackerState, at: number, now: number): { continues: boolean; since: number | null } {
    const continues = !!prev && prev.state !== 'stopped' && now - prev.t <= SESSION_GAP_MS;
    if (state === 'stopped') return { continues, since: null };
    return { continues, since: continues ? prev!.recording_since ?? prev!.state_since ?? at : at };
  }

  /** Session resort, speed, activity, and the recording's start and end for a last-seen row. */
  private liveFields(state: TrackerState, fix: Point | null, before: PrevFix | null, resort: ResortGeo | null, prev: LastSeenRow | undefined, since: number | null, tun: Tunables, now: number): Pick<LastSeenRow, 'resort_id' | 'speed_mps' | 'activity' | 'recording_since' | 'day_over_at'> {
    let speed: number | null = null;
    let activity: LiveActivity | null = null;
    if (state === 'riding' && fix) {
      speed = speedOf(fix, before);
      const at = this.filing.resortAt(fix.lon, fix.lat);
      if (at && this.matcher) {
        const last = prev?.activity ? JSON.parse(prev.activity) as LiveActivity : null;
        activity = this.matcher.activity(at.row, fix, before, last);
      }
    }
    let end: number | null = null;
    if (state === 'waiting') {
      // Waiting stops once every resort's day is over.
      for (const r of this.filing.resorts()) {
        if (r.row.hidden) continue;
        const d = dayOverAt(r.row, tun, now);
        if (d !== null && (end === null || d > end)) end = d;
      }
    } else if (state !== 'stopped' && resort) end = dayOverAt(resort.row, tun, now);
    return {
      resort_id: resort?.row.id ?? null,
      speed_mps: speed,
      activity: activity ? JSON.stringify(activity) : null,
      recording_since: since,
      day_over_at: end,
    };
  }

  /**
   * The contract view of a row, with the fix only when it is from today at its
   * resort. `away` only with [members] (0.9.4): a reader holding this group's token.
   */
  view(row: LastSeenRow, tun: StaleTunables, now = Date.now(), members = false): LastSeen {
    const groupId = members ? this.store.getRider(row.rider_id)?.group_id : undefined;
    return lastSeenView(row, tun, now, this.fixToday(row, now), members, groupId ? this.spots?.list(groupId) : [], groupId ? this.offMountain(row.rider_id, groupId, now) : HIDDEN);
  }

  /** What the group may see of where a rider is off the mountain (0.9.32). */
  offMountain(riderId: string, groupId: string, now = Date.now()): OffMountain {
    return this.skiDays?.offMountain(riderId, groupId, now) ?? HIDDEN;
  }

  /** Within this of a mountain is around town: the town's name or a dot. */
  private townZoneKm(tun: Tunables): number {
    return tun.away_near_zone_km ?? (TUNABLE_DEFAULTS.away_near_zone_km as number);
  }

  /** The zone this rider's phone is told to send positions in: all the way on their ski days (0.9.32). */
  nearZoneKm(group: GroupRow, riderId: string, now = Date.now()): number {
    const tun = this.store.tunables(group);
    const near = this.townZoneKm(tun);
    return this.skiDays?.far(riderId, group.id, now) ? Math.max(tun.travel_zone_km ?? (TUNABLE_DEFAULTS.travel_zone_km as number), near) : near;
  }

  /** A ping on a ski day: noted for the drive. Past town the group gets the drive's distance, never the position. */
  private onDrive<P extends { t?: number; state: TrackerState; fix?: Point; away?: Point; far?: FarReport; back_home?: boolean }>(
    rider: RiderRow, group: GroupRow, going: { resortId: string; day: string }, ping: P, now: number,
  ): P {
    const days = this.skiDays!;
    const maxAcc = this.store.tunables(group).away_max_accuracy_m ?? (TUNABLE_DEFAULTS.away_max_accuracy_m as number);
    const p = ping.away;
    if (ping.state === 'riding' || ping.state === 'paused') {
      if (ping.fix && validTime(ping.fix.t, now) && this.filing.resortAt(ping.fix.lon, ping.fix.lat)) days.take(rider.id, going, { t: ping.fix.t, onMountain: true });
    } else if (p && validTime(p.t, now) && !(p.acc !== undefined && p.acc > maxAcc)) {
      days.take(rider.id, going, { t: p.t, p });
    } else if (!p && ping.far && validTime(ping.far.t, now) && ping.far.resort_id === going.resortId) {
      days.take(rider.id, going, { t: ping.far.t, m: ping.far.resort_m });
    }
    return { ...ping, back_home: undefined };
  }

  /** Whether a distances-only report says nothing the last position doesn't. */
  private sameSpot(away: Point, far: FarReport, whereOf: (p: Point) => ReturnType<AroundPlaces['where']>): boolean {
    if (far.t - away.t <= FAR_AS_NEW_MS) return true;
    const w = whereOf(away);
    return !!w && w.resortId === far.resort_id && Math.abs(w.resortM - far.resort_m) <= SAME_DISTANCE_M + (away.acc ?? 0);
  }

  /** Where and since when they have stayed put: near one spot, or at the same named place. */
  private stayedAt(groupId: string, had: string | null, p: Point, tun: Tunables): string {
    const spots = this.spots?.list(groupId) ?? [];
    const at = had ? JSON.parse(had) as { lat: number; lon: number; t: number } : null;
    const stillM = Math.max(tun.around_still_m ?? (TUNABLE_DEFAULTS.around_still_m as number), p.acc ?? 0);
    if (at && at.t <= p.t) {
      const named = spotAt(spots, p);
      if (haversine(at.lat, at.lon, p.lat, p.lon) <= stillM || (named && spotAt(spots, at)?.id === named.id)) return had!;
    }
    return JSON.stringify({ lat: p.lat, lon: p.lon, t: p.t });
  }

  /** A ping to every open map: group members get `away`, everyone else never does. */
  private broadcastPing(groupId: string, row: LastSeenRow, tun: StaleTunables, now: number): void {
    this.hub.broadcast(groupId, { type: 'ping', ping: this.view(row, tun, now) }, { type: 'ping', ping: this.view(row, tun, now, true) });
  }

  /** Whether a fix time is today, in the timezone of the resort the row's fix lies in. */
  fixToday(row: LastSeenRow, now = Date.now()): (t: number) => boolean {
    if (!row.fix) return () => true;
    const f = JSON.parse(row.fix) as Point;
    const tz = this.filing.resortAt(f.lon, f.lat)?.row.timezone ?? this.filing.resortById(row.resort_id)?.row.timezone;
    if (!tz) return (t) => now - t < 86_400_000;
    const today = localDate(now, tz);
    return (t) => localDate(t, tz) === today;
  }

  /** One OwnTracks message. Never throws for bad input. */
  owntracks(rider: RiderRow, group: GroupRow, msg: unknown): void {
    if (!msg || typeof msg !== 'object') return;
    const m = msg as Record<string, unknown>;
    if (m._type !== 'location') return;
    const { lat, lon, tst } = m;
    if (typeof lat !== 'number' || typeof lon !== 'number' || typeof tst !== 'number') return;
    const p: Point = { t: Math.round(tst * 1000), lat, lon };
    if (typeof m.alt === 'number') p.alt = m.alt;
    if (typeof m.acc === 'number' && m.acc >= 0) p.acc = m.acc;
    p.spd = typeof m.vel === 'number' && m.vel >= 0 ? m.vel / 3.6 : 0;
    if (!validator('Point')(p)) return;
    const batt = typeof m.batt === 'number' && Number.isInteger(m.batt) && m.batt >= 0 && m.batt <= 100 ? m.batt : null;

    if (p.acc !== undefined && p.acc > this.recordMaxAccuracy(rider)) return; // too rough to use
    if (!validTime(p.t)) return; // a broken clock
    const prev = this.getLastSeen(rider.id);
    if (prev && prev.src === SRC.owntracks && prev.fix && JSON.parse(prev.fix).t > p.t) {
      // An older queued fix: keep it for the track, do not move the dot back.
      this.storePoints(rider, SRC.owntracks, [p]);
      return;
    }
    const tun = this.store.tunables(group);
    const now = Date.now();
    if (!this.filing.resortAt(p.lon, p.lat)) {
      if (!prev) return; // never seen at a resort: nothing to show
      // Left the resort: show as stopped, keep the last inside position.
      const row: LastSeenRow = {
        rider_id: rider.id, t: now, state: 'stopped', reason: 'boundary', low_power: null, batt,
        fix: prev?.fix ?? null, src: SRC.owntracks, anchor_lat: null, anchor_lon: null, moved_at: null, stale: 0,
        state_since: prev?.state === 'stopped' && prev.state_since !== null ? prev.state_since : Math.min(p.t, now),
        fault: null, resort_id: prev?.resort_id ?? null, speed_mps: null, activity: null, recording_since: null, day_over_at: null, arrived_at: null,
      };
      this.upsertLastSeen.run({ away: null, away_at: null, far: null, back_at: null, pressure: null, place: null, here: null, ...row });
      this.broadcastPing(group.id, row, tun, now);
      return;
    }
    const before = this.prevFix(rider.id, p.t);
    this.storePoints(rider, SRC.owntracks, [p]);
    let anchorLat = prev?.anchor_lat ?? null, anchorLon = prev?.anchor_lon ?? null, movedAt = prev?.moved_at ?? null;
    const moving = anchorLat === null || anchorLon === null || movedAt === null || (p.spd ?? 0) >= OT_MOVING_MPS ||
      haversine(anchorLat, anchorLon, p.lat, p.lon) > Math.max(OT_MOVING_M, p.acc ?? 0);
    if (moving) { anchorLat = p.lat; anchorLon = p.lon; movedAt = p.t; }
    const state: TrackerState = p.t - movedAt! >= tun.pause_after_still_s * 1000 ? 'paused' : 'riding';
    // Derived state: paused began once the rider had been still long enough;
    // riding began when movement was first seen after something else.
    const since = state === 'paused'
      ? movedAt! + tun.pause_after_still_s * 1000
      : prev?.state === 'riding' && prev.state_since !== null ? prev.state_since : movedAt!;
    const row: LastSeenRow = {
      rider_id: rider.id, t: now, state, reason: null, low_power: null, batt, fix: JSON.stringify(p),
      src: SRC.owntracks, anchor_lat: anchorLat, anchor_lon: anchorLon, moved_at: movedAt, stale: 0, state_since: since, fault: null, arrived_at: null,
    };
    const session = this.session(prev, state, Math.min(p.t, now), now);
    Object.assign(row, this.liveFields(state, p, before, this.filing.resortAt(p.lon, p.lat), prev, session.since, tun, now));
    this.upsertLastSeen.run({ away: null, away_at: null, far: null, back_at: null, pressure: null, place: null, here: null, ...row });
    this.broadcastPing(group.id, row, tun, now);
  }

  getLastSeen(riderId: string): LastSeenRow | undefined {
    return this.db.prepare('SELECT * FROM last_seen WHERE rider_id = ?').get(riderId) as LastSeenRow | undefined;
  }

  /**
   * Marks riders stale after `stale_after_s` without a ping
   * (`paused_stale_after_s` when the last ping said paused) and tells the stream.
   */
  checkStale(now = Date.now()): void {
    const rows = this.db.prepare(
      `SELECT l.*, r.group_id AS group_id FROM last_seen l JOIN riders r ON r.id = l.rider_id WHERE l.stale = 0`,
    ).all() as Array<LastSeenRow & { group_id: string }>;
    const tunCache = new Map<string, StaleTunables>();
    for (const row of rows) {
      let tun = tunCache.get(row.group_id);
      if (tun === undefined) {
        const g = this.store.getGroup(row.group_id);
        tun = g ? this.store.tunables(g) : TUNABLE_DEFAULTS;
        tunCache.set(row.group_id, tun);
      }
      if (isStale(row, tun, now)) {
        this.db.prepare('UPDATE last_seen SET stale = 1 WHERE rider_id = ? AND t = ?').run(row.rider_id, row.t);
        this.broadcastPing(row.group_id, { ...row, stale: 1 }, tun, now);
      }
    }
  }
}

export type StaleTunables = Pick<Tunables, 'stale_after_s' | 'paused_stale_after_s' | 'away_hide_after_s' | 'height_recent_s' | 'around_settle_min'>;

/**
 * The rider's latest barometer reading after a ping (contract 0.9.15): the
 * newest of the one kept, the ping's own and its fix's. None once the phone
 * is waiting or stopped. JSON, or null.
 */
export function latestPressure(kept: string | null, ping: { state: TrackerState; pressure?: PressureReading; fix?: Point }, now = Date.now()): string | null {
  if (ping.state !== 'riding' && ping.state !== 'paused') return null;
  const ok = (r: PressureReading | null | undefined): r is PressureReading =>
    !!r && validTime(r.t, now) && r.t <= now + 60_000 && Number.isFinite(r.p) && r.p >= P.P_MIN_HPA && r.p <= P.P_MAX_HPA;
  let best: PressureReading | null = kept ? JSON.parse(kept) as PressureReading : null;
  if (!ok(best)) best = null;
  const fromFix = ping.fix && typeof ping.fix.p === 'number' ? { t: ping.fix.t, p: ping.fix.p } : null;
  for (const r of [ping.pressure, fromFix]) if (ok(r) && (!best || r.t > best.t)) best = { t: r.t, p: r.p };
  return best ? JSON.stringify(best) : null;
}

/** Slower than this (m/s) is not steady progress: no time is given. */
const HEADING_MIN_MPS = 2;
/** The distance must change by this much (m) before the direction is read from it. */
const HEADING_MIN_CHANGE_M = 500;

/**
 * Which way and roughly how long, from recent far reports (0.9.4). Straight
 * lines and average speed only. [state] gives the direction until the
 * distance shows it: waiting is on the way, stopped (left) is heading back.
 */
export function headingOf(far: FarReport[], state: TrackerState): Heading | null {
  if (!far.length) return null;
  const last = far[far.length - 1];
  const first = far[0];
  let direction: 'toward' | 'back' = state === 'waiting' ? 'toward' : 'back';
  const change = last.resort_m - first.resort_m;
  if (far.length > 1 && Math.abs(change) >= HEADING_MIN_CHANGE_M) direction = change < 0 ? 'toward' : 'back';
  const out: Heading = { direction, resort_id: last.resort_id, t: last.t };
  // "25 km away" (0.9.24): to the lodging when heading back to it, else to the resort.
  out.distance_m = Math.round(direction === 'back' && last.lodging_m !== undefined ? last.lodging_m : last.resort_m);
  const dt = (last.t - first.t) / 1000;
  if (far.length > 1 && dt > 0) {
    if (direction === 'toward') {
      const v = (first.resort_m - last.resort_m) / dt;
      if (v >= HEADING_MIN_MPS) out.eta_s = Math.round(last.resort_m / v);
    } else if (first.lodging_m !== undefined && last.lodging_m !== undefined) {
      const v = (first.lodging_m - last.lodging_m) / dt;
      if (v >= HEADING_MIN_MPS) out.eta_s = Math.round(last.lodging_m / v);
    }
  }
  return out;
}

/**
 * Driving away from where they slept as well as from the mountain (0.9.25):
 * the drive home, not "heading back". Only how far they are is sure.
 */
export function goingHome(far: FarReport[]): boolean {
  const first = far[0], last = far[far.length - 1];
  return far.length > 1 && last.resort_m - first.resort_m >= HEADING_MIN_CHANGE_M
    && first.lodging_m !== undefined && last.lodging_m !== undefined
    && last.lodging_m - first.lodging_m >= HEADING_MIN_CHANGE_M;
}

function inDriveBy(list: Array<[number, number]>, t: number): boolean {
  return list.some(([s, e]) => t >= s && t <= e);
}

/** No ping for `stale_after_s`, or `paused_stale_after_s` when the last ping said paused. */
export function isStale(row: { t: number; state: string }, tun: StaleTunables, now = Date.now()): boolean {
  const limitS = row.state === 'paused' || row.state === 'waiting' ? tun.paused_stale_after_s ?? (TUNABLE_DEFAULTS.paused_stale_after_s as number) : tun.stale_after_s;
  return now - row.t > limitS * 1000;
}

export function lastSeenView(row: LastSeenRow, tun: StaleTunables, now = Date.now(), fixDay?: (t: number) => boolean, members = false, spots: Spot[] = [], off: OffMountain = HIDDEN): LastSeen {
  // Neither going nor skied today (0.9.32): what was kept from before shows nowhere either.
  if (!off.shown) row = { ...row, away: null, away_at: null, far: null, back_at: null, place: null, here: null };
  const out: LastSeen = {
    rider_id: row.rider_id,
    t: row.t,
    state: row.state,
    batt: row.batt,
    stale: isStale(row, tun, now),
  };
  if (row.fault) out.fault = row.fault as LastSeen['fault'];
  if (row.state_since !== null && row.state_since !== undefined) out.state_since = row.state_since;
  if (row.reason) out.reason = row.reason;
  if (row.low_power !== null) out.low_power = !!row.low_power;
  if (row.fix) {
    const fix = JSON.parse(row.fix) as Point;
    if (!fixDay || fixDay(fix.t)) out.fix = fix;
  }
  if (row.resort_id) out.resort_id = row.resort_id;
  if (row.pressure && (row.state === 'riding' || row.state === 'paused')) {
    const r = JSON.parse(row.pressure) as PressureReading;
    const recentMs = (tun.height_recent_s ?? (TUNABLE_DEFAULTS.height_recent_s as number)) * 1000;
    if (now - r.t <= recentMs) out.pressure = r;
  }
  if (members && row.away && row.away_at !== null && row.away_at !== undefined) {
    // However old (0.9.25): it is still newer than the last spot on the mountain, and it says when it was taken.
    // Around town (0.9.24): past around_dot_m, the town's name instead of the dot.
    if (row.place) out.place = JSON.parse(row.place) as NearPlace;
    else out.away = JSON.parse(row.away) as Point;
    const at = JSON.parse(row.away) as Point;
    const here = row.here ? JSON.parse(row.here) as { t: number } : null;
    const settleMs = (tun.around_settle_min ?? (TUNABLE_DEFAULTS.around_settle_min as number)) * 60_000;
    if (here && at.t - here.t >= settleMs) out.here_since = here.t;
    const spot = spotAt(spots, at);
    if (spot) out.spot = spot;
  } else if (members && out.fix && !row.far && !row.back_at && (row.state !== 'riding' || (row.speed_mps ?? out.fix.spd ?? 0) < STANDING_MPS)) {
    // At the clubhouse on the mountain: standing there, not skiing past.
    const spot = spotAt(spots, out.fix);
    if (spot) out.spot = spot;
  }
  if (off.drive) {
    if (members && !out.spot) {
      // On the road: how long, not which town they are passing. Standing still or
      // walking in town: the town or the dot says it better than the distance.
      if (off.drive.heading?.eta_s !== undefined) { delete out.away; delete out.place; delete out.here_since; }
      if (!out.away && !out.place) Object.assign(out, off.drive);
    }
  } else if (members && row.far) {
    const hideMs = (tun.away_hide_after_s ?? (TUNABLE_DEFAULTS.away_hide_after_s as number)) * 1000;
    const far = JSON.parse(row.far) as FarReport[];
    const h = headingOf(far, row.state);
    if (h && goingHome(far)) out.place = { t: h.t, resort_id: h.resort_id, resort_m: far[far.length - 1].resort_m };
    else if (h && now - row.t < hideMs) out.heading = h;
  }
  if (members && !off.drive && row.back_at !== null && row.back_at !== undefined) out.back_at = row.back_at;
  if (row.state === 'riding' && !out.stale) {
    if (row.speed_mps !== null && row.speed_mps !== undefined) out.speed_mps = row.speed_mps;
    if (row.activity) out.activity = JSON.parse(row.activity) as LiveActivity;
  }
  if (row.state !== 'stopped') {
    if (row.recording_since !== null && row.recording_since !== undefined) out.recording_since = row.recording_since;
    if (row.day_over_at !== null && row.day_over_at !== undefined) out.day_over_at = row.day_over_at;
  }
  return out;
}

export interface EventRow {
  id: string; rider_id: string; t: number; type: 'jump' | 'state' | 'bookmark';
  airtime_ms: number | null; state: TrackerState | null; reason: StopReason | null; low_power: number | null;
  fault?: string | null;
}

export function eventView(r: EventRow): Event {
  const e: Event = { id: r.id, rider_id: r.rider_id, t: r.t, type: r.type };
  if (r.airtime_ms !== null) e.airtime_ms = r.airtime_ms;
  if (r.state !== null) e.state = r.state;
  if (r.reason !== null) e.reason = r.reason;
  if (r.low_power !== null) e.low_power = !!r.low_power;
  if (r.fault) e.fault = r.fault as Event['fault'];
  return e;
}

