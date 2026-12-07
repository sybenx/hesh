// Lift detection. A lift ride is steady, straight motion along one line:
// usually uphill (chairs, gondolas, surface lifts, carpets), sometimes down
// (riding a gondola or chair down). Candidates come from three places:
//
//   1. altitude up-legs (anything that climbed),
//   2. sweeps along each OSM lift line (works without altitude, finds carpets
//      and rides down),
//   3. with no lift lines at all, very steady straight descents (rides down).
//
// Each candidate gets a reference path (the matched OSM line, else a line
// fitted through its middle), its ends are found by walking out from the
// middle while the rider keeps moving along that path at the ride's speed
// (crossing stops of up to STALL_MAX_S: stalls, mid-stations, a paused
// phone), and the whole ride is then judged on climb, speed, steadiness and
// straightness. Accepted pieces that overlap or sit either side of a stall
// are joined. Last, a silence the rider came out of well above where it
// began, faster than anyone walks up, is a ride no fix saw.
import type { Fix } from './clean.js';
import type { Features, LiftLine } from './features.js';
import { median, newProj, quantile, type LineProj, type Polyline } from './geo.js';
import { HOLE, INTERP, zigzag, zNear, zQuality, type Grid } from './grid.js';
import { byQ, P, QNAME, type AltQ } from './params.js';

export interface Ref {
  line: Polyline | null;
  cx: number;
  cy: number;
  ux: number;
  uy: number;
}

export interface RideMetrics {
  durS: number;
  movingS: number;
  vMed: number;
  /** Spread of along-line speed over 30 s windows, relative to the median. */
  cv: number;
  /** Spread of reported fix speeds, relative to the median; NaN without them. */
  dopCv: number;
  /** Median spread of reported fix speeds within DOP_WIN_S windows (flat even when the line changes speed); NaN without enough. */
  dopWin: number;
  /** Spread of along-line speed over 10 s windows, relative to the median; NaN when too short. */
  cv10: number;
  latP90: number;
  climb: number;
  q: AltQ;
  progress: number;
  chord: number;
  medAcc: number;
  open: boolean;
}

export interface Ride {
  kb: number;
  ku: number;
  /** 1 up, -1 riding down. */
  dir: 1 | -1;
  line: LiftLine | null;
  /** Travel direction along the reference: +1 along it, -1 against. */
  sigma: 1 | -1;
  ref: Ref;
  m: RideMetrics;
  origin: string;
}

export interface Explain {
  candidates: Array<{ origin: string; a: number; b: number; t0: number; t1: number; line: string | null; ok: boolean; reasons: string[]; m?: RideMetrics }>;
}

interface Ctx {
  g: Grid;
  F: Features | null;
  explain: Explain | null;
  fixes: Fix[] | null;
}

interface Cand {
  a: number;
  b: number;
  ref: Ref;
  sigma: 1 | -1;
  line: LiftLine | null;
  origin: string;
  /** Expected direction when altitude cannot tell: +1 up. */
  dirHint: 1 | -1 | 0;
}

function refProject(ref: Ref, x: number, y: number, out: LineProj): LineProj {
  if (ref.line) return ref.line.project(x, y, out);
  const dx = x - ref.cx;
  const dy = y - ref.cy;
  out.s = dx * ref.ux + dy * ref.uy;
  out.d = Math.abs(-dx * ref.uy + dy * ref.ux);
  out.tx = ref.ux;
  out.ty = ref.uy;
  return out;
}

/** Principal axis through cells [a, b], oriented from a toward b. */
function fitRef(g: Grid, a: number, b: number): Ref | null {
  let sx = 0;
  let sy = 0;
  let c = 0;
  for (let k = a; k <= b; k++) {
    if (g.kind[k] === HOLE) continue;
    sx += g.x[k];
    sy += g.y[k];
    c++;
  }
  if (c < 2) return null;
  const cx = sx / c;
  const cy = sy / c;
  let xx = 0;
  let xy = 0;
  let yy = 0;
  for (let k = a; k <= b; k++) {
    if (g.kind[k] === HOLE) continue;
    const dx = g.x[k] - cx;
    const dy = g.y[k] - cy;
    xx += dx * dx;
    xy += dx * dy;
    yy += dy * dy;
  }
  const th = 0.5 * Math.atan2(2 * xy, xx - yy);
  let ux = Math.cos(th);
  let uy = Math.sin(th);
  if ((g.x[b] - g.x[a]) * ux + (g.y[b] - g.y[a]) * uy < 0) {
    ux = -ux;
    uy = -uy;
  }
  return { line: null, cx, cy, ux, uy };
}

function speedRange(kind: string): [number, number] {
  const r = P.LIFT_SPEEDS[kind] ?? P.LIFT_SPEEDS.unknown;
  return [r[0] * (1 - P.LIFT_SPEED_TOL), r[1] * (1 + P.LIFT_SPEED_TOL)];
}

/** Lift line matching cells [a, b]: close, collinear, best mean distance. */
function matchLine(g: Grid, F: Features | null, a: number, b: number): { line: LiftLine; sigma: 1 | -1 } | null {
  if (!F || !F.lifts.length) return null;
  const chord = Math.hypot(g.x[b] - g.x[a], g.y[b] - g.y[a]);
  if (chord < 20) return null;
  const hx = (g.x[b] - g.x[a]) / chord;
  const hy = (g.y[b] - g.y[a]) / chord;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const accs: number[] = [];
  for (let k = a; k <= b; k++) {
    if (g.kind[k] === HOLE) continue;
    minX = Math.min(minX, g.x[k]);
    maxX = Math.max(maxX, g.x[k]);
    minY = Math.min(minY, g.y[k]);
    maxY = Math.max(maxY, g.y[k]);
    accs.push(g.acc[k]);
  }
  const medAcc = Math.min(median(accs), P.LIFT_LAT_ACC_CAP);
  const pj = newProj();
  const ds: number[] = [];
  let best: { line: LiftLine; sigma: 1 | -1; mean: number } | null = null;
  for (const L of F.lifts) {
    const l = L.line;
    if (l.maxX < minX - 150 || l.minX > maxX + 150 || l.maxY < minY - 150 || l.minY > maxY + 150) continue;
    ds.length = 0;
    let near = 0;
    let c = 0;
    let s0 = NaN;
    let s1 = NaN;
    let cosSum = 0;
    for (let k = a; k <= b; k++) {
      if (g.kind[k] === HOLE) continue;
      l.project(g.x[k], g.y[k], pj);
      ds.push(pj.d);
      if (pj.d <= P.MATCH_LIFT_NEAR + medAcc) near++;
      cosSum += Math.abs(hx * pj.tx + hy * pj.ty);
      if (Number.isNaN(s0)) s0 = pj.s;
      s1 = pj.s;
      c++;
    }
    if (!c) continue;
    // Median, so a stretch pulled off by one bad live ping does not decide it.
    const mean = median(ds);
    if (mean > P.MATCH_LIFT_MEAN + medAcc / 2) continue;
    if (near / c < P.MATCH_LIFT_NEAR_SHARE) continue;
    if (cosSum / c < P.MATCH_LIFT_COS) continue;
    if (!best || mean < best.mean) best = { line: L, sigma: s1 >= s0 ? 1 : -1, mean };
  }
  return best ? { line: best.line, sigma: best.sigma } : null;
}

