// Between lift rides: runs, walks, hops and idle time. Each stretch between
// two rides is cut into moving and still parts. Moving parts separated by
// short stops form one candidate run; it is a run when it descends enough
// (relative to the lift before it, so bunny-hill laps count and a lift-to-lift
// glide does not). Steady slow progress on flat, gentle or uphill ground is a
// walk, or a hop when the phone felt many short airs (contract 0.9.4). Long
// stops, lift lines, short walks and vehicle rides are idle.
import { HOLE, hysteresisSum, OBS, zNear, zQuality, type Grid } from './grid.js';
import { median, newProj } from './geo.js';
import type { Ride } from './lifts.js';
import { byQ, P, type AltQ } from './params.js';

export type SegType = 'run' | 'lift' | 'idle' | 'walk' | 'hop';

export interface CellSeg {
  type: SegType;
  a: number;
  b: number;
  ride?: Ride;
}

const S = 0; // still
const M = 1; // moving
const V = 2; // vehicle (moving, but not on skis)

/** What walks and hops are told by, besides the grid. */
export interface TravelInput {
  /** Times of the day's short airs (hop-sized jumps), sorted. */
  hops: number[];
  /** Per grid cell: 1 on the ski area, 0 off it, -1 unknown. Null: no boundary to judge by. */
  onArea: Int8Array | null;
  /**
   * Per grid cell: which building (a lodge) it is inside, numbered from 1;
   * 0 outside. Moving about inside one is no walk (contract 0.9.17). Null:
   * no buildings known.
   */
  indoors?: Int32Array | null;
  /** Per grid cell: the building it is in or within TRAVEL_LODGE_NEAR_M of (numbered as indoors), 0 none. */
  nearBuilding?: Int32Array | null;
  /** Per grid cell: 1 on a mapped trail, 0 off them. Null: no trails known. */
  onTrail?: Uint8Array | null;
}

const NO_TRAVEL: TravelInput = { hops: [], onArea: null };

export interface DayLabels {
  segs: CellSeg[];
  /** Cells where the rider really moved (skiing, walking, a vehicle), as opposed to GPS wander. */
  real: Uint8Array;
}

export function segmentDay(g: Grid, rides: Ride[], paused: Array<[number, number]>, travel: TravelInput = NO_TRAVEL): DayLabels {
  const out: CellSeg[] = [];
  const real = new Uint8Array(g.n);
  let k = 0;
  let prev: Ride | null = null;
  for (const r of rides) {
    if (r.kb > k) out.push(...labelBlock(g, k, r.kb - 1, prev, r, paused, real, travel));
    out.push({ type: 'lift', a: r.kb, b: r.ku, ride: r });
    for (let j = r.kb; j <= r.ku; j++) real[j] = 1;
    k = r.ku + 1;
    prev = r;
  }
  if (k <= g.n - 1) out.push(...labelBlock(g, k, g.n - 1, prev, null, paused, real, travel));
  // Merge neighbouring idle stretches.
  const merged: CellSeg[] = [];
  for (const s of out) {
    const last = merged[merged.length - 1];
    if (last && last.type === 'idle' && s.type === 'idle') last.b = s.b;
    else merged.push({ ...s });
  }
  return { segs: merged, real };
}

function inPaused(t0: number, t1: number, paused: Array<[number, number]>): boolean {
  for (const [a, b] of paused) if (a <= t1 && b >= t0 && Math.min(b, t1) - Math.max(a, t0) >= 0.5 * (t1 - t0)) return true;
  return false;
}

/** Runs of equal values: [start, end] inclusive. */
function runsOf(st: Uint8Array): Array<[number, number, number]> {
  const out: Array<[number, number, number]> = [];
  let s = 0;
  for (let i = 1; i <= st.length; i++) {
    if (i === st.length || st[i] !== st[s]) {
      out.push([s, i - 1, st[s]]);
      s = i;
    }
  }
  return out;
}

