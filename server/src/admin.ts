// Removing riders, trips and resorts: used by organizers in the app and by
// the admin CLI to repair things. Each removal runs in one transaction.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DB } from './db.js';

export interface Removed { trips: string[]; days: Array<{ tripId: string; day: string }>; media: string[]; counts: Record<string, number> }

/** Does anything still file data under this trip day? */
function dayHasData(db: DB, tripId: string, day: string): boolean {
  return !!db.prepare(
    `SELECT 1 FROM points WHERE trip_id = @t AND day = @d UNION ALL SELECT 1 FROM events WHERE trip_id = @t AND day = @d
     UNION ALL SELECT 1 FROM media WHERE trip_id = @t AND day = @d AND deleted = 0
     UNION ALL SELECT 1 FROM messages WHERE trip_id = @t AND day = @d LIMIT 1`,
  ).get({ t: tripId, d: day });
}

/**
 * After data left some days of a trip: drops ride days with nothing left,
 * resets the trip's dates, and removes the trip when no day is left.
 * Returns true when the trip was removed.
 */
export function recomputeTrip(db: DB, tripId: string, days: string[]): boolean {
  for (const day of days) if (!dayHasData(db, tripId, day)) db.prepare('DELETE FROM trip_days WHERE trip_id = ? AND day = ?').run(tripId, day);
  const span = db.prepare('SELECT MIN(day) AS s, MAX(day) AS e FROM trip_days WHERE trip_id = ?').get(tripId) as { s: string | null; e: string | null };
  if (!span.s) {
    db.prepare('UPDATE messages SET trip_id = NULL, day = NULL WHERE trip_id = ?').run(tripId);
    db.prepare('DELETE FROM segments WHERE trip_id = ?').run(tripId);
    db.prepare('DELETE FROM day_stats WHERE trip_id = ?').run(tripId);
    db.prepare('DELETE FROM source_days WHERE trip_id = ?').run(tripId);
    db.prepare('DELETE FROM moments WHERE trip_id = ?').run(tripId);
    db.prepare('DELETE FROM notes WHERE trip_id = ?').run(tripId);
    db.prepare('DELETE FROM trips WHERE id = ?').run(tripId);
    return true;
  }
  db.prepare('UPDATE trips SET start_date = ?, end_date = ? WHERE id = ?').run(span.s, span.e, tripId);
  return false;
}

/**
 * Removes a trip and what is filed under it: points, events, segments,
 * stats, photos and videos (files too). Messages are kept, without a trip.
 */
export function removeTrip(db: DB, mediaDir: string, tripId: string): Record<string, number> {
  const out: Record<string, number> = {};
  db.transaction(() => {
    const media = db.prepare('SELECT id FROM media WHERE trip_id = ?').all(tripId) as Array<{ id: string }>;
    for (const table of ['points', 'events', 'segments', 'day_stats', 'source_days', 'moments', 'notes', 'media', 'trip_days']) {
      out[table] = db.prepare(`DELETE FROM ${table} WHERE trip_id = ?`).run(tripId).changes;
    }
    out.messages_unfiled = db.prepare('UPDATE messages SET trip_id = NULL, day = NULL WHERE trip_id = ?').run(tripId).changes;
    out.trips = db.prepare('DELETE FROM trips WHERE id = ?').run(tripId).changes;
    for (const m of media) rmSync(join(mediaDir, m.id), { recursive: true, force: true });
  })();
  return out;
}

/**
 * Removes a rider and everything they recorded: devices, points, events,
 * stats, photos, videos, messages, notes about them, profile picture. Their
 * color frees up. Trips left with no data disappear. Notes they wrote about
 * others stay.
 */
export function removeRider(db: DB, dataDir: string, riderId: string): Removed {
  const removed: Removed = { trips: [], days: [], media: [], counts: {} };
  db.transaction(() => {
    const touched = db.prepare(
      `SELECT trip_id, day FROM points WHERE rider_id = @r GROUP BY trip_id, day
       UNION SELECT trip_id, day FROM events WHERE rider_id = @r
       UNION SELECT trip_id, day FROM media WHERE rider_id = @r
       UNION SELECT trip_id, day FROM messages WHERE rider_id = @r AND trip_id IS NOT NULL`,
    ).all({ r: riderId }) as Array<{ trip_id: string; day: string }>;
    removed.media = (db.prepare('SELECT id FROM media WHERE rider_id = ? AND deleted = 0').all(riderId) as Array<{ id: string }>).map((m) => m.id);
    const allMedia = (db.prepare('SELECT id FROM media WHERE rider_id = ?').all(riderId) as Array<{ id: string }>).map((m) => m.id);
    db.prepare('DELETE FROM push_held WHERE rider_id = ? OR message_id IN (SELECT id FROM messages WHERE rider_id = ?)').run(riderId, riderId);
    for (const table of ['points', 'events', 'segments', 'day_stats', 'media', 'messages', 'notes', 'last_seen', 'batches', 'fit_imports', 'drive_bys', 'source_days', 'motion_jolts', 'drives', 'drive_points']) {
      removed.counts[table] = db.prepare(`DELETE FROM ${table} WHERE rider_id = ?`).run(riderId).changes;
    }
    const avatar = db.prepare('SELECT avatar_path FROM riders WHERE id = ?').get(riderId) as { avatar_path: string | null } | undefined;
    removed.counts.devices = db.prepare('DELETE FROM devices WHERE rider_id = ?').run(riderId).changes;
    removed.counts.riders = db.prepare('DELETE FROM riders WHERE id = ?').run(riderId).changes;
    const byTrip = new Map<string, string[]>();
    for (const t of touched) if (t.trip_id) byTrip.set(t.trip_id, [...(byTrip.get(t.trip_id) ?? []), t.day]);
    for (const [tripId, days] of byTrip) {
      if (recomputeTrip(db, tripId, days)) removed.trips.push(tripId);
      for (const day of days) removed.days.push({ tripId, day });
    }
    for (const id of allMedia) rmSync(join(dataDir, 'media', id), { recursive: true, force: true });
    if (avatar?.avatar_path) rmSync(avatar.avatar_path, { force: true });
  })();
  return removed;
}

/** Removes a resort, its trips (with their data) and its map package. */
export function removeResort(db: DB, dataDir: string, packagesDir: string, resortId: string): Record<string, number> {
  const out: Record<string, number> = { trips: 0 };
  db.transaction(() => {
    for (const t of db.prepare('SELECT id FROM trips WHERE resort_id = ?').all(resortId) as Array<{ id: string }>) {
      removeTrip(db, join(dataDir, 'media'), t.id);
      out.trips++;
    }
    out.resorts = db.prepare('DELETE FROM resorts WHERE id = ?').run(resortId).changes;
  })();
  rmSync(join(packagesDir, resortId), { recursive: true, force: true });
  return out;
}
