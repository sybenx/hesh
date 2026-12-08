// Track processing: one rider's day of fixes in, merged track, segments
// (lift, run, walk, hop, idle) with names, and day stats out. Pure, synchronous and
// deterministic (input order does not matter); never throws on odd input.
//
// Pipeline (each step in its own file; every threshold and its reason in params.ts):
//  1. clean.ts     Validate fixes; drop duplicates, poor accuracy and position
//                  spikes per source (robust local fit, then a chain test);
//                  merge with Garmin over phone over OwnTracks: a lower source
//                  only fills where higher ones are silent.
//  2. altitude.ts  Best altitude: barometer calibrated to GPS over 40 min
//                  windows (weather drift), Garmin as is, GPS otherwise; each
//                  source shifted onto the preferred one where they overlap.
//  3. grid.ts      Resample onto a 5 s grid: average dense fixes, interpolate
//                  sparse ones, mark silences over 4 min as holes. Outlier
//                  check and local line fits on altitude; speeds per cell.
//  4. lifts.ts     Lift rides: candidates from altitude climbs and from
//                  following OSM lift lines; ends found by walking out while
//                  the rider keeps moving along the line at ride speed
//                  (crossing stalls, mid-stations, gaps); judged on climb,
//                  speed, steadiness, straightness; rides down must be flat
//                  in reported speed (a gondola's within each 10 s, as its
//                  line may slow now and then) and match the lift's line
//                  speed; pieces joined across stalls.
//  5. runs.ts      Between rides: still versus moving, lift-line shuffling,
//                  vehicles (power no skier makes); moving stretches joined
//                  across stops under 4 min are a run when they descend
//                  enough; steady slow progress on flat, gentle or uphill
//                  ground on the ski area is a walk, or a hop with many
//                  short airs; the rest is idle.
//  6. features.ts  Names: lifts from the matched line; runs by the piste with
//                  the most distance plus drop (named pistes preferred).
//  7. stats.ts     Distance (3D, jitter-free) and top speed (checked against
//                  positions and acceleration); vertical from the grid.
//
// What the output means:
//  - merged: the fixes the track uses, with the input's t and src (Garmin
//    hides the phone where both exist; spikes are left out); alt is the best
//    altitude, absent where there is none.
//  - segments tile the day from the first to the last fix with no gaps;
//    every boundary is a fix time. The last one may still be in progress.
//  - vertical_m: descent for runs, climb for lifts (about 0 for a ride
//    down) and for walks and hops (0 on the flat or downhill), 0 for idle.
//    distance_m: 3D path. top_speed_mps: best speed held across two fixes.
//  - stats count runs only: vertical, distance and top speed skied, run
//    count, distinct run names in the order first skied, and the longest
//    jump that happened during a run (at most 3 s; a dropped phone is not air).
//    Walks and hops count toward none of them.
import { alignSources, fuseSourceAltitude } from './altitude.js';
import { bySource, despike, mergeSources, sanitize, type CleanStats, type Fix } from './clean.js';
import { cellsOnTrail, loadFeatures, matchRun, type Features } from './features.js';
import { namedRunsOf } from './group.js';
import type { Polygon } from './geo.js';
import { buildGrid, HOLE, hysteresisSum, type Grid } from './grid.js';
import { detectLifts, type Explain, type Ride } from './lifts.js';
import { P } from './params.js';
import { segmentDay, type CellSeg } from './runs.js';
import { lowerBound, pathDistance, runStops, topSpeed } from './stats.js';

