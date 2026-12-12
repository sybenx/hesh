// Photos and videos: registration, chunked resumable upload, signed URLs,
// visibility, deletion, the day's zip, and placing each item on the track.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, createReadStream, existsSync, ftruncateSync, mkdirSync, openSync, rmSync, statfsSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { DB, Seq } from './db.js';
import type { S, StreamEvent } from './contract.js';
import type { Hub } from './hub.js';
import { validTime, type Filing } from './filing.js';
import type { Store } from './store.js';

export type Media = S['Media'];
export type MediaUpload = S['MediaUpload'];
export type MediaCreate = S['MediaCreate'];
type VariantSpec = S['VariantSpec'];
export type Variant = 'preview' | 'original';

export interface MediaRow {
  id: string; rider_id: string; trip_id: string; day: string; kind: 'photo' | 'video'; taken_at: number;
  lat: number | null; lon: number | null; position_source: 'exif' | 'track' | 'none';
  duration_ms: number | null; width: number | null; height: number | null; file_name: string | null;
  public_override: number | null; preview_spec: string; preview_offset: number;
  original_spec: string | null; original_offset: number; deleted: number; seq: number; created_at: number;
}

/** Who is looking: a group member (token) sees private items too. */
export interface Viewer { groupId: string | null }

/** Signed URLs stay valid at least this long, so an open map keeps working. */
const SIG_TTL_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;
/** A track fix this close in time can place a photo on its own. */
const NEAR_MS = 2 * 60_000;
/** Two fixes around the photo, each within this, are interpolated. */
const SPAN_MS = 10 * 60_000;

export class MediaError extends Error {
  constructor(public status: number, public code: 'not_found' | 'forbidden' | 'spec_conflict' | 'outside_trip' | 'offset_mismatch' | 'checksum_mismatch' | 'too_large' | 'invalid' | 'server_error', message: string, public offset?: number) {
    super(message);
  }
}

export class MediaService {
  private verifying = new Set<string>();
  /** New photos and videos are refused below this much free space. */
  minFreeBytes = 5 * 1024 ** 3;

  /** Free bytes on the disk that holds the media folder. */
  freeBytes(): number {
    const s = statfsSync(this.mediaDir);
    return s.bavail * s.bsize;
  }

  constructor(
    private db: DB,
    private store: Store,
    private seq: Seq,
    private hub: Hub,
    private secret: Buffer,
    private mediaDir: string,
    private filing: Filing,
  ) {
    mkdirSync(mediaDir, { recursive: true });
    // Late track data can place photos that had no position yet.
    hub.listen((_g, ev) => {
      if (ev.type === 'day_updated' && ev.trip_id && ev.date && ev.rider_id) this.replace(ev.trip_id, ev.date, ev.rider_id);
    });
  }

  // ------------------------------------------------------------ rows and views

  get(id: string): MediaRow | undefined {
    return this.db.prepare('SELECT * FROM media WHERE id = ?').get(id) as MediaRow | undefined;
  }

  groupOf(m: MediaRow): string | null {
    return this.store.getTrip(m.trip_id)?.group_id ?? null;
  }

  isPublic(m: MediaRow): boolean {
    if (m.public_override !== null) return !!m.public_override;
    return !!this.store.getRider(m.rider_id)?.media_public;
  }

  spec(m: MediaRow, v: Variant): VariantSpec | null {
    const s = v === 'preview' ? m.preview_spec : m.original_spec;
    return s ? (JSON.parse(s) as VariantSpec) : null;
  }

  offset(m: MediaRow, v: Variant): number {
    return v === 'preview' ? m.preview_offset : m.original_offset;
  }

  complete(m: MediaRow, v: Variant): boolean {
    const s = this.spec(m, v);
    return !!s && this.offset(m, v) === s.bytes;
  }

  visible(m: MediaRow, viewer: Viewer): boolean {
    if (m.deleted || !this.complete(m, 'preview')) return false;
    if (this.isPublic(m)) return true;
    return viewer.groupId !== null && viewer.groupId === this.groupOf(m);
  }

  path(id: string, v: Variant): string {
    return join(this.mediaDir, id, v);
  }

  /** Expiry rounded up to whole days so URLs stay stable (and cacheable) within a day. */
  private expiry(now = Date.now()): number {
    return Math.ceil((now + SIG_TTL_MS) / DAY_MS) * DAY_MS;
  }