/**
 * Walks out from the middle of a candidate to its boarding and unloading
 * cells, then measures the ride. Returns metrics, or reasons it is no ride.
 */
function refine(ctx: Ctx, c: Cand): { kb: number; ku: number; m: RideMetrics; vRef: number } | { fail: string } {
  const g = ctx.g;
  const step = g.stepS;
  const ext = Math.round((P.STALL_MAX_S + 300) / step);
  const lo = Math.max(0, c.a - ext);
  const hi = Math.min(g.n - 1, c.b + ext);
  const len = hi - lo + 1;
  const s = new Float64Array(len).fill(NaN);
  const d = new Float64Array(len).fill(NaN);
  const pj = newProj();
  const latTol = (k: number) => P.LIFT_LAT_TOL + Math.min(g.acc[k], P.LIFT_LAT_ACC_CAP);
  // On a mapped lift, cells off the line with fixes far worse than the
  // ride's own (Wi-Fi or cell positions), and gaps filled in toward such
  // fixes, say nothing about where the cabin is: left unknown, crossed like a
  // silence. Poor fixes on the line (under a station roof) still count. A
  // line fitted to the fixes themselves is no such evidence: left as is.
  const candAcc: number[] = [];
  if (c.line) for (let k = c.a; k <= c.b; k++) if (g.kind[k] !== HOLE) candAcc.push(g.acc[k]);
  const poorAcc = candAcc.length ? Math.max(P.LIFT_POOR_ACC_MIN, P.LIFT_POOR_ACC_K * median(candAcc)) : Infinity;
  for (let k = lo; k <= hi; k++) {
    if (g.kind[k] === HOLE) continue;
    refProject(c.ref, g.x[k], g.y[k], pj);
    if (g.acc[k] > poorAcc && (pj.d > latTol(k) || g.kind[k] === INTERP)) continue;
    s[k - lo] = pj.s * c.sigma;
    d[k - lo] = pj.d;
  }
  const S = (k: number) => s[k - lo];
  const D = (k: number) => d[k - lo];
  const along = (k: number, h: number): number => {
    let a = Math.max(lo, k - h);
    let b = Math.min(hi, k + h);
    while (a < k && Number.isNaN(S(a))) a++;
    while (b > k && Number.isNaN(S(b))) b--;
    if (b <= a) return NaN;
    return (S(b) - S(a)) / ((g.tc[b] - g.tc[a]) / 1000);
  };

  // Ride speed from the candidate's middle.
  const vs: number[] = [];
  for (let k = c.a; k <= c.b; k++) {
    const v = along(k, 1);
    if (v > 0.15) vs.push(v);
  }
  let vRef = vs.length >= 3 ? median(vs) : NaN;
  if (!(vRef > 0)) {
    const dt = (g.tc[c.b] - g.tc[c.a]) / 1000;
    vRef = dt > 0 ? (S(c.b) - S(c.a)) / dt : NaN;
  }
  if (!(vRef > 0.15)) return { fail: 'no steady movement along the line' };

  const liftLike = (k: number): boolean => {
    if (g.kind[k] === HOLE || Number.isNaN(S(k))) return false;
    if (D(k) > latTol(k)) return false;
    // Never walk an up ride into a descent (or a ride down into a climb).
    const vz = g.vz[k];
    if (c.dirHint && Number.isFinite(vz) && c.dirHint * vz < -byQ(P.LIFT_VZ_WRONG, g.zq[k] as AltQ)) return false;
    const v = along(k, 1);
    return v >= P.LIFT_LIKE_LO * vRef && v <= P.LIFT_LIKE_HI * vRef + 1;
  };
  // Stopped or crawling on the line (stall, mid-station, slowing down): crossable, never a boundary.
  // GPS in a cabin wanders: a crawl can read a little backward.
  const stillOnLine = (k: number): boolean => {
    if (g.kind[k] === HOLE || Number.isNaN(S(k)) || D(k) > latTol(k)) return false;
    if (g.v10[k] <= Math.max(0.6, P.STALL_SPEED_RATIO * vRef)) return true;
    const v = along(k, 1);
    return v >= -Math.max(1, 0.25 * vRef) && v < P.LIFT_LIKE_LO * vRef;
  };

  // Seed: the lift-like cell nearest the middle of the candidate.
  const mid = (c.a + c.b) >> 1;
  let seed = -1;
  for (let r = 0; r <= c.b - c.a; r++) {
    if (mid - r >= c.a && liftLike(mid - r)) {
      seed = mid - r;
      break;
    }
    if (mid + r <= c.b && liftLike(mid + r)) {
      seed = mid + r;
      break;
    }
  }
  if (seed < 0) return { fail: 'no lift-like cell' };

  const walk = (dirStep: 1 | -1): number => {
    let last = seed;
    let stall = 0;
    let blips = 0;
    // The furthest point along the line reached so far. A ride only goes one
    // way: once the rider is clearly back down the line, that is the next lap
    // (on sparse fixes the walk would otherwise cross from lap to lap).
    let ext = S(seed);
    let k = seed + dirStep;
    while (k >= lo && k <= hi) {
      if (g.kind[k] !== HOLE && Number.isFinite(S(k))) {
        const ahead = (S(k) - ext) * dirStep;
        if (ahead < -Math.max(P.WALK_BACK_TOL, P.WALK_BACK_ACC_K * g.acc[k])) break;
        if (ahead > 0) ext = S(k);
      }
      if (Number.isNaN(S(k))) {
        // A silence (or only poor fixes): fine if the rider is on the line at both ends and moved no more than riding allows.
        let e = k;
        while (e + dirStep >= lo && e + dirStep <= hi && Number.isNaN(S(e + dirStep))) e += dirStep;
        const kn = e + dirStep;
        if (kn < lo || kn > hi) break;
        const kp = k - dirStep;
        const dtS = Math.abs(g.tc[kn] - g.tc[kp]) / 1000;
        const prog = (S(kn) - S(kp)) * dirStep;
        if (Number.isNaN(prog) || D(kn) > latTol(kn) || D(kp) > latTol(kp)) break;
        if (stall * step + dtS > P.STALL_MAX_S || prog < -60 || prog > 1.5 * vRef * dtS + 60) break;
        stall += Math.abs(kn - kp);
        k = kn;
        continue;
      }
      if (liftLike(k)) {
        last = k;
        stall = 0;
        blips = 0;
      } else if (stillOnLine(k) && (stall + 1) * step <= P.STALL_MAX_S) {
        stall++;
        blips = 0;
      } else if (g.kind[k] === INTERP && (stall + 1) * step <= P.STALL_MAX_S) {
        // Between sparse fixes: unknown, judged by the fixes either side.
        stall++;
      } else if (blips < P.WALK_MAX_BLIPS && g.kind[k] !== HOLE) {
        // A noisy cell or two inside a ride; only lift-like cells ever move the boundary.
        blips++;
        stall++;
      } else break;
      k += dirStep;
    }
    return last;
  };
  // Detachable lifts load and unload at walking pace: include that slow on-line movement.
  const soft = (from: number, dirStep: 1 | -1): number => {
    const limit = Math.round(P.LIFT_SOFT_END_S / step);
    let k = from;
    for (let i = 0; i < limit; i++) {
      const kn = k + dirStep;
      if (kn < lo || kn > hi || Number.isNaN(S(kn)) || D(kn) > latTol(kn) || !(along(kn, 1) >= P.LIFT_SOFT_END_V)) break;
      k = kn;
    }
    return k;
  };
  const kb = soft(walk(-1), -1);
  const ku = soft(walk(1), 1);
  if (ku <= kb) return { fail: 'too short' };

  // Measure the ride.
  const va: number[] = [];
  const v10s: number[] = [];
  const lat: number[] = [];
  const accs: number[] = [];
  let moving = 0;
  for (let k = kb; k <= ku; k++) {
    if (g.kind[k] === HOLE || Number.isNaN(S(k))) continue;
    // Straightness from real fixes only: interpolation would smear one bad live ping over 90 s.
    if (g.kind[k] !== INTERP) {
      lat.push(D(k));
      accs.push(g.acc[k]);
    }
    const v10 = along(k, 1);
    if (!(v10 >= P.STALL_SPEED_RATIO * vRef)) continue;
    moving++;
    if (g.kind[k] !== INTERP) v10s.push(v10);
    // A 30 s baseline for steadiness: long enough that GPS noise averages out.
    const a = Math.max(kb, k - 3);
    const b = Math.min(ku, k + 3);
    const v30 = along(k, 3);
    if (b - a >= 4 && Number.isFinite(v30)) va.push(v30);
  }
  const vMed = va.length ? median(va) : vRef;
  const cv = va.length >= 4 ? (quantile(va, 0.9) - quantile(va, 0.1)) / (2 * vMed) : 0;
  const cv10 = v10s.length >= 6 ? (quantile(v10s, 0.9) - quantile(v10s, 0.1)) / (2 * median(v10s)) : NaN;
  // Second-to-second steadiness from reported (Doppler) speeds: a cable moves
  // at one speed, a skier speeds up and slows down through every turn.
  // The same within short windows: the operator may slow the line now and
  // then, but within a few seconds a cable still runs at one speed.
  const dop: number[] = [];
  const winSpreads: number[] = [];
  const win: number[] = [];
  let winId = NaN;
  const closeWin = () => {
    if (win.length >= P.DOP_WIN_MIN_FIXES) {
      const wm = median(win);
      if (wm > 0) winSpreads.push((quantile(win, 0.9) - quantile(win, 0.1)) / (2 * wm));
    }
    win.length = 0;
  };
  let fixCount = 0;
  if (ctx.fixes) {
    for (let k = kb; k <= ku; k++) {
      if (g.f0[k] < 0 || Number.isNaN(S(k)) || !(along(k, 1) >= P.LIFT_LIKE_LO * vRef)) continue;
      for (let i = g.f0[k]; i < g.f1[k]; i++) {
        fixCount++;
        const s = ctx.fixes[i].spd;
        if (!Number.isFinite(s)) continue;
        dop.push(s);
        const id = Math.floor((ctx.fixes[i].t - g.tc[kb]) / (P.DOP_WIN_S * 1000));
        if (id !== winId) {
          closeWin();
          winId = id;
        }
        win.push(s);
      }
    }
    closeWin();
  }
  const dopOk = dop.length >= 10 && dop.length >= 0.5 * fixCount;
  const dopCv = dopOk ? (quantile(dop, 0.9) - quantile(dop, 0.1)) / (2 * median(dop)) : NaN;
  const dopWin = dopOk && winSpreads.length >= P.DOP_WIN_MIN_COUNT ? median(winSpreads) : NaN;
  const q = zQuality(g, kb, ku);
  const z0 = zNear(g, kb, 6);
  const z1 = zNear(g, ku, 6);
  const m: RideMetrics = {
    durS: (g.tc[ku] - g.tc[kb]) / 1000,
    movingS: moving * step,
    vMed,
    cv,
    dopCv,
    dopWin,
    cv10,
    latP90: latP90(lat),
    climb: z1 - z0,
    q,
    progress: S(ku) - S(kb),
    chord: Math.hypot(g.x[ku] - g.x[kb], g.y[ku] - g.y[kb]),
    medAcc: accs.length ? median(accs) : 10,
    open: kb <= 1 || ku >= g.n - 2,
  };
  return { kb, ku, m, vRef };
}

