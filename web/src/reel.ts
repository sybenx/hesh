// The TV's show (tv.ts starts and stops it): one day's highlights or the whole
// trip's, played once, or the day left on all day, over and over.
// reelPlan.ts picks what goes in and in what order; this fetches the days,
// puts each beat on the map and keeps time. The camera frames a whole stretch
// and settles before a run rolls; the run plays from its top at a speed you
// can follow, slows to 1x for the seconds that matter, and holds at the end.
import { api, type Day, type Moment, type Trip } from './api';
import { showDay } from './live';
import { atResort, fitResort, fitRotated, map, ownCamera } from './map/map';
import { baseFeature } from './map/status';
import { clearReelLayer, drawAt, drawIn, markTrails, setTripLines } from './map/reelLayer';
import { setWholeDay } from './map/tracks';
import { beatKey, beatMs, buildScript, fit, planTrip, rateAt, REEL, type Beat, type ReelItem, type ShowKind, type TripPlan } from './reelPlan';
import { serverNow, state, update } from './store';

/** What TvView needs: the beat on screen and where it sits in the show. */
export interface ReelOn {
  beat: Beat;
  plan: TripPlan;
  /** The show's progress at this beat's start and end, 0 to 1 (one bar for the whole loop). */
  p0: number;
  p1: number;
  /** How long this beat lasts (real ms), and when it started (performance.now). */
  ms: number;
  at: number;
  /** An instant replay of something that just happened (live), not part of the show. */
  instant?: boolean;
  /** Highlights that play once (one day or the trip): the bar shows how far through. */
  once?: boolean;
  /** Whose dots the map shows: only the people this beat is about (null: everyone out that day). */
  dots: string[] | null;
}

/** The camera never closer than this on a replay: wide enough to see the slope. */
const MAX_ZOOM = 15.2;
/** Room around a replayed stretch (px), on top of the TV's own margins. */
const FRAME_MARGIN = 70;
/** Tilted enough to see the slope in 3D, not so far that the map draws the whole valley behind it (a third fewer frames at 50 degrees). */
const TV_PITCH = 35;
/** Days are fetched again after this long (today), or this long (earlier days). */
const TODAY_MAX_AGE = 60_000;
const PAST_MAX_AGE = 30 * 60_000;
/** Something that happened this recently gets an instant replay when it shows up live. */
const FRESH_MS = 5 * 60_000;

// ---------------------------------------------------------------- the days

const cache = new Map<string, { day: Day; at: number }>();

async function dayOf(trip: Trip, date: string): Promise<Day | null> {
  const k = `${trip.id}|${date}`;
  const c = cache.get(k);
  const maxAge = date === state.today ? TODAY_MAX_AGE : PAST_MAX_AGE;
  if (c && performance.now() - c.at < maxAge) return c.day;
  try {
    const day = await api.day(trip.id, date);
    cache.set(k, { day, at: performance.now() });
    return day;
  } catch {
    return c?.day ?? null;
  }
}

/** Fetch this day again next time (a note was just added, say). */
export function forgetDay(date: string) {
  if (state.trip) cache.delete(`${state.trip.id}|${date}`);
}

const cached = (date: string) => (state.trip ? cache.get(`${state.trip.id}|${date}`)?.day : undefined);

/** The trip so far, planned from every ride day (fetched as needed). */
export async function loadPlan(trip: Trip | null = state.trip): Promise<TripPlan | null> {
  if (!trip) return null;
  const dates = (trip.id === state.trip?.id ? state.days : trip.days ?? []).slice().sort();
  const days: Day[] = [];
  for (const d of dates) {
    const day = await dayOf(trip, d);
    if (day) days.push(day);
  }
  return planTrip(days, new Map(state.riders), state.today);
}

// ---------------------------------------------------------------- the show