function labelBlock(g: Grid, a: number, b: number, prevRide: Ride | null, nextRide: Ride | null, paused: Array<[number, number]>, real: Uint8Array, travel: TravelInput): CellSeg[] {
  const n = b - a + 1;
  const step = g.stepS;
  const st = new Uint8Array(n);
  for (let i = 0; i < n; i++) st[i] = g.kind[a + i] !== HOLE && g.moving[a + i] ? M : S;
  dropWander(g, a, b, st);

  // Silences: still unless the rider clearly moved across one. Coming out
  // of one well above where it began is never skiing (a lift no fix saw):
  // it keeps the runs either side apart.
  for (let i = 0; i < n; ) {
    if (g.kind[a + i] !== HOLE) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && g.kind[a + j + 1] === HOLE) j++;
    const kp = a + i - 1;
    const kn = a + j + 1;
    if (kp >= 0 && kn < g.n) {
      const dtS = (g.tc[kn] - g.tc[kp]) / 1000;
      const disp = Math.hypot(g.x[kn] - g.x[kp], g.y[kn] - g.y[kp]);
      const drop = zNear(g, kp, 2) - zNear(g, kn, 2);
      const moved = disp >= P.HOLE_MOVE_MIN_DISP || drop >= P.HOLE_MOVE_MIN_DROP;
      if (-drop > byQ(P.HOLE_CLIMB_MAX, zQuality(g, kp, kn))) for (let m = i; m <= j; m++) st[m] = V;
      else if (moved && dtS <= P.HOLE_MOVE_MAX_S && !inPaused(g.tc[kp], g.tc[kn], paused)) for (let m = i; m <= j; m++) st[m] = M;
    }
    i = j + 1;
  }

  // Shuffling in a lift line: short moving bursts that go nowhere.
  for (const [s, e, v] of runsOf(st)) {
    if (v !== M) continue;
    if ((e - s + 1) * step > P.SHUFFLE_MAX_S) continue;
    const before = s === 0 || st[s - 1] === S;
    const after = e === n - 1 || st[e + 1] === S;
    if (!before || !after) continue;
    const k0 = a + Math.max(0, s - 1);
    const k1 = a + Math.min(n - 1, e + 1);
    if (Math.hypot(g.x[k1] - g.x[k0], g.y[k1] - g.y[k0]) <= P.SHUFFLE_MAX_DISP) for (let i = s; i <= e; i++) st[i] = S;
  }
  // Brief slowdowns inside movement.
  for (const [s, e, v] of runsOf(st)) {
    if (v !== S || s === 0 || e === n - 1) continue;
    if ((e - s + 1) * step <= P.BLIP_MAX_S && st[s - 1] === M && st[e + 1] === M) for (let i = s; i <= e; i++) st[i] = M;
  }

  markVehicles(g, a, st);
  dropGoNowhere(g, a, st);
  for (let i = 0; i < n; i++) if (st[i] !== S) real[a + i] = 1;

  // Candidate runs: moving stretches joined across stops shorter than IDLE_SPLIT_S.
  const pieces = runsOf(st);
  const groups: Array<[number, number]> = [];
  for (const [s, e, v] of pieces) {
    if (v !== M) continue;
    const last = groups[groups.length - 1];
    if (last && (s - last[1] - 1) * step < P.IDLE_SPLIT_S && !hasVehicleBetween(st, last[1], s)) last[1] = e;
    else groups.push([s, e]);
  }

  const isRun = new Uint8Array(n);
  // Laps back to a short lift: never re-judged as a walk.
  // A beginner's slow descent too (slowDescents): its walking pace is the run.
  const lapCells = new Uint8Array(n);
  for (const [s0, e0] of groups) {
    let s = s0;
    let e = e0;
    // Walking at either end is not skiing: skiing is fast, or slow but going downhill.
    // Speed goes by the phone's reported speed where there is one: it is far
    // steadier than position differences, and a kid's curvy slide nets little
    // ground per 20 s while walking reports a plain 1.2 m/s.
    const skiLike = (i: number) => {
      const k = a + i;
      if (st[i] !== M) return false;
      const v = Number.isFinite(g.dop[k]) ? g.dop[k] : g.vh[k];
      if (v >= P.V_SKI) return true;
      return v >= P.V_SKI_SLOW && g.vz[k] <= -byQ(P.VZ_SKI, g.zq[k] as AltQ);
    };
    // Skiing that lasts: one noisy cell inside a walk is not where a run starts.
    const sustained = (i: number, dir: 1 | -1) => {
      if (!skiLike(i)) return false;
      let c = 0;
      for (let j = 1; j <= 3; j++) if (i + dir * j >= s0 && i + dir * j <= e0 && skiLike(i + dir * j)) c++;
      return c >= 2 || (dir > 0 ? e0 - i : i - s0) < 3;
    };
    // Back down to the base of the lift just ridden: a lap, whatever the
    // altitude can resolve (a 10 m carpet is noise to GPS). Its ends are
    // trimmed on speed alone (a slow kid slides at 1.2 m/s, shuffling off the
    // carpet is slower), and if nothing is that fast the lap stands as it is.
    const lap = lapBack(g, a, b, a + s0, a + e0, prevRide);
    const lapLike = (i: number) => {
      const k = a + i;
      if (st[i] !== M) return false;
      // Going downhill within a lap is the slide itself, at any pace.
      return (Number.isFinite(g.dop[k]) ? g.dop[k] : g.vh[k]) >= P.LAP_V || g.vz[k] <= -byQ(P.VZ_SKI, g.zq[k] as AltQ);
    };
    const keep = (i: number, dir: 1 | -1) => {
      if (!(lap ? lapLike(i) : sustained(i, dir))) return false;
      if (!lap) return true;
      let c = 0;
      for (let j = 1; j <= 3; j++) if (i + dir * j >= s0 && i + dir * j <= e0 && lapLike(i + dir * j)) c++;
      return c >= 2 || (dir > 0 ? e0 - i : i - s0) < 3;
    };
    let i = s;
    while (i <= e && !keep(i, 1)) i++;
    if (i <= e) {
      if ((i - s) * step >= P.TRIM_MIN_S) s = i;
      i = e;
      while (i >= s && !keep(i, -1)) i--;
      if ((e - i) * step >= P.TRIM_MIN_S) e = i;
    } else if (!lap) continue;
    // "Moving" looks 20 s wide; the 10 s speed says more exactly when the rider set off and stopped.
    while (s < e && g.kind[a + s] !== HOLE && g.v10[a + s] < P.V_MOVE) s++;
    while (e > s && g.kind[a + e] !== HOLE && g.v10[a + e] < P.V_MOVE) e--;
    const ok = lap ? movingSeconds(g, a + s, a + e, st, a) >= P.LAP_MIN_MOVING_S : qualifies(g, a + s, a + e, st, a, prevRide);
    if (ok) for (let j = s; j <= e; j++) {
      isRun[j] = 1;
      if (lap) lapCells[j] = 1;
    }
  }
  for (const [s, e] of slowDescents(g, a, b, st, prevRide, isRun, travel)) {
    let free = true;
    for (let j = s; j <= e; j++) if (isRun[j]) free = false;
    if (!free) continue;
    for (let j = s; j <= e; j++) {
      isRun[j] = 1;
      lapCells[j] = 1;
      real[a + j] = 1;
    }
    // A short stop between it and a run either side stays inside, as between moving stretches.
    let j = e + 1;
    while (j < n && !isRun[j] && st[j] !== V && (j - e - 1) * step < P.IDLE_SPLIT_S) j++;
    if (j < n && isRun[j] && j > e + 1 && (j - e - 1) * step < P.IDLE_SPLIT_S) for (let i = e + 1; i < j; i++) isRun[i] = 1;
    j = s - 1;
    while (j >= 0 && !isRun[j] && st[j] !== V && (s - j - 1) * step < P.IDLE_SPLIT_S) j--;
    if (j >= 0 && isRun[j] && j < s - 1 && (s - j - 1) * step < P.IDLE_SPLIT_S) for (let i = j + 1; i < s; i++) isRun[i] = 1;
  }
  if (!isRun.includes(1)) {
    shuttleLap(g, a, b, prevRide, nextRide, isRun);
    lapCells.set(isRun);
  }

  const label = markTravel(g, a, st, isRun, lapCells, prevRide, nextRide, travel);

  // Assemble, folding short stops at the block's ends into the run beside them.
  const segs: CellSeg[] = [];
  for (const [s, e, v] of runsOf(label)) segs.push({ type: LABELS[v], a: a + s, b: a + e });
  for (let i = 0; i < segs.length; i++) {
    const sg = segs[i];
    if (sg.type !== 'idle') continue;
    const atEdge = i === 0 || i === segs.length - 1;
    if (!atEdge || (sg.b - sg.a + 1) * step >= P.IDLE_EDGE_MIN_S) continue;
    const nb = i === 0 ? segs[1] : segs[i - 1];
    if (nb && nb.type === 'run') {
      if (i === 0) nb.a = sg.a;
      else nb.b = sg.b;
      segs.splice(i, 1);
      i--;
    }
  }
  return segs;
}