/** 90th percentile of lateral distances; with few fixes, one outlier fix is let go first. */
function latP90(lat: number[]): number {
  if (!lat.length) return Infinity;
  if (lat.length >= 30 || lat.length < 4) return quantile(lat, 0.9);
  const s = [...lat].sort((a, b) => a - b);
  s.pop();
  return quantile(s, 0.9);
}

/** Decides whether a measured candidate is a ride, and in which direction. */
function judge(ctx: Ctx, c: Cand, m: RideMetrics, reasons: string[]): 1 | -1 | 0 {
  const hasAlt = m.q > 0 && Number.isFinite(m.climb);
  const noise = m.q === 2 ? 3 : 20;
  let dir: 1 | -1 | 0 = 0;
  if (hasAlt && Math.abs(m.climb) >= noise) dir = m.climb > 0 ? 1 : -1;
  else if (c.line) dir = c.dirHint || (c.sigma > 0 ? 1 : -1);
  else if (hasAlt) dir = c.dirHint;
  if (!dir) {
    reasons.push('direction unknown');
    return 0;
  }
  const lifts = ctx.F?.lifts.length ?? 0;
  const latAllow = (base: number) => base + 0.5 * Math.min(m.medAcc, P.LIFT_LAT_ACC_CAP);
  // Steadiness is measured over 30 s; at carpet speed GPS noise alone spreads it.
  const cvNoise = Math.min(P.CV_NOISE_MAX, (P.CV_NOISE_K * Math.min(m.medAcc, P.LIFT_LAT_ACC_CAP)) / (30 * Math.max(0.2, m.vMed)));
  const fail = (cond: boolean, why: string) => {
    if (cond) reasons.push(why);
  };
  // Riding a chair down is rare, and a skier straight down under it at the
  // chair's own pace looks the same on positions alone: the ride has to show
  // a cable's steadiness in the phone's reported speeds, or failing those
  // over 10 s windows (only very clean positions manage that).
  const chairDown = (line: LiftLine) => {
    if (line.kind !== 'chair_lift') return;
    if (Number.isFinite(m.dopCv)) fail(m.dopCv > P.DOWN_MATCHED.dopCv, `reported speed unsteady ${m.dopCv.toFixed(2)}`);
    else fail(!(m.cv10 <= P.DOWN_CHAIR_CV10), `no reported speed and 10 s cv ${m.cv10.toFixed(2)}`);
  };
  // Whatever the kind of lift, the ride must get further along than GPS wander could.
  fail(Math.abs(m.progress) < P.LIFT_PROG_ACC_K * m.medAcc && !m.open, `progress ${m.progress.toFixed(0)} m is within GPS error (${m.medAcc.toFixed(0)} m)`);
  if (c.line && !(hasAlt && Math.abs(m.climb) >= noise)) {
    // Altitude cannot say up or down: only the drawing does, and a few OSM
    // lifts are drawn backwards. With no climb as evidence, the ride has to
    // look like a cable either way: steady and on the line.
    const R = P.GUESSED_DIR;
    const [vlo, vhi] = speedRange(c.line.kind);
    fail(m.vMed < vlo || m.vMed > vhi, `speed ${m.vMed.toFixed(2)} outside ${vlo.toFixed(2)}-${vhi.toFixed(2)} for ${c.line.kind}`);
    fail(m.cv > R.cv + cvNoise, `unsteady cv ${m.cv.toFixed(2)} with no climb to go by`);
    fail(m.latP90 > latAllow(R.latP90), `off line p90 ${m.latP90.toFixed(0)} m with no climb to go by`);
    fail(m.movingS < R.minMoving && !m.open, `moving only ${m.movingS} s`);
    const minProg = Math.min(R.minProgress, R.minProgressShare * c.line.line.length);
    fail(m.progress < minProg && !m.open, `progress ${m.progress.toFixed(0)} m`);
  } else if (dir > 0 && c.line) {
    const R = P.UP_MATCHED;
    const [vlo, vhi] = speedRange(c.line.kind);
    fail(m.vMed < vlo || m.vMed > vhi, `speed ${m.vMed.toFixed(2)} outside ${vlo.toFixed(2)}-${vhi.toFixed(2)} for ${c.line.kind}`);
    fail(m.cv > R.cv + cvNoise, `unsteady cv ${m.cv.toFixed(2)}`);
    fail(m.latP90 > latAllow(R.latP90), `off line p90 ${m.latP90.toFixed(0)} m`);
    fail(m.movingS < R.minMoving && !m.open, `moving only ${m.movingS} s`);
    const minProg = Math.min(R.minProgress, R.minProgressShare * c.line.line.length);
    fail(m.progress < minProg && !m.open, `progress ${m.progress.toFixed(0)} m`);
    if (hasAlt) fail(m.climb < (m.q === 2 ? 1 : -15), `climb ${m.climb.toFixed(0)} m`);
  } else if (dir > 0) {
    const R = P.UP_UNMATCHED;
    if (!hasAlt) {
      reasons.push('no altitude and no lift line');
      return 0;
    }
    // GPS altitude wanders more the worse the fix: a climb must beat that (a barometer does not care).
    const minClimb = Math.max(byQ(lifts ? R.minClimbWithLifts : R.minClimb, m.q), m.q === 2 ? 0 : P.CLIMB_ACC_K * m.medAcc);
    fail(m.climb < (m.open ? minClimb / 2 : minClimb), `climb ${m.climb.toFixed(0)} m < ${minClimb} (${QNAME[m.q]})`);
    fail(m.vMed < R.vMin || m.vMed > R.vMax, `speed ${m.vMed.toFixed(2)}`);
    fail(m.cv > (lifts ? R.cvWithLifts : R.cv) + cvNoise, `unsteady cv ${m.cv.toFixed(2)}`);
    fail(m.latP90 > latAllow(Math.max(R.latP90, R.latShare * m.chord)), `not straight p90 ${m.latP90.toFixed(0)} m`);
    fail(m.movingS < R.minMoving && !m.open, `moving only ${m.movingS} s`);
    const rate = m.movingS > 0 ? m.climb / m.movingS : 0;
    fail(rate < R.rateMin || rate > R.rateMax, `climb rate ${rate.toFixed(2)}`);
    const grade = m.progress > 0 ? m.climb / m.progress : Infinity;
    fail(grade < R.gradeMin || grade > R.gradeMax, `grade ${grade.toFixed(2)}`);
  } else if (c.line) {
    const R = P.DOWN_MATCHED;
    fail(!(P.DOWNLOADABLE as readonly string[]).includes(c.line.kind), `cannot ride a ${c.line.kind} down`);
    const [vlo, vhi] = speedRange(c.line.kind);
    fail(m.vMed < vlo || m.vMed > vhi, `speed ${m.vMed.toFixed(2)}`);
    if (c.line.kind === 'chair_lift') {
      fail(m.cv > R.cv, `unsteady cv ${m.cv.toFixed(2)}`);
      chairDown(c.line);
    } else if (m.dopWin <= R.dopWin) {
      // Flat second to second in reported speed: a cabin, even if the line changed speed along the way.
      fail(m.cv > R.cvWin, `unsteady cv ${m.cv.toFixed(2)}`);
    } else {
      fail(m.cv > R.cv, `unsteady cv ${m.cv.toFixed(2)}`);
      fail(m.dopCv > R.dopCv, `reported speed unsteady ${m.dopCv.toFixed(2)}${Number.isFinite(m.dopWin) ? `, ${m.dopWin.toFixed(2)} within ${P.DOP_WIN_S} s` : ''}`);
    }
    fail(m.latP90 > latAllow(R.latP90), `off line p90 ${m.latP90.toFixed(0)} m`);
    fail(m.movingS < R.minMoving && !m.open, `moving only ${m.movingS} s`);
    const minProg = Math.max(R.minProgress, R.minProgressShare * c.line.line.length);
    fail(m.progress < minProg && !m.open, `progress ${m.progress.toFixed(0)} m`);
    if (hasAlt) fail(m.climb > -R.minDrop, `drop ${(-m.climb).toFixed(0)} m`);
  } else {
    const R = P.DOWN_UNMATCHED;
    fail(lifts > 0, 'package has lifts and none fits');
    fail(!hasAlt, 'no altitude');
    fail(m.climb > -R.minDrop, `drop ${(-m.climb).toFixed(0)} m`);
    fail(m.vMed < R.vMin || m.vMed > R.vMax, `speed ${m.vMed.toFixed(2)}`);
    fail(m.cv > R.cv, `unsteady cv ${m.cv.toFixed(2)}`);
    fail(!(m.dopCv <= R.dopCv), `reported speed unsteady or missing ${m.dopCv.toFixed(2)}`);
    fail(m.latP90 > latAllow(R.latP90), `not straight p90 ${m.latP90.toFixed(0)} m`);
    fail(m.movingS < R.minMoving, `moving only ${m.movingS} s`);
  }
  return reasons.length ? 0 : dir;
}