let plan: TripPlan | null = null;
/** What's playing: one day's highlights, the whole trip's, or the day left on all day. */
let show: ShowKind = { kind: 'lazy', date: '' };
/** Highlights play once, then this (lazy mode); the all-day show loops. */
let onEnd: (() => void) | null = null;
/** The script for `show` has been made (so running out of it means the end). */
let built = false;
let script: Beat[] = [];
let i = 0;
let running = false;
let raf = 0;
/** The beat's start (performance.now), 0 while it gets ready. */
let beatAt = 0;
/** A replay rolls from here (performance.now): once the camera has settled. 0 until then. */
let rollAt = 0;
/** A replay reached its end here, and holds on the rider. */
let heldAt = 0;
let lastFrame = 0;
let preparing = false;
/** What was shown when (for no repeats). */
const shownAt = new Map<string, number>();
/** Today's things already in the show (a new one plays next). */
const known = new Set<string>();
/** End the show after this beat (or by this time) and call this. */
let endAfter: { by: number; then: () => void } | null = null;
/** An instant replay: these beats, then this. */
let oneOff: { beats: Beat[]; then: () => void } | null = null;
let lastCheck = 0;

const hidden = () => new Set(state.trip?.tv_hidden ?? []);
const tripOver = () => !!state.trip && !!state.today && state.today > state.trip.end_date;

const sameShow = (a: ShowKind, b: ShowKind) => a.kind === b.kind && (a.kind === 'trip' || (b.kind !== 'trip' && a.date === b.date));

/**
 * Start a show. The same one carries on from its next beat; another starts
 * from its top. `then`: highlights play once and then call it; the all-day
 * show (lazy) loops and never calls it.
 */
export function startShow(kind: ShowKind, then: (() => void) | null = null) {
  if (running && sameShow(kind, show)) return;
  if (running) stopShow();
  if (!sameShow(kind, show)) { show = kind; script = []; i = 0; built = false; }
  onEnd = kind.kind === 'lazy' ? null : then;
  running = true;
  beatAt = 0;
  endAfter = null;
  if (i >= script.length) { script = []; built = false; }
  lastFrame = performance.now();
  raf = requestAnimationFrame(tick);
  ownCamera(() => { ++framed; refit?.(); });
}

/** Stop the show where it is (it picks up at the next beat when started again). */
export function stopShow() {
  if (!running && !state.reel) return;
  running = false;
  cancelAnimationFrame(raf);
  if (beatAt) i++;
  beatAt = 0;
  endAfter = null;
  oneOff = null;
  ownCamera(null);
  refit = null;
  clearReelLayer();
  setWholeDay(false);
  update({ reel: null, selected: null });
}

export const showRunning = () => running;
/** Highlights (not the all-day show) are on. */
export const highlightsOn = () => running && show.kind !== 'lazy';

/** Finish the beat on screen (at most `maxMs` more), then stop and call `then`. */
export function endBeatSoon(maxMs: number, then: () => void) {
  if (!running) { then(); return; }
  if (endAfter) return;
  endAfter = { by: performance.now() + maxMs, then };
}

/** Play something that just happened right now (live), then call `then`. */
export function replayNow(item: ReelItem, then: () => void) {
  if (!item.play) { then(); return; }
  oneOff = { beats: [{ kind: 'moment', date: item.date, ms: beatMs(item), item }], then };
  running = true;
  beatAt = 0;
  lastFrame = performance.now();
  cancelAnimationFrame(raf);
  raf = requestAnimationFrame(tick);
  ownCamera(() => { ++framed; refit?.(); });
}

/** The beats being played (the show, or an instant replay). */
const beats = () => (oneOff ? oneOff.beats : script);