  sign(subject: string, now = Date.now()): string {
    const exp = this.expiry(now);
    const mac = createHmac('sha256', this.secret).update(`${subject}|${exp}`).digest('base64url').slice(0, 32);
    return `${exp.toString(36)}.${mac}`;
  }

  checkSig(subject: string, sig: unknown, now = Date.now()): boolean {
    if (typeof sig !== 'string' || !sig) return false;
    const [e, mac] = sig.split('.');
    const exp = parseInt(e ?? '', 36);
    if (!Number.isFinite(exp) || exp < now || !mac) return false;
    const want = createHmac('sha256', this.secret).update(`${subject}|${exp}`).digest('base64url').slice(0, 32);
    const a = Buffer.from(mac), b = Buffer.from(want);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  url(m: MediaRow, v: Variant): string | null {
    if (!this.complete(m, v)) return null;
    const base = `/api/media/${m.id}/${v}`;
    return this.isPublic(m) ? base : `${base}?sig=${this.sign(`media|${m.id}|${v}`)}`;
  }

  view(m: MediaRow): Media {
    return {
      id: m.id,
      rider_id: m.rider_id,
      trip_id: m.trip_id,
      kind: m.kind,
      taken_at: m.taken_at,
      lat: m.lat,
      lon: m.lon,
      position_source: m.position_source,
      duration_ms: m.duration_ms,
      width: m.width,
      height: m.height,
      file_name: m.file_name,
      public: this.isPublic(m),
      preview_url: this.url(m, 'preview'),
      original_url: this.url(m, 'original'),
    };
  }

  upload(m: MediaRow): MediaUpload {
    const status = (v: Variant) => {
      const s = this.spec(m, v)!;
      return { offset: this.offset(m, v), bytes: s.bytes, complete: this.complete(m, v) };
    };
    const out: MediaUpload = { media: this.view(m), preview: status('preview') };
    if (m.original_spec) out.original = status('original');
    return out;
  }

  // ------------------------------------------------------------ register

  create(riderId: string, groupId: string, body: MediaCreate): MediaUpload {
    const id = body.id.toLowerCase();
    const sameSpec = (a: VariantSpec, b: VariantSpec) => a.bytes === b.bytes && a.mime === b.mime && a.sha256 === b.sha256;
    const existing = this.get(id);
    if (existing) {
      if (existing.rider_id !== riderId || existing.deleted) throw new MediaError(409, 'spec_conflict', 'This id is already used.');
      if (!sameSpec(this.spec(existing, 'preview')!, body.preview)) throw new MediaError(409, 'spec_conflict', 'The preview was declared differently before.');
      if (body.original) {
        const prev = this.spec(existing, 'original');
        if (prev && !sameSpec(prev, body.original)) throw new MediaError(409, 'spec_conflict', 'The original was declared differently before.');
        if (!prev) this.db.prepare('UPDATE media SET original_spec = ? WHERE id = ?').run(JSON.stringify(specOf(body.original)), id);
      }
      return this.upload(this.get(id)!);
    }
    if (!validTime(body.taken_at)) throw new MediaError(422, 'outside_trip', 'The time this was taken is not a real ride day.');
    // A full disk is temporary: 507 lets the phone keep the item and try later.
    const free = this.freeBytes();
    if (free < this.minFreeBytes) throw new MediaError(507, 'server_error', `The server is low on space (${Math.round(free / 1024 ** 2)} MB free); photos and videos wait on the phone for now.`);
    // The rider's trip on the local date it was taken; an EXIF position inside
    // a resort picks that resort. Media never starts a ride day.
    const exifOk = typeof body.lat === 'number' && typeof body.lon === 'number' && Math.abs(body.lat) <= 90 && Math.abs(body.lon) <= 180;
    const exifResort = exifOk ? this.filing.resortAt(body.lon!, body.lat!) : null;
    let options = this.filing.tripsOn(groupId, body.taken_at, exifResort?.row.id);
    let pick = options.find((o) => this.filing.riderActive(riderId, o.trip.id, o.day)) ?? (exifResort ? options[0] : undefined);
    if (!pick && exifResort) {
      // EXIF says a resort nobody rode that day: trust the rider's own day instead.
      options = this.filing.tripsOn(groupId, body.taken_at);
      pick = options.find((o) => this.filing.riderActive(riderId, o.trip.id, o.day));
    }
    // Added by hand from a day the rider recorded nothing: the group's trip that day.
    pick ??= options[0];
    if (!pick) throw new MediaError(422, 'outside_trip', 'This was taken outside every ride day.');
    const at = { tripId: pick.trip.id, day: pick.day };
    let lat: number | null = null, lon: number | null = null;
    let source: MediaRow['position_source'] = 'none';
    // EXIF counts only inside a resort, the same rule as points.
    if (exifResort && exifResort.row.id === pick.trip.resort_id) {
      lat = body.lat!; lon = body.lon!; source = 'exif';
    } else {
      const pos = this.fromTrack(riderId, at.tripId, at.day, body.taken_at);
      if (pos) { lat = pos.lat; lon = pos.lon; source = 'track'; }
    }
    this.db.prepare(
      `INSERT INTO media (id, rider_id, trip_id, day, kind, taken_at, lat, lon, position_source, duration_ms, width, height, file_name,
         public_override, preview_spec, preview_offset, original_spec, original_offset, deleted, seq, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 0, ?, ?)`,
    ).run(
      id, riderId, at.tripId, at.day, body.kind, body.taken_at, lat, lon, source,
      body.duration_ms ?? null, body.width ?? null, body.height ?? null, body.file_name ?? null,
      body.public === undefined ? null : body.public ? 1 : 0,
      JSON.stringify(specOf(body.preview)), body.original ? JSON.stringify(specOf(body.original)) : null,
      this.seq.next(), Date.now(),
    );
    return this.upload(this.get(id)!);
  }

  /** Position on the rider's track at `t`, or null when the track has nothing near. */
  fromTrack(riderId: string, tripId: string, day: string, t: number): { lat: number; lon: number } | null {
    type P = { t: number; lat: number; lon: number };
    const before = this.db.prepare('SELECT t, lat, lon FROM points WHERE trip_id = ? AND day = ? AND rider_id = ? AND merged = 1 AND t <= ? ORDER BY t DESC LIMIT 1').get(tripId, day, riderId, t) as P | undefined;
    const after = this.db.prepare('SELECT t, lat, lon FROM points WHERE trip_id = ? AND day = ? AND rider_id = ? AND merged = 1 AND t >= ? ORDER BY t ASC LIMIT 1').get(tripId, day, riderId, t) as P | undefined;
    const round = (x: number) => Math.round(x * 1e7) / 1e7;
    if (before && after && t - before.t <= SPAN_MS && after.t - t <= SPAN_MS) {
      const f = after.t === before.t ? 0 : (t - before.t) / (after.t - before.t);
      return { lat: round(before.lat + (after.lat - before.lat) * f), lon: round(before.lon + (after.lon - before.lon) * f) };
    }
    const near = [before, after].filter((p): p is P => !!p && Math.abs(p.t - t) <= NEAR_MS).sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0];
    return near ? { lat: near.lat, lon: near.lon } : null;
  }