/**
 * GPS wander is not movement. Indoors a phone that keeps tracking wanders
 * by tens of meters and fast enough to look like walking or skiing, but it
 * goes nowhere. A moving cell must (1) have covered, over the minute around
 * it, more ground than its accuracy alone could explain, and (2) not
 * contradict the phone's own reported speed of almost nothing.
 */
function dropWander(g: Grid, a: number, b: number, st: Uint8Array): void {
  const h = Math.max(1, Math.round(P.PROG_HALF_S / g.stepS));
  for (let i = 0; i < st.length; i++) {
    if (st[i] !== M) continue;
    const k = a + i;
    if (Number.isFinite(g.dop[k]) && g.dop[k] < P.WANDER_DOP_MAX && g.vh[k] >= P.WANDER_VH_MIN) {
      st[i] = S;
      continue;
    }
    // The window stays inside this stretch between rides, so the lift before
    // or after (going the other way) cannot cancel out a run's progress.
    let lo = Math.max(a, k - h);
    let hi = Math.min(b, k + h);
    while (lo < k && g.kind[lo] === HOLE) lo++;
    while (hi > k && g.kind[hi] === HOLE) hi--;
    const span = (g.tc[hi] - g.tc[lo]) / 1000;
    if (span < P.PROG_MIN_SPAN_S) continue;
    const disp = Math.hypot(g.x[hi] - g.x[lo], g.y[hi] - g.y[lo]);
    if (disp < Math.max(P.PROG_MIN_SPEED * span, P.PROG_ACC_K * g.accMed[k])) st[i] = S;
  }
}

/** A burst of movement that never gets further from where it began than GPS error can carry it is wander. */
function dropGoNowhere(g: Grid, a: number, st: Uint8Array): void {
  const accs: number[] = [];
  for (const [s, e, v] of runsOf(st)) {
    if (v !== M) continue;
    const k0 = a + s;
    let reach = 0;
    accs.length = 0;
    for (let k = k0; k <= a + e; k++) {
      if (g.kind[k] === HOLE) continue;
      reach = Math.max(reach, Math.hypot(g.x[k] - g.x[k0], g.y[k] - g.y[k0]));
      accs.push(g.accMed[k]);
    }
    if (reach < Math.max(P.PIECE_MIN_REACH, P.PIECE_ACC_K * median(accs))) for (let i = s; i <= e; i++) st[i] = S;
  }
}

/**
 * The rider came back down to the bottom of the short lift (carpet, rope
 * tow, short T-bar) they just rode up: the stretch ends near that lift's
 * bottom station, having come most of the line's length closer to it.
 * A slide starts and ends slowly, below "moving", so the ends are looked
 * for up to LAP_COAST_S beyond the stretch (within the block a..b).
 */