async function newLoop() {
  preparing = true;
  try {
    plan = await loadPlan();
    if (!plan || !running) return;
    script = buildScript(plan, show.kind === 'lazy' ? { kind: 'lazy', date: state.today ?? '' } : show, { hidden: hidden(), shownAt, now: Date.now(), today: state.today, tripOver: tripOver(), more: !!state.trip && !!state.today && state.today < state.trip.end_date, resort: state.trip?.resort.name ?? '' });
    i = 0;
    built = true;
    const newest = plan.days[plan.days.length - 1];
    if (newest) for (const x of newest.items) known.add(x.key);
  } finally {
    preparing = false;
  }
}

/** Today changed: anything new and worth it plays next. */
async function checkToday() {
  if (!plan || !state.trip || !state.today || oneOff || show.kind !== 'lazy') return;
  const fresh = await loadPlan();
  if (!fresh || !running) return;
  plan = fresh;
  const today = fresh.days.find((d) => d.date === state.today);
  if (!today || hidden().has(`day:${today.date}`)) return;
  const add = today.items.filter((x) => !known.has(x.key) && x.prio <= 8 && x.kind !== 'met_up' && !hidden().has(x.key));
  for (const x of add) known.add(x.key);
  const next = add.filter((x) => x.play || x.kind === 'note').slice(0, 2);
  script.splice(i + 1, 0, ...next.map((x): Beat => ({ kind: 'moment', date: x.date, ms: beatMs(x), item: x })));
}

/** New things of today not yet seen, recent enough for an instant replay (live). */
export async function freshToday(): Promise<ReelItem[]> {
  const p = await loadPlan();
  if (!p || !state.today) return [];
  const today = p.days.find((d) => d.date === state.today);
  if (!today) return [];
  const now = serverNow();
  const out: ReelItem[] = [];
  for (const x of today.items) {
    if (known.has(x.key)) continue;
    known.add(x.key);
    if (x.prio <= 8 && x.play && now - x.t < FRESH_MS && !hidden().has(x.key)) out.push(x);
  }
  return out;
}

/** Mark today's things as already seen (the TV just started: only what comes next is news). */
export async function seenSoFar() {
  const p = await loadPlan();
  const today = p?.days.find((d) => d.date === state.today);
  for (const x of today?.items ?? []) known.add(x.key);
}

/** A big air that just came in on the live stream, as a replay. */
export function itemFromMoment(m: Moment): ReelItem | null {
  if (m.kind !== 'air' || !m.value || !state.today) return null;
  const id = m.rider_ids[0];
  const run = (state.segments.get(id) ?? []).find((g) => g.type === 'run' && g.start <= m.t && m.t <= g.end);
  const start = run?.start ?? m.start, end = Math.max(run?.end ?? m.end, m.t + m.value + 1000);
  const play = fit({ start, end, riders: [id], keys: [{ a: m.t - REEL.airLeadMs, b: m.t, rate: 1 }, { a: m.t, b: m.t + m.value, rate: REEL.airRate }, { a: m.t + m.value, b: m.t + m.value + 1000, rate: 1 }] });
  const n = m.value / 1000;
  return {
    key: `air:${m.id}`, kind: 'best_air', prio: 8, date: state.today, t: m.t, riders: [id], place: run?.trails?.find((x) => x.name)?.name ?? m.place,
    trails: run ? [...new Set([...(run.trails ?? []).map((x) => x.osm_id), run.osm_id].filter((x): x is string => !!x))] : [], what: 'Big air', first: false, big: { n: n.toFixed(1), unit: 'seconds in the air' }, sentence: '',
    play,
  };
}

// ---------------------------------------------------------------- each beat

function dayTracks(date: string) {
  return (cached(date) ?? null)?.tracks ?? [];
}

/** Riders' track points between a and b, thinned. */
function pointsOf(date: string, riders: string[] | null, a = -Infinity, b = Infinity): [number, number][] {
  const out: [number, number][] = [];
  for (const tr of dayTracks(date)) {
    if (riders && !riders.includes(tr.rider_id)) continue;
    let n = 0;
    for (let k = 0; k < tr.t.length; k++) if (tr.t[k] >= a && tr.t[k] <= b) n++;
    const step = Math.max(1, Math.floor(n / 200));
    let c = 0;
    for (let k = 0; k < tr.t.length; k++) {
      if (tr.t[k] < a || tr.t[k] > b) continue;
      if (c++ % step === 0) out.push([tr.lon[k], tr.lat[k]]);
    }
  }
  return out;
}

