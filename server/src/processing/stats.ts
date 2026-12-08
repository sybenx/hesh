// Distance and top speed from the merged fixes; vertical from the smoothed
// altitude on the grid.
import type { Fix } from './clean.js';
import { clamp } from './geo.js';
import { P } from './params.js';

/** First index with t >= t0 in a time-sorted fix array. */
export function lowerBound(fixes: Fix[], t0: number): number {
  let lo = 0;
  let hi = fixes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (fixes[mid].t < t0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Path length over fixes [i0, i1], in 3D, on lightly smoothed positions.
 * A step counts only once the rider has moved further than the fix accuracy
 * from the last counted point, so standing still adds nothing. Fixes worse
 * than DIST_ACC_MAX are left out when there are better ones (a phone whose
 * positions wander 50 m would add the wander), and no step is longer than
 * DIST_SPEED_K times the speed the phone reported over it.
 */
export function pathDistance(fixes: Fix[], alts: Float64Array, i0: number, i1: number): number {
  if (i1 <= i0) return 0;
  let idx: number[] = [];
  for (let i = i0; i <= i1; i++) if (fixes[i].accEff <= P.DIST_ACC_MAX) idx.push(i);
  if (idx.length < 2) {
    idx = [];
    for (let i = i0; i <= i1; i++) idx.push(i);
  }
  const sx = (n: number): [number, number] => {
    const f = fixes[idx[n]];
    let x = f.x;
    let y = f.y;
    let c = 1;
    for (const m of [n - 1, n + 1]) {
      if (m < 0 || m >= idx.length) continue;
      const j = idx[m];
      if (Math.abs(fixes[j].t - f.t) > 2000) continue;
      x += fixes[j].x;
      y += fixes[j].y;
      c++;
    }
    return [x / c, y / c];
  };
  let total = 0;
  let [ax, ay] = sx(0);
  let az = alts[idx[0]];
  let at = fixes[idx[0]].t;
  // Fastest reported speed since the last counted point (NaN: none reported).
  let vMax = NaN;
  const last = idx.length - 1;
  for (let n = 1; n <= last; n++) {
    const i = idx[n];
    const f = fixes[i];
    for (let j = idx[n - 1] + 1; j <= i; j++) if (Number.isFinite(fixes[j].spd)) vMax = Number.isFinite(vMax) ? Math.max(vMax, fixes[j].spd) : fixes[j].spd;
    const [x, y] = sx(n);
    let d = Math.hypot(x - ax, y - ay);
    const thr = clamp(f.accEff, P.DIST_STEP_MIN, P.DIST_STEP_MAX);
    if (d < thr && n < last) continue;
    if (Number.isFinite(vMax) && f.t - at <= P.DIST_SPEED_MAX_GAP_S * 1000) d = Math.min(d, P.DIST_SPEED_K * Math.max(vMax, P.DIST_SPEED_FLOOR) * ((f.t - at) / 1000) + thr);
    const z = alts[i];
    const dz = Number.isFinite(z) && Number.isFinite(az) ? z - az : 0;
    total += Math.sqrt(d * d + dz * dz);
    ax = x;
    ay = y;
    at = f.t;
    vMax = NaN;
    if (Number.isFinite(z)) az = z;
  }
  return total;
}

/**
 * Top speed over fixes [i0, i1] that the data actually supports:
 * - a reported (Doppler) speed counts only when the positions around it
 *   agree, and a position-derived speed is used where there is none;
 * - samples implying impossible acceleration are dropped;
 * - a speed must be held by two neighbouring samples (one lone sample is a
 *   spike), and nothing counts above V_TOP_CAP or from poor fixes.
 * Sparse data (no neighbour within a few seconds) falls back to average
 * speeds between fixes, which can only underestimate.
 */
export function topSpeed(fixes: Fix[], i0: number, i1: number): number {
  const n = i1 - i0 + 1;
  if (n < 2) return 0;
  const v = new Float64Array(n).fill(NaN);
  // Position speeds over ~2-4 s around i: along the fixes (a skier's turns
  // count; a straight line between the ends cuts them short by up to a
  // third) and straight (a leftover small hop cannot inflate it).
  const posSpeed = (i: number): [number, number] => {
    let a = i;
    let b = i;
    while (a > i0 && fixes[i].t - fixes[a - 1].t <= 2500) a--;
    while (b < i1 && fixes[b + 1].t - fixes[i].t <= 2500) b++;
    if (b === a) return [NaN, NaN];
    const dt = (fixes[b].t - fixes[a].t) / 1000;
    if (dt < 1.5) return [NaN, NaN];
    let path = 0;
    for (let j = a + 1; j <= b; j++) path += Math.hypot(fixes[j].x - fixes[j - 1].x, fixes[j].y - fixes[j - 1].y);
    return [path / dt, Math.hypot(fixes[b].x - fixes[a].x, fixes[b].y - fixes[a].y) / dt];
  };
  for (let i = i0; i <= i1; i++) {
    const f = fixes[i];
    if (f.accEff > P.TOP_ACC_MAX) continue;
    const [vPath, vChord] = posSpeed(i);
    let s = NaN;
    if (Number.isFinite(f.spd)) {
      if (Number.isFinite(vPath)) {
        // Doppler glitches are far off; agreement with the path speed is enough.
        if (Math.abs(f.spd - vPath) <= Math.max(P.TOP_AGREE_ABS, P.TOP_AGREE_RATIO * vPath)) s = f.spd;
        else s = Math.min(f.spd, vChord);
      } else s = NaN; // a lone reported speed with nothing to check it against
    } else s = vChord;
    if (Number.isFinite(s) && s <= P.V_TOP_CAP) v[i - i0] = s;
  }
  // Acceleration limit against the nearest valid neighbours.
  const ok = new Uint8Array(n);
  for (let j = 0; j < n; j++) {
    if (!Number.isFinite(v[j])) continue;
    let good = 0;
    let checked = 0;
    for (const dj of [-1, 1]) {
      let k = j + dj;
      while (k >= 0 && k < n && !Number.isFinite(v[k])) k += dj;
      if (k < 0 || k >= n) continue;
      const dt = Math.abs(fixes[i0 + k].t - fixes[i0 + j].t) / 1000;
      if (dt > 10) continue;
      checked++;
      if (Math.abs(v[j] - v[k]) <= P.TOP_ACCEL_MAX * dt + P.TOP_ACCEL_SLACK) good++;
    }
    ok[j] = checked === 0 || good > 0 ? 1 : 0;
  }
  // Held by two samples: the smaller of a sample and its better neighbour.
  let best = 0;
  let dense = false;
  for (let j = 0; j < n; j++) {
    if (!ok[j]) continue;
    let nb = NaN;
    for (const dj of [-1, 1]) {
      const k = j + dj;
      if (k < 0 || k >= n || !ok[k]) continue;
      if (Math.abs(fixes[i0 + k].t - fixes[i0 + j].t) > 3000) continue;
      if (!Number.isFinite(nb) || v[k] > nb) nb = v[k];
    }
    if (!Number.isFinite(nb)) continue;
    dense = true;
    best = Math.max(best, Math.min(v[j], nb));
  }
  if (dense) return best;
  // Sparse: average speed between consecutive fixes is a lower bound...
  const avg = new Float64Array(n).fill(NaN);
  for (let i = i0 + 1; i <= i1; i++) {
    const dt = (fixes[i].t - fixes[i - 1].t) / 1000;
    if (dt < 1 || dt > 300) continue;
    if (fixes[i].accEff > P.TOP_ACC_MAX * 2 || fixes[i - 1].accEff > P.TOP_ACC_MAX * 2) continue;
    const s = Math.hypot(fixes[i].x - fixes[i - 1].x, fixes[i].y - fixes[i - 1].y) / dt;
    // Wide fix error over a short step inflates speed: discount it.
    const lower = Math.max(0, s - (fixes[i].accEff + fixes[i - 1].accEff) / dt);
    // A jump far faster than the phone's own speeds at both ends is a bad fix, not a speed.
    const v0 = fixes[i - 1].spd;
    const v1 = fixes[i].spd;
    if (Number.isFinite(v0) && Number.isFinite(v1) && lower > P.SPARSE_SPEED_K * Math.max(v0, v1) + P.SPARSE_SPEED_SLACK) continue;
    avg[i - i0] = lower;
    if (lower <= P.V_TOP_CAP) best = Math.max(best, lower);
  }
  // ...and reported speeds that fit the averages around them can raise it.
  // One unverifiable sample could be a glitch, so take the second highest.
  const reported: number[] = [];
  for (let i = i0; i <= i1; i++) {
    const f = fixes[i];
    if (!Number.isFinite(f.spd) || f.accEff > P.TOP_ACC_MAX || f.spd > P.V_TOP_CAP) continue;
    const around = Math.max(Number.isFinite(avg[i - i0]) ? avg[i - i0] : 0, i < i1 && Number.isFinite(avg[i - i0 + 1]) ? avg[i - i0 + 1] : 0);
    if (f.spd <= 2.5 * around + 5) reported.push(f.spd);
  }
  if (reported.length >= 3) {
    reported.sort((x, y) => y - x);
    best = Math.max(best, reported[1]);
  }
  return best;
}

/**
 * Stops partway down a run (contract 0.9.17), from the merged fixes [i0, i1]:
 * the rider is stopped from a fix slower than STOP_V_IN until the next one
 * at STOP_V_OUT or faster (the gap keeps a creeping rider stopped and one
 * slow fix in a turn from counting). Speed is the reported speed, else the
 * fixes' own movement over a few seconds. A stop counts from STOP_MIN_S, and
 * only once the rider has set off and when they set off again before the
 * run ends: waiting at the top or at the bottom is not partway down.
 */
export function runStops(fixes: Fix[], i0: number, i1: number, runStart: number, runEnd: number): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  if (i1 <= i0) return out;
  const speed = (i: number): number => {
    const f = fixes[i];
    if (Number.isFinite(f.spd)) return f.spd;
    let a = i;
    let b = i;
    while (a > i0 && f.t - fixes[a - 1].t <= P.STOP_POS_HALF_S * 1000) a--;
    while (b < i1 && fixes[b + 1].t - f.t <= P.STOP_POS_HALF_S * 1000) b++;
    if (b === a) return NaN;
    const d = Math.hypot(fixes[b].x - fixes[a].x, fixes[b].y - fixes[a].y);
    // Movement within the fixes' accuracy is no movement.
    const err = Math.max(fixes[a].accEff, fixes[b].accEff);
    return Math.max(0, d - err) / ((fixes[b].t - fixes[a].t) / 1000);
  };
  let moved = false;
  let from = -1;
  for (let i = i0; i <= i1; i++) {
    const v = speed(i);
    if (!Number.isFinite(v)) continue;
    if (from < 0) {
      if (v >= P.STOP_V_OUT) moved = true;
      else if (moved && v < P.STOP_V_IN) from = fixes[i].t;
    } else if (v >= P.STOP_V_OUT) {
      const to = fixes[i].t;
      if (to - from >= P.STOP_MIN_S * 1000 && from > runStart && to < runEnd) out.push({ start: from, end: to });
      from = -1;
    }
  }
  return out;
}
