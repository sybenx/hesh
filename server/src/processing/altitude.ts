// Altitude: barometric pressure is precise over minutes but drifts with the
// weather over hours; GPS altitude is unbiased over hours but noisy by tens
// of meters. Calibrated barometer = baro altitude + median(GPS - baro) over
// a long sliding window. Garmin altitude is already barometric.
import type { Fix } from './clean.js';
import { median } from './geo.js';
import { P } from './params.js';

/** Standard-atmosphere altitude for a pressure in hPa. */
export function baroAltitude(hPa: number): number {
  return 44330.77 * (1 - Math.pow(hPa / 1013.25, 0.190263));
}

interface Knot {
  t: number;
  off: number;
}

/** Calibration offsets (GPS minus baro) at regular times, from fixes that carry both. */
function calibrationKnots(fixes: Fix[]): Knot[] {
  const ts: number[] = [];
  const ds: number[] = [];
  for (const f of fixes) {
    if (Number.isNaN(f.p) || Number.isNaN(f.gpsAlt)) continue;
    if (f.accEff > 30) continue; // vertical error grows with horizontal error
    ts.push(f.t);
    ds.push(f.gpsAlt - baroAltitude(f.p));
  }
  if (!ts.length) return [];
  const half = (P.BARO_CAL_WIN / 2) * 1000;
  const step = P.BARO_CAL_STEP * 1000;
  const knots: Knot[] = [];
  let lo = 0;
  let hi = 0;
  for (let tau = ts[0]; tau <= ts[ts.length - 1] + step / 2; tau += step) {
    while (lo < ts.length && ts[lo] < tau - half) lo++;
    while (hi < ts.length && ts[hi] <= tau + half) hi++;
    if (hi - lo >= P.BARO_CAL_MIN) knots.push({ t: tau, off: median(ds.slice(lo, hi)) });
  }
  if (!knots.length && ds.length >= 3) knots.push({ t: ts[0], off: median(ds) });
  return knots;
}

