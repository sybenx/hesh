// Reads and writes for groups, riders, devices, resorts and trips, returning
// the contract's shapes.
import { createHash, randomUUID } from 'node:crypto';
import type { DB } from './db.js';
import { getMeta, setMeta } from './db.js';
import { checkCode, hashCode, normalizeCode } from './auth.js';
import type { GeoJsonPolygon, Group, GroupPhone, PhoneHealth, ResortSummary, Rider, RiderLevel, Trip, Tunables } from './contract.js';
import { TUNABLE_DEFAULTS } from './contract.js';
import { dayRange, addDays, localDate } from './time.js';

export const DEFAULT_PALETTE = [
  '#e6194b', '#3cb44b', '#ffe119', '#4363d8', '#f58231', '#911eb4',
  '#42d4f4', '#f032e6', '#bfef45', '#fabed4', '#469990', '#9a6324',
];

export interface GroupRow { id: string; name: string; code_salt: string; code_hash: string; palette: string; tunables: string; created_at: number; code?: string | null }
export interface RiderRow { id: string; group_id: string; name: string; color: string; avatar_path: string | null; media_public: number; organizer: number; created_at: number; updated_at: number; compare?: number | null; share_hr?: number; moment_alerts?: number; level?: string | null }
export interface DeviceRow { id: string; rider_id: string; platform: string; device_name: string | null; token_hash: string; created_at: number; last_used_at?: number | null; health?: string | null }
export interface ResortRow { id: string; name: string; timezone: string; lifts_close: string; buffer_m: number; boundary: string; package_version: string; hidden: number; status_url: string | null; ski_area_id?: string | null; map_building?: number; created_at: number; updated_at: number }
export interface TripRow { id: string; group_id: string; resort_id: string; start_date: string; end_date: string; created_at: number; tv_hidden?: string | null }

export interface Auth { device: DeviceRow; rider: RiderRow; group: GroupRow }

export class Store {
  private codeCache = new Map<string, { groupId: string; hash: string }>();

  constructor(readonly db: DB) {}

  // ------------------------------------------------------------ groups

  createGroup(name: string, code: string, palette = DEFAULT_PALETTE): GroupRow {
    const { salt, hash } = hashCode(code);
    const row: GroupRow = {
      id: randomUUID(), name, code_salt: salt, code_hash: hash,
      palette: JSON.stringify(palette), tunables: '{}', created_at: Date.now(), code: code.trim(),
    };
    this.db.prepare(
      'INSERT INTO groups (id, name, code_salt, code_hash, palette, tunables, created_at, code) VALUES (@id, @name, @code_salt, @code_hash, @palette, @tunables, @created_at, @code)',
    ).run(row);
    if (!getMeta(this.db, 'default_group_id')) setMeta(this.db, 'default_group_id', row.id);
    return row;
  }

  setGroupCode(groupId: string, code: string): void {
    const { salt, hash } = hashCode(code);
    this.db.prepare('UPDATE groups SET code_salt = ?, code_hash = ?, code = ? WHERE id = ?').run(salt, hash, code.trim(), groupId);
  }

  /**
   * Remembers the code as typed when the group has none on record (codes set
   * before contract 0.8.0 were kept only as a hash). Only call after it matched.
   */
  learnGroupCode(g: GroupRow, code: string): void {
    if (g.code) return;
    const c = code.trim();
    if (!c) return;
    this.db.prepare('UPDATE groups SET code = ? WHERE id = ? AND code IS NULL').run(c, g.id);
    g.code = c;
  }

  setTunables(groupId: string, tunables: Record<string, number>): void {
    this.db.prepare('UPDATE groups SET tunables = ? WHERE id = ?').run(JSON.stringify(tunables), groupId);
  }

  getGroup(id: string): GroupRow | undefined {
    return this.db.prepare('SELECT * FROM groups WHERE id = ?').get(id) as GroupRow | undefined;
  }

  listGroups(): GroupRow[] {
    return this.db.prepare('SELECT * FROM groups ORDER BY created_at').all() as GroupRow[];
  }