export type Src = 'phone' | 'garmin' | 'owntracks';
export interface ProcPoint { t: number; lat: number; lon: number; alt?: number; p?: number; spd?: number; acc?: number; src: Src }
export interface ProcEvent { t: number; type: 'jump' | 'state'; airtime_ms?: number; state?: 'riding' | 'paused' | 'stopped' | 'waiting' }
export interface ResortFeatures {
  runs: GeoJSON.FeatureCollection;
  lifts: GeoJSON.FeatureCollection;
  /** Building footprints on the mountain (lodges): on foot inside one is part of the break, not a walk (contract 0.9.17). */
  buildings?: GeoJSON.FeatureCollection;
}
export interface ProcTrail { osm_id: string | null; name: string | null; difficulty: string | null; start: number }
export interface ProcStop { start: number; end: number }
export interface ProcSegment {
  type: 'run' | 'lift' | 'idle' | 'walk' | 'hop';
  start: number;
  end: number;
  osm_id: string | null;
  name: string | null;
  difficulty: string | null;
  vertical_m: number;
  distance_m: number;
  top_speed_mps: number;
  /** Runs only (contract 0.9.17): the trails it went down, in order. */
  trails?: ProcTrail[];
  /** Runs only (contract 0.9.17): stops partway down. */
  stops?: ProcStop[];
}
export interface ProcStats { vertical_m: number; distance_m: number; top_speed_mps: number; run_count: number; named_runs: string[]; biggest_air_ms: number | null }
export interface ProcResult { merged: ProcPoint[]; segments: ProcSegment[]; stats: ProcStats }
export interface ProcOptions {
  /** Is this position on the ski area itself? Walks and hops happen there, not in the village. Without it, anywhere counts. */
  onArea?: (lat: number, lon: number) => boolean;
}

/**
 * Bump when a change here should redo days already processed: the server
 * reprocesses every stored day processed by an older version on startup.
 * 1: walks and hops (contract 0.9.4).
 * 2: moments (contract 0.9.8): found for every day when it is processed.
 * 3: gondola rides down while the line slows now and then, or with a minute
 *    of Wi-Fi or cell fixes, are lift rides (were runs on the piste below).
 * 4: contract 0.9.17: runs list their trails and stops; beginner laps are
 *    runs; short walks and skates show; no walking inside buildings.
 * 5: slow runs across gaps and on trails, accurate distances and names,
 *    lunch kept whole.
 */
export const PROCESSING_VERSION = 5;

export function processRiderDay(points: ProcPoint[], events: ProcEvent[], features: ResortFeatures | null, opts: ProcOptions = {}): ProcResult {
  return run(points, events, features, null, opts).result;
}

/** What the pipeline saw and decided, for troubleshooting a day that came out wrong. */
export interface Explanation {
  result: ProcResult;
  clean: CleanStats;
  /** Altitude shift applied to [garmin, phone, owntracks] to line them up. */
  sourceShift: number[];
  lifts: Explain['candidates'];
  /** Final segments with the reason each lift was accepted. */
  rides: Array<{ start: number; end: number; dir: 1 | -1; line: string | null; origin: string; climb: number; vMed: number; cv: number }>;
  ms: number;
}

/** processRiderDay plus the decisions behind it. Slower; for debugging and tests. */
export function explainRiderDay(points: ProcPoint[], events: ProcEvent[], features: ResortFeatures | null, opts: ProcOptions = {}): Explanation {
  const explain: Explain = { candidates: [] };
  const t0 = Date.now();
  const r = run(points, events, features, explain, opts);
  return {
    result: r.result,
    clean: r.clean,
    sourceShift: r.shift,
    lifts: explain.candidates,
    rides: r.rides.map((x) => ({
      start: r.grid ? r.grid.tc[x.kb] : 0,
      end: r.grid ? r.grid.tc[x.ku] : 0,
      dir: x.dir,
      line: x.line ? x.line.name ?? x.line.osmId : null,
      origin: x.origin,
      climb: Math.round(x.m.climb),
      vMed: Math.round(x.m.vMed * 100) / 100,
      cv: Math.round(x.m.cv * 100) / 100,
    })),
    ms: Date.now() - t0,
  };
}

const EMPTY_STATS = (): ProcStats => ({ vertical_m: 0, distance_m: 0, top_speed_mps: 0, run_count: 0, named_runs: [], biggest_air_ms: null });

interface Internal {
  result: ProcResult;
  clean: CleanStats;
  shift: number[];
  rides: Ride[];
  grid: Grid | null;
}