/**
 * A lift runs at one line speed, up or down. On each line, rides down and
 * rides whose direction is only a guess must match that speed: a skier
 * straight down under a chair at a different pace is skiing. The line speed
 * comes from rides up that the altitude confirmed, else from the steadiest
 * ride seen on the line today.
 */
function checkLineSpeeds(ctx: Ctx, rides: Ride[]): Ride[] {
  const known = (r: Ride) => r.m.q > 0 && Math.abs(r.m.climb) >= (r.m.q === 2 ? 3 : 20);
  const speed = new Map<number, number>();
  const byLine = new Map<number, Ride[]>();
  for (const r of rides) if (r.line) (byLine.get(r.line.idx) ?? byLine.set(r.line.idx, []).get(r.line.idx)!).push(r);
  for (const [idx, rs] of byLine) {
    const up = rs.filter((r) => r.dir > 0 && known(r)).map((r) => r.m.vMed);
    if (up.length) speed.set(idx, median(up));
    else {
      const steadiest = rs.reduce((a, b) => (b.m.cv < a.m.cv ? b : a));
      speed.set(idx, steadiest.m.vMed);
    }
  }
  return rides.filter((r) => {
    if (!r.line) return true;
    const guessed = !known(r);
    if (r.dir > 0 && !guessed) return true;
    const v = speed.get(r.line.idx)!;
    const ok = Math.abs(r.m.vMed - v) <= P.DOWN_SPEED_MATCH * v + 0.3;
    if (!ok && ctx.explain) {
      const c = ctx.explain.candidates.find((x) => x.ok && x.t0 === ctx.g.tc[r.kb] && x.t1 === ctx.g.tc[r.ku]);
      if (c) {
        c.ok = false;
        c.reasons.push(`speed ${r.m.vMed.toFixed(2)} but the lift runs at ${v.toFixed(2)}`);
      }
    }
    return ok;
  });
}