  defaultGroupId(envDefault: string | null): string | null {
    if (envDefault) return envDefault;
    const meta = getMeta(this.db, 'default_group_id');
    if (meta) return meta;
    const first = this.db.prepare('SELECT id FROM groups ORDER BY created_at LIMIT 1').get() as { id: string } | undefined;
    return first?.id ?? null;
  }

  setDefaultGroup(id: string): void {
    setMeta(this.db, 'default_group_id', id);
  }

  /** The group this code opens, or undefined. */
  async groupByCode(code: string): Promise<GroupRow | undefined> {
    const key = createHash('sha256').update(normalizeCode(code)).digest('hex');
    const hit = this.codeCache.get(key);
    if (hit) {
      const g = this.getGroup(hit.groupId);
      if (g && g.code_hash === hit.hash) return g;
      this.codeCache.delete(key);
    }
    for (const g of this.listGroups()) {
      if (await checkCode(code, g.code_salt, g.code_hash)) {
        this.codeCache.set(key, { groupId: g.id, hash: g.code_hash });
        return g;
      }
    }
    return undefined;
  }

  palette(g: GroupRow): string[] {
    return JSON.parse(g.palette) as string[];
  }

  tunables(g: GroupRow): Tunables {
    return { ...TUNABLE_DEFAULTS, ...(JSON.parse(g.tunables) as Partial<Tunables>) };
  }

  groupView(g: GroupRow): Group {
    return { id: g.id, name: g.name, palette: this.palette(g), riders: this.ridersOf(g.id).map((r) => this.riderView(r)) };
  }

  // ------------------------------------------------------------ riders

  ridersOf(groupId: string): RiderRow[] {
    return this.db.prepare('SELECT * FROM riders WHERE group_id = ? ORDER BY created_at').all(groupId) as RiderRow[];
  }

  getRider(id: string): RiderRow | undefined {
    return this.db.prepare('SELECT * FROM riders WHERE id = ?').get(id) as RiderRow | undefined;
  }

  riderView(r: RiderRow): Rider {
    return {
      id: r.id,
      name: r.name,
      color: r.color,
      avatar_url: r.avatar_path ? `/api/riders/${r.id}/avatar?v=${r.updated_at}` : null,
      organizer: !!r.organizer,
      media_public: !!r.media_public,
      compare: r.compare == null ? null : !!r.compare,
      share_heart_rate: r.share_hr === undefined ? true : !!r.share_hr,
      moment_alerts: !!r.moment_alerts,
      level: (r.level ?? null) as RiderLevel,
    };
  }

  /** 'name' or 'color' when taken by another rider of the group. */
  conflict(groupId: string, name: string | undefined, color: string | undefined, exceptRider?: string): 'name_taken' | 'color_taken' | null {
    if (name !== undefined) {
      const r = this.db.prepare('SELECT id FROM riders WHERE group_id = ? AND lower(name) = lower(?) AND id != ?').get(groupId, name, exceptRider ?? '');
      if (r) return 'name_taken';
    }
    if (color !== undefined) {
      const r = this.db.prepare('SELECT id FROM riders WHERE group_id = ? AND color = ? AND id != ?').get(groupId, color, exceptRider ?? '');
      if (r) return 'color_taken';
    }
    return null;
  }

  createRider(groupId: string, name: string, color: string): RiderRow {
    const now = Date.now();
    // The group's first rider is its organizer.
    const first = !this.db.prepare('SELECT 1 FROM riders WHERE group_id = ?').get(groupId);
    const row: RiderRow = { id: randomUUID(), group_id: groupId, name, color, avatar_path: null, media_public: 1, organizer: first ? 1 : 0, created_at: now, updated_at: now };
    this.db.prepare(
      'INSERT INTO riders (id, group_id, name, color, avatar_path, media_public, organizer, created_at, updated_at) VALUES (@id, @group_id, @name, @color, @avatar_path, @media_public, @organizer, @created_at, @updated_at)',
    ).run(row);
    return row;
  }