  /** Re-places a rider-day's items that have no position of their own. */
  replace(tripId: string, day: string, riderId: string): void {
    const rows = this.db.prepare(`SELECT * FROM media WHERE trip_id = ? AND day = ? AND rider_id = ? AND deleted = 0 AND position_source != 'exif'`).all(tripId, day, riderId) as MediaRow[];
    for (const m of rows) {
      const pos = this.fromTrack(riderId, tripId, day, m.taken_at);
      const src = pos ? 'track' : 'none';
      if (pos?.lat === m.lat && pos?.lon === m.lon && src === m.position_source) continue;
      if (!pos && m.position_source === 'none') continue;
      this.db.prepare('UPDATE media SET lat = ?, lon = ?, position_source = ?, seq = ? WHERE id = ?').run(pos?.lat ?? null, pos?.lon ?? null, src, this.seq.next(), m.id);
      this.announce(this.get(m.id)!);
    }
  }

  // ------------------------------------------------------------ upload

  owned(id: string, riderId: string): MediaRow {
    const m = this.get(id.toLowerCase());
    if (!m || m.deleted || m.rider_id !== riderId) throw new MediaError(404, 'not_found', 'No such media.');
    return m;
  }

  /** Appends one chunk. Resolves with the new status; the last chunk is checked against its sha256. */
  async append(m: MediaRow, v: Variant, offset: number, chunk: Buffer, maxChunk: number): Promise<MediaUpload> {
    const spec = this.spec(m, v);
    if (!spec) throw new MediaError(404, 'not_found', 'This variant has not been declared yet.');
    const key = `${m.id}|${v}`;
    const have = this.offset(m, v);
    if (this.verifying.has(key) || offset !== have) throw new MediaError(409, 'offset_mismatch', 'Upload-Offset does not match.', have);
    if (chunk.length > maxChunk) throw new MediaError(413, 'too_large', 'Chunk is larger than max_chunk_bytes.');
    if (have + chunk.length > spec.bytes) throw new MediaError(413, 'too_large', 'Chunk goes past the declared size.');
    if (!chunk.length) return this.upload(m);
    const file = this.path(m.id, v);
    mkdirSync(join(this.mediaDir, m.id), { recursive: true });
    const fd = openSync(file, existsSync(file) ? 'r+' : 'w');
    try {
      ftruncateSync(fd, have);
      writeSync(fd, chunk, 0, chunk.length, have);
    } finally {
      closeSync(fd);
    }
    const next = have + chunk.length;
    const col = v === 'preview' ? 'preview_offset' : 'original_offset';
    if (next < spec.bytes) {
      this.db.prepare(`UPDATE media SET ${col} = ? WHERE id = ?`).run(next, m.id);
      return this.upload(this.get(m.id)!);
    }
    // Last chunk: the offset only moves once the checksum holds.
    this.verifying.add(key);
    let sum: string;
    try {
      sum = await sha256File(file);
    } finally {
      this.verifying.delete(key);
    }
    if (sum !== spec.sha256) {
      rmSync(file, { force: true });
      this.db.prepare(`UPDATE media SET ${col} = 0 WHERE id = ?`).run(m.id);
      throw new MediaError(422, 'checksum_mismatch', 'The file does not match its sha256; start again from 0.', 0);
    }
    this.db.prepare(`UPDATE media SET ${col} = ?, seq = ? WHERE id = ?`).run(next, this.seq.next(), m.id);
    const done = this.get(m.id)!;
    if (v === 'preview' || this.complete(done, 'preview')) this.announce(done);
    if (v === 'original') {
      const g = this.groupOf(done);
      if (g) this.hub.broadcast(g, { type: 'day_updated', trip_id: done.trip_id, date: done.day, rider_id: done.rider_id });
    }
    return this.upload(done);
  }

