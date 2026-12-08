// The day's highlights: once the day is over, the Highlights button plays its
// best runs (the TV plays every run, day after day: tv.ts). They never start by themselves. Each rider's biggest
// drop and fastest run, and runs ridden together (played once, with all of
// them), up to six, in time order. The replay player plays them at run speed,
// the camera follows whoever is on the one playing, and the viewer takes over
// at once: tapping a rider or a run, or moving the map, leaves them.
import type { Moment, Segment, Trip } from './api';
import { goLive, openTrip, showDay } from './live';
import { fitPoints, map, viewerMoveCount } from './map/map';
import { setWholeDay } from './map/tracks';
import { riderNow, ridingNowCount } from './replay';
import { serverNow, state, subscribe, update } from './store';
import { localDate } from './time';

/** One shot: a run, or the same run ridden together. */
export interface Highlight {
  start: number;
  end: number;
  /** who is on it, by name */
  riders: string[];
  name: string | null;
  /** the biggest drop among them, meters */
  drop: number;
}

export interface Highlights {
  date: string;
  list: Highlight[];
  /** the one playing */
  i: number;
  /** played to the end: the whole day shows, the card stays */
  done: boolean;
  /** the viewer's map moves when they started: a move after it means they took over */
  moves: number;
  /** replay speed (track ms per real ms); the usual run speed when unset */
  rate?: number;
  /** the TV's instant replay of this moment */
  moment?: Moment;
}

const MAX = 6;
/** A "run" that drops less than this is shuffling about (a lift line, a flat bit): not worth a shot. */
const MIN_DROP_M = 20;
/** Today's highlights wait this long after the last run, so they never start mid-day. */
const QUIET_MS = 10 * 60_000;

/** Same run: the same mapped trail, else the same name. */
function sameRun(a: Segment, b: Segment): boolean {
  return a.osm_id && b.osm_id ? a.osm_id === b.osm_id : !!a.name && a.name === b.name;
}

/** Where a rider was at time t on the shown day, from their track. */
function posAt(id: string, t: number): [number, number] | null {
  const tr = state.tracks.get(id);
  if (!tr?.t.length) return null;
  let lo = 0, hi = tr.t.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (tr.t[mid] < t) lo = mid + 1; else hi = mid; }
  return [tr.lon[lo], tr.lat[lo]];
}

/** Two riders were this close halfway through the time they were both on a run: skiing it together. */
const TOGETHER_M = 250;

/**
 * Ridden together: the same run at overlapping times, or most of two runs at
 * the same time and close by (two people on one slope that the map names
 * differently from one line to the other).
 */
function together(a: { id: string; seg: Segment }, b: { id: string; seg: Segment }): boolean {
  const from = Math.max(a.seg.start, b.seg.start), to = Math.min(a.seg.end, b.seg.end);
  if (to <= from) return false;
  if (sameRun(a.seg, b.seg)) return true;
  const shorter = Math.min(a.seg.end - a.seg.start, b.seg.end - b.seg.start);
  if (to - from < shorter / 2) return false;
  const mid = (from + to) / 2;
  const p = posAt(a.id, mid), q = posAt(b.id, mid);
  if (!p || !q) return false;
  const dx = (p[0] - q[0]) * 111_320 * Math.cos((p[1] * Math.PI) / 180), dy = (p[1] - q[1]) * 110_540;
  return Math.hypot(dx, dy) <= TOGETHER_M;
}

/**
 * The shown day's highlights, in time order (none when nobody did a run).
 * With `all`, every run of the day instead of the best few, runs ridden
 * together played once (the TV's highlights).
 */