function evaluate(ctx: Ctx, c: Cand): Ride | null {
  const reasons: string[] = [];
  let r = refine(ctx, c);
  // An unmatched candidate: refit the line over the whole ride once.
  if (!('fail' in r) && !c.line) {
    const ref = fitRef(ctx.g, r.kb, r.ku);
    if (ref) {
      const r2 = refine(ctx, { ...c, ref, a: Math.max(c.a, r.kb), b: Math.min(c.b, r.ku) });
      if (!('fail' in r2)) {
        c = { ...c, ref };
        r = r2;
      }
    }
  }
  let ride: Ride | null = null;
  if ('fail' in r) reasons.push(r.fail);
  else {
    const dir = judge(ctx, c, r.m, reasons);
    if (dir) ride = { kb: r.kb, ku: r.ku, dir, line: c.line, sigma: c.sigma, ref: c.ref, m: r.m, origin: c.origin };
  }
  if (ctx.explain) {
    const g = ctx.g;
    const m = 'fail' in r ? undefined : r.m;
    ctx.explain.candidates.push({
      origin: c.origin,
      a: c.a,
      b: c.b,
      t0: g.tc['fail' in r ? c.a : r.kb],
      t1: g.tc['fail' in r ? c.b : r.ku],
      line: c.line ? c.line.name ?? c.line.osmId : null,
      ok: !!ride,
      reasons,
      m,
    });
  }
  return ride;
}

/** Candidates from altitude legs: the middle 20-80% of each climb (or steady drop). */
function altitudeCandidates(ctx: Ctx, out: Cand[]): void {
  const g = ctx.g;
  const noLifts = !ctx.F || !ctx.F.lifts.length;
  for (const leg of zigzag(g, 0, g.n - 1)) {
    const q = zQuality(g, leg.a, leg.b);
    const up = leg.dz > 0;
    if (up && leg.dz < byQ(P.CAND_MIN_CLIMB, q)) continue;
    if (!up && (!noLifts || -leg.dz < P.DOWN_UNMATCHED.minDrop)) continue;
    const z0 = g.z[leg.a];
    const lo = z0 + 0.2 * leg.dz;
    const hi = z0 + 0.8 * leg.dz;
    let c1 = -1;
    let c2 = -1;
    for (let k = leg.a; k <= leg.b; k++) {
      const z = g.z[k];
      if (Number.isNaN(z)) continue;
      if (c1 < 0 && (up ? z >= lo : z <= lo)) c1 = k;
      if (up ? z <= hi : z >= hi) c2 = k;
    }
    if (c1 < 0 || c2 <= c1) continue;
    const match = matchLine(g, ctx.F, c1, c2);
    if (match) {
      out.push({ a: c1, b: c2, ref: refOfLine(match.line), sigma: match.sigma, line: match.line, origin: up ? 'alt' : 'alt-down', dirHint: up ? 1 : -1 });
      continue;
    }
    const ref = fitRef(g, c1, c2);
    if (ref) out.push({ a: c1, b: c2, ref, sigma: 1, line: null, origin: up ? 'alt' : 'alt-down', dirHint: up ? 1 : -1 });
  }
}