  /**
   * Clears uploads left unfinished for `maxAgeMs`: items whose preview never
   * completed go entirely; a half-sent original starts again from 0.
   */
  sweepIncomplete(maxAgeMs: number, now = Date.now()): { removed: number; reset: number } {
    const old = this.db.prepare('SELECT * FROM media WHERE deleted = 0 AND created_at < ?').all(now - maxAgeMs) as MediaRow[];
    let removed = 0, reset = 0;
    for (const m of old) {
      if (!this.complete(m, 'preview')) {
        this.db.prepare('DELETE FROM media WHERE id = ?').run(m.id);
        rmSync(join(this.mediaDir, m.id), { recursive: true, force: true });
        removed++;
      } else if (m.original_spec && !this.complete(m, 'original') && m.original_offset > 0) {
        this.db.prepare('UPDATE media SET original_offset = 0 WHERE id = ?').run(m.id);
        rmSync(this.path(m.id, 'original'), { force: true });
        reset++;
      }
    }
    return { removed, reset };
  }

  // ------------------------------------------------------------ change

  setPublic(m: MediaRow, pub: boolean): MediaRow {
    this.db.prepare('UPDATE media SET public_override = ?, seq = ? WHERE id = ?').run(pub ? 1 : 0, this.seq.next(), m.id);
    const next = this.get(m.id)!;
    this.announce(next);
    return next;
  }

  remove(m: MediaRow): void {
    this.db.prepare('UPDATE media SET deleted = 1, seq = ? WHERE id = ?').run(this.seq.next(), m.id);
    rmSync(join(this.mediaDir, m.id), { recursive: true, force: true });
    const g = this.groupOf(m);
    if (g) this.hub.broadcast(g, { type: 'media_removed', media_id: m.id });
  }

  /** The rider's media_public changed: every item's visibility may have changed. */
  riderVisibilityChanged(riderId: string): void {
    const rows = this.db.prepare('SELECT id FROM media WHERE rider_id = ? AND deleted = 0').all(riderId) as Array<{ id: string }>;
    for (const r of rows) {
      this.db.prepare('UPDATE media SET seq = ? WHERE id = ?').run(this.seq.next(), r.id);
      this.announce(this.get(r.id)!);
    }
  }