function offsetAt(knots: Knot[], t: number): number {
  if (!knots.length) return 0;
  if (t <= knots[0].t) return knots[0].off;
  const last = knots[knots.length - 1];
  if (t >= last.t) return last.off;
  let lo = 0;
  let hi = knots.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (knots[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = knots[lo];
  const b = knots[hi];
  return a.off + ((t - a.t) / (b.t - a.t)) * (b.off - a.off);
}

/**
 * Sets `alt` and `altQ` on one source's fixes (time-sorted). A phone fix
 * with no pressure next to ones that have it, close by in time, takes the
 * barometer's altitude from them: its own GPS altitude can be tens of
 * meters off (on 2026-12-07 a phone's lone fixes without pressure sat 66 m
 * below the barometer, a fake 200 ft drop and climb each time).
 */
export function fuseSourceAltitude(fixes: Fix[]): void {
  if (!fixes.length) return;
  const garmin = fixes[0].src === 'garmin';
  const knots = fixes.some((f) => !Number.isNaN(f.p)) ? calibrationKnots(fixes) : [];
  for (const f of fixes) {
    if (!Number.isNaN(f.p)) {
      f.alt = baroAltitude(f.p) + offsetAt(knots, f.t);
      f.altQ = 2;
    } else if (!Number.isNaN(f.gpsAlt)) {
      f.alt = f.gpsAlt;
      f.altQ = garmin ? 2 : 1;
    }
  }
  if (garmin) return;
  const maxGap = P.ALT_BARO_FILL_S * 1000;
  let prev = -1;
  for (let i = 0; i < fixes.length; i++) {
    if (!Number.isNaN(fixes[i].p)) {
      prev = i;
      continue;
    }
    let next = i + 1;
    while (next < fixes.length && Number.isNaN(fixes[next].p)) next++;
    const f = fixes[i];
    const a = prev >= 0 ? fixes[prev] : null;
    const b = next < fixes.length ? fixes[next] : null;
    const da = a ? f.t - a.t : Infinity;
    const db = b ? b.t - f.t : Infinity;
    if (Math.min(da, db) > maxGap) continue;
    // Between two (the far one within twice as long): along the line between them; else the near one.
    if (a && b && Math.max(da, db) <= 2 * maxGap) f.alt = a.alt + (da / Math.max(1, da + db)) * (b.alt - a.alt);
    else f.alt = da <= db ? a!.alt : b!.alt;
    f.altQ = 2;
  }
}

/**
 * Altitude of a time-sorted series at t, interpolated between two of its
 * fixes at most maxGap apart. Never extrapolated: past the end of a series
 * the rider keeps moving, and a held value would bias the comparison.
 */
function altAt(ref: Fix[], t: number, maxGapMs: number): number {
  let lo = 0;
  let hi = ref.length - 1;
  if (hi < 0 || t < ref[0].t || t > ref[hi].t) return NaN;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ref[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = ref[lo];
  const b = ref[hi];
  if (a.t === t) return a.alt;
  if (b.t === t) return b.alt;
  if (t < a.t || t > b.t || b.t - a.t > maxGapMs) return NaN;
  return a.alt + ((t - a.t) / (b.t - a.t)) * (b.alt - a.alt);
}

/**
 * Shifts each lower-priority source's altitude onto the preferred one, using
 * the median difference where both recorded at once, so switching sources
 * mid-day adds no fake vertical. GPS altitude error wanders over minutes, so
 * each fix takes the median of the overlap nearest it in time (the handover
 * then joins up); the shift is clamped to the day's overall offset plus a
 * margin. Returns the overall shift per rank.
 */
export function alignSources(src: Fix[][]): number[] {
  const shifts = [0, 0, 0];
  for (let r = 1; r < 3; r++) {
    const ref = src
      .slice(0, r)
      .flat()
      .filter((f) => !Number.isNaN(f.alt))
      .sort((a, b) => a.t - b.t);
    if (!ref.length) continue;
    const ts: number[] = [];
    const diffs: number[] = [];
    for (const f of src[r]) {
      if (Number.isNaN(f.alt)) continue;
      const a = altAt(ref, f.t, 10_000);
      if (Number.isNaN(a)) continue;
      ts.push(f.t);
      diffs.push(a - f.alt);
    }
    if (diffs.length < P.ALIGN_MIN_SAMPLES) continue;
    const overall = median(diffs);
    shifts[r] = overall;
    const clampOff = (v: number) => Math.max(overall - P.ALIGN_LOCAL_MAX, Math.min(overall + P.ALIGN_LOCAL_MAX, v));
    // Local offsets from the overlap samples nearest each fix in time: a wide
    // window for the level, a narrow one right at a handover so it joins up.
    const wide = nearestMedians(ts, diffs, src[r], Math.min(diffs.length, P.ALIGN_LOCAL_SAMPLES), 20);
    const narrow = nearestMedians(ts, diffs, src[r], Math.min(diffs.length, P.ALIGN_HANDOVER_SAMPLES), 1);
    let j = 0;
    for (let i = 0; i < src[r].length; i++) {
      const f = src[r][i];
      if (Number.isNaN(f.alt)) continue;
      while (j + 1 < ts.length && Math.abs(ts[j + 1] - f.t) <= Math.abs(ts[j] - f.t)) j++;
      const w = Math.exp(-Math.abs(ts[j] - f.t) / (P.ALIGN_HANDOVER_S * 1000));
      f.alt += clampOff(w * narrow[i] + (1 - w) * wide[i]);
    }
  }
  return shifts;
}

/** For each fix, the median of the n samples nearest it in time (recomputed when the window moves `every` samples). */
function nearestMedians(ts: number[], vals: number[], fixes: Fix[], n: number, every: number): Float64Array {
  const out = new Float64Array(fixes.length).fill(NaN);
  let lo = 0;
  let key = -1;
  let val = NaN;
  for (let i = 0; i < fixes.length; i++) {
    const t = fixes[i].t;
    while (lo + n < ts.length && Math.abs(ts[lo + n] - t) < Math.abs(ts[lo] - t)) lo++;
    if (key < 0 || Math.abs(lo - key) >= every) {
      val = median(vals.slice(lo, lo + n));
      key = lo;
    }
    out[i] = val;
  }
  return out;
}
