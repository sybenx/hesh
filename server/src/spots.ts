// The group's own named places (contract 0.9.25): the condo, the clubhouse.
// Only ever sent to the group; the map says "At the condo" for whoever is there.
import type { AtSpot, Spot } from './contract.js';
import type { DB } from './db.js';
import { ApiError } from './errors.js';
import { haversine } from './geo.js';
import type { Hub } from './hub.js';

const MAX_SPOTS = 50;
/** A pin stands for a building and its door: this far from it (m) is there. */
const REACH_M = 75;
/** More of a phone's own error than this (m) is too rough to say "at". */
const SURE_M = 120;
/** Positions rougher than this (m) say nothing about one building. */
const ROUGH_M = 400;

export interface Pos { lat: number; lon: number; acc?: number | null }

/** The place a position is at, or near when it can't be told for sure. Null when at none. */
export function spotAt(spots: Spot[], p: Pos): AtSpot | null {
  const acc = p.acc ?? 30;
  if (acc > ROUGH_M) return null;
  const by = spots.map((s) => ({ s, m: haversine(p.lat, p.lon, s.lat, s.lon) })).sort((a, b) => a.m - b.m);
  const best = by[0];
  if (!best || best.m > REACH_M + acc) return null;
  const second = by[1];
  const sure = acc <= SURE_M && !(second && second.m <= REACH_M + acc && second.m - best.m < acc);
  return { id: best.s.id, name: best.s.name, ...(sure ? {} : { near: true }) };
}

export class Spots {
  private cache = new Map<string, Spot[]>();
  /** Called after a change, so the group sees who is at the place right away. */
  onChange: (groupId: string) => void = () => {};

  constructor(private db: DB, private hub: Hub) {}

  list(groupId: string): Spot[] {
    let l = this.cache.get(groupId);
    if (!l) {
      l = this.db.prepare('SELECT id, name, lat, lon FROM spots WHERE group_id = ? ORDER BY created_at, id').all(groupId) as Spot[];
      this.cache.set(groupId, l);
    }
    return l;
  }

  put(groupId: string, riderId: string, body: Spot): Spot {
    const id = body.id.toLowerCase();
    const name = body.name.trim().replace(/\s+/g, ' ');
    if (!name) throw new ApiError(422, 'invalid', 'Give the place a name.', { name: 'must not be blank' });
    const had = this.db.prepare('SELECT group_id FROM spots WHERE id = ?').get(id) as { group_id: string } | undefined;
    if (had && had.group_id !== groupId) throw new ApiError(404, 'not_found', 'No such place.');
    if (!had && this.list(groupId).length >= MAX_SPOTS) throw new ApiError(422, 'invalid', `A group can have ${MAX_SPOTS} places. Delete one first.`);
    this.db.prepare(
      `INSERT INTO spots (id, group_id, name, lat, lon, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, lat = excluded.lat, lon = excluded.lon`,
    ).run(id, groupId, name, body.lat, body.lon, riderId, Date.now());
    this.changed(groupId);
    return { id, name, lat: body.lat, lon: body.lon };
  }

  remove(groupId: string, rawId: string): void {
    const r = this.db.prepare('DELETE FROM spots WHERE id = ? AND group_id = ?').run(rawId.toLowerCase(), groupId);
    if (!r.changes) throw new ApiError(404, 'not_found', 'No such place.');
    this.changed(groupId);
  }

  private changed(groupId: string): void {
    this.cache.delete(groupId);
    const spots = this.list(groupId);
    // Never to a watcher without the group's token.
    this.hub.broadcastEach(groupId, (c) => (c.riderId ? { type: 'spots', spots } : null));
    this.onChange(groupId);
  }
}