/** The day's riding: from the first lift or run to the last. */
function dayRange(date: string): [number, number] {
  const d = cached(date);
  let lo = Infinity, hi = -Infinity;
  for (const g of d?.segments ?? []) if (g.type !== 'idle') { lo = Math.min(lo, g.start); hi = Math.max(hi, g.end); }
  return Number.isFinite(lo) ? [lo, hi] : [0, 0];
}

/** Frame these points, still. `card`: a card fills the left, so they go on the right. */
function frame(pts: [number, number][], card = false, maxZoom = MAX_ZOOM) {
  // Only what's on the mountain: a drive in or a phone left on in town would pull the camera away.
  const on = pts.filter(([lon, lat]) => atResort(lon, lat));
  if (on.length < 2 || !map) return false;
  const c = map.getContainer();
  const W = c.clientWidth, H = c.clientHeight;
  const pad = card
    ? { left: W * 0.46, right: W * 0.05, top: H * 0.12, bottom: H * 0.1 }
    : { left: W * 0.06, right: W * 0.06, top: H * 0.14, bottom: H * 0.3 };
  const fit = (duration: number) => fitRotated(on, map.getBearing(), { maxZoom, margin: FRAME_MARGIN / 2, pad, duration, ...(map.getTerrain() ? { pitch: TV_PITCH } : {}) });
  fit(1400);
  refit = () => fit(900);
  // With 3D terrain the map keeps the camera's height when the ground under it changes, so
  // a move from a peak to the valley ends a whole step too far out. Once more, from there.
  const k = ++framed;
  if (map.getTerrain()) map.once('moveend', () => { if (k === framed && running) fit(500); });
  return true;
}
let framed = 0;
/** Frame the beat on screen again (the map's 3D or facing came in after it started). */
let refit: (() => void) | null = null;
function wholeMountain() {
  fitResort(true);
  refit = () => fitResort(true);
}

function frameDay(date: string, card = true) {
  const [lo, hi] = dayRange(date);
  frame(pointsOf(date, null, lo, hi), card, 14.5);
}

/** Every track of the trip, as points (for the opener and the closer). */
function tripPoints(): [number, number][] {
  return tripLines().flatMap((l) => l.coords.filter((_, k) => k % 3 === 0));
}

/** The mapped runs ridden this trip, as points. */
function riddenPoints(): [number, number][] {
  const out: [number, number][] = [];
  for (const id of plan?.ridden.osm ?? []) {
    const g = baseFeature('run', id)?.geometry;
    if (g?.type === 'LineString') out.push(...(g.coordinates as [number, number][]));
    else if (g?.type === 'MultiLineString') for (const l of g.coordinates) out.push(...(l as [number, number][]));
  }
  return out;
}

/** One day's tracks, a line per rider, with their times (the day's cards and its drawing). */
function dayLines(date: string, riders?: string[]) {
  const [lo, hi] = dayRange(date);
  const out: Array<{ color: string; coords: [number, number][]; t: number[] }> = [];
  for (const tr of dayTracks(date)) {
    if (riders && !riders.includes(tr.rider_id)) continue;
    const color = state.riders.get(tr.rider_id)?.color ?? plan?.riders.get(tr.rider_id)?.color;
    if (!color) continue;
    const coords: [number, number][] = [], t: number[] = [];
    const step = Math.max(1, Math.floor(tr.t.length / 1500));
    for (let k = 0; k < tr.t.length; k += step) {
      if (tr.t[k] < lo || tr.t[k] > hi || !atResort(tr.lon[k], tr.lat[k])) continue;
      coords.push([tr.lon[k], tr.lat[k]]);
      t.push(tr.t[k]);
    }
    out.push({ color, coords, t });
  }
  return out;
}