  updateRider(id: string, patch: { name?: string; color?: string; media_public?: boolean; compare?: boolean; share_heart_rate?: boolean; moment_alerts?: boolean; level?: RiderLevel }): RiderRow {
    const r = this.getRider(id)!;
    const next = {
      name: patch.name ?? r.name,
      color: patch.color ?? r.color,
      media_public: patch.media_public === undefined ? r.media_public : patch.media_public ? 1 : 0,
      compare: patch.compare === undefined ? r.compare ?? null : patch.compare ? 1 : 0,
      share_hr: patch.share_heart_rate === undefined ? r.share_hr ?? 1 : patch.share_heart_rate ? 1 : 0,
      moment_alerts: patch.moment_alerts === undefined ? r.moment_alerts ?? 0 : patch.moment_alerts ? 1 : 0,
      // undefined: unchanged; null: cleared (0.9.20).
      level: patch.level === undefined ? r.level ?? null : patch.level,
      updated_at: Math.max(Date.now(), r.updated_at + 1),
    };
    this.db.transaction(() => {
      this.db.prepare('UPDATE riders SET name = ?, color = ?, media_public = ?, compare = ?, share_hr = ?, moment_alerts = ?, level = ?, updated_at = ? WHERE id = ?').run(next.name, next.color, next.media_public, next.compare, next.share_hr, next.moment_alerts, next.level, next.updated_at, id);
      if (patch.media_public !== undefined) {
        // Changing the rider setting clears per-item choices.
        this.db.prepare('UPDATE media SET public_override = NULL WHERE rider_id = ? AND public_override IS NOT NULL').run(id);
      }
    })();
    return this.getRider(id)!;
  }

  setAvatar(id: string, path: string | null): RiderRow {
    const r = this.getRider(id)!;
    this.db.prepare('UPDATE riders SET avatar_path = ?, updated_at = ? WHERE id = ?').run(path, Math.max(Date.now(), r.updated_at + 1), id);
    return this.getRider(id)!;
  }

  setPushTarget(deviceId: string, kind: 'fcm' | 'webpush' | null, token: string | null, sub: string | null): void {
    this.db.prepare('UPDATE devices SET push_kind = ?, push_token = ?, push_sub = ? WHERE id = ?').run(kind, token, sub, deviceId);
  }

  // ------------------------------------------------------------ devices