  /** Tells each open map about an item: `media` if it may see it, else `media_removed`. */
  announce(m: MediaRow): void {
    const g = this.groupOf(m);
    if (!g || !this.complete(m, 'preview')) return;
    const view = this.view(m);
    const pub = this.isPublic(m);
    this.hub.broadcastEach(g, (c): StreamEvent => (pub || c.riderId ? { type: 'media', media: view } : { type: 'media_removed', media_id: m.id }));
  }

  // ------------------------------------------------------------ day

  /** The day's media for this viewer, plus removals for a top-up. */
  forDay(tripId: string, day: string, viewer: Viewer, since: number | null, riderFilter: string | null): { media: Media[]; removed: string[]; zipUrl: string | null } {
    const rf = riderFilter ? ' AND rider_id = @rider' : '';
    const rows = this.db.prepare(`SELECT * FROM media WHERE trip_id = @trip AND day = @day${rf} ORDER BY taken_at`).all({ trip: tripId, day, rider: riderFilter }) as MediaRow[];
    const media: Media[] = [];
    const removed: string[] = [];
    let originals = 0, privateOriginals = 0;
    for (const m of rows) {
      const vis = this.visible(m, viewer);
      if (vis && this.complete(m, 'original')) {
        originals++;
        if (!this.isPublic(m)) privateOriginals++;
      }
      if (since !== null && m.seq <= since) continue;
      if (vis) media.push(this.view(m));
      else if (since !== null) removed.push(m.id);
    }
    let zipUrl: string | null = null;
    if (originals) {
      zipUrl = `/api/trips/${tripId}/days/${day}/media.zip`;
      if (privateOriginals) zipUrl += `?sig=${this.sign(`zip|${tripId}|${day}`)}`;
    }
    return { media, removed, zipUrl };
  }

  /** Items whose originals go in the day's zip for this viewer. */
  zipItems(tripId: string, day: string, viewer: Viewer): MediaRow[] {
    const rows = this.db.prepare('SELECT * FROM media WHERE trip_id = ? AND day = ? AND deleted = 0 ORDER BY taken_at').all(tripId, day) as MediaRow[];
    return rows.filter((m) => this.visible(m, viewer) && this.complete(m, 'original'));
  }

  // ------------------------------------------------------------ trip (0.9.28)

  /** Every item of a trip this viewer sees, oldest first, maybe one rider's. */
  private tripRows(tripId: string, viewer: Viewer, rider: string | null): MediaRow[] {
    const rf = rider ? ' AND rider_id = @rider' : '';
    const rows = this.db.prepare(`SELECT * FROM media WHERE trip_id = @trip AND deleted = 0${rf} ORDER BY taken_at`).all({ trip: tripId, rider }) as MediaRow[];
    return rows.filter((m) => this.visible(m, viewer));
  }

  /** A trip's media for one rider's card, and the zip of their originals. */
  forTrip(tripId: string, viewer: Viewer, rider: string | null): { media: Media[]; zip_url: string | null } {
    const rows = this.tripRows(tripId, viewer, rider);
    const originals = rows.filter((m) => this.complete(m, 'original'));
    let zip: string | null = null;
    if (originals.length) {
      const q = new URLSearchParams();
      if (rider) q.set('rider', rider);
      if (originals.some((m) => !this.isPublic(m))) q.set('sig', this.sign(`tripzip|${tripId}|${rider ?? ''}`));
      zip = `/api/trips/${tripId}/media.zip${q.size ? `?${q}` : ''}`;
    }
    return { media: rows.map((m) => this.view(m)), zip_url: zip };
  }

  /** Items whose originals go in the trip's zip for this viewer. */
  tripZipItems(tripId: string, viewer: Viewer, rider: string | null): MediaRow[] {
    return this.tripRows(tripId, viewer, rider).filter((m) => this.complete(m, 'original'));
  }

  fileStat(m: MediaRow, v: Variant): { path: string; size: number } | null {
    if (!this.complete(m, v)) return null;
    const p = this.path(m.id, v);
    if (!existsSync(p)) return null;
    return { path: p, size: statSync(p).size };
  }
}

function specOf(s: VariantSpec): VariantSpec {
  return { bytes: s.bytes, mime: s.mime, sha256: s.sha256 };
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}