/** Every track of the trip, one line per rider per day, for the opener. */
function tripLines() {
  const out: Array<{ color: string; coords: [number, number][] }> = [];
  for (const d of plan?.days ?? []) {
    const [lo, hi] = dayRange(d.date);
    for (const tr of d.day.tracks) {
      const color = state.riders.get(tr.rider_id)?.color ?? plan?.riders.get(tr.rider_id)?.color;
      if (!color) continue;
      const coords: [number, number][] = [];
      const step = Math.max(1, Math.floor(tr.t.length / 400));
      for (let k = 0; k < tr.t.length; k += step) if (tr.t[k] >= lo && tr.t[k] <= hi) coords.push([tr.lon[k], tr.lat[k]]);
      out.push({ color, coords });
    }
  }
  return out;
}

/** Put a beat on the map. Returns false while its day is still loading. */
function begin(b: Beat): boolean {
  if ('date' in b && b.date && state.date !== b.date) {
    if (!preparing && !state.dayLoading) void showDay(b.date, cached(b.date));
    return false;
  }
  if (state.dayLoading) return false;
  const keep = b.kind === 'trip';
  if (b.kind !== 'opener' && !keep) setTripLines(null);
  markTrails([]);
  if (state.selected) update({ selected: null });
  switch (b.kind) {
    case 'opener':
      setTripLines(tripLines());
      if (!frame(tripPoints(), true, 14)) wholeMountain();
      break;
    case 'trip':
      drawIn(1);
      break;
    case 'day':
    case 'dayend': {
      setWholeDay(true);
      update({ viewTime: dayRange(b.date)[1] || null });
      setTripLines(dayLines(b.date));
      drawIn(1);
      frameDay(b.date);
      break;
    }
    case 'moment': {
      setWholeDay(false);
      const x = b.item;
      markTrails(x.trails);
      if (x.play) {
        update({ viewTime: x.play.start });
        frame(pointsOf(b.date, x.play.riders, x.play.start, x.play.end));
      } else {
        update({ viewTime: x.t });
        const near = pointsOf(b.date, x.riders, x.t - 10 * 60_000, x.t + 60_000);
        if (near.length > 1) frame(near); else frameDay(b.date);
      }
      break;
    }
    case 'photo':
      update({ viewTime: b.media.taken_at });
      break;
    case 'chat':
      update({ viewTime: b.message.t });
      break;
    case 'person': {
      setWholeDay(false);
      const [lo, hi] = dayRange(b.date);
      update({ viewTime: hi, selected: b.rider });
      setTripLines(dayLines(b.date, [b.rider]));
      drawIn(1);
      frame(pointsOf(b.date, [b.rider], lo, hi), true, 14.5);
      break;
    }
    case 'draw': {
      setWholeDay(true);
      update({ viewTime: dayRange(b.date)[0] });
      setTripLines(dayLines(b.date));
      drawAt(dayRange(b.date)[0]);
      frameDay(b.date, false);
      break;
    }
    case 'ridden':
      markTrails([...(plan?.ridden.osm ?? [])], true);
      if (!frame(riddenPoints(), true, 14)) wholeMountain();
      break;
    case 'firsts':
      break;
    case 'closer':
      setTripLines(tripLines());
      drawIn(1);
      if (!frame(tripPoints(), true, 14)) wholeMountain();
      break;
  }
  return true;
}

/** The map shows only who the beat is about, so a name on screen never points at someone else. */
function dotsOf(b: Beat): string[] | null {
  switch (b.kind) {
    case 'moment': return b.item.play?.riders ?? b.item.riders;
    case 'person': return [b.rider];
    case 'photo': return b.item ? b.item.riders : [b.media.rider_id];
    case 'chat': return [b.message.rider_id];
    case 'day': case 'dayend': case 'draw': return plan?.days.find((d) => d.date === b.date)?.out ?? null;
    default: return [];
  }
}