function refOfLine(line: LiftLine): Ref {
  return { line: line.line, cx: 0, cy: 0, ux: 1, uy: 0 };
}

/**
 * Candidates from following each lift line: stretches where the rider moves
 * steadily along it, forward (up) or backward (riding down).
 */
function lineCandidates(ctx: Ctx, out: Cand[]): void {
  const g = ctx.g;
  if (!ctx.F) return;
  const pj = newProj();
  for (const L of ctx.F.lifts) {
    const l = L.line;
    const pad = 80;
    const [vlo] = speedRange(L.kind);
    const vMove = Math.max(0.15, 0.6 * vlo);
    const near: number[] = [];
    const sArr = new Map<number, number>();
    for (let k = 0; k < g.n; k++) {
      if (g.kind[k] === HOLE) continue;
      const x = g.x[k];
      const y = g.y[k];
      if (x < l.minX - pad || x > l.maxX + pad || y < l.minY - pad || y > l.maxY + pad) continue;
      l.project(x, y, pj);
      if (pj.d > P.LIFT_LAT_TOL + Math.min(g.acc[k], P.LIFT_LAT_ACC_CAP) + 10) continue;
      near.push(k);
      sArr.set(k, pj.s);
    }
    if (near.length < 3) continue;
    // Visits: near cells with small interruptions (or a silence) between them.
    const visits: number[][] = [];
    let cur: number[] = [near[0]];
    for (let i = 1; i < near.length; i++) {
      const prev = near[i - 1];
      const k = near[i];
      let holeOnly = true;
      for (let j = prev + 1; j < k; j++) if (g.kind[j] !== HOLE) holeOnly = false;
      if (k - prev <= 3 || holeOnly) cur.push(k);
      else {
        visits.push(cur);
        cur = [k];
      }
    }
    visits.push(cur);
    const minUp = Math.min(0.45 * l.length, 300);
    const minDown = Math.max(P.DOWN_MATCHED.minProgress, P.DOWN_MATCHED.minProgressShare * l.length);
    for (const v of visits) {
      if (v.length < 3) continue;
      // Direction per cell from the along-line velocity over ~10 s.
      const dirOf = (i: number): number => {
        const a = v[Math.max(0, i - 1)];
        const b = v[Math.min(v.length - 1, i + 1)];
        if (b === a) return 0;
        const vel = (sArr.get(b)! - sArr.get(a)!) / ((g.tc[b] - g.tc[a]) / 1000);
        return vel >= vMove ? 1 : vel <= -vMove ? -1 : 0;
      };
      for (const want of [1, -1] as const) {
        let start = -1;
        let lastMove = -1;
        const flush = () => {
          if (start >= 0 && lastMove > start) {
            const a = v[start];
            const b = v[lastMove];
            const prog = (sArr.get(b)! - sArr.get(a)!) * want;
            // Up or down: from altitude when it is clear, else from the drawing
            // (OSM lifts are drawn bottom to top; a few are drawn backwards).
            const dz = zNear(g, b, 6) - zNear(g, a, 6);
            const clear = zQuality(g, a, b) === 2 ? 3 : 20;
            const dir: 1 | -1 = Number.isFinite(dz) && Math.abs(dz) >= clear ? (dz > 0 ? 1 : -1) : want;
            if (prog >= (dir > 0 ? minUp : minDown)) {
              out.push({ a, b, ref: refOfLine(L), sigma: want, line: L, origin: dir > 0 ? 'line' : 'line-down', dirHint: dir });
            }
          }
          start = -1;
          lastMove = -1;
        };
        for (let i = 0; i < v.length; i++) {
          const d = dirOf(i);
          if (d === want) {
            if (start < 0) start = i;
            lastMove = i;
          } else if (d === -want) flush();
          else if (start >= 0 && (g.tc[v[i]] - g.tc[v[lastMove]]) / 1000 > P.STALL_MAX_S) flush();
        }
        flush();
      }
    }
  }
}

function sameLift(a: Ride, b: Ride): boolean {
  if (a.dir !== b.dir) return false;
  if (a.line && b.line) {
    if (a.line.idx === b.line.idx) return true;
    if (a.line.name && a.line.name === b.line.name) return true;
    // Two OSM ways meeting at a mid-station of one gondola.
    const gond = ['gondola', 'cable_car', 'mixed_lift'];
    if (gond.includes(a.line.kind) && a.line.kind === b.line.kind) {
      const la = a.line.line;
      const lb = b.line.line;
      const ex = la.xs[la.xs.length - 1];
      const ey = la.ys[la.ys.length - 1];
      const dEnds = Math.min(Math.hypot(ex - lb.xs[0], ey - lb.ys[0]), Math.hypot(la.xs[0] - lb.xs[lb.xs.length - 1], la.ys[0] - lb.ys[lb.ys.length - 1]));
      return dEnds <= 60;
    }
    return false;
  }
  if (a.line || b.line) return false;
  const turn = Math.acos(Math.max(-1, Math.min(1, a.ref.ux * b.ref.ux + a.ref.uy * b.ref.uy))) * (180 / Math.PI);
  return turn <= P.JOIN_MAX_TURN_DEG;
}

/** Re-measures a joined ride. */
function remeasure(ctx: Ctx, r: Ride): Ride {
  const c: Cand = { a: r.kb, b: r.ku, ref: r.ref, sigma: r.sigma, line: r.line, origin: r.origin, dirHint: r.dir };
  const m = refine(ctx, c);
  if ('fail' in m) return r;
  return { ...r, kb: Math.min(r.kb, m.kb), ku: Math.max(r.ku, m.ku), m: m.m };
}