  getDevice(id: string): DeviceRow | undefined {
    return this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id) as DeviceRow | undefined;
  }

  createDevice(id: string, riderId: string, platform: string, deviceName: string | null, tokenHash: string): DeviceRow {
    const row: DeviceRow = { id, rider_id: riderId, platform, device_name: deviceName, token_hash: tokenHash, created_at: Date.now() };
    this.db.prepare(
      'INSERT INTO devices (id, rider_id, platform, device_name, token_hash, created_at) VALUES (@id, @rider_id, @platform, @device_name, @token_hash, @created_at)',
    ).run(row);
    return row;
  }

  setDeviceTokenHash(id: string, hash: string): void {
    this.db.prepare('UPDATE devices SET token_hash = ? WHERE id = ?').run(hash, id);
  }

  /** The phone's tracker reached the server (0.9.29). Written at most once a minute. */
  heardFrom(device: DeviceRow, now = Date.now()): void {
    if (device.last_used_at && now - device.last_used_at < 60_000) return;
    this.db.prepare('UPDATE devices SET last_used_at = ? WHERE id = ?').run(now, device.id);
  }

  setPhoneHealth(deviceId: string, health: PhoneHealth): void {
    this.db.prepare('UPDATE devices SET health = ? WHERE id = ?').run(JSON.stringify(health), deviceId);
  }

  /** One phone per rider who has the app: the one heard from last, else the newest (0.9.29). */
  groupPhones(groupId: string): GroupPhone[] {
    const rows = this.db.prepare(
      `SELECT d.* FROM devices d JOIN riders r ON r.id = d.rider_id
       WHERE r.group_id = ? AND d.platform IN ('android', 'ios')
       ORDER BY COALESCE(d.last_used_at, 0) DESC, d.created_at DESC`,
    ).all(groupId) as DeviceRow[];
    const seen = new Set<string>();
    const out: GroupPhone[] = [];
    for (const d of rows) {
      if (seen.has(d.rider_id)) continue;
      seen.add(d.rider_id);
      const h = d.health ? (JSON.parse(d.health) as PhoneHealth) : null;
      const p: GroupPhone = { rider_id: d.rider_id, platform: d.platform as GroupPhone['platform'], problems: h?.problems ?? [] };
      if (d.device_name) p.device_name = d.device_name;
      if (d.last_used_at) p.heard_at = d.last_used_at;
      if (h) {
        p.checked_at = h.t;
        p.app_version = h.app_version;
        if (h.works_until !== undefined) p.works_until = h.works_until;
      }
      out.push(p);
    }
    return out;
  }

  deleteDevice(id: string): void {
    this.db.prepare('DELETE FROM devices WHERE id = ?').run(id);
  }

  authByTokenHash(hash: string): Auth | undefined {
    const device = this.db.prepare('SELECT * FROM devices WHERE token_hash = ?').get(hash) as DeviceRow | undefined;
    if (!device) return undefined;
    const rider = this.getRider(device.rider_id);
    if (!rider) return undefined;
    const group = this.getGroup(rider.group_id);
    if (!group) return undefined;
    return { device, rider, group };
  }

  // ------------------------------------------------------------ resorts

  getResort(id: string): ResortRow | undefined {
    return this.db.prepare('SELECT * FROM resorts WHERE id = ?').get(id) as ResortRow | undefined;
  }

  listResorts(): ResortRow[] {
    return this.db.prepare('SELECT * FROM resorts ORDER BY name').all() as ResortRow[];
  }

  upsertResort(r: Omit<ResortRow, 'created_at' | 'updated_at' | 'hidden' | 'status_url'>): ResortRow {
    const now = Date.now();
    this.db.prepare(
      `INSERT INTO resorts (id, name, timezone, lifts_close, buffer_m, boundary, package_version, created_at, updated_at)
       VALUES (@id, @name, @timezone, @lifts_close, @buffer_m, @boundary, @package_version, @now, @now)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, timezone = excluded.timezone, lifts_close = excluded.lifts_close,
         buffer_m = excluded.buffer_m, boundary = excluded.boundary, package_version = excluded.package_version, updated_at = excluded.updated_at`,
    ).run({ ...r, now });
    return this.getResort(r.id)!;
  }

  resortSummary(r: ResortRow): ResortSummary {
    const out: ResortSummary = { id: r.id, name: r.name, timezone: r.timezone, lifts_close: r.lifts_close, buffer_m: r.buffer_m, package_version: r.package_version };
    if (r.hidden) out.hidden = true;
    if (r.status_url) out.status_url = r.status_url;
    if (r.map_building) out.map_building = true;
    if (r.ski_area_id) out.ski_area_id = r.ski_area_id;
    return out;
  }

  /** The resort made from a ski area (0.9.0), if any. */
  resortForSkiArea(skiAreaId: string): ResortRow | undefined {
    return this.db.prepare('SELECT * FROM resorts WHERE ski_area_id = ?').get(skiAreaId) as ResortRow | undefined;
  }

  /** Marks a resort as made from a ski area, and whether its full map is still building. */
  setSkiArea(id: string, skiAreaId: string | null, building: boolean): ResortRow {
    this.db.prepare('UPDATE resorts SET ski_area_id = ?, map_building = ?, updated_at = ? WHERE id = ?').run(skiAreaId, building ? 1 : 0, Date.now(), id);
    return this.getResort(id)!;
  }

  setMapBuilding(id: string, building: boolean): ResortRow {
    this.db.prepare('UPDATE resorts SET map_building = ?, updated_at = ? WHERE id = ?').run(building ? 1 : 0, Date.now(), id);
    return this.getResort(id)!;
  }

  buildingResorts(): ResortRow[] {
    return this.db.prepare('SELECT * FROM resorts WHERE map_building = 1').all() as ResortRow[];
  }

  setStatusUrl(id: string, url: string | null): ResortRow {
    this.db.prepare('UPDATE resorts SET status_url = ?, updated_at = ? WHERE id = ?').run(url, Date.now(), id);
    return this.getResort(id)!;
  }

  setResortHidden(id: string, hidden: boolean): ResortRow {
    this.db.prepare('UPDATE resorts SET hidden = ?, updated_at = ? WHERE id = ?').run(hidden ? 1 : 0, Date.now(), id);
    return this.getResort(id)!;
  }

  setOrganizer(riderId: string, organizer: boolean): RiderRow {
    const r = this.getRider(riderId)!;
    this.db.prepare('UPDATE riders SET organizer = ?, updated_at = ? WHERE id = ?').run(organizer ? 1 : 0, Math.max(Date.now(), r.updated_at + 1), riderId);
    return this.getRider(riderId)!;
  }

  organizerCount(groupId: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM riders WHERE group_id = ? AND organizer = 1').get(groupId) as { n: number }).n;
  }

  renameGroup(groupId: string, name: string): void {
    this.db.prepare('UPDATE groups SET name = ? WHERE id = ?').run(name, groupId);
  }

  // ------------------------------------------------------------ trips

  createTrip(groupId: string, resortId: string, start: string, end: string): TripRow {
    const row: TripRow = { id: randomUUID(), group_id: groupId, resort_id: resortId, start_date: start, end_date: end, created_at: Date.now() };
    this.db.prepare(
      'INSERT INTO trips (id, group_id, resort_id, start_date, end_date, created_at) VALUES (@id, @group_id, @resort_id, @start_date, @end_date, @created_at)',
    ).run(row);
    return row;
  }

  getTrip(id: string): TripRow | undefined {
    return this.db.prepare('SELECT * FROM trips WHERE id = ?').get(id) as TripRow | undefined;
  }

  tripsOf(groupId: string): TripRow[] {
    return this.db.prepare('SELECT * FROM trips WHERE group_id = ? ORDER BY end_date DESC, start_date DESC, created_at DESC').all(groupId) as TripRow[];
  }

  listTrips(): TripRow[] {
    return this.db.prepare('SELECT * FROM trips ORDER BY end_date DESC').all() as TripRow[];
  }

  /** What the TV leaves out of the trip's show (0.9.20), kept as given. */
  tvHidden(t: TripRow): string[] {
    if (!t.tv_hidden) return [];
    try {
      const v = JSON.parse(t.tv_hidden) as unknown;
      return Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : [];
    } catch {
      return [];
    }
  }

  setTvHidden(tripId: string, keys: string[]): TripRow {
    this.db.prepare('UPDATE trips SET tv_hidden = ? WHERE id = ?').run(keys.length ? JSON.stringify(keys) : null, tripId);
    return this.getTrip(tripId)!;
  }

  /** Ride days of the trip, ascending. */
  tripDays(tripId: string): string[] {
    return (this.db.prepare('SELECT day FROM trip_days WHERE trip_id = ? ORDER BY day').all(tripId) as Array<{ day: string }>).map((r) => r.day);
  }

  /** `current` when someone in the group rode there today (resort-local). */
  tripStatus(t: TripRow, r: ResortRow, now = Date.now()): 'current' | 'past' {
    const today = localDate(now, r.timezone);
    return this.db.prepare('SELECT 1 FROM trip_days WHERE trip_id = ? AND day = ?').get(t.id, today) ? 'current' : 'past';
  }

  tripView(t: TripRow, now = Date.now()): Trip {
    const r = this.getResort(t.resort_id)!;
    return {
      id: t.id,
      group_id: t.group_id,
      resort: this.resortSummary(r),
      start_date: t.start_date,
      end_date: t.end_date,
      days: this.tripDays(t.id),
      status: this.tripStatus(t, r, now),
      tv_hidden: this.tvHidden(t),
    };
  }
}