/** The next photo loads at full size while this beat plays, so it's sharp from the start. */
let preloaded: HTMLImageElement | null = null;
function preloadNext(b: Beat | undefined) {
  if (b?.kind !== 'photo' || b.media.kind !== 'photo' || !b.media.original_url) return;
  preloaded = new Image();
  preloaded.decoding = 'async';
  preloaded.src = b.media.original_url;
}

function progressAt(k: number): number {
  const list = beats();
  const total = list.reduce((a, b) => a + b.ms, 0) || 1;
  let done = 0;
  for (let j = 0; j < k && j < list.length; j++) done += list[j].ms;
  return done / total;
}

function next() {
  const b = beats()[i];
  const key = b ? beatKey(b) : null;
  if (key) shownAt.set(key, Date.now());
  beatAt = 0;
  rollAt = 0;
  heldAt = 0;
  if (oneOff) {
    const then = oneOff.then;
    oneOff = null;
    running = false;
    cancelAnimationFrame(raf);
    ownCamera(null);
    refit = null;
    clearReelLayer();
    update({ reel: null });
    then();
    return;
  }
  i++;
  if (endAfter) {
    const then = endAfter.then;
    stopShow();
    then();
  }
}

function tick(now: number) {
  if (!running) return;
  raf = requestAnimationFrame(tick);
  const dt = Math.min(100, now - lastFrame);
  lastFrame = now;
  if (endAfter && now > endAfter.by) { next(); if (!running) return; }
  const list = beats();
  if (!oneOff && i >= list.length) {
    // Highlights end once; the all-day show starts over with a fresh few.
    if (built && onEnd) { const then = onEnd; stopShow(); then(); return; }
    if (!preparing) void newLoop();
    return;
  }
  const b = list[i];
  if (!beatAt) {
    if (!begin(b)) return;
    beatAt = now;
    update({ reel: { beat: b, plan: plan!, p0: progressAt(i), p1: progressAt(i + 1), ms: b.ms, at: now, instant: !!oneOff, once: !oneOff && show.kind !== 'lazy', dots: dotsOf(b) } });
    preloadNext(list[i + 1]);
    // Every minute or so, today's news joins the show.
    if (!oneOff && state.today && now - lastCheck > TODAY_MAX_AGE) { lastCheck = now; void checkToday(); }
    return;
  }
  const e = now - beatAt;
  if (b.kind === 'moment' && b.item.play) {
    const p = b.item.play;
    // Never more than its length and a little: a stuck camera can't hold the show up.
    if (e > b.ms + 8_000) { next(); return; }
    // The camera gets to the run and settles before the rider sets off.
    if (!rollAt) {
      if (e < 400 || map?.isMoving()) return;
      rollAt = now + REEL.settleMs;
    }
    if (now < rollAt) return;
    if (heldAt) { if (now - heldAt >= REEL.holdMs) next(); return; }
    const T = state.viewTime ?? p.start;
    const T2 = T + rateAt(p, T) * dt;
    if (T2 >= p.end) { heldAt = now; update({ viewTime: p.end }); return; }
    update({ viewTime: Math.round(T2) });
    return;
  }
  if (b.kind === 'draw') {
    const [lo, hi] = dayRange(b.date);
    const f = Math.min(1, e / (b.ms - 800));
    const ease = f < 0.5 ? 2 * f * f : 1 - Math.pow(-2 * f + 2, 2) / 2;
    const T = Math.round(lo + (hi - lo) * ease);
    update({ viewTime: T });
    drawAt(T);
  }
  if (b.kind === 'opener') drawIn(Math.min(1, e / (b.ms * 0.75)));
  if (e >= b.ms) next();
}
