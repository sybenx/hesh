// A rider's whole day as one line of stretches: runs, lifts, walks, hops,
// short stops and breaks, in time order. The timeline draws it, Play plays
// through it, and runs get their numbers here ("Run 7 · Whiskey Jack, lap 2")
// so the timeline, the run lists and the day's run count all agree.
import type { Segment } from './api';
import { baseLiftFeatures } from './map/status';
import { serverNow, state } from './store';

// ---------------------------------------------------------------- playback speeds
//
// How fast Play goes through each kind of stretch (track ms per real ms), all
// in one place. Dragging the timeline's sliders never uses these.

/** A ten-minute run plays in half a minute. */
export const RUN_RATE = 20;
/** Walking and hopping across the flats. */
export const FOOT_RATE = 30;
/** Riding a lift: the dot rides it, quickly. */
export const LIFT_RATE = 60;
/** A short stop (a lift line, a breather). */
export const WAIT_RATE = 60;
/** A break, however long, goes by in this much real time (ms), its caption showing. */
export const BREAK_PLAY_MS = 1500;
/** Speeding up to a faster stretch takes about this long (real ms); slowing down is at once, at the edge. */
export const SPEED_UP_MS = 500;

/** A stop at least this long is a break (lunch); shorter ones are a short wait. */
export const BREAK_MS = 12 * 60_000;
/** Today, riding this recent may not be sorted into runs and lifts yet. */
export const UNSORTED_MS = 10 * 60_000;

// ---------------------------------------------------------------- stretches

export type PieceKind = 'run' | 'lift' | 'walk' | 'hop' | 'wait' | 'break';

export interface Piece {
  kind: PieceKind;
  start: number;
  end: number;
  /** the run, lift, walk or hop (null for stops) */
  seg: Segment | null;
  /** runs: their number in the day, from 1 */
  n?: number;
  /** runs: the how-many-eth time down this one, from 1 */
  lap?: number;
}

const PLAYED: Record<PieceKind, number> = { run: RUN_RATE, walk: FOOT_RATE, hop: FOOT_RATE, lift: LIFT_RATE, wait: WAIT_RATE, break: Infinity };

const cache = new WeakMap<Segment[], Piece[]>();

/** One rider's day, from their first lift, run or walk to their last; stops between filled in. */
export function piecesOf(riderId: string): Piece[] {
  const segs = state.segments.get(riderId);
  if (!segs) return [];
  let out = cache.get(segs);
  if (!out) { out = build(segs); cache.set(segs, out); }
  return out;
}

function build(segs: Segment[]): Piece[] {
  const list = segs.filter((g) => g.end > g.start).sort((a, b) => a.start - b.start);
  const out: Piece[] = [];
  const stop = (a: number, b: number) => {
    if (b <= a) return;
    const last = out[out.length - 1];
    if (last && last.seg === null && last.end >= a) { last.end = Math.max(last.end, b); return; }
    out.push({ kind: 'wait', start: a, end: b, seg: null });
  };
  let at = -Infinity;
  const laps = new Map<string, number>();
  let n = 0;
  for (const g of list) {
    const known = g.type === 'run' || g.type === 'lift' || g.type === 'walk' || g.type === 'hop';
    // Nothing before the first ride: time in town isn't the day.
    if (!known && !out.length) continue;
    if (out.length && g.start > at) stop(at, g.start);
    const a = Math.max(g.start, at);
    if (g.end <= a) continue;
    if (!known) stop(a, g.end);
    else {
      const p: Piece = { kind: g.type as PieceKind, start: a, end: g.end, seg: g };
      if (g.type === 'run') {
        p.n = ++n;
        const key = g.name ?? '';
        const lap = (laps.get(key) ?? 0) + 1;
        laps.set(key, lap);
        p.lap = lap;
      }
      out.push(p);
    }
    at = Math.max(at, g.end);
  }
  // A stop at the very end isn't part of the day.
  while (out.length && out[out.length - 1].seg === null) out.pop();
  for (const p of out) if (p.seg === null) p.kind = p.end - p.start >= BREAK_MS ? 'break' : 'wait';
  return out;
}

/** The stretch at time t (start inclusive), or null. Binary search: runs every frame. */
export function pieceAt(list: Piece[], t: number): Piece | null {
  const i = indexAt(list, t);
  return i >= 0 && list[i].start <= t && t < list[i].end ? list[i] : null;
}

/** Index of the last stretch starting at or before t, or -1. */
function indexAt(list: Piece[], t: number): number {
  let lo = 0, hi = list.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].start <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

// ---------------------------------------------------------------- run numbers

/** A rider's runs in time order, numbered from 1 (the same count as the day's runs). */
export function runsOf(riderId: string): Piece[] {
  return piecesOf(riderId).filter((p) => p.kind === 'run');
}

/** "Whiskey Jack, lap 2", "Whiskey Jack", or null when the run has no name. */
export function runName(p: Piece): string | null {
  const name = p.seg?.name;
  if (!name) return null;
  return (p.lap ?? 1) > 1 ? `${name}, lap ${p.lap}` : name;
}