export function pickHighlights(all = false): Highlight[] {
  type R = { id: string; seg: Segment; group: number };
  const runs: R[] = [];
  for (const [id, segs] of state.segments) {
    if (!state.riders.has(id)) continue;
    for (const g of segs) if (g.type === 'run' && g.end > g.start && g.vertical_m >= MIN_DROP_M) runs.push({ id, seg: g, group: -1 });
  }
  if (!runs.length) return [];
  runs.sort((a, b) => a.seg.start - b.seg.start);
  // Ridden together: other riders on the same run at overlapping times.
  const groups: R[][] = [];
  for (const r of runs) {
    const g = groups.find((g) => !g.some((x) => x.id === r.id) && g.some((x) => together(x, r)));
    if (g) { r.group = groups.indexOf(g); g.push(r); }
    else { r.group = groups.length; groups.push([r]); }
  }
  const dropOf = (g: R[]) => Math.max(...g.map((r) => r.seg.vertical_m));
  const picked: number[] = [];
  const add = (gi: number) => { if (!picked.includes(gi) && (all || picked.length < MAX)) picked.push(gi); };
  if (all) groups.forEach((_, i) => add(i));
  const riders = [...new Set(runs.map((r) => r.id))];
  const best = (id: string, key: (r: R) => number) => runs.filter((r) => r.id === id).reduce((a, b) => (key(b) > key(a) ? b : a));
  // Biggest drops first, then the fastest runs, then runs ridden together (most riders, biggest drop).
  riders.map((id) => best(id, (r) => r.seg.vertical_m)).sort((a, b) => b.seg.vertical_m - a.seg.vertical_m).forEach((r) => add(r.group));
  riders.map((id) => best(id, (r) => r.seg.top_speed_mps)).sort((a, b) => b.seg.top_speed_mps - a.seg.top_speed_mps).forEach((r) => add(r.group));
  groups.map((g, i) => ({ g, i })).filter((x) => x.g.length > 1)
    .sort((a, b) => b.g.length - a.g.length || dropOf(b.g) - dropOf(a.g)).forEach((x) => add(x.i));
  const nameOf = (id: string) => state.riders.get(id)?.name ?? '';
  return picked.map((gi) => {
    const g = groups[gi];
    return {
      start: Math.min(...g.map((r) => r.seg.start)),
      end: Math.max(...g.map((r) => r.seg.end)),
      riders: g.map((r) => r.id).sort((a, b) => nameOf(a).localeCompare(nameOf(b))),
      name: g.find((r) => r.seg.name)?.seg.name ?? null,
      drop: dropOf(g),
    };
  }).sort((a, b) => a.start - b.start);
}

/** Anyone out riding right now (live), whatever day is shown. */
function anyoneRiding(): boolean {
  if (ridingNowCount() > 0) return true;
  if (state.date !== state.today || state.viewTime !== null) return false;
  for (const id of state.riders.keys()) if (riderNow(id).look === 'riding') return true;
  return false;
}

/** Dragging, pinching, turning or tilting the map leaves them (a drag can start before the map counts it as a move). */
let watching = false;
function watchMap() {
  if (watching || !map) return;
  watching = true;
  const took = (e: { originalEvent?: Event }) => { if (e.originalEvent && state.highlights) leave(); };
  for (const ev of ['dragstart', 'zoomstart', 'rotatestart', 'pitchstart'] as const) map.on(ev, took);
  // The camera moving every frame can cut a wheel zoom or a pinch short before the map reports it.
  const el = map.getCanvasContainer();
  el.addEventListener('wheel', () => { if (state.highlights) leave(); }, { passive: true });
  el.addEventListener('touchstart', (e) => { if (e.touches.length > 1 && state.highlights) leave(); }, { passive: true });
}

function start(date: string, list: Highlight[], extra: { rate?: number; moment?: Moment } = {}) {
  watchMap();
  setWholeDay(false);
  update({
    highlights: { date, list, i: 0, done: false, moves: viewerMoveCount(), ...extra },
    viewTime: list[0].start, playing: true,
    selected: null, following: false, followAuto: false, followIds: [],
  });
}

/** The day's last moment with data: where the whole day shows. */
function dayEnd(): number {
  let end = 0;
  for (const tr of state.tracks.values()) if (tr.t.length) end = Math.max(end, tr.t[tr.t.length - 1]);
  return end || serverNow() - 1;
}

/** The end of the day's last run or lift. */
function lastRideEnd(): number {
  let end = 0;
  for (const segs of state.segments.values()) for (const g of segs) if (g.type !== 'idle') end = Math.max(end, g.end);
  return end || dayEnd();
}