function lapBack(g: Grid, a: number, b: number, k0: number, k1: number, ride: Ride | null): boolean {
  if (!ride || !ride.line || ride.dir <= 0 || ride.line.line.length > P.LAP_MAX_LINE) return false;
  const l = ride.line.line;
  // Measured along the lift line: the slide runs beside the lift, not on it.
  const pj = newProj();
  const fromBottom = (k: number) => {
    l.project(g.x[k], g.y[k], pj);
    return ride.sigma > 0 ? pj.s : l.length - pj.s;
  };
  const coast = Math.round(P.LAP_COAST_S / g.stepS);
  let sStart = -Infinity;
  for (let k = Math.max(a, k0 - coast); k <= k0; k++) if (g.kind[k] !== HOLE) sStart = Math.max(sStart, fromBottom(k));
  let sEnd = Infinity;
  let side = Infinity;
  let kEnd = k1;
  for (let k = k1; k <= Math.min(b, k1 + coast); k++) {
    if (g.kind[k] === HOLE) continue;
    const s = fromBottom(k);
    if (s < sEnd) {
      sEnd = s;
      side = pj.d;
      kEnd = k;
    }
  }
  const reach = Math.max(P.LAP_BASE_R, P.LAP_BASE_SHARE * l.length) + Math.min(g.acc[kEnd], P.LIFT_LAT_ACC_CAP);
  return sEnd <= reach && side <= reach && sStart - sEnd >= P.LAP_BACK_SHARE * l.length;
}

/**
 * Up the same short lift twice with no run seen in between: the rider came
 * back down, the slide just fell between sparse fixes (a 60 s lap is two
 * fixes on battery saver, and one bad fix leaves nothing to judge). The lap
 * runs from leaving the top quarter of the line to reaching the bottom one.
 */
function shuttleLap(g: Grid, a: number, b: number, prev: Ride | null, next: Ride | null, isRun: Uint8Array): void {
  if (!prev || !next || !prev.line || !next.line || prev.line.idx !== next.line.idx) return;
  if (prev.dir <= 0 || next.dir <= 0 || prev.line.line.length > P.LAP_MAX_LINE) return;
  const l = prev.line.line;
  const pj = newProj();
  const fromBottom = (k: number) => {
    l.project(g.x[k], g.y[k], pj);
    return prev.sigma > 0 ? pj.s : l.length - pj.s;
  };
  const sTop = fromBottom(prev.ku);
  const sBot = fromBottom(next.kb);
  if (sTop - sBot < P.LAP_BACK_SHARE * l.length) return;
  const hi = sBot + 0.75 * (sTop - sBot);
  const lo = sBot + 0.25 * (sTop - sBot);
  let s = 0;
  for (let k = a; k <= b; k++) if (g.kind[k] !== HOLE && fromBottom(k) >= hi) s = k - a + 1;
  let e = b - a;
  for (let k = a + s; k <= b; k++) {
    if (g.kind[k] !== HOLE && fromBottom(k) <= lo) {
      e = k - a;
      break;
    }
  }
  if ((e - s + 1) * g.stepS < P.LAP_MIN_MOVING_S) return;
  for (let i = s; i <= e; i++) isRun[i] = 1;
}

function movingSeconds(g: Grid, k0: number, k1: number, st: Uint8Array, a: number): number {
  let c = 0;
  for (let k = k0; k <= k1; k++) if (st[k - a] === M) c++;
  return c * g.stepS;
}

/**
 * A beginner's runs: too slow and stop-start to be told as moving (much of
 * it at walking pace, a few meters at a time, with a phone whose positions
 * wander more than the rider moves), but going steadily downhill by the
 * barometer. Each is a descent of at least RUN_MIN_DROP (or the bunny-hill
 * share of the lift before) in at most SLOW_RUN_MAX_S, never climbing back
 * more than SLOW_RUN_MAX_RISE for longer than SLOW_RUN_RISE_BACK_S, ending
 * SLOW_RUN_MIN_DISP m or more from where it began, with at least
 * SLOW_RUN_FAST_S faster than anyone walks (V_SKI) or SLOW_RUN_STEADY_S of
 * going steadily down. It never runs into a run already found (isRun) or a
 * lift, and carries across a gap in the barometer of up to SLOW_RUN_GAP_S.
 * Returns block-relative cell ranges.
 */
