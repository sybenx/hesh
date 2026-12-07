// Live dots move smoothly. Phones send a position every few seconds; between
// them a riding dot keeps going the way the rider was heading (a little less
// far than they probably went, so it rarely has to back up), and when a new
// position comes in the dot eases onto it instead of jumping.
import type { RiderTrack } from './store';

/** A dot keeps pace with the rider this long after their last position (s), a little slower than they were going... */
const KEEP_S = 8;
const KEEP_PACE = 0.9;
/** ...then slows to a stop over about this long (s). */
const STOP_S = 3;
/** Easing from where the dot was onto the new position. */
const BLEND_MS = 1500;
/** A new position farther than this from the dot: jump there. */
const SNAP_M = 400;
/** Heading from a fix at least this much older, and at most this much. */
const PACE_MIN_MS = 1000;
const PACE_FROM_MS = 5000;
const PACE_MAX_MS = 30_000;
/** Faster or slower than this (m/s) is not a heading worth following. */
const MIN_MPS = 1;
const MAX_MPS = 40;
/** A position older than this isn't glided any more. */
export const GLIDE_FOR_MS = 30_000;

interface Fix { lon: number; lat: number; t: number; spd?: number | null }
interface Mem { key: number; from: { lon: number; lat: number }; at: number; last: { lon: number; lat: number } }
const mem = new Map<string, Mem>();

const M_PER_DEG = 111_320;
function metres(a: { lon: number; lat: number }, b: { lon: number; lat: number }): number {
  const dx = (b.lon - a.lon) * M_PER_DEG * Math.cos((a.lat * Math.PI) / 180);
  const dy = (b.lat - a.lat) * M_PER_DEG;
  return Math.hypot(dx, dy);
}

/** Index of the last fix at or before t, or -1. */
function lastAt(ts: number[], t: number): number {
  let lo = 0, hi = ts.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ts[mid] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/** Where the rider was heading at `fix` (degrees per ms), or null. */
function pace(tr: RiderTrack | undefined, fix: Fix): { lon: number; lat: number } | null {
  if (!tr || tr.t.length < 2) return null;
  const n = lastAt(tr.t, fix.t);
  let j = n - 1;
  while (j > 0 && fix.t - tr.t[j] < PACE_FROM_MS) j--;
  if (j < 0) return null;
  const dt = fix.t - tr.t[j];
  if (dt < PACE_MIN_MS || dt > PACE_MAX_MS) return null;
  const from = { lon: tr.lon[j], lat: tr.lat[j] };
  const mps = metres(from, fix) / (dt / 1000);
  if (mps < MIN_MPS || mps > MAX_MPS) return null;
  // The phone's own speed at that moment, when it has one: a rider who just
  // stopped has a heading but no speed, and the dot stays put.
  const spd = fix.spd != null && Number.isFinite(fix.spd) ? fix.spd : mps;
  if (spd < MIN_MPS) return null;
  const k = Math.min(spd, MAX_MPS) / mps;
  return { lon: ((fix.lon - from.lon) / dt) * k, lat: ((fix.lat - from.lat) / dt) * k };
}

/**
 * Where to draw a riding rider's dot. `now` is server time, `wall` the
 * page's clock (performance.now()), for the easing.
 */
export function glide(id: string, tr: RiderTrack | undefined, fix: Fix, now: number, wall: number): { lon: number; lat: number } {
  const v = pace(tr, fix);
  const dt = Math.min(Math.max(now - fix.t, 0), GLIDE_FOR_MS) / 1000;
  // Runs on for about one position's worth, then slows to a stop.
  const ahead = KEEP_PACE * (dt <= KEEP_S ? dt : KEEP_S + STOP_S * (1 - Math.exp(-(dt - KEEP_S) / STOP_S))) * 1000;
  const target = v ? { lon: fix.lon + v.lon * ahead, lat: fix.lat + v.lat * ahead } : { lon: fix.lon, lat: fix.lat };
  let g = mem.get(id);
  if (!g || g.key !== fix.t) {
    const from = g && metres(g.last, target) <= SNAP_M ? g.last : target;
    g = { key: fix.t, from, at: wall, last: target };
    mem.set(id, g);
  }
  const f = Math.min(1, Math.max(0, (wall - g.at) / BLEND_MS));
  const s = f * f * (3 - 2 * f);
  const pos = { lon: g.from.lon + (target.lon - g.from.lon) * s, lat: g.from.lat + (target.lat - g.from.lat) * s };
  g.last = pos;
  return pos;
}

/** Forget a rider's dot (not riding any more), so it starts fresh next time. */
export function forgetGlide(id: string): void {
  mem.delete(id);
}