/** Frame the day's riding: each rider's track from their first run or lift to their last (not the drive home). */
function fitDay() {
  const pts: [number, number][] = [];
  for (const [id, tr] of state.tracks) {
    let lo = Infinity, hi = -Infinity;
    for (const g of state.segments.get(id) ?? []) if (g.type !== 'idle') { lo = Math.min(lo, g.start); hi = Math.max(hi, g.end); }
    if (!(hi > lo)) continue;
    for (let i = 0; i < tr.t.length; i += 4) if (tr.t[i] >= lo && tr.t[i] <= hi) pts.push([tr.lon[i], tr.lat[i]]);
  }
  fitPoints(pts);
}

/** The replay time after `t`, moved on `ms` of run time through the highlights; null at the end. */
export function highlightStep(t: number, ms: number): number | null {
  const h = state.highlights;
  if (!h || h.done) return null;
  const r = h.list[h.i];
  if (!r) return null;
  // Not inside the one playing (just started, or the last one ran later than it starts): to its start.
  if (t < r.start || t > r.end) return r.start;
  if (t < r.end) return Math.min(t + ms, r.end);
  if (h.i + 1 >= h.list.length) return null;
  update({ highlights: { ...h, i: h.i + 1 } });
  return h.list[h.i + 1].start;
}

/** Played to the end: stop, show the whole day, keep the card. */
export function finishHighlights() {
  const h = state.highlights;
  if (!h) return;
  // Today's end back at now, so the map is live again (lift status shows only live).
  const end = h.date === state.today ? null : lastRideEnd();
  update({ highlights: { ...h, done: true }, playing: false, viewTime: end, following: false, followAuto: false, followIds: [] });
  setWholeDay(true);
  fitDay();
}

export function watchAgain() {
  const h = state.highlights;
  if (h) start(h.date, h.list);
}

/** Leave the highlights where they are: the normal view at that moment. */
function leave() {
  update({ highlights: null, playing: false });
}

/** "See the whole map": the normal map and timeline for the day, all of it. */
export function seeWholeMap() {
  const h = state.highlights;
  leave();
  if (!h) return;
  if (h.date === state.today) goLive();
  else update({ viewTime: dayEnd(), following: false, followAuto: false, followIds: [] });
  fitDay();
}

// ---------------------------------------------------------------- when

/** The shown day has highlights to play: nobody out riding, and today only once the last run is a while ago. */
export function highlightsReady(): boolean {
  if (!state.date || state.dayLoading || (state.highlights && !state.highlights.done)) return false;
  if (anyoneRiding()) return false;
  if (!pickHighlights().length) return false;
  if (state.date === state.today) {
    let last = 0;
    for (const segs of state.segments.values()) for (const g of segs) if (g.type === 'run') last = Math.max(last, g.end);
    if (serverNow() - last < QUIET_MS) return false;
  }
  return true;
}

/** Play one stretch of the day as an instant replay (the TV's moments). */
export function playStretch(list: Highlight[], extra: { rate?: number; moment?: Moment }) {
  if (state.date && list.length) start(state.date, list, extra);
}

/** Play the shown day's highlights (every run with `all`). */
export function playHighlights(all = false) {
  const list = pickHighlights(all);
  if (state.date && list.length) start(state.date, list);
}

/** Open a day from a list (the day picker, the highlights card). */
export function openDay(t: Trip, d: string) {
  if (t.id === state.trip?.id) { if (d !== state.date) void showDay(d); }
  else openTrip(t, d);
}

/** The last few earlier ride days, newest first (the day picker's days, not today or the one shown). */
export function earlierDays(n = 3): { trip: Trip; date: string }[] {
  const out: { trip: Trip; date: string }[] = [];
  for (const t of state.trips) {
    const today = localDate(serverNow(), t.resort.timezone);
    const days = t.id === state.trip?.id ? state.days : t.days ?? [];
    for (const d of days) {
      if (d >= today || (t.id === state.trip?.id && d === state.date)) continue;
      out.push({ trip: t, date: d });
    }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date)).slice(0, n);
}

// The viewer takes over at once: a tapped rider, group or run, a moved map, a paused
// player or another day ends them. Leaving never starts them again on its own.
subscribe(() => {
  const h = state.highlights;
  if (!h) return;
  if (state.date !== h.date || !state.trip) { update({ highlights: null }); return; }
  // A tapped group of riders follows them (following, but not on its own).
  const chose = state.following && !state.followAuto;
  if (state.selected || chose || state.panel === 'trail' || viewerMoveCount() !== h.moves || (!h.done && !state.playing)) leave();
});