/** Joins overlapping rides and pieces either side of a stall; drops the weaker of conflicting ones. */
function resolve(ctx: Ctx, rides: Ride[]): Ride[] {
  const g = ctx.g;
  const strength = (r: Ride) => r.m.movingS * (r.line ? 1.5 : 1) * (r.dir > 0 ? 1.2 : 1);
  rides.sort((a, b) => a.kb - b.kb || b.ku - a.ku);
  let out: Ride[] = [];
  for (const r of rides) {
    const prev = out.length ? out[out.length - 1] : null;
    if (prev && r.kb <= prev.ku) {
      if (sameLift(prev, r) || (r.dir === prev.dir && (!r.line || !prev.line))) {
        const keep = prev.line ? prev : r.line ? r : strength(prev) >= strength(r) ? prev : r;
        const union = { ...keep, kb: Math.min(prev.kb, r.kb), ku: Math.max(prev.ku, r.ku) };
        out[out.length - 1] = union.kb === keep.kb && union.ku === keep.ku ? union : remeasure(ctx, union);
      } else {
        const overlap = Math.min(prev.ku, r.ku) - r.kb + 1;
        const weaker = strength(prev) >= strength(r) ? r : prev;
        if (overlap > 0.3 * (weaker.ku - weaker.kb + 1)) {
          if (weaker === prev) out[out.length - 1] = r;
        } else if (weaker === r) out.push({ ...r, kb: prev.ku + 1 });
        else {
          out[out.length - 1] = { ...prev, ku: r.kb - 1 };
          out.push(r);
        }
      }
      continue;
    }
    out.push(r);
  }

  // Join pieces of one ride split by a stall, a dip or a mid-station.
  let changed = true;
  while (changed) {
    changed = false;
    const next: Ride[] = [];
    for (const r of out) {
      const prev = next.length ? next[next.length - 1] : null;
      if (prev && sameLift(prev, r) && canJoin(g, prev, r)) {
        const keep = prev.m.movingS >= r.m.movingS ? prev : r;
        next[next.length - 1] = remeasure(ctx, { ...keep, kb: prev.kb, ku: r.ku });
        changed = true;
      } else next.push(r);
    }
    out = next;
  }
  return out;
}

function canJoin(g: Grid, a: Ride, b: Ride): boolean {
  const gapS = (g.tc[b.kb] - g.tc[a.ku]) / 1000;
  if (gapS > P.JOIN_MAX_S) return false;
  const ax = g.x[a.ku];
  const ay = g.y[a.ku];
  const bx = g.x[b.kb];
  const by = g.y[b.kb];
  // A stalled ride resumes where it stopped; a new lap starts back at the bottom.
  const pj = newProj();
  const sa = refProject(a.ref, ax, ay, pj).s;
  const da = pj.d;
  const sb = refProject(a.ref, bx, by, pj).s;
  const db = pj.d;
  const len = a.ref.line ? a.ref.line.length : Math.hypot(g.x[a.ku] - g.x[a.kb], g.y[a.ku] - g.y[a.kb]);
  const prog = a.sigma * (sb - sa);
  if (prog < -Math.min(P.JOIN_MAX_BACK, P.JOIN_MAX_BACK_SHARE * len)) return false;
  // Same line, and the rider kept going along it at riding pace: the ride ran
  // on through a stretch of bad fixes (one wild live ping smears over 90 s).
  if (a.line && b.line && a.line.idx === b.line.idx) {
    const ride = Math.max(a.m.vMed, b.m.vMed) * gapS;
    const tol = P.LIFT_LAT_TOL + P.LIFT_LAT_ACC_CAP;
    if (da <= tol && db <= tol && prog >= 0.5 * ride - 60 && prog <= 1.3 * ride + 60) return true;
  }
  // Otherwise a stop: the rider stayed put (a stall, a mid-station crawl).
  if (Math.hypot(bx - ax, by - ay) > 150) return false;
  const q = zQuality(g, a.ku, b.kb);
  const z0 = zNear(g, a.ku, 6);
  let zMin = z0;
  // Stayed by the line: judged on the fixes in between, letting one wild one go.
  const off: number[] = [];
  for (let k = a.ku; k <= b.kb; k++) {
    if (g.kind[k] === HOLE) continue;
    if (g.kind[k] !== INTERP) off.push(Math.sqrt(segDist2Local(g.x[k], g.y[k], ax, ay, bx, by)));
    if (!Number.isNaN(g.z[k]) && g.z[k] < zMin) zMin = g.z[k];
  }
  if (off.length && quantile(off, P.JOIN_WANDER_Q) > P.JOIN_MAX_WANDER) return false;
  if (a.dir > 0 && Number.isFinite(z0) && z0 - zMin > byQ(P.JOIN_MAX_DROP, q)) return false;
  return true;
}

function segDist2Local(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let u = l2 > 0 ? ((x - ax) * dx + (y - ay) * dy) / l2 : 0;
  u = Math.max(0, Math.min(1, u));
  return (ax + u * dx - x) ** 2 + (ay + u * dy - y) ** 2;
}

/**
 * Lifts side by side (two chairs out of one base, a chair beside a
 * gondola that goes on further) fit a ride about equally well along the
 * way. The ride is the lift whose station at the ride's end is nearest
 * where the rider got off; between lifts as near, the one the ride kept
 * closer to. A ride the data cut off before its end keeps its line.
 */
function pickParallel(ctx: Ctx, rides: Ride[]): Ride[] {
  if (!ctx.F || ctx.F.lifts.length < 2) return rides;
  return rides.map((r) => {
    if (!r.line || r.origin === 'silence' || r.m.open) return r;
    const fits = lineFits(ctx, r);
    if (fits.length < 2) return r;
    const g = ctx.g;
    const margin = Math.max(P.PARALLEL_END_MARGIN, 2 * Math.min(g.acc[r.ku], P.LIFT_LAT_ACC_CAP));
    const nearest = Math.min(...fits.map((f) => f.end));
    let best = fits[0];
    for (const f of fits) if (f.end <= nearest + margin && (best.end > nearest + margin || f.lat < best.lat)) best = f;
    if (best.line.idx === r.line.idx) return r;
    return remeasure(ctx, { ...r, line: best.line, sigma: best.sigma, ref: { line: best.line.line, cx: 0, cy: 0, ux: 0, uy: 0 } });
  });
}

/** Lines that fit a ride as matchLine would take them, with how far their end station is from where it ended. */
function lineFits(ctx: Ctx, r: Ride): Array<{ line: LiftLine; sigma: 1 | -1; lat: number; end: number }> {
  const g = ctx.g;
  const a = r.kb;
  const b = r.ku;
  const chord = Math.hypot(g.x[b] - g.x[a], g.y[b] - g.y[a]);
  if (chord < 20) return [];
  const hx = (g.x[b] - g.x[a]) / chord;
  const hy = (g.y[b] - g.y[a]) / chord;
  const accs: number[] = [];
  for (let k = a; k <= b; k++) if (g.kind[k] !== HOLE) accs.push(g.acc[k]);
  const medAcc = Math.min(median(accs), P.LIFT_LAT_ACC_CAP);
  const pj = newProj();
  const ds: number[] = [];
  const out: Array<{ line: LiftLine; sigma: 1 | -1; lat: number; end: number }> = [];
  for (const L of ctx.F!.lifts) {
    const l = L.line;
    ds.length = 0;
    let near = 0;
    let cosSum = 0;
    let s0 = NaN;
    let s1 = NaN;
    for (let k = a; k <= b; k++) {
      if (g.kind[k] === HOLE) continue;
      l.project(g.x[k], g.y[k], pj);
      ds.push(pj.d);
      if (pj.d <= P.MATCH_LIFT_NEAR + medAcc) near++;
      cosSum += Math.abs(hx * pj.tx + hy * pj.ty);
      if (Number.isNaN(s0)) s0 = pj.s;
      s1 = pj.s;
    }
    if (!ds.length) continue;
    const lat = median(ds);
    if (lat > P.MATCH_LIFT_MEAN + medAcc / 2 || near / ds.length < P.MATCH_LIFT_NEAR_SHARE || cosSum / ds.length < P.MATCH_LIFT_COS) continue;
    const sigma: 1 | -1 = s1 >= s0 ? 1 : -1;
    const n = l.xs.length - 1;
    const ex = sigma > 0 ? l.xs[n] : l.xs[0];
    const ey = sigma > 0 ? l.ys[n] : l.ys[0];
    out.push({ line: L, sigma, lat, end: Math.hypot(g.x[b] - ex, g.y[b] - ey) });
  }
  return out;
}