function slowDescents(g: Grid, a: number, b: number, st: Uint8Array, prevRide: Ride | null, isRun: Uint8Array, travel: TravelInput): Array<[number, number]> {
  const { indoors, onTrail } = travel;
  const out: Array<[number, number]> = [];
  let minDrop: number = P.RUN_MIN_DROP;
  if (prevRide && prevRide.dir > 0 && Number.isFinite(prevRide.m.climb)) minDrop = Math.min(P.RUN_MIN_DROP, Math.max(byQ(P.RUN_MIN_DROP_FLOOR, 2), P.RUN_REL_DROP * prevRide.m.climb));
  // A phone's barometer jumps a meter or two from fix to fix: go by the
  // median over SLOW_RUN_SMOOTH_S.
  const z = new Float64Array(b - a + 1).fill(NaN);
  const half = Math.max(1, Math.round(P.SLOW_RUN_SMOOTH_S / 2 / g.stepS));
  const w = Math.max(1, Math.round(P.SLOW_RUN_STALL_S / g.stepS));
  const steady = Math.max(1, Math.round(P.SLOW_RUN_STEADY_S / g.stepS));
  const win: number[] = [];
  // A run already found, or a lift, ends the descent: it is never bridged.
  const wall = (i: number) => st[i] === V || isRun[i] === 1;
  for (let k = a; k <= b; k++) {
    if (g.zq[k] !== 2 || Number.isNaN(g.z[k]) || wall(k - a)) continue;
    win.length = 0;
    for (let j = Math.max(a, k - half); j <= Math.min(b, k + half); j++) if (g.zq[j] === 2 && !Number.isNaN(g.z[j])) win.push(g.z[j]);
    z[k - a] = median(win);
  }
  const secs = (i: number, j: number) => (g.tc[a + j] - g.tc[a + i]) / 1000;
  // The nearest smoothed altitude at or after a cell (across a gap, the first one past it).
  const zAt = (i: number) => {
    while (i < z.length - 1 && Number.isNaN(z[i])) i++;
    return z[i];
  };
  // A fix at or next to the cell: across a longer gap the track is drawn in a straight line.
  const seen = (i: number) => g.kind[a + i] === OBS || (i > 0 && g.kind[a + i - 1] === OBS) || (a + i < b && g.kind[a + i + 1] === OBS);
  // How long the rider has stood still, in cells, up to each cell.
  const still = new Int32Array(z.length);
  for (let i = 0; i < z.length; i++) still[i] = g.moving[a + i] || wall(i) ? 0 : (i > 0 ? still[i - 1] : 0) + 1;
  const close = (top: number, bot: number) => {
    if (top < 0 || bot <= top || !(z[top] - z[bot] >= minDrop)) return;
    // Where the descent really starts and ends: where it leaves the top and
    // starts going down, and where it reaches the bottom.
    let s = top;
    while (s + 1 < bot && z[s + 1] >= z[top] - P.SLOW_RUN_EDGE_M) s++;
    // Does it lead straight into a run already found? Then what follows a
    // stop on the way is that run's start, however little it drops.
    let j = bot + 1;
    while (j < z.length && !wall(j) && secs(bot, j) <= P.IDLE_SPLIT_S) j++;
    const joins = j < z.length && isRun[j] === 1 && secs(bot, j) <= P.IDLE_SPLIT_S;
    // After a long stop on the way, it starts again if what follows is a
    // run on its own (and what came before may be one too); a beginner's
    // one long rest stays part of it.
    // A stall is not going down, or standing still (with or without the barometer).
    let stalled = false;
    for (let i = bot; i > s; i--) {
      const flat = i - w >= s && z[i - w] - z[i] < P.SLOW_RUN_STALL_DROP;
      const stood = joins && still[i] >= w;
      if (!flat && !stood) continue;
      const i0 = stood ? i - still[i] + 1 : i - w;
      if (z[i] - z[bot] >= minDrop || joins) {
        let b2 = -1;
        for (let j = top + 1; j <= i0; j++) if (!Number.isNaN(z[j]) && (b2 < 0 || z[j] < z[b2])) b2 = j;
        if (b2 > top) close(top, b2);
        s = i;
        stalled = true;
        break;
      }
      if (flat) break;
      i = i0;
    }
    // Stairs out of a lodge are not skiing: it starts outside.
    if (indoors) {
      for (let i = bot; i > s; i--) {
        if (indoors[a + i] && z[i] - z[bot] >= minDrop) {
          s = i + 1;
          break;
        }
      }
    }
    if (stalled) {
      // Setting off again after a stop: where it goes down again by a real
      // fix (across a gap in the fixes nobody knows when they set off).
      while (s + 1 < bot && !(seen(s) && g.vz[a + s] <= -P.SLOW_RUN_VZ)) s++;
      if (s + 1 >= bot) return;
    } else {
      // Trimmed by the barometer only where there is one: across a gap
      // nobody knows when the going down happened.
      while (s + 1 < bot && !Number.isNaN(z[s]) && !(g.vz[a + s] <= -P.SLOW_RUN_VZ)) s++;
    }
    let e = bot;
    while (e - 1 > s && z[e - 1] <= z[bot] + P.SLOW_RUN_EDGE_M) e--;
    while (e - 1 > s && !Number.isNaN(z[e]) && !(g.vz[a + e] <= -P.SLOW_RUN_VZ)) e--;
    const k0 = a + s;
    const k1 = a + e;
    if (secs(s, e) > P.SLOW_RUN_MAX_S) return;
    if (Math.hypot(g.x[k1] - g.x[k0], g.y[k1] - g.y[k0]) < P.SLOW_RUN_MIN_DISP) return;
    // Faster than anyone walks for a few seconds, or going steadily down a
    // mapped trail for a minute: sliding a gentle trail at walking pace
    // (walking down beside the trails stays a walk).
    // Going steadily down on into the run it leads to counts too, if
    // SLOW_RUN_STEADY_OWN_S of it comes before that run.
    const kEnd = joins ? Math.min(b, a + j + steady) : k1;
    const own = Math.max(1, Math.round(P.SLOW_RUN_STEADY_OWN_S / g.stepS));
    let fast = 0;
    let down = 0;
    let downMax = 0;
    let downAtEnd = 0;
    for (let k = k0; k <= kEnd; k++) {
      if (k <= k1 && g.kind[k] === OBS && cellSpeedOf(g, k) >= P.V_SKI) fast++;
      down = !!onTrail && onTrail[k] === 1 && seen(k - a) && g.zq[k] === 2 && g.vz[k] <= -P.VZ_SKI.baro && cellSpeedOf(g, k) >= P.WALK_V_MIN ? down + 1 : 0;
      if (k === k1) downAtEnd = down;
      if (down > downMax && (k <= k1 || (downAtEnd >= own && k - down + 1 <= k1))) downMax = down;
    }
    if (fast * g.stepS < P.SLOW_RUN_FAST_S && downMax < steady) return;
    // The start of a run after a stop must itself go down a few meters:
    // less is walking off to where the run starts.
    if (stalled && !(zAt(s) - zAt(e) >= byQ(P.RUN_MIN_DROP_FLOOR, 2))) return;
    out.push([s, e]);
  };
  let top = -1;
  let bot = -1;
  let last = -1;
  for (let i = 0; i < z.length; i++) {
    if (Number.isNaN(z[i])) {
      // A short gap in the barometer, coming out of it lower, is the same descent.
      if (top >= 0 && last >= 0 && !wall(i)) {
        let j = i;
        while (j < z.length && Number.isNaN(z[j]) && !wall(j)) j++;
        if (j < z.length && !Number.isNaN(z[j]) && secs(last, j) <= P.SLOW_RUN_GAP_S && z[j] < z[last]) {
          i = j - 1;
          continue;
        }
      }
      close(top, bot);
      top = bot = last = -1;
      continue;
    }
    last = i;
    if (top < 0 || (bot < 0 && z[i] >= z[top])) {
      top = i;
      continue;
    }
    if (bot < 0 || z[i] < z[bot]) {
      if (z[i] < z[top]) bot = i;
      continue;
    }
    if (z[i] > z[bot] + P.SLOW_RUN_MAX_RISE) {
      // Back down within SLOW_RUN_RISE_BACK_S: the barometer, or a few
      // steps back up for a dropped pole.
      let j = i + 1;
      while (j < z.length && !wall(j) && secs(i, j) <= P.SLOW_RUN_RISE_BACK_S && !(z[j] <= z[bot] + P.SLOW_RUN_MAX_RISE)) j++;
      if (j < z.length && z[j] <= z[bot] + P.SLOW_RUN_MAX_RISE && secs(i, j) <= P.SLOW_RUN_RISE_BACK_S) {
        i = j - 1;
        continue;
      }
      close(top, bot);
      top = i;
      bot = -1;
    }
  }
  close(top, bot);
  return out;
}

