// Where everyone is at the time the map shows, live or replayed.
import type { LastSeen } from './api';
import { isLive, serverNow, state, viewT, type RiderTrack } from './store';
import { zonedMs } from './time';
import { areaResort, offArea } from './area';
import { forgetGlide, glide, GLIDE_FOR_MS } from './glide';

/** 'away': recording, but off the ski area (in town, driving home). */
export type Look = 'riding' | 'away' | 'paused' | 'stopped' | 'waiting' | 'stale' | 'none';

/** Index of the last fix at or before t, or -1. */
export function idxAt(ts: number[], t: number): number {
  let lo = 0, hi = ts.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ts[mid] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

const GAP_MS = 2 * 60_000;

export interface At { lon: number; lat: number; alt: number | null; spd: number | null; t: number }

/** Position at time t, between fixes when they are close together.
 *  `join`: between any two fixes, however far apart (riding a lift, where
 *  phones go quiet: the dot rides up the line rather than jumping to the top). */
export function trackAt(tr: RiderTrack, t: number, join = false): At | null {
  const i = idxAt(tr.t, t);
  if (i < 0) return null;
  const a = { lon: tr.lon[i], lat: tr.lat[i], alt: tr.alt[i], spd: tr.spd[i], t: tr.t[i] };
  const j = i + 1;
  if (j >= tr.t.length || (!join && tr.t[j] - tr.t[i] > GAP_MS) || t === tr.t[i]) return a;
  const f = (t - tr.t[i]) / (tr.t[j] - tr.t[i]);
  return {
    lon: a.lon + (tr.lon[j] - a.lon) * f,
    lat: a.lat + (tr.lat[j] - a.lat) * f,
    alt: a.alt != null && tr.alt[j] != null ? a.alt + (tr.alt[j]! - a.alt) * f : a.alt,
    spd: a.spd,
    t,
  };
}

/**
 * The rider's average speed over a few seconds of track around t (m/s), or
 * null with no speeds there. One phone reading on its own jumps around; the
 * average reads steady, and it is the same for the same moment whether the
 * replay plays or is dragged. Speeds run straight from one fix to the next;
 * missing ones are skipped, and so are gaps between fixes too long to join.
 * No allocations: it runs for every dot on every replay frame.
 */
export function speedAround(tr: RiderTrack, t: number, spanMs = 10_000): number | null {
  const a = t - spanMs / 2, b = t + spanMs / 2;
  const ts = tr.t, vs = tr.spd;
  let i = idxAt(ts, a);
  if (i < 0) i = 0;
  let sum = 0, dur = 0;
  for (; i + 1 < ts.length && ts[i] < b; i++) {
    const t0 = ts[i], t1 = ts[i + 1];
    if (t1 <= t0 || t1 - t0 > GAP_MS) continue;
    const v0 = vs[i] ?? vs[i + 1], v1 = vs[i + 1] ?? vs[i];
    if (v0 == null || v1 == null) continue;
    const lo = t0 > a ? t0 : a, hi = t1 < b ? t1 : b;
    if (hi <= lo) continue;
    // The average of a straight line over [lo, hi] is its value halfway.
    sum += (v0 + ((v1 - v0) * ((lo + hi) / 2 - t0)) / (t1 - t0)) * (hi - lo);
    dur += hi - lo;
  }
  return dur > 0 ? sum / dur : null;
}

export interface RiderNow {
  pos: { lon: number; lat: number } | null;
  look: Look;
  /** when the shown position was recorded */
  t: number | null;
  spd: number | null;
  alt: number | null;
  /** live only */
  ls?: LastSeen;
}

export function lookOfLive(ls: LastSeen | undefined): Look {
  if (!ls) return 'none';
  if (ls.stale) return 'stale';
  // Waiting for a mountain (0.8) stays 'waiting': no dot (riderNow), but the
  // strip says "Waiting for the mountain".
  return ls.state;
}

/** Off the shown ski area, judged only when the rider is recording at it. */
function offShown(ls: LastSeen | undefined, p: { lon: number; lat: number }, acc?: number | null): boolean {
  if (ls?.resort_id && ls.resort_id !== areaResort()) return false;
  return offArea(p.lon, p.lat, acc);
}

/** A road or path back through the ski area for a minute doesn't count as
 *  being back: off stays off until they've been on it this long. */
const BACK_ON_MS = 2 * 60_000;
const lastOff = new Map<string, number>();

function awayLive(id: string, t: number, off: boolean): boolean {
  if (off) { lastOff.set(id, t); return true; }
  const at = lastOff.get(id);
  return at !== undefined && t >= at && t - at < BACK_ON_MS;
}

/** The phone's speed at the rider's last position, when it sent one. */
function lastSpd(tr: RiderTrack | undefined, ls: LastSeen | undefined, t: number): number | null {
  if (ls?.fix && ls.fix.t === t) return ls.fix.spd ?? null;
  const n = tr ? tr.t.length - 1 : -1;
  return tr && n >= 0 && tr.t[n] === t ? tr.spd[n] : null;
}

/** Live: the position shown is old enough that it has to say how old (`t` is when it was taken). */
export function isOld(now: RiderNow): boolean {
  // Settled in one spot (0.9.25), the phone is quiet until it moves or its next check is due.
  const quietMs = now.ls?.here_since != null ? ((state.tunables?.around_heartbeat_s ?? 900) + 300) * 1000 : state.staleAfterMs;
  return now.t !== null && serverNow() - now.t > quietMs;
}

/** What the map shows for one rider right now (live) or at the replay time. */
export function riderNow(id: string): RiderNow {
  const tr = state.tracks.get(id);
  const showingToday = state.date !== null && state.date === state.today;
  if (isLive() && showingToday) {
    const ls = state.lastSeen.get(id);
    let pos = ls?.fix ? { lon: ls.fix.lon, lat: ls.fix.lat } : null;
    let t = ls?.fix?.t ?? null;
    if (tr && tr.t.length) {
      const i = tr.t.length - 1;
      if (t === null || tr.t[i] > t) { pos = { lon: tr.lon[i], lat: tr.lat[i] }; t = tr.t[i]; }
    }
    // Live speed from the server (0.8), else the last fix's.
    let look = lookOfLive(ls);
    if (look === 'riding' && pos && t !== null && awayLive(id, t, offShown(ls, pos, ls?.fix?.acc))) look = 'away';
    // Left the ski area (0.9.4): a dot where they are now, no line, no speed.
    // Only group members ever get `away`.
    if (ls?.away) return { pos: { lon: ls.away.lon, lat: ls.away.lat }, look: 'away', t: ls.away.t, spd: null, alt: null, ls };
    // Far away, in a town farther out (0.9.24) or back where they're staying (0.9.4):
    // no dot at all; the strip says so.
    // On a trip, out on the road (0.9.26): where they are, on the main roads (map/roads.ts).
    if (ls?.place?.lat != null && ls.place.lon != null && !state.tv) return { pos: { lon: ls.place.lon, lat: ls.place.lat }, look: 'away', t: ls.place.t, spd: null, alt: null, ls };
    if (ls?.heading || ls?.place || ls?.back_at != null) return { pos: null, look: 'away', t: ls.place?.t ?? ls.heading?.t ?? ls.back_at ?? null, spd: null, alt: null, ls };
    // Waiting (0.8): away from every mountain, so no dot; the strip says so.
    if (look === 'waiting') return { pos: null, look, t: null, spd: null, alt: null, ls };
    // The phone checks in but has sent no new position for a while: out of date, as when looking back.
    const now = serverNow();
    if ((look === 'riding' || look === 'away') && t !== null && now - t > state.staleAfterMs) look = 'stale';
    // Riding: the dot moves smoothly between the phone's positions.
    if (look === 'riding' && pos && t !== null && now - t < GLIDE_FOR_MS) pos = glide(id, tr, { lon: pos.lon, lat: pos.lat, t, spd: lastSpd(tr, ls, t) }, now, performance.now());
    else forgetGlide(id);
    return { pos, look, t, spd: look === 'riding' ? (ls?.speed_mps ?? ls?.fix?.spd ?? null) : null, alt: ls?.fix?.alt ?? (tr?.alt[tr.alt.length - 1] ?? null), ls };
  }
  const T = viewT();
  const at = tr ? trackAt(tr, T, onLiftAt(id, T)) : null;
  if (!at) return { pos: null, look: 'none', t: null, spd: null, alt: null };
  let look: Look = 'riding';
  // The last state change before T says paused or stopped (no fixes then).
  const ev = state.events.get(id);
  if (ev) {
    for (let k = ev.length - 1; k >= 0; k--) {
      const e = ev[k];
      if (e.type !== 'state' || e.t > T) continue;
      if (e.state === 'paused' || e.state === 'stopped') look = e.state;
      break;
    }
  }
  // Riding but quiet longer than the server's stale threshold: out of date.
  if (look === 'riding' && T - at.t > state.staleAfterMs) look = 'stale';
  if (look === 'riding' && offArea(at.lon, at.lat)) look = 'away';
  return { pos: { lon: at.lon, lat: at.lat }, look, t: at.t, spd: look === 'riding' ? at.spd : null, alt: at.alt };
}

/** On a lift at time t (from the day's segments). */
function onLiftAt(id: string, t: number): boolean {
  const segs = state.segments.get(id);
  if (!segs) return false;
  for (const g of segs) if (g.type === 'lift' && g.start <= t && t < g.end) return true;
  return false;
}

/** Riders moving right now: riding and not stale. Paused riders do not count. */
export function ridingNowCount(): number {
  let n = 0;
  for (const ls of state.lastSeen.values()) {
    if (ls.state !== 'riding' || ls.stale) continue;
    if (ls.fix && offShown(ls, ls.fix, ls.fix.acc)) continue;
    n++;
  }
  return n;
}

/** Slider range for the shown day: from the first lift or run (else the first
 *  data) to now (today) or the last data. Time in town before it isn't the day. */
export function dayRange(): [number, number] {
  const tz = state.trip?.resort.timezone ?? 'UTC';
  const date = state.date;
  if (!date) { const n = serverNow(); return [n - 3600_000, n]; }
  let lo = Infinity, hi = -Infinity;
  for (const tr of state.tracks.values()) {
    if (!tr.t.length) continue;
    lo = Math.min(lo, tr.t[0]);
    hi = Math.max(hi, tr.t[tr.t.length - 1]);
  }
  const ride = firstRideStart();
  if (ride !== null) lo = ride;
  for (const m of state.media.values()) { if (ride === null) lo = Math.min(lo, m.taken_at); hi = Math.max(hi, m.taken_at); }
  const dayStart = zonedMs(date, 0, 0, tz);
  const dayEnd = dayStart + 24 * 3600_000 - 1;
  for (const m of state.messages.values()) if (m.t >= dayStart && m.t <= dayEnd) { if (ride === null) lo = Math.min(lo, m.t); hi = Math.max(hi, m.t); }
  const half = 30 * 60_000;
  const isToday = date === state.today;
  if (!isFinite(lo)) lo = zonedMs(date, 8, 30, tz);
  lo = Math.max(dayStart, Math.floor(lo / half) * half);
  let end = isToday ? serverNow() : isFinite(hi) ? Math.ceil(hi / half) * half : zonedMs(date, 16, 30, tz);
  end = Math.min(end, dayEnd);
  if (end - lo < half) lo = end - half;
  return [lo, end];
}

// ---------------------------------------------------------------- the day's first ride

/** The first run of the day, or null: where the day starts for the timeline. */
export function firstRideStart(riderId?: string | null): number | null {
  let lo = Infinity;
  for (const [id, segs] of state.segments) {
    if (riderId && id !== riderId) continue;
    for (const g of segs) if (g.type !== 'idle' && g.start < lo) lo = g.start;
  }
  return isFinite(lo) ? lo : null;
}

/** The part of a rider's track worth drawing: from just before their first
 *  lift or run (not the walk around town or the drive in). Nothing while
 *  their day has been worked out and has no ride yet; everything when it
 *  hasn't been worked out at all. */
export function drawFrom(riderId: string): number {
  const segs = state.segments.get(riderId);
  if (!segs || !segs.length) return -Infinity;
  const first = firstRideStart(riderId);
  return first === null ? Infinity : first - 60_000;
}