export function detectLifts(g: Grid, F: Features | null, fixes: Fix[] | null, explain: Explain | null): Ride[] {
  const ctx: Ctx = { g, F, explain, fixes };
  const cands: Cand[] = [];
  altitudeCandidates(ctx, cands);
  lineCandidates(ctx, cands);
  const rides: Ride[] = [];
  for (const c of cands) {
    const r = evaluate(ctx, c);
    if (r) rides.push(r);
  }
  return silentRides(ctx, pickParallel(ctx, resolve(ctx, checkLineSpeeds(ctx, rides))));
}

/**
 * Lift rides no fix saw: the phone slept from the lift line to the top, or
 * tracking was paused. A silence the rider came out of well above where it
 * began, climbing faster than anyone walks up, was a ride. It is named
 * after the lift whose bottom station is where the silence began and whose
 * top is nearest where it ended, when the lift's speed fits the time.
 */
function silentRides(ctx: Ctx, rides: Ride[]): Ride[] {
  const g = ctx.g;
  const found: Ride[] = [];
  for (let k = 0; k < g.n; k++) {
    if (g.kind[k] !== HOLE) continue;
    let e = k;
    while (e + 1 < g.n && g.kind[e + 1] === HOLE) e++;
    const kp = k - 1;
    const kn = e + 1;
    k = e;
    if (kp < 0 || kn >= g.n || rides.some((r) => r.kb <= kn && r.ku >= kp)) continue;
    const q = zQuality(g, kp, kn);
    const climb = zNear(g, kn, 6) - zNear(g, kp, 6);
    const dtS = (g.tc[kn] - g.tc[kp]) / 1000;
    if (!(climb >= byQ(P.HOLE_LIFT_MIN_CLIMB, q)) || climb / dtS < P.HOLE_LIFT_MIN_VZ) continue;
    // A lift carries the rider across at least as far as up: a phone left
    // indoors can come back with its GPS altitude 100 m off, having gone nowhere.
    const chord = Math.hypot(g.x[kn] - g.x[kp], g.y[kn] - g.y[kp]);
    if (chord < Math.max(P.HOLE_MOVE_MIN_DISP, climb)) continue;
    const best = silentLine(ctx, kp, kn, dtS);
    const ref = best ? { line: best.line.line, cx: 0, cy: 0, ux: 0, uy: 0 } : { line: null, cx: (g.x[kp] + g.x[kn]) / 2, cy: (g.y[kp] + g.y[kn]) / 2, ux: (g.x[kn] - g.x[kp]) / Math.max(chord, 1e-9), uy: (g.y[kn] - g.y[kp]) / Math.max(chord, 1e-9) };
    const m: RideMetrics = {
      durS: dtS,
      movingS: dtS,
      vMed: (best ? best.line.line.length : chord) / dtS,
      cv: 0,
      dopCv: NaN,
      dopWin: NaN,
      cv10: NaN,
      latP90: 0,
      climb,
      q,
      progress: chord,
      chord,
      medAcc: (g.acc[kp] + g.acc[kn]) / 2,
      open: false,
    };
    // The ride is the silence itself; the fixes either side stay with the line and the run.
    found.push({ kb: kp + 1, ku: kn - 1, dir: 1, line: best?.line ?? null, sigma: best?.sigma ?? 1, ref, m, origin: 'silence' });
    if (ctx.explain) {
      ctx.explain.candidates.push({ origin: 'silence', a: kp, b: kn, t0: g.tc[kp], t1: g.tc[kn], line: best ? best.line.name ?? best.line.osmId : null, ok: true, reasons: [], m });
    }
  }
  return found.length ? [...rides, ...found].sort((a, b) => a.kb - b.kb) : rides;
}

function silentLine(ctx: Ctx, kp: number, kn: number, dtS: number): { line: LiftLine; sigma: 1 | -1 } | null {
  const g = ctx.g;
  if (!ctx.F) return null;
  const pj = newProj();
  let best: { line: LiftLine; sigma: 1 | -1; score: number } | null = null;
  for (const L of ctx.F.lifts) {
    const l = L.line;
    const n = l.xs.length - 1;
    l.project(g.x[kp], g.y[kp], pj);
    const s0 = pj.s;
    l.project(g.x[kn], g.y[kn], pj);
    const s1 = pj.s;
    const side = pj.d;
    // The bottom is the end the rider went in at.
    const sigma: 1 | -1 = s1 >= s0 ? 1 : -1;
    const [bx, by] = sigma > 0 ? [l.xs[0], l.ys[0]] : [l.xs[n], l.ys[n]];
    const [tx, ty] = sigma > 0 ? [l.xs[n], l.ys[n]] : [l.xs[0], l.ys[0]];
    const atBottom = Math.hypot(g.x[kp] - bx, g.y[kp] - by);
    const up = sigma > 0 ? s1 : l.length - s1;
    if (atBottom > P.HOLE_LIFT_END_R + Math.min(g.acc[kp], P.LIFT_LAT_ACC_CAP)) continue;
    if (up < P.HOLE_LIFT_TOP_SHARE * l.length || side > P.HOLE_LIFT_SIDE) continue;
    const [vLo, vHi] = speedRange(L.kind);
    if (dtS < l.length / vHi || dtS > l.length / vLo + P.HOLE_LIFT_SLACK_S) continue;
    const score = atBottom + Math.hypot(g.x[kn] - tx, g.y[kn] - ty);
    if (!best || score < best.score) best = { line: L, sigma, score };
  }
  return best ? { line: best.line, sigma: best.sigma } : null;
}