function cellSpeedOf(g: Grid, k: number): number {
  return Number.isFinite(g.dop[k]) ? g.dop[k] : g.vh[k];
}

function hasVehicleBetween(st: Uint8Array, from: number, to: number): boolean {
  for (let i = from + 1; i < to; i++) if (st[i] === V) return true;
  return false;
}

/** Is this moving stretch a run? */
function qualifies(g: Grid, k0: number, k1: number, st: Uint8Array, a: number, prevRide: Ride | null): boolean {
  let movingCells = 0;
  const speeds: number[] = [];
  let dist = 0;
  for (let k = k0; k <= k1; k++) {
    if (st[k - a] !== M) continue;
    movingCells++;
    speeds.push(g.vh[k]);
    if (k > k0 && g.kind[k] !== HOLE && g.kind[k - 1] !== HOLE) dist += Math.hypot(g.x[k] - g.x[k - 1], g.y[k] - g.y[k - 1]);
  }
  const movingS = movingCells * g.stepS;
  if (movingS < P.RUN_MIN_MOVING_S) return false;
  const q = zQuality(g, k0, k1);
  if (!q) return dist >= P.RUN_NOALT_MIN_DIST && median(speeds) >= P.RUN_NOALT_MIN_SPEED;
  const drop = hysteresisSum(g, k0, k1, -1);
  let minDrop: number = P.RUN_MIN_DROP;
  if (prevRide && prevRide.dir > 0 && Number.isFinite(prevRide.m.climb)) {
    minDrop = Math.min(P.RUN_MIN_DROP, Math.max(byQ(P.RUN_MIN_DROP_FLOOR, q), P.RUN_REL_DROP * prevRide.m.climb));
  }
  return drop >= minDrop;
}

/**
 * Car or bus: movement a person on skis cannot power. Over each window of
 * VEH_WINDOW_S that is moving throughout, the work per kilogram needed for
 * the climb, the change of speed, snow friction and air drag, divided by
 * the time, must stay within what a skier skating or gliding can give.
 * A car on a flat road at 15 m/s needs ~14 W/kg; a skier gliding a cat
 * track at 8 m/s about 2.
 */
function markVehicles(g: Grid, a: number, st: Uint8Array): void {
  const w = Math.max(2, Math.round(P.VEH_WINDOW_S / g.stepS));
  const n = st.length;
  for (let s = 0; s + w < n; s++) {
    let ok = true;
    for (let i = s; i <= s + w; i++) {
      if (st[i] === S || g.kind[a + i] === HOLE) {
        ok = false;
        s = i; // jump past the break
        break;
      }
    }
    if (!ok) continue;
    let dist = 0;
    let drag = 0;
    for (let i = s + 1; i <= s + w; i++) {
      const d = Math.hypot(g.x[a + i] - g.x[a + i - 1], g.y[a + i] - g.y[a + i - 1]);
      const v = d / ((g.tc[a + i] - g.tc[a + i - 1]) / 1000);
      dist += d;
      drag += P.VEH_DRAG * v * v * d;
    }
    const dt = (g.tc[a + s + w] - g.tc[a + s]) / 1000;
    const z0 = g.z[a + s];
    const z1 = g.z[a + s + w];
    let vehicle = false;
    if (Number.isFinite(z0) && Number.isFinite(z1)) {
      const v0 = g.vh[a + s];
      const v1 = g.vh[a + s + w];
      const work = 9.81 * (z1 - z0) + 0.5 * (v1 * v1 - v0 * v0) + P.VEH_MU * 9.81 * dist + drag;
      vehicle = work / dt >= P.VEH_POWER;
    } else vehicle = dist / dt >= P.VEH_NOALT_SPEED;
    if (vehicle) for (let i = s; i <= s + w; i++) st[i] = V;
  }
}

const L_IDLE = 0;
const L_RUN = 1;
const L_WALK = 2;
const L_HOP = 3;
const LABELS: SegType[] = ['idle', 'run', 'walk', 'hop'];