function run(points: ProcPoint[], events: ProcEvent[], features: ResortFeatures | null, explain: Explain | null, opts: ProcOptions): Internal {
  const clean: CleanStats = { input: points?.length ?? 0, invalid: 0, inaccurate: 0, duplicates: 0, spikes: 0, covered: 0 };
  const empty = (merged: ProcPoint[] = []): Internal => ({ result: { merged, segments: [], stats: EMPTY_STATS() }, clean, shift: [0, 0, 0], rides: [], grid: null });
  if (!Array.isArray(points) || !points.length) return empty();

  const { fixes, proj } = sanitize(points, clean);
  if (!fixes.length || !proj) return empty();
  const src = bySource(fixes).map((f) => despike(f, clean));
  for (const s of src) fuseSourceAltitude(s);
  const shift = alignSources(src);
  const merged = mergeSources(src, clean);
  if (merged.length < 2) {
    return { ...empty(merged.map((f) => outPoint(f, f.alt))), shift };
  }

  const g = buildGrid(merged);
  const alts = fixAltitudes(g, merged);
  const F = loadFeatures(features, proj);
  const rides = detectLifts(g, F, merged, explain);
  const paused = pausedIntervals(events);
  const { segs: cellSegs, real } = segmentDay(g, rides, paused, { hops: hopTimes(events), onArea: opts.onArea ? cellsOnArea(g, merged, opts.onArea) : null, indoors: F && F.buildings.length ? cellsIndoors(g, F, 0) : null, nearBuilding: F && F.buildings.length ? cellsIndoors(g, F, P.TRAVEL_LODGE_NEAR_M) : null, onTrail: F && F.pistes.length ? cellsOnTrail(g, F) : null });
  const segments = toSegments(g, merged, alts, cellSegs, F, real);
  const stats = dayStats(segments, events);
  return {
    result: { merged: merged.map((f, i) => outPoint(f, alts[i])), segments, stats },
    clean,
    shift,
    rides,
    grid: g,
  };
}

function outPoint(f: Fix, alt: number): ProcPoint {
  const p: ProcPoint = { ...f.orig, src: f.src };
  if (Number.isFinite(alt)) p.alt = Math.round(alt * 10) / 10;
  else delete p.alt;
  return p;
}

/** Each merged fix's best altitude: the smoothed grid altitude at its time. */
function fixAltitudes(g: Grid, fixes: Fix[]): Float64Array {
  const out = new Float64Array(fixes.length).fill(NaN);
  for (let i = 0; i < fixes.length; i++) {
    const f = fixes[i];
    const u = (f.t - g.t0) / g.step - 0.5;
    const k0 = Math.max(0, Math.min(g.n - 1, Math.floor(u)));
    const k1 = Math.min(g.n - 1, k0 + 1);
    const z0 = g.z[k0];
    const z1 = g.z[k1];
    if (Number.isFinite(z0) && Number.isFinite(z1)) {
      const w = Math.max(0, Math.min(1, u - k0));
      out[i] = z0 + w * (z1 - z0);
    } else if (Number.isFinite(z0)) out[i] = z0;
    else if (Number.isFinite(z1)) out[i] = z1;
    else out[i] = f.alt;
  }
  return out;
}

/** Stretches the phone said it was paused or stopped: silences there are rest, not riding. */
function pausedIntervals(events: ProcEvent[]): Array<[number, number]> {
  const st = (Array.isArray(events) ? events : [])
    .filter((e) => e && e.type === 'state' && Number.isFinite(e.t) && (e.state === 'riding' || e.state === 'paused' || e.state === 'stopped' || e.state === 'waiting'))
    .sort((a, b) => a.t - b.t);
  const out: Array<[number, number]> = [];
  for (let i = 0; i < st.length; i++) {
    if (st[i].state === 'riding') continue;
    let j = i + 1;
    while (j < st.length && st[j].state !== 'riding') j++;
    out.push([st[i].t, j < st.length ? st[j].t : Number.MAX_SAFE_INTEGER]);
    i = j - 1;
  }
  return out;
}

/** Times of short airs (hop-sized jumps), sorted. */
function hopTimes(events: ProcEvent[]): number[] {
  const out: number[] = [];
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || e.type !== 'jump' || !Number.isFinite(e.t) || !Number.isFinite(e.airtime_ms)) continue;
    const air = e.airtime_ms as number;
    if (air >= P.AIR_MIN_MS && air <= P.HOP_MAX_AIR_MS) out.push(e.t);
  }
  return out.sort((x, y) => x - y);
}

/** Per observed grid cell, whether its first fix is on the ski area (1) or not (0); -1 where no fix. Cached on a ~10 m grid. */
function cellsOnArea(g: Grid, fixes: Fix[], onArea: (lat: number, lon: number) => boolean): Int8Array {
  const out = new Int8Array(g.n).fill(-1);
  const cache = new Map<string, boolean>();
  for (let k = 0; k < g.n; k++) {
    if (g.f0[k] < 0) continue;
    const o = fixes[g.f0[k]].orig;
    const key = `${Math.round(o.lat * 10_000)}|${Math.round(o.lon * 10_000)}`;
    let v = cache.get(key);
    if (v === undefined) {
      v = onArea(o.lat, o.lon);
      cache.set(key, v);
    }
    out[k] = v ? 1 : 0;
  }
  return out;
}

