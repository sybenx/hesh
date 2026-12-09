// Wrecks (contract 0.9.23): each finished raw motion file is read once for
// hard jolts, which are kept in `motion_jolts`. Whether a jolt was a wreck
// depends on the rider's speed around it, which only the track knows, so
// moments.ts decides that (findMoments) each time the day is looked at again.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { DB } from './db.js';

/** Jolts this hard or harder are kept (3 g), so the wreck threshold can be tuned below its default. */
export const JOLT_FLOOR_MPS2 = 29.4;
/** Samples over the floor this close together are one jolt, kept at its hardest. */
const JOLT_MERGE_MS = 1000;
/** A file that decompresses to more than this is not a phone's (a 5 minute file is a few MB). */
const MAX_RAW_BYTES = 256 * 1024 ** 2;

export interface Jolt { t: number; peak: number }

/**
 * The jolts in one `.hmot.gz` file: accelerometer readings of at least
 * `floor` m/s² (gravity included), one per burst, at its hardest reading.
 * A file cut short reads up to where it ends; a file that is not one gives none.
 */
export function joltsOf(gz: Buffer, floor = JOLT_FLOOR_MPS2): Jolt[] {
  let raw: Buffer;
  try {
    raw = gunzipSync(gz, { maxOutputLength: MAX_RAW_BYTES });
  } catch {
    // A file whose last gzip member was cut short: read the members before it.
    raw = salvage(gz);
  }
  if (raw.length < 12 || raw.toString('latin1', 0, 8) !== 'HESHMOT1') return [];
  const n = raw.readUInt32LE(8);
  let head: { t0?: number; accel?: { scale?: number } | null; records?: Record<string, number> };
  try {
    head = JSON.parse(raw.toString('utf8', 12, 12 + n));
  } catch {
    return [];
  }
  const t0 = head.t0, scale = head.accel?.scale;
  if (typeof t0 !== 'number' || typeof scale !== 'number' || !head.records) return [];
  const size = new Map(Object.entries(head.records).map(([k, v]) => [Number(k), v]));
  const floor2 = (floor / scale) ** 2;
  const hits: Jolt[] = [];
  let i = 12 + n;
  while (i < raw.length) {
    const kind = raw[i]!;
    const len = size.get(kind);
    if (!len || len < 1 || i + len > raw.length) break;
    if (kind === 1 && len >= 11) {
      const x = raw.readInt16LE(i + 5), y = raw.readInt16LE(i + 7), z = raw.readInt16LE(i + 9);
      const m2 = x * x + y * y + z * z;
      if (m2 >= floor2) hits.push({ t: Math.round(t0 + raw.readInt32LE(i + 1) / 10), peak: Math.sqrt(m2) * scale });
    }
    i += len;
  }
  hits.sort((a, b) => a.t - b.t);
  const out: Jolt[] = [];
  let last = -Infinity;
  for (const h of hits) {
    const cur = out[out.length - 1];
    if (cur && h.t - last < JOLT_MERGE_MS) {
      if (h.peak > cur.peak) { cur.t = h.t; cur.peak = h.peak; }
    } else {
      out.push({ ...h });
    }
    last = h.t;
  }
  for (const j of out) j.peak = Math.round(j.peak * 10) / 10;
  return out;
}

/** The complete gzip members at the front of a file whose end is broken. */
function salvage(gz: Buffer): Buffer {
  const parts: Buffer[] = [];
  let start = 0;
  // Each member starts with 1f 8b 08; try every one in turn.
  for (let at = 3; at <= gz.length; at++) {
    if (at < gz.length && !(gz[at] === 0x1f && gz[at + 1] === 0x8b && gz[at + 2] === 0x08)) continue;
    try {
      parts.push(gunzipSync(gz.subarray(start, at), { maxOutputLength: MAX_RAW_BYTES }));
      start = at;
    } catch { /* not the end of this member yet */ }
  }
  return Buffer.concat(parts);
}

export interface FiledMotion { id: string; rider_id: string; device_id: string; path: string; start: number; end?: number }

/** Reads motion files for jolts and stores them; tells `onDays` which ride days may have new wrecks. */
export class WreckScanner {
  /** Called with the trip days a scanned file touches. */
  onDays?: (days: Array<{ tripId: string; day: string; riderId: string }>) => void;

  constructor(private db: DB, private root: string, private log: { error: (o: object, m: string) => void; info?: (o: object, m: string) => void }) {}

  /** Reads one finished file (path relative to the motion folder) and stores its jolts. Never throws. */
  scan(f: FiledMotion): void {
    try {
      const full = join(this.root, f.path);
      const jolts = existsSync(full) ? joltsOf(readFileSync(full)) : [];
      const lo = Math.min(f.start, jolts[0]?.t ?? f.start);
      const hi = Math.max(f.end ?? f.start, jolts[jolts.length - 1]?.t ?? f.start);
      this.db.transaction(() => {
        const ins = this.db.prepare('INSERT OR REPLACE INTO motion_jolts (rider_id, device_id, t, peak) VALUES (?, ?, ?, ?)');
        for (const j of jolts) ins.run(f.rider_id, f.device_id, j.t, j.peak);
        this.db.prepare('INSERT OR REPLACE INTO motion_scans (path, rider_id, scanned_at) VALUES (?, ?, ?)').run(f.path, f.rider_id, Date.now());
      })();
      if (!jolts.length) return;
      const days = this.db.prepare(
        `SELECT DISTINCT trip_id AS tripId, day FROM points WHERE rider_id = ? AND trip_id != '' AND t BETWEEN ? AND ?`,
      ).all(f.rider_id, lo - 60_000, hi + 60_000) as Array<{ tripId: string; day: string }>;
      if (days.length) this.onDays?.(days.map((d) => ({ ...d, riderId: f.rider_id })));
    } catch (err) {
      this.log.error({ err, path: f.path }, 'reading a motion file for wrecks failed');
    }
  }

  /**
   * Reads every finished file not read yet (those sent before wrecks were
   * found, or while the server was down), one at a time so requests keep
   * flowing. Files are known by the upload records kept in `.incoming`.
   */
  async catchUp(): Promise<number> {
    const incoming = join(this.root, '.incoming');
    let names: string[] = [];
    try { names = readdirSync(incoming); } catch { return 0; }
    const seen = this.db.prepare('SELECT 1 FROM motion_scans WHERE path = ?');
    let n = 0;
    for (const name of names.filter((x) => x.endsWith('.done.json')).sort()) {
      let f: FiledMotion;
      try { f = JSON.parse(readFileSync(join(incoming, name), 'utf8')) as FiledMotion; } catch { continue; }
      if (!f.path || !f.rider_id || seen.get(f.path)) continue;
      this.scan(f);
      n++;
      await new Promise((r) => setImmediate(r));
    }
    return n;
  }
}