/** A cell's speed: the phone's reported speed where there is one (steadier), else from positions. */
function cellSpeed(g: Grid, k: number): number {
  return Number.isFinite(g.dop[k]) ? g.dop[k] : g.vh[k];
}

const T_STILL = 0;
const T_SLOW = 1;
const T_FAST = 2;
const T_BREAK = 3;

/**
 * Walks and hops (contract 0.9.4): stretches of steady slow progress on
 * flat, gentle or uphill ground, found among the block's idle time and the
 * slow ends and middles of what was taken for a run. A long one inside a run
 * is carved out of it; what is left of the run must still qualify on its own.
 * Returns each cell's label (idle, run, walk, hop).
 */
function markTravel(g: Grid, a: number, st: Uint8Array, isRun: Uint8Array, lapCells: Uint8Array, prevRide: Ride | null, nextRide: Ride | null, travel: TravelInput): Uint8Array {
  const n = st.length;
  const step = g.stepS;
  const label = new Uint8Array(n);
  for (let i = 0; i < n; i++) label[i] = isRun[i] ? L_RUN : L_IDLE;
  if (!g.hasAlt) return label;
  const cls = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const k = a + i;
    if (lapCells[i] || st[i] === V) cls[i] = T_BREAK;
    // Only what the phone saw: a stretch filled in across a silence is no walk.
    else if (g.kind[k] !== OBS || st[i] !== M) cls[i] = T_STILL;
    else cls[i] = cellSpeed(g, k) <= P.TRAVEL_CELL_V ? T_SLOW : T_FAST;
  }

  const apply = (s: number, e: number, kind: number) => {
    for (let i = s; i <= e; i++) label[i] = kind;
  };
  const carved: Array<[number, number]> = [];
  for (let i = 0; i < n; ) {
    if (cls[i] !== T_SLOW) {
      i++;
      continue;
    }
    const s = i;
    let last = i;
    let fast = 0;
    for (let j = i + 1; j < n; j++) {
      const c = cls[j];
      if (c === T_BREAK) break;
      if (c === T_SLOW) {
        last = j;
        fast = 0;
        continue;
      }
      fast = c === T_FAST ? fast + 1 : 0;
      if (fast * step > P.TRAVEL_BLIP_S || (j - last) * step > P.TRAVEL_GAP_S) break;
    }
    i = last + 1;
    // A short slow bit of a run (slowing down at its end, a minute of
    // skating) stays in the run and splits the stretch; a long one is judged
    // with the rest and carved out if it is a walk or hop.
    for (let p = s; p <= last; ) {
      let sub = last;
      for (let j = p; j <= last; j++) {
        if (label[j] !== L_RUN) continue;
        let r = j;
        while (r + 1 <= last && label[r + 1] === L_RUN) r++;
        if ((r - j + 1) * step < P.TRAVEL_IN_RUN_MIN_S) {
          sub = j - 1;
          break;
        }
        j = r;
      }
      let ps = p;
      let pe = sub;
      while (ps <= pe && cls[ps] !== T_SLOW) ps++;
      while (pe >= ps && cls[pe] !== T_SLOW) pe--;
      if (ps <= pe) {
        const kind = judgeTravel(g, a, ps, pe, cls, travel, prevRide !== null, nextRide !== null, n);
        if (kind) {
          let inRun = false;
          for (let j = ps; j <= pe; j++) if (label[j] === L_RUN) inRun = true;
          apply(ps, pe, kind);
          if (inRun) carved.push([ps, pe]);
        }
      }
      if (sub === last) break;
      let r = sub + 1;
      while (r + 1 <= last && label[r + 1] === L_RUN) r++;
      p = r + 1;
    }
  }

  // What is left of a run a walk or hop was carved out of must still be a run.
  if (carved.length) {
    for (const [s, e, v] of runsOf(label)) {
      if (v !== L_RUN) continue;
      const touched = carved.some(([cs, ce]) => cs === e + 1 || ce === s - 1);
      // A beginner's slow descent was judged on its own (slowDescents).
      let slow = false;
      for (let i = s; i <= e && !slow; i++) if (lapCells[i]) slow = true;
      if (touched && !slow && !qualifies(g, a + s, a + e, st, a, prevRide)) apply(s, e, L_IDLE);
    }
  }
  if (travel.nearBuilding) keepLunchWhole(g, a, label, travel.nearBuilding);
  return label;
}

/**
 * A short walk (under TRAVEL_LODGE_MAX_DIST m) between two long stops
 * (TRAVEL_LODGE_IDLE_S or more each) spent at the same building, inside or
 * on its deck, is part of the break: going in for lunch, to the counter or
 * the restroom. Only the ends of a walk are checked for a lodge in
 * judgeTravel; this looks at what is either side.
 */