/** "Run 7 · Whiskey Jack, lap 2", or "Run 7" for a run with no name. */
export function runTitle(p: Piece): string {
  const name = runName(p);
  return name ? `Run ${p.n} · ${name}` : `Run ${p.n}`;
}

// ---------------------------------------------------------------- lift rides

/** A rider's lift rides in time order (up or down: a gondola ride down counts too). */
export function liftsOf(riderId: string): Piece[] {
  return piecesOf(riderId).filter((p) => p.kind === 'lift');
}

/** What kind of lift a ride was on. Gondolas and chairlifts are told apart; anything else is a lift. */
export type LiftKind = 'gondola' | 'chair' | 'lift';

/** From the map's lift data (`aerialway`), else from the lift's name. */
function liftKind(seg: Segment | null): LiftKind {
  const id = seg?.osm_id != null ? String(seg.osm_id) : '';
  const f = id ? baseLiftFeatures().find((x) => String(x.properties?.osm_id ?? '') === id) : undefined;
  const kind = f ? String(f.properties?.aerialway ?? '') : '';
  if (kind === 'gondola' || kind === 'cable_car') return 'gondola';
  if (kind === 'chair_lift') return 'chair';
  if (kind) return 'lift';
  const name = seg?.name ?? '';
  return /gondola|tram/i.test(name) ? 'gondola' : /chair/i.test(name) ? 'chair' : 'lift';
}

/** A day's rides counted by kind, gondolas first, then chairlifts, then other lifts. */
export function ridesByKind(rides: Piece[]): [LiftKind, number][] {
  const n: Record<LiftKind, number> = { gondola: 0, chair: 0, lift: 0 };
  for (const p of rides) n[liftKind(p.seg)]++;
  return (['gondola', 'chair', 'lift'] as const).filter((k) => n[k] > 0).map((k) => [k, n[k]]);
}

/**
 * The short line under a name in a rider's row, for a day with rides and no
 * runs: "5 gondolas", "1 chair", or "5 rides" when they mix or ride a tow. The
 * row's name column is narrow on a phone; the day page's tiles spell it out.
 */
export function liftRideCount(rides: Piece[]): string {
  const kinds = ridesByKind(rides);
  const n = rides.length;
  // A rope tow or surface lift says "rides": "3 lifts" would read as chairlifts.
  if (kinds.length !== 1 || kinds[0][0] === 'lift') return `${n} ${n === 1 ? 'ride' : 'rides'}`;
  const word = kinds[0][0] === 'gondola' ? 'gondola' : 'chair';
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

// ---------------------------------------------------------------- everyone at once

/** Which stretch matters most when several people are out: someone on a run beats someone on a lift. */
const RANK: Record<PieceKind, number> = { run: 5, walk: 4, hop: 4, lift: 3, wait: 2, break: 1 };

let everyoneKey: unknown[] = [];
let everyoneList: Piece[] = [];

/** Everyone's day folded into one line: at each moment, the busiest thing anyone was doing. */
export function everyonePieces(): Piece[] {
  const ids = [...state.riders.keys()];
  const key = ids.map((id) => state.segments.get(id));
  if (key.length === everyoneKey.length && key.every((k, i) => k === everyoneKey[i])) return everyoneList;
  everyoneKey = key;
  const lists = ids.map(piecesOf).filter((l) => l.length);
  const cuts = new Set<number>();
  for (const l of lists) for (const p of l) { cuts.add(p.start); cuts.add(p.end); }
  const ts = [...cuts].sort((a, b) => a - b);
  const out: Piece[] = [];
  for (let k = 0; k + 1 < ts.length; k++) {
    const a = ts[k], b = ts[k + 1];
    let best: Piece | null = null;
    for (const l of lists) {
      const p = pieceAt(l, a);
      if (p && (!best || RANK[p.kind] > RANK[best.kind])) best = p;
    }
    // Nobody out at all: a break for everyone.
    const kind: PieceKind = best ? best.kind : 'break';
    const last = out[out.length - 1];
    if (last && last.kind === kind && (kind === 'wait' || kind === 'break' || last.seg === best?.seg) && last.end === a) { last.end = b; continue; }
    out.push({ kind, start: a, end: b, seg: best?.seg ?? null });
  }
  // A long stretch of short stops with nobody doing anything is a break for everyone.
  for (const p of out) if (p.kind === 'wait' && p.end - p.start >= BREAK_MS) p.kind = 'break';
  everyoneList = out;
  return out;
}

// ---------------------------------------------------------------- the lower slider's stretches

/** A stop shorter than this belongs to the stretch before it on the lower slider. */
const SHORT_STOP_MS = 45_000;

/** What the timeline's lower slider covers at a time: a run, a lift, a walk, a stop or a break. */
export interface Stretch { kind: PieceKind; start: number; end: number }

const stretchCache = new WeakMap<Piece[], Stretch[]>();

/**
 * The stretches the lower slider goes through, one at a time, in time order:
 * one rider's day (short stops folded into the stretch before, so pushing
 * on doesn't stall in a lift line), or everyone's, where stretches of the
 * same kind back to back (two people's runs) are one, and anything short
 * goes with the stretch before (unless that is a break).
 */
export function stretchesOf(riderId: string | null): Stretch[] {
  const list = planOf(riderId);
  let out = stretchCache.get(list);
  if (out) return out;
  out = [];
  for (const p of list) {
    const last = out[out.length - 1];
    const short = p.end - p.start < SHORT_STOP_MS;
    const joins = !!last && last.end >= p.start && (
      riderId ? p.kind === 'wait' && short : last.kind !== 'break' && (short || last.kind === p.kind));
    if (joins) { last.end = Math.max(last.end, p.end); continue; }
    out.push({ kind: p.kind, start: p.start, end: p.end });
  }
  stretchCache.set(list, out);
  return out;
}

/** The stretch at t, or null before the first and after the last. Binary search: runs every frame. */
export function stretchAt(list: Stretch[], t: number): Stretch | null {
  let lo = 0, hi = list.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].start <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans >= 0 && t < list[ans].end ? list[ans] : null;
}