/** Per grid cell, whether it sits inside a building footprint. */
/** Per grid cell: the building (numbered from 1) it is inside, or within r m of; 0 none. */
function cellsIndoors(g: Grid, F: Features, r: number): Int32Array {
  const out = new Int32Array(g.n);
  const near: Polygon[] = [];
  const num = new Map<Polygon, number>(F.buildings.map((p, i) => [p, i + 1]));
  for (let k = 0; k < g.n; k++) {
    if (g.kind[k] === HOLE) continue;
    let best = r;
    for (const p of F.buildingIndex.query(g.x[k], g.y[k], r, near)) {
      const d = p.contains(g.x[k], g.y[k]) ? 0 : r > 0 ? p.edgeDist(g.x[k], g.y[k]) : Infinity;
      if (d <= best) {
        out[k] = num.get(p) ?? 1;
        best = d;
        if (d === 0) break;
      }
    }
  }
  return out;
}

/** Nearest merged fix time to t. */
function snap(fixes: Fix[], t: number): number {
  const i = lowerBound(fixes, t);
  if (i <= 0) return fixes[0].t;
  if (i >= fixes.length) return fixes[fixes.length - 1].t;
  return t - fixes[i - 1].t <= fixes[i].t - t ? fixes[i - 1].t : fixes[i].t;
}

function toSegments(g: Grid, fixes: Fix[], alts: Float64Array, segs: CellSeg[], F: Features | null, real: Uint8Array): ProcSegment[] {
  const first = fixes[0].t;
  const last = fixes[fixes.length - 1].t;
  // Cell edges snapped to fix times, kept contiguous.
  type S = CellSeg & { start: number; end: number };
  const timed: S[] = [];
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const start = i === 0 ? first : timed[timed.length - 1]?.end ?? first;
    const end = i === segs.length - 1 ? last : snap(fixes, g.t0 + (s.b + 1) * g.step);
    if (end <= start) {
      // Collapsed by snapping: let the next segment start where this one would have.
      continue;
    }
    timed.push({ ...s, start, end });
  }
  if (timed.length) timed[timed.length - 1].end = last;
  // Neighbouring idles after snapping.
  const joined: S[] = [];
  for (const s of timed) {
    const prev = joined[joined.length - 1];
    if (prev && prev.type === 'idle' && s.type === 'idle') {
      prev.end = s.end;
      prev.b = s.b;
    } else joined.push(s);
  }

  return joined.map((s) => {
    const i0 = lowerBound(fixes, s.start);
    let i1 = lowerBound(fixes, s.end + 1) - 1;
    if (i1 < i0) i1 = i0;
    let osm: string | null = null;
    let name: string | null = null;
    let difficulty: string | null = null;
    let vertical = 0;
    let trails: ProcTrail[] | undefined;
    // A ride no fix saw: what is known is where it began and ended, and the lift.
    const silent = s.type === 'lift' && s.ride?.origin === 'silence' ? s.ride : null;
    if (s.type === 'lift') {
      const L = s.ride?.line ?? null;
      if (L) {
        osm = L.osmId;
        name = L.name;
      }
      vertical = silent ? silent.m.climb : hysteresisSum(g, s.a, s.b, 1);
    } else if (s.type === 'walk' || s.type === 'hop') {
      // On foot or hopping: only what was climbed is worth telling.
      vertical = hysteresisSum(g, s.a, s.b, 1);
    } else if (s.type === 'run') {
      trails = [];
      if (F) {
        const m = matchRun(g, s.a, s.b, F);
        if (m.piste) {
          osm = m.piste.osmId;
          difficulty = m.piste.difficulty;
          trails = m.trails.map((t, i) => ({ osm_id: t.piste.osmId, name: t.piste.name, difficulty: t.piste.difficulty, start: i === 0 ? s.start : Math.max(s.start, Math.min(s.end, snap(fixes, g.tc[t.k]))) }));
          // Named for every trail it went down, in order (0.9.17).
          const names: string[] = [];
          for (const t of trails) if (t.name && !names.includes(t.name)) names.push(t.name);
          name = names.length ? names.join(', then ') : m.piste.name;
        }
      }
      vertical = hysteresisSum(g, s.a, s.b, -1);
    }
    const out: ProcSegment = {
      type: s.type,
      start: s.start,
      end: s.end,
      osm_id: osm,
      name,
      difficulty,
      vertical_m: round1(vertical),
      // Idle: only where the rider really moved (a walk, a bus), never GPS wander at a table.
      distance_m: round1(silent ? silent.line?.line.length ?? silent.m.chord : s.type === 'idle' ? realDistance(g, s.a, s.b, real) : liftCap(s, pathDistance(fixes, alts, i0, i1))),
      top_speed_mps: round2(silent ? silent.m.vMed : s.type === 'idle' ? realTopSpeed(g, fixes, s.a, s.b, real) : topSpeed(fixes, i0, i1)),
    };
    if (s.type === 'run') {
      out.trails = trails ?? [];
      out.stops = runStops(fixes, i0, i1, s.start, s.end);
    }
    return out;
  });
}

