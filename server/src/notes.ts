// "Did something new" (contract 0.9.20): a short note about a rider, written
// by anyone in their group, for what no phone can tell ("Rode the chairlift
// alone"). Filed under the trip and day the rider was riding at `t`, the same
// rule as bookmarks and media.
import type { DB } from './db.js';
import type { Note, NoteIn } from './contract.js';
import type { Filing } from './filing.js';
import type { Hub } from './hub.js';
import type { Auth, Store } from './store.js';
import { ApiError } from './errors.js';
import { validTime } from './filing.js';

interface NoteRow extends Note { group_id: string; trip_id: string; day: string }

const COLS = 'id, rider_id, author_id, t, text';

function view(r: NoteRow): Note {
  return { id: r.id, rider_id: r.rider_id, author_id: r.author_id, t: r.t, text: r.text };
}

export class Notes {
  constructor(private db: DB, private store: Store, private hub: Hub, private filing: Filing) {}

  private get(id: string): NoteRow | undefined {
    return this.db.prepare(`SELECT ${COLS}, group_id, trip_id, day FROM notes WHERE id = ?`).get(id) as NoteRow | undefined;
  }

  /** Stores a note, or returns the one already stored under its id. */
  post(a: Auth, body: NoteIn): Note {
    const id = body.id.toLowerCase();
    const prior = this.get(id);
    if (prior) {
      if (prior.group_id !== a.group.id) throw new ApiError(404, 'not_found', 'No such rider.');
      return view(prior);
    }
    const rider = this.store.getRider(body.rider_id.toLowerCase());
    if (!rider || rider.group_id !== a.group.id) throw new ApiError(404, 'not_found', 'No such rider.');
    const text = body.text.trim();
    if (!text) throw new ApiError(422, 'invalid', 'Write a few words about what they did.', { text: 'must not be blank' });
    const on = validTime(body.t) ? this.filing.riderTripOn(rider.id, rider.group_id, body.t) : null;
    if (!on) throw new ApiError(422, 'outside_trip', `${rider.name} was not on the mountain then.`);
    this.db.prepare(
      'INSERT INTO notes (id, group_id, trip_id, day, rider_id, author_id, t, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, a.group.id, on.trip.id, on.day, rider.id, a.rider.id, body.t, text, Date.now());
    this.hub.broadcast(a.group.id, { type: 'day_updated', trip_id: on.trip.id, date: on.day, rider_id: rider.id });
    return view(this.get(id)!);
  }

  /** Removes a note: its writer, the rider it is about, or an organizer of the group. */
  remove(a: Auth, rawId: string): void {
    const n = this.get(rawId.toLowerCase());
    if (!n || n.group_id !== a.group.id) throw new ApiError(404, 'not_found', 'No such note.');
    if (n.author_id !== a.rider.id && n.rider_id !== a.rider.id && !a.rider.organizer) {
      throw new ApiError(403, 'forbidden', 'Only the person who wrote this, the person it is about, or an organizer can remove it.');
    }
    this.db.prepare('DELETE FROM notes WHERE id = ?').run(n.id);
    this.hub.broadcast(a.group.id, { type: 'day_updated', trip_id: n.trip_id, date: n.day, rider_id: n.rider_id });
  }
}

/** A day's notes in time order, for `Day.notes`: one rider's when `riderId` is given. */
export function dayNotes(db: DB, tripId: string, day: string, riderId: string | null): Note[] {
  const rf = riderId ? ' AND rider_id = ?' : '';
  const args: unknown[] = [tripId, day];
  if (riderId) args.push(riderId);
  return (db.prepare(`SELECT ${COLS} FROM notes WHERE trip_id = ? AND day = ?${rf} ORDER BY t, id`).all(...args) as Note[]).map((r) => view(r as NoteRow));
}