function keepLunchWhole(g: Grid, a: number, label: Uint8Array, near: Int32Array): void {
  const step = g.stepS;
  const runs = runsOf(label);
  // The building a stop was mostly spent in (0: none).
  const buildingOf = (s: number, e: number): number => {
    const count = new Map<number, number>();
    let seen = 0;
    for (let i = s; i <= e; i++) {
      const k = a + i;
      if (g.kind[k] !== OBS) continue;
      seen++;
      if (near[k]) count.set(near[k], (count.get(near[k]) ?? 0) + 1);
    }
    for (const [b, c] of count) if (c >= P.TRAVEL_LODGE_SHARE * seen) return b;
    return 0;
  };
  for (let r = 1; r + 1 < runs.length; r++) {
    const [s, e, v] = runs[r];
    if (v !== L_WALK) continue;
    const before = runs[r - 1];
    const after = runs[r + 1];
    if (before[2] !== L_IDLE || after[2] !== L_IDLE) continue;
    if ((before[1] - before[0] + 1) * step < P.TRAVEL_LODGE_IDLE_S || (after[1] - after[0] + 1) * step < P.TRAVEL_LODGE_IDLE_S) continue;
    let path = 0;
    let prev = -1;
    for (let i = s; i <= e; i++) {
      const k = a + i;
      if (g.kind[k] === HOLE) continue;
      if (prev >= 0) path += Math.hypot(g.x[k] - g.x[prev], g.y[k] - g.y[prev]);
      prev = k;
    }
    if (path >= P.TRAVEL_LODGE_MAX_DIST) continue;
    const bld = buildingOf(before[0], before[1]);
    if (!bld || buildingOf(after[0], after[1]) !== bld) continue;
    for (let i = s; i <= e; i++) label[i] = L_IDLE;
  }
}

/** Is cells s..e of the block (starting and ending slow) a walk, a hop, or neither (0)? */
function judgeTravel(g: Grid, a: number, s: number, e: number, cls: Uint8Array, travel: TravelInput, afterRide: boolean, beforeRide: boolean, n: number): number {
  const step = g.stepS;
  const k0 = a + s;
  const k1 = a + e;
  const speeds: number[] = [];
  let movingCells = 0;
  let path = 0;
  let reach = 0;
  let on = 0;
  let off = 0;
  let trail = 0;
  let prev = -1;
  for (let i = s; i <= e; i++) {
    const k = a + i;
    if (cls[i] === T_SLOW) speeds.push(cellSpeed(g, k));
    if (travel.onTrail && travel.onTrail[k]) trail++;
    if (cls[i] === T_SLOW || cls[i] === T_FAST) movingCells++;
    if (travel.onArea) {
      if (travel.onArea[k] === 1) on++;
      else if (travel.onArea[k] === 0) off++;
    }
    if (g.kind[k] === HOLE) continue;
    reach = Math.max(reach, Math.hypot(g.x[k] - g.x[k0], g.y[k] - g.y[k0]));
    if (prev >= 0 && cls[i] !== T_STILL) path += Math.hypot(g.x[k] - g.x[prev], g.y[k] - g.y[prev]);
    prev = k;
  }
  if (speeds.length * step < P.TRAVEL_MIN_MOVING_S) return 0;
  // Getting about a lodge (up the stairs, out onto the deck, in from the
  // snow) is part of the break. A lift station built into a lodge is the
  // exception: walking out of it just off the lift, or into it to board, is
  // a walk.
  if (travel.indoors) {
    const fromLift = afterRide && s * step <= P.TRAVEL_STATION_S;
    const toLift = beforeRide && (n - 1 - e) * step <= P.TRAVEL_STATION_S;
    if (travel.indoors[k0] && !fromLift) return 0;
    if (travel.indoors[k1] && !toLift) return 0;
  }
  if (path < P.TRAVEL_MIN_DIST || reach < P.TRAVEL_MIN_REACH) return 0;
  if (on + off > 0 && on < P.TRAVEL_ON_AREA_SHARE * (on + off)) return 0;
  const q = zQuality(g, k0, k1);
  if (!q) return 0;
  const drop = zNear(g, k0, 2) - zNear(g, k1, 2);
  if (!Number.isFinite(drop)) return 0;
  // A short stretch (skating to a lift, walking off a gondola) is told from
  // a slow slide between stops only by the barometer, and must be flatter.
  const short = speeds.length * step < P.TRAVEL_SHORT_S || path < P.TRAVEL_SHORT_DIST;
  if (short && q < 2) return 0;
  const grade = (drop - (short ? P.TRAVEL_SHORT_DROP_SLACK : byQ(P.TRAVEL_DROP_SLACK, q))) / path;
  const maxGrade = short ? P.TRAVEL_SHORT_MAX_GRADE : P.TRAVEL_MAX_GRADE;
  const v = median(speeds);
  if (v < P.WALK_V_MIN) return 0;
  const hops = countBetween(travel.hops, g.tc[k0] - g.step / 2, g.tc[k1] + g.step / 2);
  if (grade <= maxGrade && hops >= P.HOP_MIN_JUMPS && hops >= (P.HOP_MIN_PER_MIN * movingCells * step) / 60 && v <= P.HOP_V_MAX) return L_HOP;
  if (grade <= maxGrade && v <= P.WALK_V_MAX) return L_WALK;
  if (grade <= P.WALK_DOWN_MAX_GRADE && path >= P.WALK_DOWN_MIN_DIST && v >= P.WALK_DOWN_V_MIN && v <= P.WALK_DOWN_V_MAX) {
    // Down a mapped trail at that pace is sliding it, not walking.
    const onTrail = trail >= P.WALK_DOWN_TRAIL_SHARE * (e - s + 1);
    if (onTrail && q === 2 && drop >= byQ(P.RUN_MIN_DROP_FLOOR, 2)) return 0;
    return L_WALK;
  }
  return 0;
}

/** How many of the sorted times fall in [t0, t1]. */
function countBetween(ts: number[], t0: number, t1: number): number {
  let lo = 0;
  let hi = ts.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (ts[m] < t0) lo = m + 1;
    else hi = m;
  }
  let c = 0;
  for (let i = lo; i < ts.length && ts[i] <= t1; i++) c++;
  return c;
}