/** A ride on a mapped lift is never longer than the lift line and its climb (wandering fixes in a gondola cabin add to it). */
function liftCap(s: { type: string; ride?: Ride | null }, d: number): number {
  const L = s.type === 'lift' ? s.ride?.line : null;
  if (!L || !s.ride) return d;
  const climb = Number.isFinite(s.ride.m.climb) ? s.ride.m.climb : 0;
  return Math.min(d, Math.hypot(L.line.length, climb));
}

/** 3D distance over grid cells where the rider really moved. */
function realDistance(g: Grid, a: number, b: number, real: Uint8Array): number {
  let d = 0;
  for (let k = a; k < b; k++) {
    if (!real[k] || !real[k + 1] || g.kind[k] === HOLE || g.kind[k + 1] === HOLE) continue;
    const dz = Number.isFinite(g.z[k]) && Number.isFinite(g.z[k + 1]) ? g.z[k + 1] - g.z[k] : 0;
    d += Math.hypot(g.x[k + 1] - g.x[k], g.y[k + 1] - g.y[k], dz);
  }
  return d;
}

/** Top speed over the fixes of each stretch of cells where the rider really moved. */
function realTopSpeed(g: Grid, fixes: Fix[], a: number, b: number, real: Uint8Array): number {
  let best = 0;
  for (let k = a; k <= b; ) {
    if (!real[k]) {
      k++;
      continue;
    }
    let e = k;
    while (e + 1 <= b && real[e + 1]) e++;
    let i0 = -1;
    let i1 = -1;
    for (let j = k; j <= e; j++) {
      if (g.f0[j] < 0) continue;
      if (i0 < 0) i0 = g.f0[j];
      i1 = g.f1[j] - 1;
    }
    if (i0 >= 0 && i1 > i0) best = Math.max(best, topSpeed(fixes, i0, i1));
    k = e + 1;
  }
  return best;
}

function dayStats(segments: ProcSegment[], events: ProcEvent[]): ProcStats {
  const st = EMPTY_STATS();
  for (const s of segments) {
    if (s.type !== 'run') continue;
    st.run_count++;
    st.vertical_m += s.vertical_m;
    st.distance_m += s.distance_m;
    st.top_speed_mps = Math.max(st.top_speed_mps, s.top_speed_mps);
  }
  st.named_runs = namedRunsOf(segments);
  st.vertical_m = round1(st.vertical_m);
  st.distance_m = round1(st.distance_m);
  // Jumps count inside runs only: a phone dropped from a chair is not air.
  const runs = segments.filter((s) => s.type === 'run');
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || e.type !== 'jump' || !Number.isFinite(e.t) || !Number.isFinite(e.airtime_ms)) continue;
    const air = e.airtime_ms as number;
    if (air < P.AIR_MIN_MS || air > P.AIR_MAX_MS) continue;
    if (!runs.some((r) => e.t >= r.start - P.AIR_SLACK_MS && e.t <= r.end + P.AIR_SLACK_MS)) continue;
    st.biggest_air_ms = Math.max(st.biggest_air_ms ?? 0, Math.round(air));
  }
  return st;
}

function round1(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : 0;
}
function round2(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}