// ---------------------------------------------------------------- Play

/** The line Play follows: one rider's day, or everyone's. */
export function planOf(riderId: string | null): Piece[] {
  return riderId ? piecesOf(riderId) : everyonePieces();
}

/** Where Play starts: the time shown, or the day's start when live (null) or at the end of a day that's over.
 *  `lo`/`hi`: the timeline's ends, for a day with nothing sorted into runs and lifts yet. */
export function playFrom(t: number | null, riderId: string | null, today: boolean, lo: number, hi: number): number {
  const plan = planOf(riderId);
  // Nothing sorted yet: play the tracks from the timeline's start (playing on from live would end at once).
  if (!plan.length) return t === null || t >= hi - 1000 ? lo : t;
  if (t === null || (t >= plan[plan.length - 1].end && !today)) return plan[0].start;
  return t;
}

/** The speed Play is going at now (track ms per real ms), eased up after a slow stretch. */
let rate = RUN_RATE;
/** A break being skipped: from, to, how long it takes (real ms) and how far along it is. */
let skip: { from: number; to: number; dur: number; el: number } | null = null;

/** Play starting or resuming: start at run speed. */
export function resetPlay() {
  rate = RUN_RATE;
  skip = null;
}

const ease = (u: number) => u * u * (3 - 2 * u);

/** The stretch break `skip` covers ends at `to`: when T is in it, play it in BREAK_PLAY_MS. */
function skipTo(T: number, to: number, whole: number, dt: number): number {
  if (!skip || skip.to !== to || T < skip.from || T > to) {
    skip = { from: T, to, dur: Math.max(400, BREAK_PLAY_MS * Math.min(1, (to - T) / Math.max(1, whole))), el: 0 };
  }
  skip.el += dt;
  const u = Math.min(1, skip.el / skip.dur);
  const t = skip.from + (skip.to - skip.from) * ease(u);
  if (u >= 1) { skip = null; rate = RUN_RATE; return to; }
  return t;
}

/**
 * The replay time after T, `dt` real ms later, playing one rider's day (or
 * everyone's): each kind of stretch at its own speed, breaks squeezed. Null
 * at the end of the day (past the last stretch on a day that's over); today
 * it plays on at run speed, the newest riding not sorted into stretches yet.
 */
export function playAdvance(T: number, dt: number, riderId: string | null, today: boolean): number | null {
  const plan = planOf(riderId);
  if (!plan.length) return T + dt * RUN_RATE;
  const i = indexAt(plan, T);
  // Before the day starts: straight to its first stretch.
  if (i < 0) return skipTo(T, plan[0].start, plan[0].start - T, dt);
  const p = plan[i];
  if (T >= p.end) {
    // Between stretches (only when nobody's day covers it) or past the end.
    const q = plan[i + 1];
    if (q) return skipTo(T, q.start, q.start - p.end, dt);
    if (!today) return null;
    // Today after the last sorted stretch: only the last few minutes can be
    // riding not sorted yet; before that they had stopped, so skip it like a break.
    const fresh = Math.floor((serverNow() - UNSORTED_MS) / 60_000) * 60_000;
    if (T < fresh) return skipTo(T, fresh, fresh - p.end, dt);
    return T + dt * RUN_RATE;
  }
  if (p.kind === 'break') return skipTo(T, p.end, p.end - p.start, dt);
  skip = null;
  const want = PLAYED[p.kind];
  rate = want > rate ? rate + (want - rate) * Math.min(1, dt / SPEED_UP_MS) : want;
  const next = T + dt * rate;
  if (next < p.end) return next;
  // At the edge of a slower stretch: stop at its start rather than skip into it.
  const q = plan[i + 1];
  if (q && q.start <= p.end && q.kind !== 'break' && PLAYED[q.kind] < rate) return p.end;
  return next;
}
